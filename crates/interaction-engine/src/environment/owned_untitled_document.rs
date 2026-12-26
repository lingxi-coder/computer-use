//! Private, read-only Source evidence for a Host-registered unsaved TextEdit
//! document. This tracker is independent from generic bindings and from the
//! file-backed owned-document tracker.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use interaction_contracts::desktop::device::SurfaceRef;
use interaction_contracts::desktop::ids::RequestId;
use interaction_contracts::desktop::owned_untitled_document::{
    OwnedUntitledDocumentReceiverEvidence, OwnedUntitledDocumentRegistration,
};
use interaction_contracts::desktop::source::{SourceIdentityBoundary, StructureSnapshot};

const MAX_TRACKED_NAMESPACES: usize = 32;
const MAX_RECENT_SNAPSHOT_IDS: usize = 256;

/// Current observation-only evidence for one registered untitled receiver.
/// It never becomes a generic binding or input grant.
#[derive(Clone, PartialEq)]
pub struct OwnedUntitledDocumentObservation {
    evidence: OwnedUntitledDocumentReceiverEvidence,
    session_epoch: u64,
    surface: SurfaceRef,
    snapshot_id: RequestId,
    source_sequence: u64,
    snapshot_observed_ms: u64,
    identity_boundary: SourceIdentityBoundary,
}

impl fmt::Debug for OwnedUntitledDocumentObservation {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("OwnedUntitledDocumentObservation([private read-only evidence])")
    }
}

impl OwnedUntitledDocumentObservation {
    fn from_snapshot(snapshot: &StructureSnapshot) -> Option<Self> {
        let evidence = snapshot
            .owned_untitled_document_evidence
            .as_deref()?
            .clone();
        let identity_boundary = evidence.provenance.identity_boundary.clone();
        Some(Self {
            evidence,
            session_epoch: snapshot.session_epoch,
            surface: snapshot.surface.clone(),
            snapshot_id: snapshot.snapshot_id.clone(),
            source_sequence: snapshot.source_sequence,
            snapshot_observed_ms: snapshot.observed_ms,
            identity_boundary,
        })
    }

    /// The typed Source proof, which contains no file identity or document text.
    pub fn evidence(&self) -> &OwnedUntitledDocumentReceiverEvidence {
        &self.evidence
    }

    pub fn snapshot_id(&self) -> &RequestId {
        &self.snapshot_id
    }

    pub fn source_sequence(&self) -> u64 {
        self.source_sequence
    }

    pub fn snapshot_observed_ms(&self) -> u64 {
        self.snapshot_observed_ms
    }

    pub fn session_epoch(&self) -> u64 {
        self.session_epoch
    }

    pub fn surface(&self) -> &SurfaceRef {
        &self.surface
    }

    pub fn window_id(&self) -> &str {
        &self.evidence.window_id
    }

    pub fn receiver_object_ref(&self) -> &interaction_contracts::desktop::ids::ObjectRef {
        &self.evidence.actual_object_ref
    }

    fn current_at(&self, now_ms: u64, max_age_ms: u64) -> bool {
        let proof = &self.evidence;
        max_age_ms > 0
            && now_ms >= self.snapshot_observed_ms
            && now_ms.saturating_sub(self.snapshot_observed_ms) < max_age_ms
            && now_ms >= proof.provenance.observed_ms
            && now_ms.saturating_sub(proof.provenance.observed_ms) < max_age_ms
            && now_ms < proof.provenance.valid_until_ms
            && proof.validate_at(now_ms).is_ok()
    }

    fn matches_snapshot(&self, snapshot: &StructureSnapshot) -> bool {
        self.session_epoch == snapshot.session_epoch
            && self.surface == snapshot.surface
            && self.snapshot_id == snapshot.snapshot_id
            && self.source_sequence == snapshot.source_sequence
            && self.snapshot_observed_ms == snapshot.observed_ms
            && self.evidence.provenance.snapshot_id == snapshot.snapshot_id
            && self.evidence.provenance.source_sequence == snapshot.source_sequence
            && self.evidence.provenance.clock_domain == snapshot.clock_domain
            && self.evidence.provenance.identity_boundary == self.identity_boundary
            && snapshot.identity_boundary.as_ref() == Some(&self.identity_boundary)
            && snapshot_matches_owner_window(snapshot, &self.evidence)
    }
}

