use interaction_contracts::desktop::visual_memory::{
    VisualAudience, VisualCurrentObservation, VisualEvidence, VisualEvidenceSnapshot,
    VisualEvidenceState, VisualHistoryAccess, VisualHistoryVersion, VisualImageKind,
    VisualImageRef, VisualScope, VisualSourcePolicy, VisualUnavailable, validate_visual_integer,
};

/// Validate the Host-provided read snapshot against the actual catalog. An
/// older availability cutoff is intentional; all invalidation fences are exact.
pub fn validate_access(
    access: &VisualHistoryAccess,
    version: &VisualHistoryVersion,
) -> Result<(), VisualUnavailable> {
    validate_live_access(access, version)?;
    require_history_access(access)
}

fn validate_live_access(
    access: &VisualHistoryAccess,
    version: &VisualHistoryVersion,
) -> Result<(), VisualUnavailable> {
    validate_access_clock(access)?;
    version.validate().map_err(|_| VisualUnavailable::Invalid)?;
    if access.fence.cutoff_sequence > version.available_sequence
        || access.fence.deletion_sequence != version.deletion_sequence
        || access.fence.revocation_sequence != version.revocation_sequence
        || access.fence.policy_sequence != version.policy_sequence
    {
        return Err(VisualUnavailable::StaleFence);
    }
    Ok(())
}

/// A history item is context only. Passing this check never grants a current
/// binding, pixel freshness, an input permit or a verified effect.
pub fn evidence_eligibility(
    access: &VisualHistoryAccess,
    version: &VisualHistoryVersion,
    evidence: &VisualEvidence,
) -> Result<(), VisualUnavailable> {
    validate_access(access, version)?;
    evidence_for_access(access, evidence)
}

/// Validate the original read fence as well as current access. A cached Active
/// body must not be relabelled with a new fence after deletion or revocation.
/// Only the Host's live reader/current-observation authority may mint snapshots.
pub fn snapshot_eligibility(
    access: &VisualHistoryAccess,
    version: &VisualHistoryVersion,
    snapshot: &VisualEvidenceSnapshot,
) -> Result<(), VisualUnavailable> {
    validate_access(access, version)?;
    snapshot
        .fence
        .validate()
        .map_err(|_| VisualUnavailable::Invalid)?;
    if snapshot.fence.scope != access.fence.scope {
        return Err(VisualUnavailable::ScopeMismatch);
    }
    if snapshot.fence.clock_id != access.fence.clock_id {
        return Err(VisualUnavailable::WrongClock);
    }
    if snapshot.fence.deletion_sequence != access.fence.deletion_sequence
        || snapshot.fence.revocation_sequence != access.fence.revocation_sequence
        || snapshot.fence.policy_sequence != access.fence.policy_sequence
    {
        return Err(VisualUnavailable::StaleFence);
    }
    if snapshot.fence.cutoff_sequence > access.fence.cutoff_sequence {
        return Err(VisualUnavailable::AfterCutoff);
    }
    evidence_eligibility(access, version, &snapshot.evidence)?;
    if snapshot.evidence.available_sequence > snapshot.fence.cutoff_sequence {
        return Err(VisualUnavailable::AfterCutoff);
    }
    snapshot.validate().map_err(|_| VisualUnavailable::Invalid)
}

/// Additional per-image retention/outbound checks. Callers must separately
/// check `evidence_eligibility` with a live catalog version before using pixels.
/// Exact membership prevents attaching a substituted asset under valid evidence.
pub fn image_permitted(
    access: &VisualHistoryAccess,
    evidence: &VisualEvidence,
    image: &VisualImageRef,
) -> bool {
    if validate_access_shape(access).is_err()
        || evidence_for_access(access, evidence).is_err()
        || image.validate().is_err()
        || !evidence.images.contains(image)
    {
        return false;
    }
    let original = evidence.original_permissions;
    let current = access.permissions;
    let (retained, outbound) = match image.image_kind {
        VisualImageKind::TaskWindow {} => (
            original.retain_window && current.retain_window,
            original.send_window && current.send_window,
        ),
        VisualImageKind::Roi { .. } => (
            original.retain_roi && current.retain_roi,
            original.send_roi && current.send_roi,
        ),
    };
    retained && (access.audience == VisualAudience::Local || outbound)
}

/// Summaries inherit every source image's policy. An allowed ROI cannot
/// launder a summary derived from an unapproved complete-window image.
/// Callers also validate the read snapshot against the live catalog version.
pub fn summary_permitted(access: &VisualHistoryAccess, evidence: &VisualEvidence) -> bool {
    if validate_access_shape(access).is_err() || evidence_for_access(access, evidence).is_err() {
        return false;
    }
    evidence.summary_source_assets.iter().all(|id| {
        evidence
            .images
            .iter()
            .find(|image| image.asset_id == *id)
            .is_some_and(|image| image_permitted(access, evidence, image))
    })
}

/// Fresh observations have their own source validity interval; they need not
/// have been recorded in history or have a history availability sequence.
pub fn current_eligibility(
    access: &VisualHistoryAccess,
    version: &VisualHistoryVersion,
    current: &VisualCurrentObservation,
) -> Result<(), VisualUnavailable> {
    validate_live_access(access, version)?;
    current_for_access(access, current)
}

