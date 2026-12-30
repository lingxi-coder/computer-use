//! A foreground AX read and the matching native device envelope.
use interaction_contracts::desktop::{
    binding::BindingProof,
    device::{
        ActionIntent, CoordinateSpace, Observation, ObservationPurpose, PermitRef,
        ScheduledPrimitive, SourceFreshness, SurfaceRef,
    },
    domain::ExecutionDomain,
    ids::RequestId,
    primitive::Primitive,
    source::{
        AppIdentity, GlobalFocusObservation, LayerKind, ObservationFact, ObserverCoverage, Rect,
        SourceState, StructureSnapshot, UiObject, WindowInfo,
    },
};
use std::collections::BTreeMap;

pub fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

pub fn snapshot(
    id: &str,
    bundle: &str,
    name: &str,
    root_frame: Rect,
    objects: Vec<UiObject>,
) -> StructureSnapshot {
    let app = AppIdentity {
        bundle_id: bundle.into(),
        name: name.into(),
        pid: 42,
    };
    StructureSnapshot {
        snapshot_id: RequestId::new(id).unwrap(),
        session_epoch: 1,
        surface: SurfaceRef {
            id: "main".into(),
            epoch: 1,
        },
        clock_domain: "native/1/monotonic".into(),
        identity_boundary: None,
        frame_ref: None,
        modal_context: None,
        modal_completion_context: None,
        modal_parent_activation_context: None,
        row_revisit: None,
        owned_document_evidence: None,
        owned_untitled_document_evidence: None,
        source_sequence: 2,
        observed_ms: 100,
        app: app.clone(),
        windows: vec![WindowInfo {
            window_id: "window-1".into(),
            title: Some("Fixture".into()),
            frame: root_frame,
            z_index: 0,
            kind: LayerKind::Window,
            modal: false,
            owner_bundle_id: bundle.into(),
        }],
        global_focus: GlobalFocusObservation {
            app: ObservationFact::Known { value: app },
            window_id: ObservationFact::Known {
                value: "window-1".into(),
            },
        },
        target_context: None,
        complete: true,
        incomplete_reason: None,
        observer_coverage: ObserverCoverage {
            state: SourceState::Available,
            covered_objects: objects.len().try_into().unwrap(),
            read_scoped_objects: 0,
            failed_registrations: 0,
            failures: vec![],
        },
        objects,
        table_scope_search: None,
        table_viewports: vec![],
        menu_anchors: vec![],
        menu_context: None,
        focus_context: None,
        window_context: None,
    }
}

pub fn observation(
    proof: BindingProof,
    purpose: ObservationPurpose,
    dependencies: BTreeMap<String, u64>,
) -> Observation {
    Observation {
        observation_id: "observation-1".into(),
        session_epoch: 1,
        surface: SurfaceRef {
            id: "main".into(),
            epoch: 1,
        },
        target_ref: "binding-1".into(),
        clock_domain: "native/1/monotonic".into(),
        source_sequence: 2,
        observed_ms: 100,
        valid_until_ms: 200,
        freshness: SourceFreshness::Verified,
        execution_domain: ExecutionDomain::ForegroundNative,
        purpose,
        owned_document_proof: None,
        binding_proof: Some(proof),
        dependencies,
    }
}

pub fn intent(
    proof: BindingProof,
    dependencies: BTreeMap<String, u64>,
    intent_id: &str,
    task_id: &str,
    latest_start_ms: u64,
    primitive: Primitive,
) -> ActionIntent {
    ActionIntent {
        intent_id: intent_id.into(),
        attempt_id: Some("attempt-1".into()),
        task_id: task_id.into(),
        task_revision: 1,
        root_epoch: 1,
        session_epoch: 1,
        execution_domain: ExecutionDomain::ForegroundNative,
        permit: PermitRef {
            id: "permit-1".into(),
            generation: 1,
        },
        surface: SurfaceRef {
            id: "main".into(),
            epoch: 1,
        },
        target_ref: "binding-1".into(),
        binding_fingerprint: Some(proof.fingerprint.digest()),
        owned_document_proof: None,
        binding_proof: Some(proof),
        coordinate_space: CoordinateSpace::DisplayPoints,
        dependencies,
        evidence_id: "observation-1".into(),
        latest_start_ms,
        duration_ms: 25,
        steps: vec![ScheduledPrimitive {
            offset_ms: 0,
            primitive,
        }],
    }
}