/// Tracks the current typed proof for one Main-issued untitled registration.
/// It consumes only snapshots already admitted by StateCore. A typed complete
/// scope remains useful when the surrounding generic structure is partial.
#[derive(Debug, Default)]
pub struct OwnedUntitledDocumentTracker {
    registration: Option<Box<OwnedUntitledDocumentRegistration>>,
    current: Option<OwnedUntitledDocumentObservation>,
    session_epoch: Option<u64>,
    surface: Option<SurfaceRef>,
    clock_domain: Option<String>,
    last_source_sequence: Option<u64>,
    last_snapshot_observed_ms: Option<u64>,
    active_namespace: Option<String>,
    generation_high_water: BTreeMap<String, u64>,
    retired_namespaces: BTreeSet<String>,
    recently_seen_snapshot_ids: BTreeMap<RequestId, u64>,
    rebind_after_sequence: Option<u64>,
    identity_tracking_exhausted: bool,
}

impl OwnedUntitledDocumentTracker {
    pub fn new(registration: Option<Box<OwnedUntitledDocumentRegistration>>) -> Self {
        let mut tracker = Self::default();
        tracker.install_registration(registration);
        tracker
    }

    /// Invalid startup registrations are unavailable. Main validates their
    /// issuance freshness before installation; this tracker checks identity.
    pub fn install_registration(
        &mut self,
        registration: Option<Box<OwnedUntitledDocumentRegistration>>,
    ) {
        let next = registration.filter(|value| value.validate_identity().is_ok());
        let previous_id = self
            .registration
            .as_deref()
            .map(|value| value.registration_id.as_str());
        let next_id = next.as_deref().map(|value| value.registration_id.as_str());
        if previous_id != next_id {
            self.recently_seen_snapshot_ids.clear();
        }
        self.clear_identity_state();
        self.registration = next;
    }

    /// Admit an untitled proof only after the exact containing snapshot was
    /// admitted. `snapshot.complete` is intentionally not a gate: the typed
    /// proof validates its own bounded receiver scope.
    pub fn observe_admitted(&mut self, snapshot: &StructureSnapshot, now_ms: u64, max_age_ms: u64) {
        self.current = None;
        self.recently_seen_snapshot_ids
            .retain(|_, expires_ms| now_ms < *expires_ms);

        if max_age_ms == 0
            || snapshot.source_sequence == 0
            || snapshot.observed_ms == 0
            || snapshot.observed_ms > now_ms
        {
            return;
        }
        if self
            .last_source_sequence
            .is_some_and(|last| snapshot.source_sequence <= last)
            || self
                .last_snapshot_observed_ms
                .is_some_and(|last| snapshot.observed_ms < last)
        {
            return;
        }
        self.last_source_sequence = Some(snapshot.source_sequence);
        self.last_snapshot_observed_ms = Some(snapshot.observed_ms);

        if !self.note_snapshot_context(snapshot) {
            return;
        }

        let Some(identity_boundary) = snapshot.identity_boundary.as_ref() else {
            self.rebind_after_sequence = Some(snapshot.source_sequence);
            return;
        };
        if self.identity_tracking_exhausted
            || self.observe_identity_boundary(identity_boundary, snapshot.source_sequence)
        {
            return;
        }

        let Some(registration) = self.registration.as_deref() else {
            return;
        };
        let Some(evidence) = snapshot.owned_untitled_document_evidence.as_deref() else {
            return;
        };
        let proof = &evidence.provenance;
        if registration.validate_identity().is_err()
            || evidence.validate_registration(registration).is_err()
            || evidence.validate_at(now_ms).is_err()
            || snapshot.app.pid != registration.pid
            || snapshot.app.bundle_id != registration.bundle_id
            || snapshot.identity_boundary.as_ref() != Some(&proof.identity_boundary)
            || proof.snapshot_id != snapshot.snapshot_id
            || proof.source_sequence != snapshot.source_sequence
            || proof.clock_domain != snapshot.clock_domain
            || proof.observed_ms > snapshot.observed_ms
            || snapshot.observed_ms >= proof.valid_until_ms
            || snapshot.observed_ms > now_ms
            || now_ms.saturating_sub(snapshot.observed_ms) >= max_age_ms
            || now_ms.saturating_sub(proof.observed_ms) >= max_age_ms
            || !snapshot_matches_owner_window(snapshot, evidence)
            || self
                .recently_seen_snapshot_ids
                .contains_key(&snapshot.snapshot_id)
            || self.recently_seen_snapshot_ids.len() >= MAX_RECENT_SNAPSHOT_IDS
        {
            return;
        }

        let seen_until = snapshot
            .observed_ms
            .saturating_add(max_age_ms)
            .min(proof.observed_ms.saturating_add(max_age_ms));
        self.recently_seen_snapshot_ids
            .insert(snapshot.snapshot_id.clone(), seen_until);

        if self
            .rebind_after_sequence
            .is_some_and(|floor| snapshot.source_sequence <= floor)
        {
            return;
        }
        self.rebind_after_sequence = None;
        self.current = OwnedUntitledDocumentObservation::from_snapshot(snapshot);
    }