/// Current-frame use does not require retention/history permission. Cloud use
/// still requires both original capture policy and current outbound permission.
/// Call `current_eligibility` with the live version before consuming pixels.
pub fn current_image_permitted(
    access: &VisualHistoryAccess,
    current: &VisualCurrentObservation,
    image: &VisualImageRef,
) -> bool {
    if validate_access_clock(access).is_err()
        || current_for_access(access, current).is_err()
        || image.validate().is_err()
        || !current.images.contains(image)
    {
        return false;
    }
    if access.audience == VisualAudience::Local {
        return true;
    }
    match image.image_kind {
        VisualImageKind::TaskWindow {} => {
            current.original_permissions.send_window && access.permissions.send_window
        }
        VisualImageKind::Roi { .. } => {
            current.original_permissions.send_roi && access.permissions.send_roi
        }
    }
}

/// Summary-source policy check after live `current_eligibility` succeeds.
pub fn current_summary_permitted(
    access: &VisualHistoryAccess,
    current: &VisualCurrentObservation,
) -> bool {
    if validate_access_clock(access).is_err() || current_for_access(access, current).is_err() {
        return false;
    }
    current.summary_source_assets.iter().all(|id| {
        current
            .images
            .iter()
            .find(|image| image.asset_id == *id)
            .is_some_and(|image| current_image_permitted(access, current, image))
    })
}

fn validate_access_shape(access: &VisualHistoryAccess) -> Result<(), VisualUnavailable> {
    validate_access_clock(access)?;
    require_history_access(access)
}

fn validate_access_clock(access: &VisualHistoryAccess) -> Result<(), VisualUnavailable> {
    access
        .fence
        .validate()
        .map_err(|_| VisualUnavailable::Invalid)?;
    validate_visual_integer(access.now_ms, false).map_err(|_| VisualUnavailable::Invalid)?;
    validate_visual_integer(access.deadline_ms, true).map_err(|_| VisualUnavailable::Invalid)?;
    if access.now_ms >= access.deadline_ms {
        return Err(VisualUnavailable::Expired);
    }
    Ok(())
}

fn require_history_access(access: &VisualHistoryAccess) -> Result<(), VisualUnavailable> {
    if !access.permissions.history_enabled {
        return Err(VisualUnavailable::Disabled);
    }
    if !access.fence.scope.continuity_proven {
        return Err(VisualUnavailable::ContinuityUnknown);
    }
    Ok(())
}

fn current_for_access(
    access: &VisualHistoryAccess,
    current: &VisualCurrentObservation,
) -> Result<(), VisualUnavailable> {
    current
        .fence
        .validate()
        .map_err(|_| VisualUnavailable::Invalid)?;
    if !same_task_scope(&current.fence.scope, &access.fence.scope) {
        return Err(VisualUnavailable::ScopeMismatch);
    }
    if current.fence.scope.source_policy != access.fence.scope.source_policy {
        return Err(VisualUnavailable::SourcePolicyMismatch);
    }
    if current.fence.clock_id != access.fence.clock_id
        || current.provenance.clock_id != access.fence.clock_id
    {
        return Err(VisualUnavailable::WrongClock);
    }
    if current.fence.deletion_sequence != access.fence.deletion_sequence
        || current.fence.revocation_sequence != access.fence.revocation_sequence
        || current.fence.policy_sequence != access.fence.policy_sequence
    {
        return Err(VisualUnavailable::StaleFence);
    }
    current.validate().map_err(|_| VisualUnavailable::Invalid)?;
    if current.provenance.available_at_ms > access.now_ms {
        return Err(VisualUnavailable::NotYetAvailable);
    }
    if access.now_ms >= current.valid_until_ms {
        return Err(VisualUnavailable::Expired);
    }
    Ok(())
}

fn evidence_for_access(
    access: &VisualHistoryAccess,
    evidence: &VisualEvidence,
) -> Result<(), VisualUnavailable> {
    evidence
        .validate()
        .map_err(|_| VisualUnavailable::Invalid)?;
    let expected = &access.fence.scope;
    let actual = &evidence.scope;
    if !same_task_scope(expected, actual) {
        return Err(VisualUnavailable::ScopeMismatch);
    }
    if !actual.continuity_proven {
        return Err(VisualUnavailable::ContinuityUnknown);
    }
    if expected.source_policy == VisualSourcePolicy::VisualOnly
        && actual.source_policy != VisualSourcePolicy::VisualOnly
    {
        return Err(VisualUnavailable::SourcePolicyMismatch);
    }
    match evidence.state {
        VisualEvidenceState::Deleted => return Err(VisualUnavailable::Deleted),
        VisualEvidenceState::Revoked => return Err(VisualUnavailable::Revoked),
        VisualEvidenceState::Active => {}
    }
    if evidence.provenance.clock_id != access.fence.clock_id {
        return Err(VisualUnavailable::WrongClock);
    }
    if evidence.available_sequence > access.fence.cutoff_sequence {
        return Err(VisualUnavailable::AfterCutoff);
    }
    if evidence.provenance.available_at_ms > access.now_ms
        || evidence.recorded_at_ms > access.now_ms
    {
        return Err(VisualUnavailable::NotYetAvailable);
    }
    if access.now_ms >= evidence.expires_at_ms {
        return Err(VisualUnavailable::Expired);
    }
    Ok(())
}

fn same_task_scope(left: &VisualScope, right: &VisualScope) -> bool {
    left.root_task_id == right.root_task_id
        && left.task_revision == right.task_revision
        && left.root_epoch == right.root_epoch
        && left.host_session_id == right.host_session_id
        && left.app_id == right.app_id
        && left.data_scope_id == right.data_scope_id
        && left.account == right.account
        && left.scope_epoch == right.scope_epoch
}
