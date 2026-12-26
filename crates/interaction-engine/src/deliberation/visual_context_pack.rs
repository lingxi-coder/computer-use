//! Pure, bounded compilation of a task-local visual context.
//!
//! The result is an attachment/dependency manifest, not an indication that any
//! image bytes were read or sent. The Host must resolve and validate the assets,
//! recheck live authorization before sending, and account for its whole request.

use std::collections::{BTreeMap, BTreeSet};

use interaction_contracts::desktop::visual_memory::{
    MAX_HISTORY_CANDIDATES, MAX_VISUAL_SAFE_INTEGER, VisualContextItem, VisualContextPack,
    VisualCurrentItem, VisualCurrentObservation, VisualEvidence, VisualEvidenceSnapshot,
    VisualHistoryAccess, VisualHistoryVersion, VisualImageKind, VisualImageRef, VisualOmission,
    VisualUnavailable, VisualUsage, validate_visual_id,
};

use crate::memory::visual_history::{
    current_eligibility, current_image_permitted, current_summary_permitted, image_permitted,
    snapshot_eligibility, summary_permitted,
};

const MAX_RECENT_IMAGES: usize = 2;
const MAX_SELECTED_IMAGES: usize = 2;

/// Effective limits for the selected model and protocol, supplied by its adapter.
/// Zero is a valid budget; it does not mean unlimited. Numeric aggregates also
/// obey the contract's safe wire-integer range, even when a limit is larger.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VisualContextLimits {
    pub supports_images: bool,
    pub max_images: u32,
    pub max_encoded_bytes: u64,
    pub max_pixels: u64,
    pub max_image_tokens: u64,
    /// UTF-8 bytes of included summaries only. Host must separately budget its
    /// instructions, goal, provenance, manifest, serialization and text tokens.
    pub max_text_bytes: u64,
}

/// Borrowed reads from the Host. Every snapshot retains its original read fence;
/// a cached record must never be wrapped again with a newer authorization fence.
#[derive(Debug, Clone, Copy)]
pub struct VisualContextInput<'a> {
    pub access: &'a VisualHistoryAccess,
    pub version: &'a VisualHistoryVersion,
    /// Required current observation, included before allocating history budget.
    /// Its image alternatives must each preserve the necessary current evidence.
    pub current: &'a VisualCurrentObservation,
    pub recent: &'a [VisualEvidenceSnapshot],
    /// Explicitly requested evidence in priority order, before ordinary recency.
    pub selected: &'a [VisualEvidenceSnapshot],
    /// Model-adapter estimates keyed by immutable asset_id, never guessed here.
    /// Missing, zero or unsafe estimates cannot authorize an image attachment.
    pub image_tokens: &'a BTreeMap<String, u64>,
}

/// Compile one required current image, then at most two selected and two recent
/// images. Each event contributes one image; the caller must supply relevant,
/// sufficient image alternatives, since geometry alone cannot establish that.
/// Among authorized alternatives that fit, prefer the smallest ROI, then a
/// window. Distinct events with equal pixels remain distinct attachments and
/// consume separate budget. Repeated evidence references consume budget once.
///
/// No storage, media reads, input bindings or execution permissions are produced.
pub fn compile_visual_context(
    input: VisualContextInput<'_>,
    limits: &VisualContextLimits,
) -> Result<VisualContextPack, VisualUnavailable> {
    let candidate_count = input
        .recent
        .len()
        .checked_add(input.selected.len())
        .ok_or(VisualUnavailable::LimitExceeded)?;
    if candidate_count > MAX_HISTORY_CANDIDATES {
        return Err(VisualUnavailable::LimitExceeded);
    }
    current_eligibility(input.access, input.version, input.current)?;
    if !limits.supports_images {
        return Err(VisualUnavailable::UnsupportedModality);
    }
    check_immutable_identities(&input)?;

    if !current_summary_permitted(input.access, input.current) {
        return Err(VisualUnavailable::PolicyDenied);
    }
    let (image, mut usage) = choose_image(
        &input.current.images,
        input.current.summary.len(),
        input.image_tokens,
        VisualUsage::default(),
        limits,
        |image| current_image_permitted(input.access, input.current, image),
    )?;
    let current_observation = VisualCurrentItem {
        observation_id: input.current.observation_id.clone(),
        provenance: input.current.provenance.clone(),
        summary: input.current.summary.clone(),
        summary_source_assets: input.current.summary_source_assets.clone(),
        image: image.clone(),
    };
    let mut historical_evidence = Vec::with_capacity(MAX_RECENT_IMAGES + MAX_SELECTED_IMAGES);
    let mut omitted = Vec::with_capacity(candidate_count);
    let mut seen = BTreeSet::new();
    let mut recent: Vec<_> = input.recent.iter().collect();
    recent.sort_by(|a, b| evidence_order(&b.evidence, &a.evidence));

    for (candidates, max_items) in [
        (
            input.selected.iter().collect::<Vec<_>>(),
            MAX_SELECTED_IMAGES,
        ),
        (recent, MAX_RECENT_IMAGES),
    ] {
        let mut included = 0;
        for snapshot in candidates {
            let evidence = &snapshot.evidence;
            let result = if seen.contains(evidence.evidence_id.as_str()) {
                Err(VisualUnavailable::Duplicate)
            } else {
                snapshot_eligibility(input.access, input.version, snapshot).and_then(|()| {
                    if included >= max_items {
                        Err(VisualUnavailable::LimitExceeded)
                    } else {
                        compile_item(&input, evidence, usage, limits)
                    }
                })
            };
            match result {
                Ok((item, next_usage)) => {
                    seen.insert(evidence.evidence_id.as_str());
                    historical_evidence.push(item);
                    usage = next_usage;
                    included += 1;
                }
                Err(reason) => omitted.push(VisualOmission {
                    evidence_id: evidence.evidence_id.clone(),
                    reason,
                }),
            }
        }
    }
    historical_evidence.sort_by(|a, b| {
        (
            a.provenance.capture_finished_ms,
            a.event_sequence,
            &a.evidence_id,
        )
            .cmp(&(
                b.provenance.capture_finished_ms,
                b.event_sequence,
                &b.evidence_id,
            ))
    });
    let pack = VisualContextPack {
        fence: input.access.fence.clone(),
        current_observation,
        historical_evidence,
        omitted,
        usage,
    };
    pack.validate().map_err(|_| VisualUnavailable::Invalid)?;
    Ok(pack)
}