    /// Clear current evidence after source loss, rejected input or Stop. Replay
    /// and identity high-water state remains in place.
    pub fn clear_current(&mut self) {
        self.current = None;
    }

    /// Reset Source identity state after a trusted device/session change.
    pub fn reset_identity(&mut self) {
        self.clear_identity_state();
    }

    /// Drop evidence that is no longer current according to engine time.
    pub fn expire(&mut self, now_ms: u64, max_age_ms: u64) {
        if self
            .current
            .as_ref()
            .is_some_and(|current| !current.current_at(now_ms, max_age_ms))
        {
            self.current = None;
        }
    }

    pub fn get(
        &self,
        snapshot: Option<&StructureSnapshot>,
        now_ms: u64,
        max_age_ms: u64,
    ) -> Option<&OwnedUntitledDocumentObservation> {
        let current = self.current.as_ref()?;
        let snapshot = snapshot?;
        let registration = self.registration.as_deref()?;
        (registration.validate_identity().is_ok()
            && current.evidence.validate_registration(registration).is_ok()
            && snapshot.app.pid == registration.pid
            && snapshot.app.bundle_id == registration.bundle_id
            && current.current_at(now_ms, max_age_ms)
            && current.matches_snapshot(snapshot))
        .then_some(current)
    }

    fn note_snapshot_context(&mut self, snapshot: &StructureSnapshot) -> bool {
        if let (Some(session), Some(surface), Some(clock)) = (
            self.session_epoch,
            self.surface.as_ref(),
            self.clock_domain.as_ref(),
        ) {
            if session != snapshot.session_epoch
                || surface != &snapshot.surface
                || clock != &snapshot.clock_domain
            {
                self.clear_namespace_state();
                self.session_epoch = Some(snapshot.session_epoch);
                self.surface = Some(snapshot.surface.clone());
                self.clock_domain = Some(snapshot.clock_domain.clone());
                self.rebind_after_sequence = Some(snapshot.source_sequence);
                return false;
            }
        } else {
            self.session_epoch = Some(snapshot.session_epoch);
            self.surface = Some(snapshot.surface.clone());
            self.clock_domain = Some(snapshot.clock_domain.clone());
        }
        true
    }

    fn observe_identity_boundary(
        &mut self,
        incoming: &SourceIdentityBoundary,
        source_sequence: u64,
    ) -> bool {
        if self.retired_namespaces.contains(&incoming.namespace) {
            return true;
        }

        if let Some(active) = self.active_namespace.as_deref()
            && active != incoming.namespace
        {
            if self.generation_high_water.len() >= MAX_TRACKED_NAMESPACES
                && !self.generation_high_water.contains_key(&incoming.namespace)
                || self.retired_namespaces.len() >= MAX_TRACKED_NAMESPACES
            {
                self.identity_tracking_exhausted = true;
                return true;
            }
            self.retired_namespaces.insert(active.to_owned());
            self.active_namespace = Some(incoming.namespace.clone());
            self.generation_high_water
                .entry(incoming.namespace.clone())
                .and_modify(|high| *high = (*high).max(incoming.generation))
                .or_insert(incoming.generation);
            self.rebind_after_sequence = Some(source_sequence);
            return true;
        }

        if let Some(high_water) = self.generation_high_water.get_mut(&incoming.namespace) {
            if incoming.generation < *high_water {
                self.rebind_after_sequence = Some(source_sequence);
                return true;
            }
            *high_water = incoming.generation;
            self.active_namespace = Some(incoming.namespace.clone());
            return false;
        }

        if self.generation_high_water.len() >= MAX_TRACKED_NAMESPACES {
            self.identity_tracking_exhausted = true;
            return true;
        }
        self.active_namespace = Some(incoming.namespace.clone());
        self.generation_high_water
            .insert(incoming.namespace.clone(), incoming.generation);
        false
    }