/// Conflicting payloads for an immutable event/asset cannot share a manifest.
/// Check lengths/shape before comparing payloads to keep even invalid inputs
/// bounded. Invalid evidence IDs cannot be echoed into an omission safely.
fn check_immutable_identities(input: &VisualContextInput<'_>) -> Result<(), VisualUnavailable> {
    let mut evidence_ids = BTreeMap::new();
    let mut event_ids = BTreeMap::new();
    let mut assets: BTreeMap<_, _> = input
        .current
        .images
        .iter()
        .map(|image| (image.asset_id.as_str(), image))
        .collect();
    for evidence in input
        .selected
        .iter()
        .chain(input.recent)
        .map(|snapshot| snapshot.evidence.as_ref())
    {
        validate_visual_id(&evidence.evidence_id).map_err(|_| VisualUnavailable::Invalid)?;
        let valid = evidence.validate().is_ok();
        if let Some((previous, previous_valid)) =
            evidence_ids.insert(evidence.evidence_id.as_str(), (evidence, valid))
            && (!valid || !previous_valid || !same_evidence_metadata(previous, evidence))
        {
            return Err(VisualUnavailable::Invalid);
        }
        if !valid {
            continue;
        }
        if let Some(previous) = event_ids.insert(evidence.event_id.as_str(), evidence)
            && !same_evidence_metadata(previous, evidence)
        {
            return Err(VisualUnavailable::Invalid);
        }
        for image in &evidence.images {
            if let Some(previous) = assets.insert(image.asset_id.as_str(), image)
                && previous != image
            {
                return Err(VisualUnavailable::Invalid);
            }
        }
    }
    Ok(())
}

/// Catalog reads may project the retained images to an audience's authorized
/// subset. Every other field remains immutable. Both records were validated
/// before this comparison, so these metadata clones are bounded; clearing only
/// images also keeps future metadata fields in the identity comparison.
fn same_evidence_metadata(left: &VisualEvidence, right: &VisualEvidence) -> bool {
    let mut left = left.clone();
    let mut right = right.clone();
    left.images.clear();
    right.images.clear();
    left == right
}

fn evidence_order(a: &VisualEvidence, b: &VisualEvidence) -> std::cmp::Ordering {
    (
        a.provenance.capture_finished_ms,
        a.event_sequence,
        &a.evidence_id,
    )
        .cmp(&(
            b.provenance.capture_finished_ms,
            b.event_sequence,
            &b.evidence_id,
        ))
}

fn compile_item(
    input: &VisualContextInput<'_>,
    evidence: &VisualEvidence,
    usage: VisualUsage,
    limits: &VisualContextLimits,
) -> Result<(VisualContextItem, VisualUsage), VisualUnavailable> {
    if !summary_permitted(input.access, evidence) {
        return Err(VisualUnavailable::PolicyDenied);
    }
    let (image, next_usage) = choose_image(
        &evidence.images,
        evidence.summary.len(),
        input.image_tokens,
        usage,
        limits,
        |image| image_permitted(input.access, evidence, image),
    )?;
    Ok((
        VisualContextItem {
            evidence_id: evidence.evidence_id.clone(),
            event_id: evidence.event_id.clone(),
            event_sequence: evidence.event_sequence,
            available_sequence: evidence.available_sequence,
            provenance: evidence.provenance.clone(),
            summary: evidence.summary.clone(),
            summary_source_assets: evidence.summary_source_assets.clone(),
            image: image.clone(),
        },
        next_usage,
    ))
}

fn choose_image<'a>(
    images: &'a [VisualImageRef],
    summary_bytes: usize,
    image_tokens: &BTreeMap<String, u64>,
    usage: VisualUsage,
    limits: &VisualContextLimits,
    permitted_image: impl Fn(&VisualImageRef) -> bool,
) -> Result<(&'a VisualImageRef, VisualUsage), VisualUnavailable> {
    let mut permitted = false;
    let mut modeled = false;
    let mut fitting = Vec::new();
    for image in images {
        if !permitted_image(image) {
            continue;
        }
        permitted = true;
        let Some(&tokens) = image_tokens.get(&image.asset_id) else {
            continue;
        };
        if tokens == 0 || tokens > MAX_VISUAL_SAFE_INTEGER {
            continue;
        }
        modeled = true;
        if let Some(next_usage) = extend_usage(usage, summary_bytes, image, tokens, limits) {
            fitting.push((image, tokens, next_usage));
        }
    }
    fitting.sort_by(|(left, left_tokens, _), (right, right_tokens, _)| {
        (
            matches!(left.image_kind, VisualImageKind::TaskWindow {}),
            left.pixels(),
            left.encoded_bytes,
            left_tokens,
            &left.asset_id,
        )
            .cmp(&(
                matches!(right.image_kind, VisualImageKind::TaskWindow {}),
                right.pixels(),
                right.encoded_bytes,
                right_tokens,
                &right.asset_id,
            ))
    });
    let Some((image, _, next_usage)) = fitting.into_iter().next() else {
        return Err(if !permitted {
            VisualUnavailable::PolicyDenied
        } else if !modeled {
            VisualUnavailable::UnsupportedModality
        } else {
            VisualUnavailable::BudgetExceeded
        });
    };
    Ok((image, next_usage))
}

fn extend_usage(
    usage: VisualUsage,
    summary_bytes: usize,
    image: &VisualImageRef,
    tokens: u64,
    limits: &VisualContextLimits,
) -> Option<VisualUsage> {
    let next = VisualUsage {
        images: usage.images.checked_add(1)?,
        encoded_bytes: usage.encoded_bytes.checked_add(image.encoded_bytes)?,
        pixels: usage.pixels.checked_add(image.pixels())?,
        estimated_image_tokens: usage.estimated_image_tokens.checked_add(tokens)?,
        text_bytes: usage
            .text_bytes
            .checked_add(u64::try_from(summary_bytes).ok()?)?,
    };
    if next.images > limits.max_images
        || next.encoded_bytes > limits.max_encoded_bytes.min(MAX_VISUAL_SAFE_INTEGER)
        || next.pixels > limits.max_pixels.min(MAX_VISUAL_SAFE_INTEGER)
        || next.estimated_image_tokens > limits.max_image_tokens.min(MAX_VISUAL_SAFE_INTEGER)
        || next.text_bytes > limits.max_text_bytes.min(MAX_VISUAL_SAFE_INTEGER)
    {
        return None;
    }
    Some(next)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::visual_history::VisualHistory;
    use interaction_contracts::desktop::ids::RootTaskId;
    use interaction_contracts::desktop::visual_memory::{
        HistoryQuery, HistoryRead, HistoryReadResult, VisualAccount, VisualActionLink,
        VisualAudience, VisualEventKind, VisualEvidenceState, VisualHistoryFence, VisualOutcome,
        VisualPermissions, VisualProvenance, VisualRoi, VisualScope, VisualSourcePolicy,
    };

    fn permissions() -> VisualPermissions {
        VisualPermissions {
            history_enabled: true,
            retain_window: true,
            retain_roi: true,
            send_roi: true,
            send_window: false,
        }
    }

    fn scope() -> VisualScope {
        VisualScope {
            root_task_id: RootTaskId::new("root-1").unwrap(),
            task_revision: 1,
            root_epoch: 1,
            host_session_id: "host-1".into(),
            app_id: "app-1".into(),
            data_scope_id: "document-1".into(),
            account: VisualAccount::NotApplicable {},
            scope_epoch: 1,
            source_policy: VisualSourcePolicy::VisualOnly,
            continuity_proven: true,
        }
    }

    fn access() -> VisualHistoryAccess {
        VisualHistoryAccess {
            fence: VisualHistoryFence {
                scope: scope(),
                clock_id: "boot-1".into(),
                cutoff_sequence: 20,
                deletion_sequence: 0,
                revocation_sequence: 0,
                policy_sequence: 1,
            },
            permissions: permissions(),
            audience: VisualAudience::Cloud,
            now_ms: 500,
            deadline_ms: 1000,
        }
    }

    fn version() -> VisualHistoryVersion {
        VisualHistoryVersion {
            available_sequence: 20,
            deletion_sequence: 0,
            revocation_sequence: 0,
            policy_sequence: 1,
        }
    }

    fn roi(id: &str, size: u32) -> VisualImageRef {
        VisualImageRef {
            asset_id: id.into(),
            sha256: "a".repeat(64),
            width: size,
            height: size,
            source_width: 800,
            source_height: 600,
            encoded_bytes: u64::from(size),
            redaction_revision: 1,
            image_kind: VisualImageKind::Roi {
                rect: VisualRoi {
                    x: 10,
                    y: 20,
                    width: size,
                    height: size,
                },
            },
        }
    }

    fn evidence(sequence: u64) -> VisualEvidence {
        VisualEvidence {
            evidence_id: format!("evidence-{sequence}"),
            event_id: format!("event-{sequence}"),
            event_sequence: sequence,
            available_sequence: sequence,
            scope: scope(),
            provenance: VisualProvenance {
                clock_id: "boot-1".into(),
                source_id: "source-1".into(),
                watch_id: "watch-1".into(),
                source_epoch: 1,
                source_sequence: sequence,
                frame_id: format!("frame-{sequence}"),
                evidence_group: format!("group-{sequence}"),
                capture_started_ms: sequence * 10,
                capture_finished_ms: sequence * 10 + 1,
                available_at_ms: sequence * 10 + 2,
            },
            recorded_at_ms: sequence * 10 + 3,
            expires_at_ms: 900,
            kind: VisualEventKind::ReadValue,
            outcome: VisualOutcome::Unknown,
            verification_ref: None,
            action: None,
            summary: format!("value {sequence}"),
            summary_source_assets: vec![format!("asset-{sequence}")],
            original_permissions: permissions(),
            images: vec![roi(&format!("asset-{sequence}"), 20)],
            state: VisualEvidenceState::Active,
        }
    }

    fn limits() -> VisualContextLimits {
        VisualContextLimits {
            supports_images: true,
            max_images: 5,
            max_encoded_bytes: 10_000,
            max_pixels: 1_000_000,
            max_image_tokens: 10_000,
            max_text_bytes: 10_000,
        }
    }

    fn estimates(evidence: &[&VisualEvidence]) -> BTreeMap<String, u64> {
        evidence
            .iter()
            .flat_map(|e| &e.images)
            .map(|image| (image.asset_id.clone(), 100))
            .collect()
    }

    fn compile(
        access: &VisualHistoryAccess,
        version: &VisualHistoryVersion,
        current: &VisualEvidence,
        recent: &[VisualEvidence],
        selected: &[VisualEvidence],
        costs: &BTreeMap<String, u64>,
        limits: &VisualContextLimits,
    ) -> Result<VisualContextPack, VisualUnavailable> {
        let snapshot = |evidence: &VisualEvidence| VisualEvidenceSnapshot {
            fence: access.fence.clone(),
            evidence: Box::new(evidence.clone()),
        };
        let current = current_observation(current, access);
        let recent: Vec<_> = recent.iter().map(snapshot).collect();
        let selected: Vec<_> = selected.iter().map(snapshot).collect();
        compile_visual_context(
            VisualContextInput {
                access,
                version,
                current: &current,
                recent: &recent,
                selected: &selected,
                image_tokens: costs,
            },
            limits,
        )
    }

    /// Reuse frame fixture data without assigning current an event or catalog
    /// identity. Production callers obtain this from the live source authority.
    fn current_observation(
        frame: &VisualEvidence,
        access: &VisualHistoryAccess,
    ) -> VisualCurrentObservation {
        let mut fence = access.fence.clone();
        fence.scope = frame.scope.clone();
        VisualCurrentObservation {
            observation_id: "current-1".into(),
            fence,
            provenance: frame.provenance.clone(),
            valid_until_ms: frame.expires_at_ms,
            summary: frame.summary.clone(),
            summary_source_assets: frame.summary_source_assets.clone(),
            original_permissions: frame.original_permissions,
            images: frame.images.clone(),
        }
    }

    #[test]
    fn current_is_mandatory_and_history_cannot_replace_it() {
        let current = evidence(10);
        let historical = evidence(1);
        let costs = estimates(&[&historical]);
        assert_eq!(
            compile(
                &access(),
                &version(),
                &current,
                &[historical],
                &[],
                &costs,
                &limits()
            ),
            Err(VisualUnavailable::UnsupportedModality)
        );
        let costs = estimates(&[&current]);
        let mut budget = limits();
        budget.max_images = 0;
        assert_eq!(
            compile(&access(), &version(), &current, &[], &[], &costs, &budget),
            Err(VisualUnavailable::BudgetExceeded)
        );
        budget = limits();
        budget.supports_images = false;
        assert_eq!(
            compile(&access(), &version(), &current, &[], &[], &costs, &budget),
            Err(VisualUnavailable::UnsupportedModality)
        );
    }

    #[test]
    fn current_exact_budget_is_kept_and_history_is_explicitly_omitted() {
        let current = evidence(10);
        let historical = evidence(1);
        let costs = estimates(&[&current, &historical]);
        let mut budget = limits();
        budget.max_images = 1;
        budget.max_encoded_bytes = 20;
        budget.max_pixels = 400;
        budget.max_image_tokens = 100;
        budget.max_text_bytes = current.summary.len() as u64;
        let pack = compile(
            &access(),
            &version(),
            &current,
            &[historical],
            &[],
            &costs,
            &budget,
        )
        .unwrap();
        assert_eq!(pack.current_observation.observation_id, "current-1");
        assert!(pack.historical_evidence.is_empty());
        assert_eq!(pack.usage.images, 1);
        assert_eq!(pack.usage.encoded_bytes, 20);
        assert_eq!(pack.usage.pixels, 400);
        assert_eq!(pack.usage.estimated_image_tokens, 100);
        assert_eq!(pack.usage.text_bytes, current.summary.len() as u64);
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::BudgetExceeded);
    }

    #[test]
    fn each_required_current_budget_dimension_is_enforced() {
        let current = evidence(10);
        let costs = estimates(&[&current]);
        for dimension in 0..5 {
            let mut budget = limits();
            match dimension {
                0 => budget.max_images = 0,
                1 => budget.max_encoded_bytes = 19,
                2 => budget.max_pixels = 399,
                3 => budget.max_image_tokens = 99,
                _ => budget.max_text_bytes = current.summary.len() as u64 - 1,
            }
            assert_eq!(
                compile(&access(), &version(), &current, &[], &[], &costs, &budget),
                Err(VisualUnavailable::BudgetExceeded),
                "dimension {dimension}"
            );
        }
    }

    #[test]
    fn selected_history_has_priority_over_recent_under_pressure() {
        let current = evidence(10);
        let recent = evidence(9);
        let selected = evidence(1);
        let costs = estimates(&[&current, &recent, &selected]);
        let mut budget = limits();
        budget.max_images = 2;
        let pack = compile(
            &access(),
            &version(),
            &current,
            &[recent],
            std::slice::from_ref(&selected),
            &costs,
            &budget,
        )
        .unwrap();
        assert_eq!(pack.historical_evidence.len(), 1);
        assert_eq!(
            pack.historical_evidence[0].evidence_id,
            selected.evidence_id
        );
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::BudgetExceeded);
    }

    #[test]
    fn at_most_two_selected_and_two_most_recent_frames_are_included() {
        let current = evidence(10);
        let recent = [evidence(7), evidence(9), evidence(8)];
        let selected = [evidence(3), evidence(1), evidence(2)];
        let all: Vec<_> = std::iter::once(&current)
            .chain(&recent)
            .chain(&selected)
            .collect();
        let pack = compile(
            &access(),
            &version(),
            &current,
            &recent,
            &selected,
            &estimates(&all),
            &limits(),
        )
        .unwrap();
        assert_eq!(
            pack.historical_evidence
                .iter()
                .map(|e| e.event_sequence)
                .collect::<Vec<_>>(),
            [1, 3, 8, 9]
        );
        assert_eq!(pack.usage.images, 5);
        assert_eq!(pack.omitted.len(), 2);
        assert!(
            pack.omitted
                .iter()
                .all(|o| o.reason == VisualUnavailable::LimitExceeded)
        );
    }

    #[test]
    fn source_time_precedes_event_sequence_and_reading_does_not_refresh_time() {
        let current = evidence(10);
        let mut older_sequence = evidence(1);
        older_sequence.provenance.capture_started_ms = 45;
        older_sequence.provenance.capture_finished_ms = 46;
        older_sequence.provenance.available_at_ms = 47;
        older_sequence.recorded_at_ms = 48;
        let newer_sequence = evidence(2);
        let costs = estimates(&[&current, &older_sequence, &newer_sequence]);
        let pack = compile(
            &access(),
            &version(),
            &current,
            &[],
            &[older_sequence.clone(), newer_sequence.clone()],
            &costs,
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.historical_evidence[0].event_sequence, 2);
        assert_eq!(pack.historical_evidence[1].event_sequence, 1);
        assert_eq!(
            pack.historical_evidence[1].provenance,
            older_sequence.provenance
        );
        assert_eq!(pack.current_observation.provenance, current.provenance);
    }

    #[test]
    fn deterministic_ties_use_sequence_then_id() {
        let current = evidence(10);
        let first = evidence(1);
        let mut second = evidence(2);
        second.provenance = first.provenance.clone();
        second.recorded_at_ms = first.recorded_at_ms;
        let costs = estimates(&[&current, &first, &second]);
        let one = compile(
            &access(),
            &version(),
            &current,
            &[first.clone(), second.clone()],
            &[],
            &costs,
            &limits(),
        )
        .unwrap();
        let two = compile(
            &access(),
            &version(),
            &current,
            &[second, first],
            &[],
            &costs,
            &limits(),
        )
        .unwrap();
        assert_eq!(one, two);
    }

    #[test]
    fn duplicate_references_count_once_but_equal_image_events_are_retained() {
        let current = evidence(10);
        let first = evidence(1);
        let mut second = evidence(2);
        second.images = first.images.clone();
        second.summary_source_assets = first.summary_source_assets.clone();
        let costs = estimates(&[&current, &first, &second]);
        let pack = compile(
            &access(),
            &version(),
            &current,
            &[first.clone(), second],
            &[first.clone(), first],
            &costs,
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.usage.images, 3);
        assert_eq!(pack.usage.estimated_image_tokens, 300);
        assert_eq!(pack.usage.encoded_bytes, 60);
        assert_eq!(pack.historical_evidence.len(), 2);
        assert_eq!(
            pack.historical_evidence[0].image,
            pack.historical_evidence[1].image
        );
        assert_eq!(pack.omitted.len(), 2);
        assert!(
            pack.omitted
                .iter()
                .all(|o| o.reason == VisualUnavailable::Duplicate)
        );
    }

    #[test]
    fn conflicting_immutable_event_or_asset_identity_is_rejected() {
        let current = evidence(10);
        let first = evidence(1);
        for conflict in 0..3 {
            let mut second = evidence(2);
            match conflict {
                0 => second.evidence_id = first.evidence_id.clone(),
                1 => second.event_id = first.event_id.clone(),
                _ => {
                    second.images[0].asset_id = first.images[0].asset_id.clone();
                    second.summary_source_assets = first.summary_source_assets.clone();
                }
            }
            second.images[0].sha256 = "b".repeat(64);
            let costs = estimates(&[&current, &first, &second]);
            assert_eq!(
                compile(
                    &access(),
                    &version(),
                    &current,
                    &[first.clone(), second],
                    &[],
                    &costs,
                    &limits()
                ),
                Err(VisualUnavailable::Invalid),
                "conflict {conflict}"
            );
        }
    }

    #[test]
    fn cloud_requires_original_and_current_window_permission() {
        let current = evidence(10);
        let mut historical = evidence(1);
        historical.images[0].image_kind = VisualImageKind::TaskWindow {};
        let costs = estimates(&[&current, &historical]);
        for (original, live, allowed) in [
            (false, false, false),
            (false, true, false),
            (true, false, false),
            (true, true, true),
        ] {
            let mut authorization = access();
            authorization.permissions.send_window = live;
            historical.original_permissions.send_window = original;
            let pack = compile(
                &authorization,
                &version(),
                &current,
                std::slice::from_ref(&historical),
                &[],
                &costs,
                &limits(),
            )
            .unwrap();
            assert_eq!(!pack.historical_evidence.is_empty(), allowed);
            if !allowed {
                assert_eq!(pack.omitted[0].reason, VisualUnavailable::PolicyDenied);
            }
        }
    }

    #[test]
    fn local_window_does_not_require_cloud_outbound_permission() {
        let current = evidence(10);
        let mut historical = evidence(1);
        historical.images[0].image_kind = VisualImageKind::TaskWindow {};
        let costs = estimates(&[&current, &historical]);
        let mut authorization = access();
        authorization.audience = VisualAudience::Local;
        let pack = compile(
            &authorization,
            &version(),
            &current,
            &[historical],
            &[],
            &costs,
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.historical_evidence.len(), 1);
        assert!(pack.omitted.is_empty());
    }

    #[test]
    fn choose_smallest_authorized_modelled_roi_that_fits() {
        let mut current = evidence(10);
        current.images = vec![roi("large", 80), roi("small", 10), roi("middle", 20)];
        current.summary_source_assets = vec!["large".into()];
        let mut costs = estimates(&[&current]);
        costs.insert("small".into(), 500);
        let mut budget = limits();
        budget.max_image_tokens = 100;
        let pack = compile(&access(), &version(), &current, &[], &[], &costs, &budget).unwrap();
        assert_eq!(pack.current_observation.image.asset_id, "middle");
        costs.remove("middle");
        costs.remove("small");
        let pack = compile(&access(), &version(), &current, &[], &[], &costs, &limits()).unwrap();
        assert_eq!(pack.current_observation.image.asset_id, "large");
    }

    #[test]
    fn permitted_roi_has_priority_over_window_alternative() {
        let mut current = evidence(10);
        let mut window = roi("window", 10);
        window.image_kind = VisualImageKind::TaskWindow {};
        current.images.push(window);
        current.original_permissions.send_window = true;
        let costs = estimates(&[&current]);
        let mut authorization = access();
        authorization.permissions.send_window = true;
        let pack = compile(
            &authorization,
            &version(),
            &current,
            &[],
            &[],
            &costs,
            &limits(),
        )
        .unwrap();
        assert!(matches!(
            pack.current_observation.image.image_kind,
            VisualImageKind::Roi { .. }
        ));
    }

    #[test]
    fn missing_zero_or_unsafe_estimates_are_not_guessed() {
        let current = evidence(10);
        let historical = evidence(1);
        for cost in [None, Some(0), Some(u64::MAX)] {
            let mut costs = estimates(&[&current]);
            if let Some(cost) = cost {
                costs.insert(historical.images[0].asset_id.clone(), cost);
            }
            let pack = compile(
                &access(),
                &version(),
                &current,
                std::slice::from_ref(&historical),
                &[],
                &costs,
                &limits(),
            )
            .unwrap();
            assert!(pack.historical_evidence.is_empty());
            assert_eq!(
                pack.omitted[0].reason,
                VisualUnavailable::UnsupportedModality
            );
        }
    }

    #[test]
    fn aggregate_tokens_never_exceed_safe_wire_range() {
        let current = evidence(10);
        let historical = evidence(1);
        let mut costs = estimates(&[&current, &historical]);
        costs.insert(current.images[0].asset_id.clone(), MAX_VISUAL_SAFE_INTEGER);
        let mut budget = limits();
        budget.max_image_tokens = u64::MAX;
        let pack = compile(
            &access(),
            &version(),
            &current,
            &[historical],
            &[],
            &costs,
            &budget,
        )
        .unwrap();
        assert_eq!(pack.usage.estimated_image_tokens, MAX_VISUAL_SAFE_INTEGER);
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::BudgetExceeded);
    }

    #[test]
    fn arithmetic_overflow_cannot_wrap_usage_into_budget() {
        let current = evidence(10);
        let image = &current.images[0];
        let mut usage = VisualUsage {
            images: 1,
            encoded_bytes: 20,
            pixels: 400,
            estimated_image_tokens: 100,
            text_bytes: 8,
        };
        for dimension in 0..5 {
            let before = usage;
            match dimension {
                0 => usage.images = u32::MAX,
                1 => usage.encoded_bytes = u64::MAX,
                2 => usage.pixels = u64::MAX,
                3 => usage.estimated_image_tokens = u64::MAX,
                _ => usage.text_bytes = u64::MAX,
            }
            assert!(extend_usage(usage, current.summary.len(), image, 100, &limits()).is_none());
            usage = before;
        }
    }

    #[test]
    fn summary_budget_uses_utf8_bytes_and_keeps_empty_summaries() {
        let mut current = evidence(10);
        current.summary.clear();
        current.summary_source_assets.clear();
        let mut historical = evidence(1);
        historical.summary = "数值：十二".into();
        let costs = estimates(&[&current, &historical]);
        let mut budget = limits();
        budget.max_text_bytes = historical.summary.len() as u64;
        let pack = compile(
            &access(),
            &version(),
            &current,
            std::slice::from_ref(&historical),
            &[],
            &costs,
            &budget,
        )
        .unwrap();
        assert_eq!(pack.usage.text_bytes, historical.summary.len() as u64);
        assert_eq!(pack.historical_evidence[0].summary, historical.summary);
        budget.max_text_bytes -= 1;
        let pack = compile(
            &access(),
            &version(),
            &current,
            &[historical],
            &[],
            &costs,
            &budget,
        )
        .unwrap();
        assert_eq!(pack.usage.text_bytes, 0);
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::BudgetExceeded);
    }

    #[test]
    fn current_has_no_scope_validity_or_fence_bypass() {
        let frame = evidence(10);
        let original = current_observation(&frame, &access());
        let costs = estimates(&[&frame]);
        for (case, expected) in [
            (0, VisualUnavailable::ScopeMismatch),
            (1, VisualUnavailable::StaleFence),
            (2, VisualUnavailable::StaleFence),
            (3, VisualUnavailable::Expired),
            (4, VisualUnavailable::StaleFence),
            (5, VisualUnavailable::WrongClock),
            (6, VisualUnavailable::NotYetAvailable),
            (7, VisualUnavailable::SourcePolicyMismatch),
        ] {
            let mut current = original.clone();
            match case {
                0 => current.fence.scope.data_scope_id = "other-document".into(),
                1 => current.fence.deletion_sequence = 1,
                2 => current.fence.revocation_sequence = 1,
                3 => current.valid_until_ms = 500,
                4 => current.fence.policy_sequence = 2,
                5 => current.provenance.clock_id = "other-boot".into(),
                6 => {
                    current.provenance.available_at_ms = 501;
                }
                _ => current.fence.scope.source_policy = VisualSourcePolicy::VisualWithStructure,
            }
            assert_eq!(
                compile_visual_context(
                    VisualContextInput {
                        access: &access(),
                        version: &version(),
                        current: &current,
                        recent: &[],
                        selected: &[],
                        image_tokens: &costs,
                    },
                    &limits(),
                ),
                Err(expected),
                "case {case}"
            );
        }
        let mut live = version();
        live.deletion_sequence = 1;
        assert_eq!(
            compile_visual_context(
                VisualContextInput {
                    access: &access(),
                    version: &live,
                    current: &original,
                    recent: &[],
                    selected: &[],
                    image_tokens: &costs,
                },
                &limits(),
            ),
            Err(VisualUnavailable::StaleFence)
        );
    }

    #[test]
    fn historical_unavailability_is_explicit_without_discarding_current() {
        let current = evidence(10);
        let mut deleted = evidence(1);
        deleted.state = VisualEvidenceState::Deleted;
        let mut expired = evidence(2);
        expired.expires_at_ms = 500;
        let mut late = evidence(3);
        late.available_sequence = 21;
        let mut different_policy = evidence(4);
        different_policy.scope.source_policy = VisualSourcePolicy::VisualWithStructure;
        let mut invalid = evidence(5);
        invalid.images[0].sha256.clear();
        let costs = estimates(&[&current]);
        let pack = compile(
            &access(),
            &version(),
            &current,
            &[],
            &[deleted, expired, late, different_policy, invalid],
            &costs,
            &limits(),
        )
        .unwrap();
        assert!(pack.historical_evidence.is_empty());
        assert_eq!(pack.omitted.len(), 5);
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::Deleted);
        assert_eq!(pack.omitted[1].reason, VisualUnavailable::Expired);
        assert_eq!(pack.omitted[2].reason, VisualUnavailable::AfterCutoff);
        assert_eq!(
            pack.omitted[3].reason,
            VisualUnavailable::SourcePolicyMismatch
        );
        assert_eq!(pack.omitted[4].reason, VisualUnavailable::Invalid);
    }

    #[test]
    fn invalid_identifiers_are_rejected_instead_of_echoed_in_omissions() {
        let current = evidence(10);
        let costs = estimates(&[&current]);
        for id in ["", "错乱引用", "asset/../../private"] {
            let mut historical = evidence(1);
            historical.evidence_id = id.into();
            assert_eq!(
                compile(
                    &access(),
                    &version(),
                    &current,
                    &[historical],
                    &[],
                    &costs,
                    &limits()
                ),
                Err(VisualUnavailable::Invalid)
            );
        }
    }

    #[test]
    fn combined_input_and_omission_counts_are_bounded() {
        let current = evidence(10);
        let costs = estimates(&[&current]);
        let mut history = Vec::new();
        for sequence in 1..=8 {
            let mut item = evidence(sequence);
            item.state = VisualEvidenceState::Deleted;
            history.push(item);
        }
        let pack = compile(
            &access(),
            &version(),
            &current,
            &history[..4],
            &history[4..],
            &costs,
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.omitted.len(), MAX_HISTORY_CANDIDATES);
        history.push(evidence(9));
        assert_eq!(
            compile(
                &access(),
                &version(),
                &current,
                &history[..4],
                &history[4..],
                &costs,
                &limits()
            ),
            Err(VisualUnavailable::LimitExceeded)
        );
    }

    #[test]
    fn old_snapshot_does_not_revive_under_fresh_outer_fences() {
        let current = evidence(10);
        let historical = evidence(1);
        let costs = estimates(&[&current, &historical]);
        let old_fence = access().fence;
        let old_snapshot = VisualEvidenceSnapshot {
            fence: old_fence.clone(),
            evidence: Box::new(historical),
        };
        for watermark in 0..3 {
            let mut access = access();
            let mut version = version();
            match watermark {
                0 => {
                    access.fence.deletion_sequence = 1;
                    version.deletion_sequence = 1;
                }
                1 => {
                    access.fence.revocation_sequence = 1;
                    version.revocation_sequence = 1;
                }
                _ => {
                    access.fence.policy_sequence = 2;
                    version.policy_sequence = 2;
                }
            }
            let fresh_current = current_observation(&current, &access);
            let pack = compile_visual_context(
                VisualContextInput {
                    access: &access,
                    version: &version,
                    current: &fresh_current,
                    recent: &[],
                    selected: std::slice::from_ref(&old_snapshot),
                    image_tokens: &costs,
                },
                &limits(),
            )
            .unwrap();
            assert!(pack.historical_evidence.is_empty());
            assert_eq!(pack.omitted[0].reason, VisualUnavailable::StaleFence);
            let mut cached_current = current_observation(&current, &access);
            cached_current.fence = old_fence.clone();
            assert_eq!(
                compile_visual_context(
                    VisualContextInput {
                        access: &access,
                        version: &version,
                        current: &cached_current,
                        recent: &[],
                        selected: &[],
                        image_tokens: &costs,
                    },
                    &limits(),
                ),
                Err(VisualUnavailable::StaleFence)
            );
        }
    }

    #[test]
    fn earlier_compatible_read_retains_its_original_availability_cutoff() {
        let current = evidence(10);
        let historical = evidence(1);
        let costs = estimates(&[&current, &historical]);
        let access = access();
        let current = current_observation(&current, &access);
        let mut older_fence = access.fence.clone();
        older_fence.cutoff_sequence = 5;
        let mut historical = VisualEvidenceSnapshot {
            fence: older_fence,
            evidence: Box::new(historical),
        };
        let compile = || {
            compile_visual_context(
                VisualContextInput {
                    access: &access,
                    version: &version(),
                    current: &current,
                    recent: &[],
                    selected: std::slice::from_ref(&historical),
                    image_tokens: &costs,
                },
                &limits(),
            )
        };
        let pack = compile().unwrap();
        assert_eq!(pack.historical_evidence[0].available_sequence, 1);
        historical.evidence.available_sequence = 6;
        let pack = compile_visual_context(
            VisualContextInput {
                access: &access,
                version: &version(),
                current: &current,
                recent: &[],
                selected: std::slice::from_ref(&historical),
                image_tokens: &costs,
            },
            &limits(),
        )
        .unwrap();
        assert!(pack.historical_evidence.is_empty());
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::AfterCutoff);
    }

    #[test]
    fn fresh_current_works_when_history_is_disabled_and_has_never_stored_a_frame() {
        let frame = evidence(10);
        let historical = evidence(1);
        let costs = estimates(&[&frame, &historical]);
        let mut access = access();
        access.fence.cutoff_sequence = 0;
        access.fence.scope.continuity_proven = false;
        access.permissions.history_enabled = false;
        access.permissions.retain_roi = false;
        access.permissions.retain_window = false;
        let mut version = version();
        version.available_sequence = 0;
        let mut current = current_observation(&frame, &access);
        current.fence = access.fence.clone();
        current.original_permissions.history_enabled = false;
        current.original_permissions.retain_roi = false;
        current.original_permissions.retain_window = false;
        let old_history = VisualEvidenceSnapshot {
            fence: access.fence.clone(),
            evidence: Box::new(historical),
        };
        let pack = compile_visual_context(
            VisualContextInput {
                access: &access,
                version: &version,
                current: &current,
                recent: &[],
                selected: &[old_history],
                image_tokens: &costs,
            },
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.fence.cutoff_sequence, 0);
        assert_eq!(
            pack.current_observation.observation_id,
            current.observation_id
        );
        assert_eq!(pack.current_observation.image, frame.images[0]);
        assert!(pack.historical_evidence.is_empty());
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::Disabled);
    }

    #[test]
    fn window_summary_cannot_egress_under_a_current_roi_permission() {
        let mut frame = evidence(10);
        let mut window = roi("current-window", 50);
        window.image_kind = VisualImageKind::TaskWindow {};
        frame.summary_source_assets = vec![window.asset_id.clone()];
        frame.images.push(window);
        let costs = estimates(&[&frame]);
        assert_eq!(
            compile(&access(), &version(), &frame, &[], &[], &costs, &limits()),
            Err(VisualUnavailable::PolicyDenied)
        );
    }

    #[test]
    fn window_summary_cannot_egress_under_a_historical_roi_permission() {
        let current = evidence(10);
        let mut historical = evidence(1);
        let mut window = roi("history-window", 50);
        window.image_kind = VisualImageKind::TaskWindow {};
        historical.summary_source_assets = vec![window.asset_id.clone()];
        historical.images.push(window);
        let costs = estimates(&[&current, &historical]);
        let pack = compile(
            &access(),
            &version(),
            &current,
            &[historical],
            &[],
            &costs,
            &limits(),
        )
        .unwrap();
        assert!(pack.historical_evidence.is_empty());
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::PolicyDenied);
        assert_eq!(pack.usage.text_bytes, current.summary.len() as u64);
    }

    #[test]
    fn unpictured_authorized_summary_sources_remain_manifest_dependencies() {
        let mut current = evidence(10);
        let mut historical = evidence(1);
        for (frame, id) in [
            (&mut current, "current-window"),
            (&mut historical, "history-window"),
        ] {
            let mut window = roi(id, 50);
            window.image_kind = VisualImageKind::TaskWindow {};
            frame.summary_source_assets = vec![window.asset_id.clone()];
            frame.images.push(window);
            frame.original_permissions.send_window = true;
        }
        let mut access = access();
        access.permissions.send_window = true;
        let costs = estimates(&[&current, &historical]);
        let expected_history_sources = historical.summary_source_assets.clone();
        let pack = compile(
            &access,
            &version(),
            &current,
            &[historical],
            &[],
            &costs,
            &limits(),
        )
        .unwrap();
        assert!(matches!(
            pack.current_observation.image.image_kind,
            VisualImageKind::Roi { .. }
        ));
        assert_eq!(
            pack.current_observation.summary_source_assets,
            current.summary_source_assets
        );
        assert!(matches!(
            pack.historical_evidence[0].image.image_kind,
            VisualImageKind::Roi { .. }
        ));
        assert_eq!(
            pack.historical_evidence[0].summary_source_assets,
            expected_history_sources
        );
    }

    #[test]
    fn current_and_historical_events_can_share_an_immutable_image() {
        let current = evidence(10);
        let mut historical = evidence(1);
        historical.images = current.images.clone();
        historical.summary_source_assets = current.summary_source_assets.clone();
        let costs = estimates(&[&current, &historical]);
        let pack = compile(
            &access(),
            &version(),
            &current,
            &[historical],
            &[],
            &costs,
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.usage.images, 2);
        assert_eq!(
            pack.current_observation.image,
            pack.historical_evidence[0].image
        );
        assert_ne!(
            pack.current_observation.summary,
            pack.historical_evidence[0].summary
        );
        assert!(pack.omitted.is_empty());
    }

    #[test]
    fn real_history_read_compiles_with_fresh_current_despite_full_catalog_and_then_invalidates() {
        let frame = evidence(10);
        let historical = evidence(1);
        let costs = estimates(&[&frame, &historical]);
        let mut catalog = VisualHistory::new(1, 100_000, 1).unwrap();
        catalog.append(historical.clone()).unwrap();
        let bytes = catalog.metadata_bytes();
        assert_eq!(
            catalog.append(evidence(2)),
            Err(VisualUnavailable::LimitExceeded)
        );
        assert_eq!(catalog.metadata_bytes(), bytes);
        let mut access = access();
        access.fence.cutoff_sequence = catalog.version().available_sequence;
        let candidates = catalog
            .query(
                &access,
                &HistoryQuery {
                    text: "value".into(),
                    event_kind: Some(VisualEventKind::ReadValue),
                    limit: 1,
                },
            )
            .unwrap();
        let read = catalog
            .read(
                &access,
                &HistoryRead {
                    evidence_ids: candidates
                        .into_iter()
                        .map(|candidate| candidate.evidence_id)
                        .collect(),
                },
            )
            .unwrap();
        let HistoryReadResult::Available { snapshot } = read.into_iter().next().unwrap() else {
            panic!("the queried history must have been readable");
        };
        let snapshot = *snapshot;
        let current = current_observation(&frame, &access);
        let pack = compile_visual_context(
            VisualContextInput {
                access: &access,
                version: &catalog.version(),
                current: &current,
                recent: &[],
                selected: std::slice::from_ref(&snapshot),
                image_tokens: &costs,
            },
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.current_observation.image, frame.images[0]);
        assert_eq!(pack.historical_evidence[0].image, historical.images[0]);
        assert_eq!(
            pack.historical_evidence[0].summary_source_assets,
            historical.summary_source_assets
        );
        catalog.delete(&historical.evidence_id).unwrap();
        access.fence.deletion_sequence = catalog.version().deletion_sequence;
        let fresh_current = current_observation(&frame, &access);
        let pack = compile_visual_context(
            VisualContextInput {
                access: &access,
                version: &catalog.version(),
                current: &fresh_current,
                recent: &[],
                selected: &[snapshot],
                image_tokens: &costs,
            },
            &limits(),
        )
        .unwrap();
        assert!(pack.historical_evidence.is_empty());
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::StaleFence);
        assert_eq!(pack.current_observation.image, frame.images[0]);
    }

    fn read_snapshot(
        catalog: &VisualHistory,
        access: &VisualHistoryAccess,
        evidence_id: &str,
    ) -> VisualEvidenceSnapshot {
        let read = catalog
            .read(
                access,
                &HistoryRead {
                    evidence_ids: vec![evidence_id.into()],
                },
            )
            .unwrap();
        let HistoryReadResult::Available { snapshot } = read.into_iter().next().unwrap() else {
            panic!("the fixture's authorized evidence must be readable");
        };
        *snapshot
    }

    fn local_and_cloud_reads() -> (
        VisualHistory,
        VisualHistoryAccess,
        VisualEvidenceSnapshot,
        VisualEvidenceSnapshot,
    ) {
        let mut historical = evidence(1);
        let mut window = roi("history-window", 40);
        window.image_kind = VisualImageKind::TaskWindow {};
        historical.images.push(window);
        let mut catalog = VisualHistory::new(4, 100_000, 1).unwrap();
        catalog.append(historical.clone()).unwrap();
        let mut cloud_access = access();
        cloud_access.fence.cutoff_sequence = catalog.version().available_sequence;
        let mut local_access = cloud_access.clone();
        local_access.audience = VisualAudience::Local;
        let local = read_snapshot(&catalog, &local_access, &historical.evidence_id);
        let cloud = read_snapshot(&catalog, &cloud_access, &historical.evidence_id);
        assert_eq!(local.fence, cloud.fence);
        assert_eq!(local.evidence.images.len(), 2);
        assert_eq!(cloud.evidence.images.len(), 1);
        assert_eq!(local.evidence.images[0], cloud.evidence.images[0]);
        (catalog, cloud_access, local, cloud)
    }

    fn assert_projected_reads_compile(selected_local: bool) {
        let (catalog, access, local, cloud) = local_and_cloud_reads();
        let frame = evidence(10);
        let current = current_observation(&frame, &access);
        let costs = estimates(&[&frame, &local.evidence]);
        let (selected, recent) = if selected_local {
            (&local, &cloud)
        } else {
            (&cloud, &local)
        };
        let pack = compile_visual_context(
            VisualContextInput {
                access: &access,
                version: &catalog.version(),
                current: &current,
                recent: std::slice::from_ref(recent),
                selected: std::slice::from_ref(selected),
                image_tokens: &costs,
            },
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.historical_evidence.len(), 1);
        assert_eq!(
            pack.historical_evidence[0].evidence_id,
            selected.evidence.evidence_id
        );
        assert_eq!(pack.historical_evidence[0].image, cloud.evidence.images[0]);
        assert_eq!(
            pack.historical_evidence[0].summary_source_assets,
            selected.evidence.summary_source_assets
        );
        assert_eq!(pack.usage.images, 2);
        assert_eq!(pack.usage.estimated_image_tokens, 200);
        assert_eq!(pack.omitted.len(), 1);
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::Duplicate);
    }

    #[test]
    fn real_local_selected_and_cloud_recent_projection_share_one_event() {
        assert_projected_reads_compile(true);
    }

    #[test]
    fn real_cloud_selected_and_local_recent_projection_share_one_event() {
        assert_projected_reads_compile(false);
    }

    #[test]
    fn real_stale_selected_read_does_not_hide_fresh_recent_after_unrelated_deletion() {
        let (mut catalog, mut access, _, old_snapshot) = local_and_cloud_reads();
        let frame = evidence(10);
        let costs = estimates(&[&frame, &old_snapshot.evidence]);
        catalog.delete("unrelated-evidence").unwrap();
        access.fence.deletion_sequence = catalog.version().deletion_sequence;
        let fresh = read_snapshot(&catalog, &access, &old_snapshot.evidence.evidence_id);
        assert_eq!(old_snapshot.evidence, fresh.evidence);
        assert_ne!(old_snapshot.fence, fresh.fence);
        let current = current_observation(&frame, &access);
        let pack = compile_visual_context(
            VisualContextInput {
                access: &access,
                version: &catalog.version(),
                current: &current,
                recent: std::slice::from_ref(&fresh),
                selected: &[old_snapshot],
                image_tokens: &costs,
            },
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.historical_evidence.len(), 1);
        assert_eq!(
            pack.historical_evidence[0].evidence_id,
            fresh.evidence.evidence_id
        );
        assert_eq!(pack.historical_evidence[0].image, fresh.evidence.images[0]);
        assert_eq!(pack.usage.images, 2);
        assert_eq!(pack.omitted.len(), 1);
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::StaleFence);
    }

    #[test]
    fn real_selected_quota_omission_does_not_hide_same_recent_event() {
        let frame = evidence(10);
        let history = [evidence(1), evidence(2), evidence(3)];
        let mut catalog = VisualHistory::new(4, 100_000, 1).unwrap();
        for event in &history {
            catalog.append(event.clone()).unwrap();
        }
        let mut access = access();
        access.fence.cutoff_sequence = catalog.version().available_sequence;
        let snapshots: Vec<_> = history
            .iter()
            .map(|event| read_snapshot(&catalog, &access, &event.evidence_id))
            .collect();
        let current = current_observation(&frame, &access);
        let costs = estimates(&[&frame, &history[0], &history[1], &history[2]]);
        let pack = compile_visual_context(
            VisualContextInput {
                access: &access,
                version: &catalog.version(),
                current: &current,
                recent: std::slice::from_ref(&snapshots[2]),
                selected: &snapshots,
                image_tokens: &costs,
            },
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.historical_evidence.len(), 3);
        assert_eq!(
            pack.historical_evidence[2].evidence_id,
            history[2].evidence_id
        );
        assert_eq!(pack.usage.images, 4);
        assert_eq!(pack.omitted.len(), 1);
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::LimitExceeded);
    }

    #[test]
    fn projected_reads_cannot_hide_any_immutable_metadata_change() {
        let (catalog, access, local, cloud) = local_and_cloud_reads();
        let frame = evidence(10);
        let current = current_observation(&frame, &access);
        let costs = estimates(&[&frame, &local.evidence]);
        for change in 0..16 {
            let mut changed = cloud.clone();
            let evidence = &mut changed.evidence;
            match change {
                0 => evidence.event_sequence += 1,
                1 => evidence.available_sequence += 1,
                2 => evidence.scope.data_scope_id = "other-document".into(),
                3 => evidence.provenance.frame_id = "other-frame".into(),
                4 => evidence.recorded_at_ms += 1,
                5 => evidence.expires_at_ms += 1,
                6 => evidence.kind = VisualEventKind::Recovery,
                7 => {
                    evidence.outcome = VisualOutcome::VerifiedSuccess;
                    evidence.verification_ref = Some("verification-1".into());
                }
                8 => {
                    evidence.action = Some(VisualActionLink {
                        attempt_id: "attempt-1".into(),
                        input_ended_ms: Some(5),
                        intervening_input_or_gap: false,
                    })
                }
                9 => evidence.summary = "changed value".into(),
                10 => evidence.original_permissions.send_window = true,
                11 => evidence.state = VisualEvidenceState::Revoked,
                12 => {
                    evidence.summary.clear();
                    evidence.summary_source_assets.clear();
                }
                13 => evidence.event_id = "other-event".into(),
                14 => evidence.provenance.source_sequence += 1,
                _ => evidence.scope.source_policy = VisualSourcePolicy::VisualWithStructure,
            }
            changed.evidence.validate().unwrap();
            assert_eq!(
                compile_visual_context(
                    VisualContextInput {
                        access: &access,
                        version: &catalog.version(),
                        current: &current,
                        recent: &[changed],
                        selected: std::slice::from_ref(&local),
                        image_tokens: &costs,
                    },
                    &limits(),
                ),
                Err(VisualUnavailable::Invalid),
                "metadata change {change}"
            );
        }
    }

    #[test]
    fn projected_reads_cannot_alias_an_event_under_another_evidence_id() {
        let (catalog, access, local, mut cloud) = local_and_cloud_reads();
        let frame = evidence(10);
        let current = current_observation(&frame, &access);
        let costs = estimates(&[&frame, &local.evidence]);
        cloud.evidence.evidence_id = "evidence-alias".into();
        cloud.evidence.validate().unwrap();
        assert_eq!(
            compile_visual_context(
                VisualContextInput {
                    access: &access,
                    version: &catalog.version(),
                    current: &current,
                    recent: &[cloud],
                    selected: &[local],
                    image_tokens: &costs,
                },
                &limits(),
            ),
            Err(VisualUnavailable::Invalid)
        );
    }

    #[test]
    fn projected_reads_cannot_hide_a_shared_asset_identity_conflict() {
        let (catalog, access, local, mut cloud) = local_and_cloud_reads();
        let frame = evidence(10);
        let current = current_observation(&frame, &access);
        let costs = estimates(&[&frame, &local.evidence]);
        cloud.evidence.images[0].sha256 = "b".repeat(64);
        cloud.evidence.validate().unwrap();
        assert_eq!(
            compile_visual_context(
                VisualContextInput {
                    access: &access,
                    version: &catalog.version(),
                    current: &current,
                    recent: &[cloud],
                    selected: &[local],
                    image_tokens: &costs,
                },
                &limits(),
            ),
            Err(VisualUnavailable::Invalid)
        );
    }

    #[test]
    fn real_successful_duplicate_read_still_counts_one_history_attachment() {
        let (catalog, access, _, cloud) = local_and_cloud_reads();
        let frame = evidence(10);
        let current = current_observation(&frame, &access);
        let costs = estimates(&[&frame, &cloud.evidence]);
        let pack = compile_visual_context(
            VisualContextInput {
                access: &access,
                version: &catalog.version(),
                current: &current,
                recent: std::slice::from_ref(&cloud),
                selected: std::slice::from_ref(&cloud),
                image_tokens: &costs,
            },
            &limits(),
        )
        .unwrap();
        assert_eq!(pack.historical_evidence.len(), 1);
        assert_eq!(pack.usage.images, 2);
        assert_eq!(pack.usage.encoded_bytes, 40);
        assert_eq!(pack.usage.estimated_image_tokens, 200);
        assert_eq!(pack.omitted.len(), 1);
        assert_eq!(pack.omitted[0].reason, VisualUnavailable::Duplicate);
    }
}