    fn clear_namespace_state(&mut self) {
        self.active_namespace = None;
        self.generation_high_water.clear();
        self.retired_namespaces.clear();
        self.identity_tracking_exhausted = false;
    }

    fn clear_identity_state(&mut self) {
        self.current = None;
        self.session_epoch = None;
        self.surface = None;
        self.clock_domain = None;
        self.last_source_sequence = None;
        self.last_snapshot_observed_ms = None;
        self.clear_namespace_state();
        self.rebind_after_sequence = None;
    }
}

fn snapshot_matches_owner_window(
    snapshot: &StructureSnapshot,
    evidence: &OwnedUntitledDocumentReceiverEvidence,
) -> bool {
    if evidence.validate().is_err() {
        return false;
    }
    snapshot.window_context.as_ref().is_none_or(|context| {
        context.process == evidence.process
            && context.origin_window_id == evidence.window_id
            && context.origin_window_frame == evidence.window_frame
            && context.session_epoch == snapshot.session_epoch
            && context.verified_source_sequence == snapshot.source_sequence
            && context.verified_observed_ms == snapshot.observed_ms
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use interaction_contracts::desktop::ids::{ObjectRef, RequestId};
    use interaction_contracts::desktop::owned_document::{
        AxPropertyObservation, MarkedRangeRead, MarkedTextRange, OwnedDocumentAncestor,
        OwnedDocumentSourceProvenance, OwnedScopeObserverState,
    };
    use interaction_contracts::desktop::owned_untitled_document::{
        OwnedUntitledDocumentProfile, UntitledDocumentAttributeEvidence,
        UntitledDocumentAttributeRead, UntitledDocumentAttributeStatus,
    };
    use interaction_contracts::desktop::source::ObserverCoverage;
    use interaction_contracts::desktop::source::{ObservationFact, Rect, StructureSnapshot};

    const MAX_AGE_MS: u64 = 2_000;

    fn registration() -> OwnedUntitledDocumentRegistration {
        OwnedUntitledDocumentRegistration {
            kind: "untitled_textedit_v1".into(),
            version: 1,
            registration_id: "11111111-1111-4111-8111-111111111111".into(),
            task_id: "TEXTEDIT-01".into(),
            pid: 42,
            start_seconds: 1_700_000_000,
            start_micros: 123_456,
            executable_path: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit".into(),
            bundle_id: "com.apple.TextEdit".into(),
            output_directory: "/private/tmp/lingxi-owned-run-01".into(),
            document_name: "cu-mvp-textedit-01.txt".into(),
            directory_dev: 1,
            directory_ino: 2,
            target_file_absent: true,
            issued_unix_ms: 1_800_000_000_000,
        }
    }

    fn ref_id(value: &str) -> ObjectRef {
        ObjectRef::new(value).unwrap()
    }

    fn snapshot_with_evidence() -> (StructureSnapshot, OwnedUntitledDocumentRegistration) {
        let mut snapshot: StructureSnapshot = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
        )))
        .unwrap();
        let source_window_context = snapshot.window_context.as_ref().unwrap().clone();
        let source_window = snapshot
            .windows
            .iter()
            .find(|window| window.window_id == source_window_context.origin_window_id)
            .unwrap()
            .clone();
        snapshot.app.bundle_id = "com.apple.TextEdit".into();
        snapshot.app.name = "TextEdit".into();
        snapshot.global_focus.app = ObservationFact::Known {
            value: snapshot.app.clone(),
        };
        // Keep the Source read partial while relying on the independent typed
        // receiver proof for its exact process/window and scope-complete facts.
        // Native sanitization deliberately strips generic window/object data.
        snapshot.complete = false;
        snapshot.incomplete_reason = Some("unrelated AX subtree omitted".into());
        snapshot.window_context = None;
        snapshot.focus_context = None;
        snapshot.target_context = None;
        snapshot.table_scope_search = None;
        snapshot.table_viewports.clear();
        snapshot.windows.clear();
        snapshot.objects.clear();
        snapshot.menu_anchors.clear();
        snapshot.menu_context = None;
        snapshot.global_focus.window_id = ObservationFact::Unavailable;
        snapshot.observer_coverage = ObserverCoverage::for_projected_objects(&snapshot.objects);

        let identity_boundary = snapshot.identity_boundary.clone().unwrap();
        let process = source_window_context.process;
        let mut registration = registration();
        registration.pid = process.pid;
        registration.start_seconds = process.start_seconds;
        registration.start_micros = process.start_micros;

        let receiver = ref_id("textedit-receiver");
        let window_ref = ref_id("textedit-window");
        let observed_ms = snapshot.observed_ms.saturating_sub(25).max(1);
        let mut evidence = OwnedUntitledDocumentReceiverEvidence {
            registration_id: registration.registration_id.clone(),
            task_id: registration.task_id.clone(),
            profile: OwnedUntitledDocumentProfile::OwnedUntitledTextEditReceiverV1,
            provenance: OwnedDocumentSourceProvenance {
                identity_boundary,
                snapshot_id: snapshot.snapshot_id.clone(),
                source_sequence: snapshot.source_sequence,
                observed_ms,
                valid_until_ms: snapshot.observed_ms + 1_000,
                clock_domain: snapshot.clock_domain.clone(),
            },
            process,
            window_id: source_window.window_id,
            window_object_ref: window_ref.clone(),
            window_frame: source_window.frame,
            actual_object_ref: receiver.clone(),
            receiver_frame: Rect {
                x: source_window.frame.x + 20.0,
                y: source_window.frame.y + 30.0,
                width: (source_window.frame.width - 40.0).max(1.0),
                height: (source_window.frame.height - 60.0).max(1.0),
            },
            application_focused_object_ref: receiver.clone(),
            system_focused_object_ref: receiver.clone(),
            ancestry: vec![
                OwnedDocumentAncestor {
                    object_ref: ref_id("textedit-scroll-area"),
                    role: "AXScrollArea".into(),
                },
                OwnedDocumentAncestor {
                    object_ref: window_ref,
                    role: "AXWindow".into(),
                },
            ],
            owned_window_count: 1,
            eligible_receiver_count: 1,
            scope_complete: true,
            profile_eligible: true,
            marked_range_stable_unmarked: true,
            observer_state: OwnedScopeObserverState::Continuous,
            secure: false,
            ax_document: UntitledDocumentAttributeEvidence {
                before: UntitledDocumentAttributeRead {
                    status: UntitledDocumentAttributeStatus::NoValue { code: -25212 },
                    observed_ms: observed_ms + 5,
                    timely: true,
                },
                after: UntitledDocumentAttributeRead {
                    status: UntitledDocumentAttributeStatus::Unsupported { code: -25205 },
                    observed_ms: observed_ms + 10,
                    timely: true,
                },
            },
            role: AxPropertyObservation::Value {
                value: "AXTextArea".into(),
            },
            subrole: AxPropertyObservation::Value {
                value: String::new(),
            },
            enabled: AxPropertyObservation::Value { value: true },
            focused: AxPropertyObservation::Value { value: true },
            value_settable: AxPropertyObservation::Value { value: true },
            marked_range_before: MarkedRangeRead {
                receiver_object_ref: receiver.clone(),
                receiver_same_cf_as_actual_object_ref: true,
                observed_ms: observed_ms + 15,
                observation: AxPropertyObservation::Value {
                    value: MarkedTextRange {
                        location: 0,
                        length: 0,
                    },
                },
            },
            marked_range_after: MarkedRangeRead {
                receiver_object_ref: receiver,
                receiver_same_cf_as_actual_object_ref: true,
                observed_ms: observed_ms + 20,
                observation: AxPropertyObservation::Value {
                    value: MarkedTextRange {
                        location: 0,
                        length: 0,
                    },
                },
            },
        };
        // Keep the read inside its own exact Source validity interval.
        evidence.provenance.valid_until_ms = snapshot.observed_ms + 1_000;
        snapshot.owned_untitled_document_evidence = Some(Box::new(evidence));
        snapshot.validate().unwrap();
        (snapshot, registration)
    }

    fn fresh_read(
        previous: &StructureSnapshot,
        source_sequence: u64,
        observed_ms: u64,
    ) -> StructureSnapshot {
        let mut next = previous.clone();
        next.snapshot_id = RequestId::new(format!("untitled-read-{source_sequence}")).unwrap();
        next.source_sequence = source_sequence;
        next.observed_ms = observed_ms;
        if let Some(evidence) = next.owned_untitled_document_evidence.as_deref_mut() {
            let provenance = &mut evidence.provenance;
            provenance.snapshot_id = next.snapshot_id.clone();
            provenance.source_sequence = source_sequence;
            provenance.observed_ms = observed_ms.saturating_sub(25).max(1);
            provenance.valid_until_ms = observed_ms + 1_000;
            evidence.ax_document.before.observed_ms = provenance.observed_ms + 5;
            evidence.ax_document.after.observed_ms = provenance.observed_ms + 10;
            evidence.marked_range_before.observed_ms = provenance.observed_ms + 15;
            evidence.marked_range_after.observed_ms = provenance.observed_ms + 20;
        }
        next
    }

    #[test]
    fn admits_partial_snapshot_from_exact_registration_and_expires_it() {
        let (snapshot, registration) = snapshot_with_evidence();
        let now_ms = snapshot.observed_ms + 100;
        let mut tracker = OwnedUntitledDocumentTracker::new(Some(Box::new(registration)));
        tracker.observe_admitted(&snapshot, now_ms, MAX_AGE_MS);

        let current = tracker
            .get(Some(&snapshot), now_ms, MAX_AGE_MS)
            .expect("typed complete receiver scope is usable on a partial tree");
        assert_eq!(
            current.window_id(),
            snapshot
                .owned_untitled_document_evidence
                .as_deref()
                .unwrap()
                .window_id
        );
        assert_eq!(current.source_sequence(), snapshot.source_sequence);
        assert!(!snapshot.complete);

        tracker.expire(now_ms + MAX_AGE_MS, MAX_AGE_MS);
        assert!(
            tracker
                .get(Some(&snapshot), now_ms + MAX_AGE_MS, MAX_AGE_MS)
                .is_none()
        );
    }

    #[test]
    fn rejects_wrong_registration_or_window_and_clears_current() {
        let (snapshot, mut registration) = snapshot_with_evidence();
        registration.registration_id = "33333333-3333-4333-8333-333333333333".into();
        let mut tracker = OwnedUntitledDocumentTracker::new(Some(Box::new(registration)));
        let now_ms = snapshot.observed_ms + 100;
        tracker.observe_admitted(&snapshot, now_ms, MAX_AGE_MS);
        assert!(tracker.get(Some(&snapshot), now_ms, MAX_AGE_MS).is_none());

        let (mut window_mismatch, registration) = snapshot_with_evidence();
        let evidence = window_mismatch
            .owned_untitled_document_evidence
            .as_deref_mut()
            .unwrap();
        evidence.ancestry.last_mut().unwrap().object_ref = ref_id("different-ax-window");
        let now_ms = window_mismatch.observed_ms + 100;
        let mut tracker = OwnedUntitledDocumentTracker::new(Some(Box::new(registration)));
        tracker.observe_admitted(&window_mismatch, now_ms, MAX_AGE_MS);
        assert!(
            tracker
                .get(Some(&window_mismatch), now_ms, MAX_AGE_MS)
                .is_none()
        );
    }

    #[test]
    fn rejects_replayed_sequence_and_does_not_restore_cleared_evidence() {
        let (snapshot, registration) = snapshot_with_evidence();
        let now_ms = snapshot.observed_ms + 100;
        let mut tracker = OwnedUntitledDocumentTracker::new(Some(Box::new(registration)));
        tracker.observe_admitted(&snapshot, now_ms, MAX_AGE_MS);
        assert!(tracker.get(Some(&snapshot), now_ms, MAX_AGE_MS).is_some());

        tracker.observe_admitted(&snapshot, now_ms + 1, MAX_AGE_MS);
        assert!(
            tracker
                .get(Some(&snapshot), now_ms + 1, MAX_AGE_MS)
                .is_none()
        );

        let stale_sequence = fresh_read(&snapshot, snapshot.source_sequence, now_ms + 2);
        tracker.observe_admitted(&stale_sequence, now_ms + 2, MAX_AGE_MS);
        assert!(
            tracker
                .get(Some(&stale_sequence), now_ms + 2, MAX_AGE_MS)
                .is_none()
        );

        let next = fresh_read(&snapshot, snapshot.source_sequence + 1, now_ms + 10);
        tracker.observe_admitted(&next, now_ms + 10, MAX_AGE_MS);
        assert!(tracker.get(Some(&next), now_ms + 10, MAX_AGE_MS).is_some());
        tracker.clear_current();
        assert!(tracker.get(Some(&next), now_ms + 10, MAX_AGE_MS).is_none());
    }
}
