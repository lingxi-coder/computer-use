//! Private, read-only native authority probes. An eligible reply is never an
//! input token. Physical submission needs an ordered native commit operation.
use std::collections::BTreeMap;

use execution_core::backend::SubmitContext;
use interaction_contracts::desktop::binding::{
    BindingContinuityProof, BindingProof, BindingProofScope, DeviceContextWitness,
    FocusedControlScope, FocusedKeyProfile, LayoutIndependentSpecialKey,
    MAX_DEVICE_CONTEXT_WITNESS_BYTES, MAX_ROW_POPUP_EDIT_WITNESS_BYTES,
    MAX_ROW_SELECTION_WITNESS_BYTES, MAX_TABLE_VIEWPORT_SCROLL_WITNESS_BYTES, MenuBindingScope,
    RowPopupBindingScope,
};
use interaction_contracts::desktop::device::{
    CoordinateSpace, ObservationPurpose, PermitRef, SourceFreshness, SurfaceRef,
};
use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::modal::{MAX_MODAL_WITNESS_BYTES, ModalBindingScope};
use interaction_contracts::desktop::modal_activation_binding::{
    MAX_MODAL_PARENT_ACTIVATION_WITNESS_BYTES, ModalParentActivationBindingScope,
};
use interaction_contracts::desktop::primitive::{AxActionKind, Modifiers, MouseButton, Primitive};
use interaction_contracts::desktop::source::ObjectIdentityContinuity;
use serde::{Deserialize, Serialize, Serializer};

const MAX_NATIVE_PROBE_REQUEST_BYTES: usize = 8192;
const MAX_ROW_REVISIT_NAVIGATION_WITNESS_BYTES: usize = 4096;

fn observation_purpose_name(purpose: ObservationPurpose) -> Option<String> {
    serde_json::to_value(purpose)
        .ok()?
        .as_str()
        .map(str::to_owned)
}

fn modal_purpose(purpose: Option<ObservationPurpose>) -> bool {
    matches!(
        purpose,
        Some(
            ObservationPurpose::ModalButton
                | ObservationPurpose::ModalCategoryOpen
                | ObservationPurpose::ModalCategoryChoice
        )
    )
}

fn modal_action_point(
    proof: &BindingProof,
    purpose: ObservationPurpose,
) -> Option<(&'static str, (f64, f64))> {
    match purpose {
        ObservationPurpose::ModalButton => proof.modal_button_point().map(|p| ("ax_press", p)),
        ObservationPurpose::ModalCategoryOpen => proof
            .modal_category_open_point()
            .map(|p| ("ax_show_menu", p)),
        ObservationPurpose::ModalCategoryChoice => proof
            .modal_category_choice_point()
            .map(|p| ("ax_menu_press", p)),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct NativeMouse {
    pub button: MouseButton,
    pub modifiers: Modifiers,
}

#[derive(Debug, Clone, Serialize)]
pub struct NativeScroll {
    pub dx: i32,
    pub dy: i32,
}

#[derive(Debug, Clone, Serialize)]
pub struct NativeKey {
    pub name: String,
    pub modifiers: Modifiers,
}

/// The native helper gets only the immutable proof fields it needs. The
/// current, ref-free Source context witness travels once at request level.
#[derive(Serialize)]
struct NativeSourceProofWire<'a> {
    binding: &'a interaction_contracts::desktop::ids::BindingRef,
    instance: &'a interaction_contracts::desktop::ids::ObjectRef,
    snapshot_id: &'a interaction_contracts::desktop::ids::RequestId,
    environment_revision: u64,
    layer_revision: u64,
    fingerprint: &'a interaction_contracts::desktop::binding::InstanceFingerprint,
    display_frame: interaction_contracts::desktop::source::Rect,
    continuity: &'a BindingContinuityProof,
    menu_scope: &'a Option<MenuBindingScope>,
    focus_scope: &'a Option<FocusedControlScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    row_popup_scope: Option<&'a RowPopupBindingScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    modal_scope: Option<&'a ModalBindingScope>,
}

impl<'a> NativeSourceProofWire<'a> {
    fn new(proof: &'a BindingProof) -> Self {
        Self {
            binding: &proof.binding,
            instance: &proof.instance,
            snapshot_id: &proof.snapshot_id,
            environment_revision: proof.environment_revision,
            layer_revision: proof.layer_revision,
            fingerprint: &proof.fingerprint,
            display_frame: proof.display_frame,
            continuity: &proof.continuity,
            menu_scope: &proof.menu_scope,
            focus_scope: &proof.focus_scope,
            row_popup_scope: proof.row_popup_scope.as_ref(),
            modal_scope: proof.modal_scope.as_ref(),
        }
    }
}

fn is_modal_parent_activation_proof(proof: &BindingProof) -> bool {
    matches!(
        &proof.continuity.scope,
        BindingProofScope::ModalParentActivationV1 { .. }
    ) || matches!(
        &proof.device_context,
        DeviceContextWitness::ModalParentActivationV1 { .. }
    )
}

fn is_row_revisit_navigation_proof(proof: &BindingProof) -> bool {
    matches!(
        &proof.continuity.scope,
        BindingProofScope::RowRevisitNavigationV1 { .. }
    ) || matches!(
        &proof.device_context,
        DeviceContextWitness::RowRevisitNavigationV1 { .. }
    )
}

#[derive(Debug, Clone)]
pub struct NativeProbeRequest {
    pub request_id: String,
    pub intent_id: String,
    pub attempt_id: Option<String>,
    pub task_id: String,
    pub task_revision: u64,
    pub root_epoch: u64,
    pub permit: PermitRef,
    pub stop_seq: u64,
    pub guard_revision: u64,
    pub clock_domain: String,
    pub surface: SurfaceRef,
    pub evidence_id: String,
    pub intent_evidence_id: String,
    pub source_sequence: u64,
    pub observed_ms: u64,
    pub valid_until_ms: u64,
    pub command_end_ms: u64,
    pub started_ms: u64,
    pub duration_ms: u64,
    pub latest_start_ms: u64,
    pub original_proof: BindingProof,
    pub current_proof: BindingProof,
    pub context_witness: DeviceContextWitness,
    pub coordinate_space: Option<CoordinateSpace>,
    pub execution_domain: Option<ExecutionDomain>,
    pub purpose: Option<ObservationPurpose>,
    pub binding_digest: String,
    pub dependencies: BTreeMap<String, u64>,
    pub action: &'static str,
    pub x: f64,
    pub y: f64,
    pub value: Option<String>,
    pub mouse: Option<NativeMouse>,
    pub scroll: Option<NativeScroll>,
    pub key: Option<NativeKey>,
}

/// Serialized request form. Same-read scoped lanes carry their exact proof
/// once (`row_selection_proof`, `row_popup_proof`, `modal_proof`,
/// `modal_parent_activation_proof`, or `row_revisit_proof`) so a bounded local
/// census does not get duplicated in the 8 KiB native request. Generic requests
/// keep their original/current proof fields unchanged.
#[derive(Serialize)]
struct NativeProbeRequestWire<'a> {
    request_id: &'a str,
    intent_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt_id: Option<&'a str>,
    task_id: &'a str,
    task_revision: u64,
    root_epoch: u64,
    permit: &'a PermitRef,
    stop_seq: u64,
    guard_revision: u64,
    clock_domain: &'a str,
    surface: &'a SurfaceRef,
    evidence_id: &'a str,
    intent_evidence_id: &'a str,
    source_sequence: u64,
    observed_ms: u64,
    valid_until_ms: u64,
    command_end_ms: u64,
    started_ms: u64,
    duration_ms: u64,
    latest_start_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    original_proof: Option<NativeSourceProofWire<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    current_proof: Option<NativeSourceProofWire<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    row_selection_proof: Option<NativeSourceProofWire<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    row_popup_proof: Option<NativeSourceProofWire<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    modal_proof: Option<NativeSourceProofWire<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    modal_parent_activation_proof: Option<NativeSourceProofWire<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    row_revisit_proof: Option<NativeSourceProofWire<'a>>,
    context_witness: &'a DeviceContextWitness,
    #[serde(skip_serializing_if = "Option::is_none")]
    coordinate_space: Option<CoordinateSpace>,
    #[serde(skip_serializing_if = "Option::is_none")]
    execution_domain: Option<ExecutionDomain>,
    #[serde(skip_serializing_if = "Option::is_none")]
    purpose: Option<ObservationPurpose>,
    binding_digest: &'a str,
    dependencies: &'a BTreeMap<String, u64>,
    action: &'a str,
    x: f64,
    y: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mouse: Option<&'a NativeMouse>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scroll: Option<&'a NativeScroll>,
    #[serde(skip_serializing_if = "Option::is_none")]
    key: Option<&'a NativeKey>,
}

impl Serialize for NativeProbeRequest {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let purpose = self.purpose.and_then(observation_purpose_name);
        let is_row_popup = matches!(
            purpose.as_deref(),
            Some("row_popup_edit_open" | "row_popup_edit_choice")
        );
        let is_row_selection = purpose.as_deref() == Some("row_selection");
        let is_modal = modal_purpose(self.purpose);
        let is_modal_parent_activation = is_modal_parent_activation_proof(&self.original_proof)
            || is_modal_parent_activation_proof(&self.current_proof)
            || matches!(
                self.context_witness,
                DeviceContextWitness::ModalParentActivationV1 { .. }
            );
        let is_row_revisit_navigation = is_row_revisit_navigation_proof(&self.original_proof)
            || is_row_revisit_navigation_proof(&self.current_proof)
            || matches!(
                self.context_witness,
                DeviceContextWitness::RowRevisitNavigationV1 { .. }
            );
        if is_modal_parent_activation && !self.modal_parent_activation_shape_valid() {
            return Err(serde::ser::Error::custom(
                "MODAL parent activation compact wire requires one exact same-read activation proof",
            ));
        }
        if (self.purpose == Some(ObservationPurpose::RowRevisitNavigation))
            != is_row_revisit_navigation
            || (is_row_revisit_navigation && !self.row_revisit_navigation_shape_valid())
        {
            return Err(serde::ser::Error::custom(
                "LIST-01 compact wire requires one exact same-read navigation proof",
            ));
        }
        if !is_modal
            && !is_modal_parent_activation
            && !is_row_revisit_navigation
            && (self.original_proof.modal_scope.is_some()
                || self.current_proof.modal_scope.is_some()
                || matches!(
                    self.context_witness,
                    DeviceContextWitness::ModalSheetV1 { .. }
                ))
        {
            return Err(serde::ser::Error::custom(
                "MODAL proof cannot use another native lane",
            ));
        }
        let (original_proof, current_proof, row_selection_proof, row_popup_proof) =
            if is_modal_parent_activation || is_row_revisit_navigation {
                (None, None, None, None)
            } else if is_modal {
                if !self.modal_shape_valid() {
                    return Err(serde::ser::Error::custom(
                        "MODAL compact wire requires one exact same-read stage proof",
                    ));
                }
                (None, None, None, None)
            } else if is_row_popup {
                let proof = &self.original_proof;
                if self.original_proof != self.current_proof
                    || self.context_witness != self.current_proof.device_context
                    || !matches!(
                        self.context_witness,
                        DeviceContextWitness::RowPopupEditV1 { .. }
                    )
                    || !matches!(
                        (purpose.as_deref(), proof.row_popup_scope.as_ref()),
                        (
                            Some("row_popup_edit_open"),
                            Some(RowPopupBindingScope::Opener { .. })
                        ) | (
                            Some("row_popup_edit_choice"),
                            Some(RowPopupBindingScope::Item { .. })
                        )
                    )
                {
                    return Err(serde::ser::Error::custom(
                        "LIST-04 compact wire requires one exact same-read row-popup proof",
                    ));
                }
                (None, None, None, Some(NativeSourceProofWire::new(proof)))
            } else if is_row_selection {
                let proof = &self.original_proof;
                let point = proof.row_selection_point();
                if self.original_proof != self.current_proof
                    || self.context_witness != self.current_proof.device_context
                    || self.action != "ax_set_selected_true"
                    || self.evidence_id != self.intent_evidence_id
                    || self.source_sequence == 0
                    || proof.continuity.source_sequence != self.source_sequence
                    || self.binding_digest != proof.fingerprint.digest()
                    || self.coordinate_space.is_some()
                    || self.execution_domain.is_some()
                    || self.value.is_some()
                    || self.mouse.is_some()
                    || self.scroll.is_some()
                    || self.key.is_some()
                    || proof.row_popup_scope.is_some()
                    || !proof.supports_row_selection()
                    || point.is_none_or(|(x, y)| self.x != x || self.y != y)
                    || !matches!(
                        self.context_witness,
                        DeviceContextWitness::TableViewportV1 { .. }
                    )
                {
                    return Err(serde::ser::Error::custom(
                        "LIST-01 compact wire requires one exact same-read TableViewportV1 selection proof",
                    ));
                }
                (None, None, Some(NativeSourceProofWire::new(proof)), None)
            } else {
                if self.original_proof.modal_scope.is_some()
                    || self.current_proof.modal_scope.is_some()
                    || matches!(
                        self.context_witness,
                        DeviceContextWitness::ModalSheetV1 { .. }
                    )
                    || self.original_proof.row_popup_scope.is_some()
                    || self.current_proof.row_popup_scope.is_some()
                    || matches!(
                        self.context_witness,
                        DeviceContextWitness::RowPopupEditV1 { .. }
                            | DeviceContextWitness::TableViewportV1 { .. }
                    )
                    || self.original_proof.supports_row_selection()
                    || self.current_proof.supports_row_selection()
                {
                    return Err(serde::ser::Error::custom(
                        "scoped row proof cannot be serialized on a generic native request",
                    ));
                }
                (
                    Some(NativeSourceProofWire::new(&self.original_proof)),
                    Some(NativeSourceProofWire::new(&self.current_proof)),
                    None,
                    None,
                )
            };

        NativeProbeRequestWire {
            request_id: &self.request_id,
            intent_id: &self.intent_id,
            attempt_id: self.attempt_id.as_deref(),
            task_id: &self.task_id,
            task_revision: self.task_revision,
            root_epoch: self.root_epoch,
            permit: &self.permit,
            stop_seq: self.stop_seq,
            guard_revision: self.guard_revision,
            clock_domain: &self.clock_domain,
            surface: &self.surface,
            evidence_id: &self.evidence_id,
            intent_evidence_id: &self.intent_evidence_id,
            source_sequence: self.source_sequence,
            observed_ms: self.observed_ms,
            valid_until_ms: self.valid_until_ms,
            command_end_ms: self.command_end_ms,
            started_ms: self.started_ms,
            duration_ms: self.duration_ms,
            latest_start_ms: self.latest_start_ms,
            original_proof,
            current_proof,
            row_selection_proof,
            row_popup_proof,
            modal_proof: is_modal.then(|| NativeSourceProofWire::new(&self.original_proof)),
            modal_parent_activation_proof: is_modal_parent_activation
                .then(|| NativeSourceProofWire::new(&self.original_proof)),
            row_revisit_proof: is_row_revisit_navigation
                .then(|| NativeSourceProofWire::new(&self.original_proof)),
            context_witness: &self.context_witness,
            coordinate_space: self.coordinate_space,
            execution_domain: self.execution_domain,
            purpose: self.purpose,
            binding_digest: &self.binding_digest,
            dependencies: &self.dependencies,
            action: self.action,
            x: self.x,
            y: self.y,
            value: self.value.as_deref(),
            mouse: self.mouse.as_ref(),
            scroll: self.scroll.as_ref(),
            key: self.key.as_ref(),
        }
        .serialize(serializer)
    }
}

impl NativeProbeRequest {
    pub(crate) fn row_revisit_navigation_shape_valid(&self) -> bool {
        if self.purpose != Some(ObservationPurpose::RowRevisitNavigation)
            || self.action != "ax_press"
            || self.attempt_id.as_deref().is_none_or(str::is_empty)
            || self.request_id.is_empty()
            || self.intent_id.is_empty()
            || self.task_id.is_empty()
            || self.task_revision == 0
            || self.root_epoch == 0
            || self.permit.id.is_empty()
            || self.permit.generation == 0
            || self.surface.id.is_empty()
            || self.surface.epoch == 0
            || self.clock_domain.is_empty()
            || self.evidence_id.is_empty()
            || self.evidence_id != self.intent_evidence_id
            || self.source_sequence == 0
            || self.observed_ms == 0
            || self.valid_until_ms <= self.observed_ms
            || self.valid_until_ms > self.observed_ms.saturating_add(2_000)
            || self.command_end_ms > self.valid_until_ms
            || self.started_ms > self.latest_start_ms
            || self.duration_ms == 0
            || self.duration_ms > 1500
            || self.started_ms.checked_add(self.duration_ms) != Some(self.command_end_ms)
            || self.x != 0.0
            || self.y != 0.0
            || self.mouse.is_some()
            || self.scroll.is_some()
            || self.key.is_some()
            || self.value.is_some()
            || self.coordinate_space.is_some()
            || self.execution_domain.is_some()
            || self.original_proof != self.current_proof
            || self.context_witness != self.current_proof.device_context
            || !matches!(
                self.original_proof.continuity.kind,
                ObjectIdentityContinuity::ReadScoped
            )
            || self.original_proof.continuity.source_sequence != self.source_sequence
            || self.current_proof.continuity.source_sequence != self.source_sequence
            || self.binding_digest != self.original_proof.fingerprint.digest()
            || !self.original_proof.supports_row_revisit_navigation()
            || self.original_proof.menu_scope.is_some()
            || self.original_proof.focus_scope.is_some()
            || self.original_proof.row_popup_scope.is_some()
            || self.original_proof.modal_scope.is_some()
            || self.original_proof.row_revisit_navigation_target_semantic()
                != Some(self.original_proof.binding.as_str())
        {
            return false;
        }
        let (
            BindingProofScope::RowRevisitNavigationV1 { scope },
            DeviceContextWitness::RowRevisitNavigationV1 {
                transition,
                app,
                window,
                source,
                children,
                target_child_index,
                ..
            },
        ) = (&self.original_proof.continuity.scope, &self.context_witness)
        else {
            return false;
        };
        let expected_dependencies = std::collections::BTreeSet::from([
            "authorization",
            "binding",
            "focus",
            "geometry",
            "layer",
        ]);
        let Some(point) = self.original_proof.row_revisit_navigation_point() else {
            return false;
        };
        let Some(target_child) = children.get(usize::from(*target_child_index)) else {
            return false;
        };
        self.original_proof.validate().is_ok()
            && scope.validate().is_ok()
            && *transition == scope.transition
            && scope.destination_semantic().ok()
                == self.original_proof.row_revisit_navigation_target_semantic()
            && self
                .dependencies
                .keys()
                .map(String::as_str)
                .collect::<std::collections::BTreeSet<_>>()
                == expected_dependencies
            && self.dependencies.values().all(|revision| *revision != 0)
            && self.surface.epoch == source.session_epoch
            && source.session_epoch != 0
            && source.verified_source_sequence == self.source_sequence
            && source.verified_observed_ms == self.observed_ms
            && source.process.pid == app.pid
            && window.window_id == self.original_proof.fingerprint.window_id
            && window.owner_bundle_id == app.bundle_id
            && target_child.object.frame == self.original_proof.display_frame
            && point == target_child.object.frame.center()
    }

    pub(crate) fn modal_parent_activation_shape_valid(&self) -> bool {
        if self.purpose != Some(ObservationPurpose::WindowActivation)
            || self.action != "activate_window"
            || self.attempt_id.as_deref().is_none_or(str::is_empty)
            || self.task_id.is_empty()
            || self.task_revision == 0
            || self.root_epoch == 0
            || self.permit.id.is_empty()
            || self.permit.generation == 0
            || self.surface.id.is_empty()
            || self.surface.epoch == 0
            || self.evidence_id != self.intent_evidence_id
            || self.source_sequence == 0
            || self.observed_ms == 0
            || self.valid_until_ms <= self.observed_ms
            || self.command_end_ms > self.valid_until_ms
            || self.started_ms > self.latest_start_ms
            || self.duration_ms == 0
            || self.duration_ms > 1500
            || self.started_ms.checked_add(self.duration_ms) != Some(self.command_end_ms)
            || self.mouse.is_some()
            || self.scroll.is_some()
            || self.key.is_some()
            || self.value.is_some()
            || self.coordinate_space.is_some()
            || self.execution_domain.is_some()
            || self.original_proof != self.current_proof
            || self.context_witness != self.current_proof.device_context
            || !matches!(
                self.original_proof.continuity.kind,
                ObjectIdentityContinuity::ReadScoped
            )
            || self.original_proof.continuity.source_sequence != self.source_sequence
            || self.current_proof.continuity.source_sequence != self.source_sequence
            || self.binding_digest != self.original_proof.fingerprint.digest()
            || !self.original_proof.supports_window_activation()
            || self.original_proof.menu_scope.is_some()
            || self.original_proof.focus_scope.is_some()
            || self.original_proof.row_popup_scope.is_some()
            || self.original_proof.modal_scope.is_some()
        {
            return false;
        }
        let (
            BindingProofScope::ModalParentActivationV1 {
                allowed_scope,
                parent_window_id,
            },
            DeviceContextWitness::ModalParentActivationV1 { context },
        ) = (&self.original_proof.continuity.scope, &self.context_witness)
        else {
            return false;
        };
        let static_scope = ModalParentActivationBindingScope {
            allowed_scope: allowed_scope.clone(),
            parent_window_id: parent_window_id.clone(),
        };
        let expected_dependencies = std::collections::BTreeSet::from(["authorization", "window"]);
        let (center_x, center_y) = context.parent.frame.center();
        self.original_proof.validate().is_ok()
            && context.validate(&static_scope).is_ok()
            && self.surface.epoch == context.session_epoch
            && context.verified_source_sequence == self.source_sequence
            && context.verified_observed_ms == self.observed_ms
            && context.parent.window_id == self.original_proof.fingerprint.window_id
            && context.app.bundle_id == self.original_proof.fingerprint.app
            && context.app.pid == self.original_proof.fingerprint.app_pid
            && self
                .dependencies
                .keys()
                .map(String::as_str)
                .collect::<std::collections::BTreeSet<_>>()
                == expected_dependencies
            && self.dependencies.values().all(|revision| *revision != 0)
            && self.x == center_x
            && self.y == center_y
    }

    pub(crate) fn modal_shape_valid(&self) -> bool {
        let Some(purpose) = self.purpose.filter(|purpose| modal_purpose(Some(*purpose))) else {
            return false;
        };
        let Some((action, point)) = modal_action_point(&self.original_proof, purpose) else {
            return false;
        };
        let DeviceContextWitness::ModalSheetV1 { context } = &self.context_witness else {
            return false;
        };
        let expected_dependencies = if purpose == ObservationPurpose::ModalCategoryChoice {
            std::collections::BTreeSet::from([
                "authorization",
                "binding",
                "focus",
                "geometry",
                "layer",
                "menu",
            ])
        } else {
            std::collections::BTreeSet::from([
                "authorization",
                "binding",
                "focus",
                "geometry",
                "layer",
            ])
        };
        let deadline = match self.original_proof.modal_scope.as_ref() {
            Some(ModalBindingScope::Button) => None,
            Some(ModalBindingScope::CategoryOpener {
                attempt_deadline_ms,
                ..
            }) => Some(*attempt_deadline_ms),
            Some(ModalBindingScope::CategoryChoice { opened_by, .. }) => {
                if self.attempt_id.as_deref() != Some(opened_by.attempt_id.as_str()) {
                    return false;
                }
                Some(opened_by.attempt_deadline_ms)
            }
            None => return false,
        };
        self.original_proof == self.current_proof
            && self.context_witness == self.current_proof.device_context
            && self.evidence_id == self.intent_evidence_id
            && self.source_sequence != 0
            && self.original_proof.continuity.source_sequence == self.source_sequence
            && context.verified_source_sequence == self.source_sequence
            && context.verified_observed_ms == self.observed_ms
            && self.binding_digest == self.original_proof.fingerprint.digest()
            && self.action == action
            && (self.x, self.y) == point
            && self.attempt_id.as_deref().is_some_and(|id| !id.is_empty())
            && !self.task_id.is_empty()
            && self.task_revision != 0
            && self.root_epoch != 0
            && !self.permit.id.is_empty()
            && self.permit.generation != 0
            && self.coordinate_space.is_none()
            && self.execution_domain.is_none()
            && self.mouse.is_none()
            && self.scroll.is_none()
            && self.key.is_none()
            && self.value.is_none()
            && self.duration_ms != 0
            && self.duration_ms <= 1500
            && self.started_ms.checked_add(self.duration_ms) == Some(self.command_end_ms)
            && self.started_ms <= self.latest_start_ms
            && self.valid_until_ms > self.observed_ms
            && self.command_end_ms <= self.valid_until_ms
            && deadline.is_none_or(|deadline| {
                self.command_end_ms <= deadline && self.valid_until_ms <= deadline
            })
            && self
                .dependencies
                .keys()
                .map(String::as_str)
                .collect::<std::collections::BTreeSet<_>>()
                == expected_dependencies
            && self.dependencies.values().all(|revision| *revision != 0)
    }

    pub fn build(
        request_id: String,
        context: &SubmitContext<'_>,
        primitive: &Primitive,
        guard_revision: u64,
        now_ms: u64,
        epoch: u64,
    ) -> Result<Self, String> {
        let intent = context.intent;
        let authority = &context.authority;
        let evidence = &authority.evidence;
        let started_ms = authority
            .command_end_ms
            .checked_sub(intent.duration_ms)
            .ok_or("native command duration underflow")?;
        intent.validate()?;
        evidence.validate()?;
        let original = intent
            .binding_proof
            .as_ref()
            .ok_or("missing original native proof")?;
        let current = evidence
            .binding_proof
            .as_ref()
            .ok_or("missing current native proof")?;
        let background_ax = evidence.purpose == ObservationPurpose::BackgroundAxAction;
        let purpose_name = observation_purpose_name(evidence.purpose);
        let row_popup_edit_open = purpose_name.as_deref() == Some("row_popup_edit_open");
        let row_popup_edit_choice = purpose_name.as_deref() == Some("row_popup_edit_choice");
        let row_popup_edit = row_popup_edit_open || row_popup_edit_choice;
        let modal = modal_purpose(Some(evidence.purpose));
        let modal_parent_activation = is_modal_parent_activation_proof(original)
            || is_modal_parent_activation_proof(current)
            || matches!(
                &current.device_context,
                DeviceContextWitness::ModalParentActivationV1 { .. }
            );
        let row_revisit_navigation = is_row_revisit_navigation_proof(original)
            || is_row_revisit_navigation_proof(current)
            || matches!(
                &current.device_context,
                DeviceContextWitness::RowRevisitNavigationV1 { .. }
            );
        if background_ax {
            validate_background_ax_continuity(original, current, evidence.source_sequence)?;
            if intent.execution_domain != ExecutionDomain::BackgroundAx
                || evidence.execution_domain != ExecutionDomain::BackgroundAx
                || intent.coordinate_space != CoordinateSpace::TargetObject
                || !matches!(
                    primitive,
                    Primitive::AxAction {
                        action: AxActionKind::Press
                    }
                )
            {
                return Err(
                    "background AX native submission needs its exact domain, purpose, coordinate space, and Press primitive".into(),
                );
            }
        } else if evidence.purpose == ObservationPurpose::RowSelection {
            validate_row_selection_continuity(original, current, evidence.source_sequence)?;
            validate_row_selection_purpose(context, primitive)?;
        } else if evidence.purpose == ObservationPurpose::RowRevisitNavigation {
            validate_row_revisit_navigation_continuity(
                original,
                current,
                evidence.source_sequence,
            )?;
            validate_row_revisit_navigation_purpose(context, primitive)?;
        } else if evidence.purpose == ObservationPurpose::RowViewportScroll {
            validate_row_viewport_scroll_continuity(original, current, evidence.source_sequence)?;
            validate_row_viewport_scroll_purpose(context, primitive)?;
        } else if evidence.purpose == ObservationPurpose::RowViewportScrollPrepare {
            validate_row_viewport_scroll_continuity(original, current, evidence.source_sequence)?;
            validate_row_viewport_scroll_prepare_purpose(context, primitive)?;
        } else if row_popup_edit {
            validate_row_popup_edit_continuity(
                original,
                current,
                evidence.source_sequence,
                row_popup_edit_open,
            )?;
            validate_row_popup_edit_purpose(context, primitive, row_popup_edit_open)?;
        } else if modal {
            intent.validate_against_observation(evidence)?;
            if original != current
                || modal_action_point(original, evidence.purpose).is_none()
                || !matches!(primitive,
                    Primitive::AxAction { action: AxActionKind::ShowMenu }
                        if evidence.purpose == ObservationPurpose::ModalCategoryOpen)
                    && !matches!(primitive,
                        Primitive::AxAction { action: AxActionKind::Press }
                            if evidence.purpose != ObservationPurpose::ModalCategoryOpen)
            {
                return Err("MODAL input requires its exact same-read stage and primitive".into());
            }
        } else if evidence.purpose == ObservationPurpose::WindowActivation {
            validate_window_activation_continuity(original, current, evidence.source_sequence)?;
            if modal_parent_activation {
                intent.validate_against_observation(evidence)?;
                if intent.attempt_id.as_deref().is_none_or(str::is_empty)
                    || original != current
                    || intent
                        .dependencies
                        .keys()
                        .map(String::as_str)
                        .collect::<std::collections::BTreeSet<_>>()
                        != std::collections::BTreeSet::from(["authorization", "window"])
                {
                    return Err(
                        "MODAL parent activation requires its exact attempted same-read authorization".into(),
                    );
                }
            }
            if !matches!(primitive, Primitive::ActivateWindow { app } if app == &original.fingerprint.app)
                || original.menu_scope.is_some()
                || current.menu_scope.is_some()
                || original.focus_scope.is_some()
                || current.focus_scope.is_some()
                || evidence.valid_until_ms > evidence.observed_ms.saturating_add(2000)
            {
                return Err(
                    "window activation requires its dedicated primitive and bounded root evidence"
                        .into(),
                );
            }
            if let DeviceContextWitness::ModalParentActivationV1 { context } =
                &current.device_context
            {
                if !modal_parent_activation
                    || context.session_epoch != evidence.session_epoch
                    || context.session_epoch != intent.session_epoch
                    || context.verified_source_sequence != evidence.source_sequence
                    || context.verified_observed_ms != evidence.observed_ms
                {
                    return Err(
                        "MODAL parent activation witness does not match its exact Source observation".into(),
                    );
                }
            } else if let DeviceContextWitness::WindowRootV1 { source, .. } =
                &current.device_context
            {
                let DeviceContextWitness::WindowRootV1 {
                    source: original_source,
                    ..
                } = &original.device_context
                else {
                    return Err("window activation cannot mix witness scopes".into());
                };
                if source.session_epoch != evidence.session_epoch
                    || source.verified_observed_ms != evidence.observed_ms
                    || original_source.session_epoch != intent.session_epoch
                {
                    return Err(
                        "window activation witness does not match its actual observation".into(),
                    );
                }
            }
        } else {
            validate_binding_continuity(original, current, evidence.source_sequence)?;
            validate_focus_purpose(context, primitive)?;
            if evidence.purpose != ObservationPurpose::FocusedControl {
                validate_menu_purpose(context, primitive)?;
            }
        }
        if intent.session_epoch != epoch
            || evidence.session_epoch != epoch
            || (background_ax && intent.coordinate_space != CoordinateSpace::TargetObject)
            || (!background_ax && intent.coordinate_space != CoordinateSpace::DisplayPoints)
            || evidence.clock_domain != format!("macos/{epoch}/wall")
            || intent.surface != evidence.surface
            || intent.target_ref != evidence.target_ref
            || intent.dependencies != evidence.dependencies
            || authority.permit != intent.permit
            || evidence.freshness != SourceFreshness::Verified
            || evidence.observed_ms > now_ms
            || !original.same_instance(current)
            || current.environment_revision < original.environment_revision
            || authority.valid_until_ms <= now_ms
            || authority.valid_until_ms > evidence.valid_until_ms
            || authority.valid_until_ms > authority.command_end_ms
            || authority.valid_until_ms.saturating_sub(now_ms) > 1500
            || started_ms > now_ms
            || started_ms > intent.latest_start_ms
            || intent.duration_ms > 1500
            || intent.steps.len() != 1
            || intent.steps[0].offset_ms != 0
            || &intent.steps[0].primitive != primitive
        {
            return Err("native probe context, source, step or authority mismatch".into());
        }
        let row_viewport_scroll = evidence.purpose == ObservationPurpose::RowViewportScroll;
        let row_viewport_scroll_prepare =
            evidence.purpose == ObservationPurpose::RowViewportScrollPrepare;
        let (action, x, y, value) = if background_ax {
            // TargetObject names a semantic AX element. These sentinel values
            // are inert and must never be interpreted as screen coordinates.
            ("ax_press", 0.0, 0.0, None)
        } else if modal {
            let (action, (x, y)) = modal_action_point(original, evidence.purpose)
                .ok_or("MODAL input has no exact validated action point")?;
            (action, x, y, None)
        } else if row_revisit_navigation {
            if evidence.purpose != ObservationPurpose::RowRevisitNavigation
                || !matches!(
                    primitive,
                    Primitive::AxAction {
                        action: AxActionKind::Press
                    }
                )
            {
                return Err("LIST-01 navigation permits only its dedicated AXPress".into());
            }
            ("ax_press", 0.0, 0.0, None)
        } else if row_popup_edit_open {
            let (x, y) = original
                .row_popup_edit_open_point()
                .ok_or("LIST-04 opener has no exact popup center")?;
            if !matches!(
                primitive,
                Primitive::AxAction {
                    action: AxActionKind::ShowMenu
                }
            ) || !original.display_frame.contains(x, y)
            {
                return Err("LIST-04 opener must be one ShowMenu at the bound Status popup".into());
            }
            ("ax_show_menu", x, y, None)
        } else if row_popup_edit_choice {
            let (x, y) = original
                .row_popup_edit_choice_point()
                .ok_or("LIST-04 choice has no exact desired menu-item center")?;
            if !matches!(
                primitive,
                Primitive::AxAction {
                    action: AxActionKind::Press
                }
            ) || !original.display_frame.contains(x, y)
            {
                return Err(
                    "LIST-04 choice must be one Press at the registered desired item".into(),
                );
            }
            ("ax_menu_press", x, y, None)
        } else if row_viewport_scroll_prepare {
            let DeviceContextWitness::TableViewportScrollV1 {
                viewport_frame,
                target,
                ..
            } = &original.device_context
            else {
                return Err("row viewport preparation requires its dedicated table witness".into());
            };
            let (x, y) = original
                .row_viewport_scroll_prepare_point()
                .ok_or("row viewport preparation has no exact viewport-center point")?;
            if !viewport_frame.contains(f64::from(x), f64::from(y))
                || !target.object.frame.contains(f64::from(x), f64::from(y))
                || !original.display_frame.contains(f64::from(x), f64::from(y))
                || !matches!(primitive, Primitive::PointerPosition { x: actual_x, y: actual_y } if (*actual_x, *actual_y) == (x, y))
            {
                return Err(
                    "row viewport preparation point differs from its exact visible center".into(),
                );
            }
            (
                "row_viewport_scroll_prepare",
                f64::from(x),
                f64::from(y),
                None,
            )
        } else if row_viewport_scroll {
            let DeviceContextWitness::TableViewportScrollV1 {
                viewport_frame,
                target,
                ..
            } = &original.device_context
            else {
                return Err("row viewport scroll requires its dedicated table witness".into());
            };
            let (x, y) = original
                .row_viewport_scroll_point()
                .ok_or("row viewport scroll has no valid viewport-center point")?;
            if !viewport_frame.contains(x, y) || !target.object.frame.contains(x, y) {
                return Err(
                    "row viewport scroll center is outside its exact viewport or AXScrollArea"
                        .into(),
                );
            }
            ("scroll", x.round(), y.round(), None)
        } else {
            match primitive {
                Primitive::KeyPress { .. }
                    if evidence.purpose == ObservationPurpose::FocusedControl =>
                {
                    let (x, y) = original.display_frame.center();
                    ("key_press", x, y, None)
                }
                Primitive::ActivateWindow { app }
                    if evidence.purpose == ObservationPurpose::WindowActivation
                        && app == &original.fingerprint.app =>
                {
                    let (x, y) = original.display_frame.center();
                    ("activate_window", x, y, None)
                }
                Primitive::AxAction {
                    action: AxActionKind::Press,
                } => {
                    let (x, y) = original.display_frame.center();
                    (
                        if evidence.purpose == ObservationPurpose::MenuSelection {
                            "ax_menu_press"
                        } else {
                            "ax_press"
                        },
                        x,
                        y,
                        None,
                    )
                }
                Primitive::AxAction {
                    action: AxActionKind::SetValue { value },
                } => {
                    let role = original.fingerprint.role.as_str();
                    let allowed = match role {
                        "AXCheckBox" | "AXRadioButton" => ["on", "off"].contains(&value.as_str()),
                        "AXTextField" | "AXTextArea" => {
                            [
                                "com.lingxi.computer-user.guard-fixture",
                                "com.lingxi.computer-user.mvp-fixture",
                                "com.apple.TextEdit",
                            ]
                            .contains(&original.fingerprint.app.as_str())
                                && original
                                    .fingerprint
                                    .subrole
                                    .as_deref()
                                    .is_none_or(|s| s.is_empty())
                        }
                        _ => false,
                    };
                    if !allowed
                        || value.len() > 2048
                        || value
                            .chars()
                            .any(|c| c.is_control() && !['\n', '\r', '\t'].contains(&c))
                    {
                        return Err("native AX value outside registered role or byte policy".into());
                    }
                    let (x, y) = original.display_frame.center();
                    ("ax_set_value", x, y, Some(value.clone()))
                }
                Primitive::AxAction {
                    action: AxActionKind::ShowMenu,
                } => {
                    if !["AXMenuButton", "AXPopUpButton"]
                        .contains(&original.fingerprint.role.as_str())
                    {
                        return Err(
                            "native show menu requires a registered menu control role".into()
                        );
                    }
                    let (x, y) = original.display_frame.center();
                    ("ax_show_menu", x, y, None)
                }
                Primitive::AxAction {
                    action: AxActionKind::SetSelectedTrue,
                } if evidence.purpose == ObservationPurpose::RowSelection => {
                    let (x, y) = original
                        .row_selection_point()
                        .ok_or("native row selection requires its proof-bound hit point")?;
                    ("ax_set_selected_true", x, y, None)
                }
                Primitive::PointerPosition { x, y } => {
                    if ![
                        "AXScrollArea",
                        "AXButton",
                        "AXCheckBox",
                        "AXRadioButton",
                        "AXMenuItem",
                    ]
                    .contains(&original.fingerprint.role.as_str())
                    {
                        return Err(
                            "native pointer move requires a registered pointer target role".into(),
                        );
                    }
                    ("pointer_move", f64::from(*x), f64::from(*y), None)
                }
                Primitive::Scroll { dx, dy } if !row_viewport_scroll => {
                    if original.fingerprint.role != "AXScrollArea"
                        || !(-120..=120).contains(dx)
                        || !(-120..=120).contains(dy)
                        || (*dx == 0 && *dy == 0)
                    {
                        return Err(
                            "native scroll requires a scroll area and bounded nonzero pixel deltas"
                                .into(),
                        );
                    }
                    let (x, y) = original.display_frame.center();
                    ("scroll", x.round(), y.round(), None)
                }
                Primitive::Click { x, y, .. } => ("click", f64::from(*x), f64::from(*y), None),
                _ => {
                    return Err(
                    "native authority probes support only bounded atomic pointer and registered AX actions"
                        .into(),
                );
                }
            }
        };
        if (action == "activate_window")
            != (evidence.purpose == ObservationPurpose::WindowActivation)
        {
            return Err("native primitive and observation purpose differ".into());
        }
        // The registered category semantic stays bound to its popup. Its
        // dedicated choice proof supplies the exact direct menu-item point,
        // which may lie outside the popup's own rectangle.
        let modal_choice_point = evidence.purpose == ObservationPurpose::ModalCategoryChoice
            && original.modal_category_choice_point() == Some((x, y));
        let row_revisit_ax_press = row_revisit_navigation && action == "ax_press";
        if (!background_ax
            && !modal_choice_point
            && !row_revisit_ax_press
            && !original.display_frame.contains(x, y))
            || intent.dependencies.len() > 16
            || intent
                .dependencies
                .iter()
                .any(|(k, v)| k.len() > 64 || *v == 0)
        {
            return Err("native probe geometry or dependency budget invalid".into());
        }
        let window = original
            .fingerprint
            .window_id
            .strip_prefix("window-")
            .and_then(|v| v.parse::<u32>().ok())
            .filter(|v| *v > 0);
        if window.is_none() || original.fingerprint.app_pid > i32::MAX as u32 {
            return Err("native process/window identity invalid".into());
        }
        let request = Self {
            request_id,
            intent_id: intent.intent_id.clone(),
            attempt_id: intent.attempt_id.clone(),
            task_id: intent.task_id.clone(),
            task_revision: intent.task_revision,
            root_epoch: intent.root_epoch,
            permit: intent.permit.clone(),
            stop_seq: authority.stop_seq,
            guard_revision,
            clock_domain: evidence.clock_domain.clone(),
            surface: evidence.surface.clone(),
            evidence_id: evidence.observation_id.clone(),
            intent_evidence_id: intent.evidence_id.clone(),
            source_sequence: evidence.source_sequence,
            observed_ms: evidence.observed_ms,
            valid_until_ms: authority.valid_until_ms,
            command_end_ms: authority.command_end_ms,
            started_ms,
            duration_ms: intent.duration_ms,
            latest_start_ms: intent.latest_start_ms,
            original_proof: original.clone(),
            current_proof: current.clone(),
            context_witness: current.device_context.clone(),
            coordinate_space: background_ax.then_some(CoordinateSpace::TargetObject),
            execution_domain: background_ax.then_some(ExecutionDomain::BackgroundAx),
            purpose: if background_ax {
                Some(ObservationPurpose::BackgroundAxAction)
            } else if evidence.purpose == ObservationPurpose::RowSelection {
                Some(evidence.purpose)
            } else if row_viewport_scroll {
                Some(ObservationPurpose::RowViewportScroll)
            } else if row_viewport_scroll_prepare {
                Some(ObservationPurpose::RowViewportScrollPrepare)
            } else if row_popup_edit || modal {
                Some(evidence.purpose)
            } else if modal_parent_activation {
                Some(ObservationPurpose::WindowActivation)
            } else if row_revisit_navigation {
                Some(ObservationPurpose::RowRevisitNavigation)
            } else {
                None
            },
            binding_digest: original.fingerprint.digest(),
            dependencies: intent.dependencies.clone(),
            action,
            x,
            y,
            value,
            mouse: match primitive {
                Primitive::Click {
                    button, modifiers, ..
                } => Some(NativeMouse {
                    button: *button,
                    modifiers: *modifiers,
                }),
                _ => None,
            },
            scroll: match primitive {
                Primitive::Scroll { dx, dy } => Some(NativeScroll { dx: *dx, dy: *dy }),
                _ => None,
            },
            key: match primitive {
                Primitive::KeyPress { key, modifiers } => Some(NativeKey {
                    name: key.clone(),
                    modifiers: *modifiers,
                }),
                _ => None,
            },
        };
        if modal && !request.modal_shape_valid() {
            return Err("MODAL input has inconsistent stage, timing or correlation".into());
        }
        if modal_parent_activation && !request.modal_parent_activation_shape_valid() {
            return Err(
                "MODAL parent activation has inconsistent scope, source, attempt or timing".into(),
            );
        }
        if row_revisit_navigation && !request.row_revisit_navigation_shape_valid() {
            return Err(
                "LIST-01 navigation has inconsistent scope, source, attempt or exact dependencies"
                    .into(),
            );
        }
        request.validate_wire_budget()?;
        Ok(request)
    }

    pub(crate) fn matches_row_viewport_scroll_lane(&self) -> bool {
        if self.purpose != Some(ObservationPurpose::RowViewportScroll)
            || self.action != "scroll"
            || self.execution_domain.is_some()
            || self.coordinate_space.is_some()
            || self.attempt_id.as_deref().is_none_or(str::is_empty)
            || self.task_id.is_empty()
            || self.task_revision == 0
            || self.root_epoch == 0
            || self.permit.id.is_empty()
            || self.permit.generation == 0
            || self.evidence_id != self.intent_evidence_id
            || self.source_sequence == 0
            || self.surface.id.is_empty()
            || self.surface.epoch == 0
            || self
                .scroll
                .as_ref()
                .is_none_or(|scroll| scroll.dx != 0 || !(-120..=-1).contains(&scroll.dy))
            || self.mouse.is_some()
            || self.key.is_some()
            || self.value.is_some()
            || self.original_proof != self.current_proof
            || !self.original_proof.supports_row_viewport_scroll()
            || !self.current_proof.supports_row_viewport_scroll()
            || !matches!(
                self.original_proof.continuity.kind,
                ObjectIdentityContinuity::ReadScoped
            )
            || self.original_proof.continuity.source_sequence != self.source_sequence
            || self.current_proof.continuity.source_sequence != self.source_sequence
            || self.context_witness != self.current_proof.device_context
            || self.binding_digest != self.original_proof.fingerprint.digest()
        {
            return false;
        }
        let BindingProofScope::TableViewportScroll {
            scroll_container_instance_ref,
            ..
        } = &self.original_proof.continuity.scope
        else {
            return false;
        };
        let DeviceContextWitness::TableViewportScrollV1 {
            viewport_frame,
            target,
            ..
        } = &self.context_witness
        else {
            return false;
        };
        let (center_x, center_y) = viewport_frame.center();
        self.original_proof.instance == *scroll_container_instance_ref
            && viewport_frame.contains(center_x, center_y)
            && target.object.frame.contains(center_x, center_y)
            && self
                .original_proof
                .display_frame
                .contains(center_x, center_y)
            && self.x == center_x.round()
            && self.y == center_y.round()
    }

    pub(crate) fn matches_row_viewport_scroll_prepare_lane(&self) -> bool {
        if self.purpose != Some(ObservationPurpose::RowViewportScrollPrepare)
            || self.action != "row_viewport_scroll_prepare"
            || self.execution_domain.is_some()
            || self.coordinate_space.is_some()
            || self.attempt_id.as_deref().is_none_or(str::is_empty)
            || self.task_id.is_empty()
            || self.task_revision == 0
            || self.root_epoch == 0
            || self.permit.id.is_empty()
            || self.permit.generation == 0
            || self.evidence_id != self.intent_evidence_id
            || self.source_sequence == 0
            || self.surface.id.is_empty()
            || self.surface.epoch == 0
            || self.scroll.is_some()
            || self.mouse.is_some()
            || self.key.is_some()
            || self.value.is_some()
            || self.original_proof != self.current_proof
            || !self.original_proof.supports_row_viewport_scroll()
            || !self.current_proof.supports_row_viewport_scroll()
            || !matches!(
                self.original_proof.continuity.kind,
                ObjectIdentityContinuity::ReadScoped
            )
            || self.original_proof.continuity.source_sequence != self.source_sequence
            || self.current_proof.continuity.source_sequence != self.source_sequence
            || self.context_witness != self.current_proof.device_context
            || self.binding_digest != self.original_proof.fingerprint.digest()
        {
            return false;
        }
        let BindingProofScope::TableViewportScroll {
            scroll_container_instance_ref,
            ..
        } = &self.original_proof.continuity.scope
        else {
            return false;
        };
        let DeviceContextWitness::TableViewportScrollV1 {
            viewport_frame,
            target,
            ..
        } = &self.context_witness
        else {
            return false;
        };
        let Some((center_x, center_y)) = self.original_proof.row_viewport_scroll_prepare_point()
        else {
            return false;
        };
        self.original_proof.instance == *scroll_container_instance_ref
            && viewport_frame.contains(f64::from(center_x), f64::from(center_y))
            && target
                .object
                .frame
                .contains(f64::from(center_x), f64::from(center_y))
            && self
                .original_proof
                .display_frame
                .contains(f64::from(center_x), f64::from(center_y))
            && self.x == f64::from(center_x)
            && self.y == f64::from(center_y)
    }

    pub(crate) fn matches_row_popup_edit_lane(&self) -> bool {
        let Some(purpose) = self
            .purpose
            .as_ref()
            .and_then(|purpose| serde_json::to_value(purpose).ok())
            .and_then(|value| value.as_str().map(str::to_owned))
        else {
            return false;
        };
        let is_open = purpose == "row_popup_edit_open";
        let is_choice = purpose == "row_popup_edit_choice";
        if (!is_open && !is_choice)
            || self.action
                != if is_open {
                    "ax_show_menu"
                } else {
                    "ax_menu_press"
                }
            || self.execution_domain.is_some()
            || self.coordinate_space.is_some()
            || self.attempt_id.as_deref().is_none_or(str::is_empty)
            || self.task_id.is_empty()
            || self.task_revision == 0
            || self.root_epoch == 0
            || self.permit.id.is_empty()
            || self.permit.generation == 0
            || self.evidence_id != self.intent_evidence_id
            || self.source_sequence == 0
            || self.surface.id.is_empty()
            || self.surface.epoch == 0
            || self.valid_until_ms <= self.observed_ms
            || self.command_end_ms > self.valid_until_ms
            || self.started_ms > self.latest_start_ms
            || self.duration_ms == 0
            || self.started_ms.saturating_add(self.duration_ms) != self.command_end_ms
            || self.mouse.is_some()
            || self.scroll.is_some()
            || self.key.is_some()
            || self.value.is_some()
            || self.original_proof != self.current_proof
            || !matches!(
                self.original_proof.continuity.kind,
                ObjectIdentityContinuity::ReadScoped
            )
            || self.original_proof.continuity.source_sequence != self.source_sequence
            || self.current_proof.continuity.source_sequence != self.source_sequence
            || self.context_witness != self.current_proof.device_context
            || self.binding_digest != self.original_proof.fingerprint.digest()
            || self.original_proof.menu_scope.is_some()
            || self.original_proof.focus_scope.is_some()
        {
            return false;
        }

        let Some(dynamic_scope) = self.original_proof.row_popup_scope.as_ref() else {
            return false;
        };
        let expected_dependencies: std::collections::BTreeSet<_> = if is_open {
            ["authorization", "binding", "focus", "geometry", "layer"]
                .into_iter()
                .collect()
        } else {
            [
                "authorization",
                "binding",
                "focus",
                "geometry",
                "layer",
                "menu",
            ]
            .into_iter()
            .collect()
        };
        if self
            .dependencies
            .keys()
            .map(String::as_str)
            .collect::<std::collections::BTreeSet<_>>()
            != expected_dependencies
            || self.dependencies.values().any(|revision| *revision == 0)
            || self.command_end_ms > dynamic_scope.attempt_deadline_ms()
        {
            return false;
        }
        let expected_point = if is_open {
            self.original_proof.row_popup_edit_open_point()
        } else {
            self.original_proof.row_popup_edit_choice_point()
        };
        expected_point.is_some_and(|(x, y)| self.x == x && self.y == y)
            && if is_open {
                self.original_proof.supports_row_popup_edit_open()
            } else {
                self.original_proof.supports_row_popup_edit_choice()
            }
    }

    fn validate_wire_budget(&self) -> Result<(), String> {
        let witness_limit = if matches!(
            &self.context_witness,
            DeviceContextWitness::TableViewportV1 { .. }
        ) {
            MAX_ROW_SELECTION_WITNESS_BYTES
        } else if matches!(
            &self.context_witness,
            DeviceContextWitness::TableViewportScrollV1 { .. }
        ) {
            MAX_TABLE_VIEWPORT_SCROLL_WITNESS_BYTES
        } else if matches!(
            &self.context_witness,
            DeviceContextWitness::RowPopupEditV1 { .. }
        ) {
            MAX_ROW_POPUP_EDIT_WITNESS_BYTES
        } else if matches!(
            &self.context_witness,
            DeviceContextWitness::ModalSheetV1 { .. }
        ) {
            MAX_MODAL_WITNESS_BYTES
        } else if matches!(
            &self.context_witness,
            DeviceContextWitness::ModalParentActivationV1 { .. }
        ) {
            MAX_MODAL_PARENT_ACTIVATION_WITNESS_BYTES
        } else if matches!(
            &self.context_witness,
            DeviceContextWitness::RowRevisitNavigationV1 { .. }
        ) {
            MAX_ROW_REVISIT_NAVIGATION_WITNESS_BYTES
        } else {
            MAX_DEVICE_CONTEXT_WITNESS_BYTES
        };
        let witness_size = serde_json::to_vec(&self.context_witness)
            .map_err(|_| "native context witness cannot be serialized")?
            .len();
        if witness_size > witness_limit {
            let message = if matches!(
                &self.context_witness,
                DeviceContextWitness::TableViewportV1 { .. }
            ) {
                "native row selection witness exceeds the 5120-byte bound"
            } else if matches!(
                &self.context_witness,
                DeviceContextWitness::TableViewportScrollV1 { .. }
            ) {
                "native row viewport scroll witness exceeds the 5120-byte bound"
            } else if matches!(
                &self.context_witness,
                DeviceContextWitness::RowPopupEditV1 { .. }
            ) {
                "native row popup edit witness exceeds the 5120-byte bound"
            } else if matches!(
                &self.context_witness,
                DeviceContextWitness::ModalSheetV1 { .. }
            ) {
                "native modal witness exceeds its dedicated byte bound"
            } else if matches!(
                &self.context_witness,
                DeviceContextWitness::ModalParentActivationV1 { .. }
            ) {
                "native modal parent activation witness exceeds the 4096-byte bound"
            } else if matches!(
                &self.context_witness,
                DeviceContextWitness::RowRevisitNavigationV1 { .. }
            ) {
                "native LIST-01 row revisit witness exceeds the 4096-byte bound"
            } else {
                "native context witness exceeds the 4096-byte bound"
            };
            return Err(message.into());
        }
        let request_size = serde_json::to_vec(self)
            .map_err(|_| "native probe request cannot be serialized")?
            .len();
        if request_size > MAX_NATIVE_PROBE_REQUEST_BYTES {
            return Err("native probe request exceeds the 8192-byte bound".into());
        }
        Ok(())
    }
}

fn validate_background_ax_continuity(
    original: &BindingProof,
    current: &BindingProof,
    current_source_sequence: u64,
) -> Result<(), String> {
    original.continuity.validate()?;
    current.continuity.validate()?;
    current.device_context.validate()?;
    if !original.supports_background_ax_press()
        || !current.supports_background_ax_press()
        || !original.continuity.same_closure(&current.continuity)
        || current.continuity.source_sequence != current_source_sequence
        || !current
            .device_context
            .supports_execution_domain(ExecutionDomain::BackgroundAx)
    {
        return Err("background AX proof scope, target context or source sequence changed".into());
    }
    let DeviceContextWitness::BackgroundAxV1 {
        app: original_app,
        window: original_window,
        source: original_source,
        target_context_hash: original_hash,
        ..
    } = &original.device_context
    else {
        return Err("background AX original proof has the wrong witness scope".into());
    };
    let DeviceContextWitness::BackgroundAxV1 {
        app,
        window,
        source,
        target_context_hash,
        ..
    } = &current.device_context
    else {
        return Err("background AX current proof has the wrong witness scope".into());
    };
    let original_scope_hash = match &original.continuity.scope {
        BindingProofScope::BackgroundAx {
            target_context_hash,
        } => target_context_hash,
        _ => return Err("background AX original binding scope is missing".into()),
    };
    let current_scope_hash = match &current.continuity.scope {
        BindingProofScope::BackgroundAx {
            target_context_hash,
        } => target_context_hash,
        _ => return Err("background AX current binding scope is missing".into()),
    };
    if original_app != app
        || original_window != window
        || original_hash != target_context_hash
        || original_scope_hash != current_scope_hash
        || original_scope_hash != original_hash
        || current_scope_hash != target_context_hash
        || original_source.window.process != source.window.process
        || original_source.window.source_session_id != source.window.source_session_id
        || original_source.window.session_epoch != source.window.session_epoch
        || original_source.window.origin_window_id != source.window.origin_window_id
        || original_source.window.origin_window_frame != source.window.origin_window_frame
        || original_source.window.verified_source_sequence != original.continuity.source_sequence
        || source.window.verified_source_sequence != current_source_sequence
    {
        return Err("background AX proof does not retain one exact native target context".into());
    }
    Ok(())
}

/// Enforce the whole-structure binding closure on both Source proofs before
/// native submission. Row selection uses its separate viewport comparator below.
/// The `bc1` value remains an opaque Source commitment here: this code pins it
/// across the admitted/current proofs, while Swift independently rebuilds the
/// actual AX ancestry/fingerprint during the atomic hit test. It does not claim
/// to recompute that digest from the live AX tree.
fn validate_binding_continuity(
    original: &BindingProof,
    current: &BindingProof,
    current_source_sequence: u64,
) -> Result<(), String> {
    original.continuity.validate()?;
    current.continuity.validate()?;
    current.device_context.validate()?;
    if !original.supports_native_input() || !current.supports_native_input() {
        return Err("native device has no input comparator for this context witness".into());
    }
    if !matches!(
        &original.continuity.scope,
        BindingProofScope::WholeStructure
    ) || !matches!(&current.continuity.scope, BindingProofScope::WholeStructure)
    {
        return Err("whole-structure input cannot use a table viewport binding scope".into());
    }
    if !original.continuity.same_closure(&current.continuity)
        || current.continuity.source_sequence != current_source_sequence
    {
        return Err("native binding context closure or current Source sequence changed".into());
    }
    match original.continuity.kind {
        ObjectIdentityContinuity::NotificationCovered => {
            if current.continuity.kind != ObjectIdentityContinuity::NotificationCovered
                || current.continuity.source_sequence < original.continuity.source_sequence
            {
                return Err("native notification-covered continuity regressed".into());
            }
        }
        ObjectIdentityContinuity::ReadScoped => {
            if original.continuity.source_sequence != current_source_sequence
                || current.continuity != original.continuity
                || current != original
            {
                return Err(
                    "read-scoped native binding is valid only for its exact Source read".into(),
                );
            }
        }
    }
    Ok(())
}

/// Activation can consume a dedicated root proof while ordinary input retains
/// the whole-structure comparator. Both proofs must describe the same frozen
/// scope and process/window identity; a new read supplies real new provenance.
fn validate_window_activation_continuity(
    original: &BindingProof,
    current: &BindingProof,
    current_source_sequence: u64,
) -> Result<(), String> {
    if matches!(original.continuity.scope, BindingProofScope::WholeStructure)
        && matches!(current.continuity.scope, BindingProofScope::WholeStructure)
    {
        return validate_binding_continuity(original, current, current_source_sequence);
    }
    original.validate()?;
    current.validate()?;
    let original_is_modal_parent = matches!(
        &original.continuity.scope,
        BindingProofScope::ModalParentActivationV1 { .. }
    ) || matches!(
        &original.device_context,
        DeviceContextWitness::ModalParentActivationV1 { .. }
    );
    let current_is_modal_parent = matches!(
        &current.continuity.scope,
        BindingProofScope::ModalParentActivationV1 { .. }
    ) || matches!(
        &current.device_context,
        DeviceContextWitness::ModalParentActivationV1 { .. }
    );
    if original_is_modal_parent || current_is_modal_parent {
        if !original_is_modal_parent
            || !current_is_modal_parent
            || !original.supports_window_activation()
            || !current.supports_window_activation()
            || original != current
            || !matches!(
                original.continuity.kind,
                ObjectIdentityContinuity::ReadScoped
            )
            || !original.continuity.same_closure(&current.continuity)
            || current.continuity.source_sequence != current_source_sequence
        {
            return Err(
                "MODAL parent activation requires its exact same-read parent binding".into(),
            );
        }
        let DeviceContextWitness::ModalParentActivationV1 { context } = &current.device_context
        else {
            return Err("MODAL parent activation current proof has the wrong witness".into());
        };
        if context.verified_source_sequence != current_source_sequence {
            return Err(
                "MODAL parent activation witness differs from its current Source sequence".into(),
            );
        }
        return Ok(());
    }
    if !original.supports_window_activation()
        || !current.supports_window_activation()
        || !matches!(
            original.continuity.scope,
            BindingProofScope::WindowRoot { .. }
        )
        || !matches!(
            current.continuity.scope,
            BindingProofScope::WindowRoot { .. }
        )
        || !original.continuity.same_closure(&current.continuity)
        || current.continuity.source_sequence != current_source_sequence
    {
        return Err(
            "window activation root scope, closure or current Source sequence changed".into(),
        );
    }
    let (
        DeviceContextWitness::WindowRootV1 {
            app: old_app,
            window: old_window,
            root: old_root,
            source: old_source,
        },
        DeviceContextWitness::WindowRootV1 {
            app,
            window,
            root,
            source,
        },
    ) = (&original.device_context, &current.device_context)
    else {
        return Err("window activation requires matching dedicated root witnesses".into());
    };
    if old_app != app
        || old_window != window
        || old_root != root
        || old_source.source_session_id != source.source_session_id
        || old_source.session_epoch != source.session_epoch
        || old_source.process != source.process
        || old_source.origin_window_id != source.origin_window_id
        || old_source.origin_window_frame != source.origin_window_frame
        || old_source.verified_source_sequence != original.continuity.source_sequence
        || source.verified_source_sequence != current_source_sequence
        || source.verified_source_sequence < old_source.verified_source_sequence
        || source.verified_observed_ms < old_source.verified_observed_ms
    {
        return Err("window activation process, window or Source provenance changed".into());
    }
    match original.continuity.kind {
        ObjectIdentityContinuity::NotificationCovered => {
            if current.continuity.kind != ObjectIdentityContinuity::NotificationCovered {
                return Err("window activation continuity lost notification coverage".into());
            }
        }
        ObjectIdentityContinuity::ReadScoped => {
            if original != current || original.continuity.source_sequence != current_source_sequence
            {
                return Err(
                    "read-scoped window activation is valid only for its exact Source read".into(),
                );
            }
        }
    }
    Ok(())
}

/// Row input has its own comparator and remains scoped to one complete local
/// table viewport. It must never use the whole-structure native-input gate.
fn validate_row_selection_continuity(
    original: &BindingProof,
    current: &BindingProof,
    current_source_sequence: u64,
) -> Result<(), String> {
    original.continuity.validate()?;
    current.continuity.validate()?;
    current.device_context.validate()?;
    if !original.supports_row_selection() || !current.supports_row_selection() {
        return Err("native row selection requires its dedicated table viewport witness".into());
    }
    if !matches!(
        &original.continuity.scope,
        BindingProofScope::TableViewport { .. }
    ) || !matches!(
        &current.continuity.scope,
        BindingProofScope::TableViewport { .. }
    ) {
        return Err("row selection cannot use whole-structure binding evidence".into());
    }
    if !original.continuity.same_closure(&current.continuity)
        || original.continuity.source_sequence != current_source_sequence
        || current.continuity.source_sequence != current_source_sequence
        || original.continuity != current.continuity
        || original.snapshot_id != current.snapshot_id
        || !original.same_instance(current)
        || current.environment_revision < original.environment_revision
    {
        return Err("native row input requires the exact original/current Source read".into());
    }
    Ok(())
}

/// A wheel search is scoped to the exact viewport census from the dispatch's
/// Source read. It cannot reuse the row-selection witness or advance through a
/// later notification-covered read.
fn validate_row_viewport_scroll_continuity(
    original: &BindingProof,
    current: &BindingProof,
    current_source_sequence: u64,
) -> Result<(), String> {
    original.validate()?;
    current.validate()?;
    if !original.supports_row_viewport_scroll()
        || !current.supports_row_viewport_scroll()
        || original.continuity.kind != ObjectIdentityContinuity::ReadScoped
        || current.continuity.kind != ObjectIdentityContinuity::ReadScoped
        || original.continuity.source_sequence != current_source_sequence
        || current.continuity.source_sequence != current_source_sequence
        || original.continuity != current.continuity
        || original.snapshot_id != current.snapshot_id
        || original != current
    {
        return Err("row viewport scrolling requires the exact same fresh ReadScoped proof".into());
    }
    let BindingProofScope::TableViewportScroll {
        scroll_container_instance_ref,
        ..
    } = &original.continuity.scope
    else {
        return Err("row viewport scroll requires its dedicated table scope".into());
    };
    if &original.instance != scroll_container_instance_ref
        || &current.instance != scroll_container_instance_ref
    {
        return Err(
            "row viewport scroll proof is not bound to its exact scoped AXScrollArea".into(),
        );
    }
    Ok(())
}

fn validate_row_viewport_scroll_purpose(
    context: &SubmitContext<'_>,
    primitive: &Primitive,
) -> Result<(), String> {
    let intent = context.intent;
    let evidence = &context.authority.evidence;
    intent.validate_against_observation(evidence)?;
    let original = intent
        .binding_proof
        .as_ref()
        .ok_or("row viewport scroll needs an original table viewport proof")?;
    let current = evidence
        .binding_proof
        .as_ref()
        .ok_or("row viewport scroll needs current table viewport evidence")?;
    let DeviceContextWitness::TableViewportScrollV1 {
        viewport_frame,
        target,
        ..
    } = &original.device_context
    else {
        return Err("row viewport scroll needs its dedicated value-only witness".into());
    };
    let Primitive::Scroll { dx, dy } = primitive else {
        return Err("row viewport scroll purpose permits only one vertical wheel primitive".into());
    };
    if evidence.purpose != ObservationPurpose::RowViewportScroll
        || evidence.execution_domain != ExecutionDomain::ForegroundNative
        || intent.execution_domain != ExecutionDomain::ForegroundNative
        || intent.coordinate_space != CoordinateSpace::DisplayPoints
        || *dx != 0
        || !(-120..=-1).contains(dy)
        || intent.attempt_id.as_deref().is_none_or(str::is_empty)
        || intent.task_revision == 0
        || intent.root_epoch == 0
        || intent.owned_document_proof.is_some()
        || evidence.owned_document_proof.is_some()
        || intent.steps.len() != 1
        || intent.steps[0].offset_ms != 0
        || &intent.steps[0].primitive != primitive
        || original.menu_scope.is_some()
        || original.focus_scope.is_some()
        || current.menu_scope.is_some()
        || current.focus_scope.is_some()
        || !original.supports_row_viewport_scroll()
        || !current.supports_row_viewport_scroll()
    {
        return Err(
            "row viewport scroll purpose, active attempt, witness, or bounded wheel differs".into(),
        );
    }
    let (x, y) = original
        .row_viewport_scroll_point()
        .ok_or("row viewport scroll has no valid viewport-center point")?;
    if !viewport_frame.contains(x, y)
        || !target.object.frame.contains(x, y)
        || original.fingerprint.role != "AXScrollArea"
    {
        return Err("row viewport scroll center is outside its exact AXScrollArea".into());
    }
    Ok(())
}

fn validate_row_viewport_scroll_prepare_purpose(
    context: &SubmitContext<'_>,
    primitive: &Primitive,
) -> Result<(), String> {
    let intent = context.intent;
    let evidence = &context.authority.evidence;
    intent.validate_against_observation(evidence)?;
    let original = intent
        .binding_proof
        .as_ref()
        .ok_or("row viewport preparation needs an original table viewport proof")?;
    let current = evidence
        .binding_proof
        .as_ref()
        .ok_or("row viewport preparation needs current table viewport evidence")?;
    let Primitive::PointerPosition { x, y } = primitive else {
        return Err("row viewport preparation permits only a bounded pointer position".into());
    };
    if evidence.purpose != ObservationPurpose::RowViewportScrollPrepare
        || evidence.execution_domain != ExecutionDomain::ForegroundNative
        || intent.execution_domain != ExecutionDomain::ForegroundNative
        || intent.coordinate_space != CoordinateSpace::DisplayPoints
        || intent.attempt_id.as_deref().is_none_or(str::is_empty)
        || intent.task_revision == 0
        || intent.root_epoch == 0
        || intent.owned_document_proof.is_some()
        || evidence.owned_document_proof.is_some()
        || intent.steps.len() != 1
        || intent.steps[0].offset_ms != 0
        || &intent.steps[0].primitive != primitive
        || original.menu_scope.is_some()
        || original.focus_scope.is_some()
        || current.menu_scope.is_some()
        || current.focus_scope.is_some()
        || !original.supports_row_viewport_scroll()
        || !current.supports_row_viewport_scroll()
        || original.row_viewport_scroll_target_semantic() != Some(intent.target_ref.as_str())
    {
        return Err(
            "row viewport preparation purpose, active attempt, witness, or semantic target differs"
                .into(),
        );
    }
    let (expected_x, expected_y) = original
        .row_viewport_scroll_prepare_point()
        .ok_or("row viewport preparation has no exact visible center")?;
    let DeviceContextWitness::TableViewportScrollV1 {
        viewport_frame,
        target,
        ..
    } = &original.device_context
    else {
        return Err("row viewport preparation needs its dedicated value-only witness".into());
    };
    if (*x, *y) != (expected_x, expected_y)
        || !viewport_frame.contains(f64::from(*x), f64::from(*y))
        || !target.object.frame.contains(f64::from(*x), f64::from(*y))
        || !original
            .display_frame
            .contains(f64::from(*x), f64::from(*y))
    {
        return Err("row viewport preparation point differs from its exact visible center".into());
    }
    Ok(())
}

fn validate_row_popup_edit_continuity(
    original: &BindingProof,
    current: &BindingProof,
    current_source_sequence: u64,
    opener: bool,
) -> Result<(), String> {
    original.validate()?;
    current.validate()?;
    let stage_supported = if opener {
        original.supports_row_popup_edit_open() && current.supports_row_popup_edit_open()
    } else {
        original.supports_row_popup_edit_choice() && current.supports_row_popup_edit_choice()
    };
    if !stage_supported
        || original != current
        || original.continuity.kind != ObjectIdentityContinuity::ReadScoped
        || current.continuity.kind != ObjectIdentityContinuity::ReadScoped
        || original.continuity.source_sequence != current_source_sequence
        || current.continuity.source_sequence != current_source_sequence
        || original.binding != current.binding
        || original.instance != current.instance
        || original.fingerprint != current.fingerprint
        || original.display_frame != current.display_frame
    {
        return Err("LIST-04 requires one exact same-read ReadScoped proof and stage".into());
    }
    Ok(())
}

fn validate_row_popup_edit_purpose(
    context: &SubmitContext<'_>,
    primitive: &Primitive,
    opener: bool,
) -> Result<(), String> {
    let intent = context.intent;
    let evidence = &context.authority.evidence;
    intent.validate_against_observation(evidence)?;
    let purpose = observation_purpose_name(evidence.purpose);
    let expected_purpose = if opener {
        "row_popup_edit_open"
    } else {
        "row_popup_edit_choice"
    };
    let original = intent
        .binding_proof
        .as_ref()
        .ok_or("LIST-04 action needs its dedicated row-popup proof")?;
    let current = evidence
        .binding_proof
        .as_ref()
        .ok_or("LIST-04 action needs current row-popup evidence")?;
    let attempt = intent
        .attempt_id
        .as_deref()
        .filter(|attempt| !attempt.is_empty())
        .ok_or("LIST-04 action must correlate to a nonempty active attempt")?;
    let mut expected_dependencies: std::collections::BTreeSet<&str> =
        ["authorization", "binding", "focus", "geometry", "layer"]
            .into_iter()
            .collect();
    if !opener {
        expected_dependencies.insert("menu");
    }
    let dependencies: std::collections::BTreeSet<&str> =
        evidence.dependencies.keys().map(String::as_str).collect();
    if purpose.as_deref() != Some(expected_purpose)
        || evidence.execution_domain != ExecutionDomain::ForegroundNative
        || intent.execution_domain != ExecutionDomain::ForegroundNative
        || intent.coordinate_space != CoordinateSpace::DisplayPoints
        || intent.owned_document_proof.is_some()
        || evidence.owned_document_proof.is_some()
        || evidence.freshness != SourceFreshness::Verified
        || intent.session_epoch != evidence.session_epoch
        || intent.surface != evidence.surface
        || intent.target_ref != original.binding.as_str()
        || original.row_popup_edit_target_semantic() != Some(intent.target_ref.as_str())
        || intent.binding_proof.as_ref() != Some(current)
        || intent.dependencies != evidence.dependencies
        || dependencies != expected_dependencies
        || dependencies.len() != evidence.dependencies.len()
        || evidence
            .dependencies
            .values()
            .any(|revision| *revision == 0)
        || intent.steps.len() != 1
        || intent.steps[0].offset_ms != 0
        || original.menu_scope.is_some()
        || original.focus_scope.is_some()
    {
        return Err("LIST-04 purpose, target, proof or exact dependencies differ".into());
    }

    let deadline = original
        .row_popup_scope
        .as_ref()
        .ok_or("LIST-04 proof has no opener or choice correlation")?
        .attempt_deadline_ms();
    if intent.latest_start_ms < evidence.observed_ms
        || intent
            .latest_start_ms
            .checked_add(intent.duration_ms)
            .is_none_or(|end| end > deadline || end > evidence.valid_until_ms)
        || context.authority.command_end_ms > deadline
        || evidence.valid_until_ms > deadline
    {
        return Err("LIST-04 action exceeds its active attempt or evidence deadline".into());
    }

    if opener {
        if !matches!(
            original.row_popup_scope.as_ref(),
            Some(RowPopupBindingScope::Opener { .. })
        ) || !matches!(
            primitive,
            Primitive::AxAction {
                action: AxActionKind::ShowMenu
            }
        ) || &intent.steps[0].primitive != primitive
        {
            return Err("LIST-04 opener permits only one exact ShowMenu action".into());
        }
    } else {
        let RowPopupBindingScope::Item { opened_by, .. } = original
            .row_popup_scope
            .as_ref()
            .ok_or("LIST-04 choice proof has no anchored menu stage")?
        else {
            return Err("LIST-04 choice requires its exact item-stage context".into());
        };
        if opened_by.attempt_id.as_str() != attempt
            || opened_by.intent_id == intent.intent_id
            || !matches!(
                primitive,
                Primitive::AxAction {
                    action: AxActionKind::Press
                }
            )
            || &intent.steps[0].primitive != primitive
        {
            return Err(
                "LIST-04 choice requires one Press after its opener in the same attempt".into(),
            );
        }
    }
    Ok(())
}

fn validate_row_revisit_navigation_continuity(
    original: &BindingProof,
    current: &BindingProof,
    current_source_sequence: u64,
) -> Result<(), String> {
    original.validate()?;
    current.validate()?;
    if original != current
        || !original.supports_row_revisit_navigation()
        || !current.supports_row_revisit_navigation()
        || !matches!(
            original.continuity.kind,
            ObjectIdentityContinuity::ReadScoped
        )
        || !original.continuity.same_closure(&current.continuity)
        || current.continuity.source_sequence != current_source_sequence
    {
        return Err("LIST-01 navigation requires one exact same-read proof".into());
    }
    let DeviceContextWitness::RowRevisitNavigationV1 { source, .. } = &current.device_context
    else {
        return Err("LIST-01 navigation requires its dedicated current window witness".into());
    };
    if source.verified_source_sequence != current_source_sequence {
        return Err("LIST-01 navigation witness differs from its current Source sequence".into());
    }
    Ok(())
}

fn validate_row_revisit_navigation_purpose(
    context: &SubmitContext<'_>,
    primitive: &Primitive,
) -> Result<(), String> {
    let intent = context.intent;
    let evidence = &context.authority.evidence;
    let original = intent
        .binding_proof
        .as_ref()
        .ok_or("LIST-01 navigation needs its original same-read proof")?;
    let current = evidence
        .binding_proof
        .as_ref()
        .ok_or("LIST-01 navigation needs its current same-read proof")?;
    let expected_dependencies = std::collections::BTreeSet::from([
        "authorization",
        "binding",
        "focus",
        "geometry",
        "layer",
    ]);
    let dependencies = evidence
        .dependencies
        .keys()
        .map(String::as_str)
        .collect::<std::collections::BTreeSet<_>>();
    if evidence.purpose != ObservationPurpose::RowRevisitNavigation
        || evidence.freshness != SourceFreshness::Verified
        || evidence.execution_domain != ExecutionDomain::ForegroundNative
        || intent.execution_domain != ExecutionDomain::ForegroundNative
        || intent.coordinate_space != CoordinateSpace::DisplayPoints
        || intent.owned_document_proof.is_some()
        || evidence.owned_document_proof.is_some()
        || intent.attempt_id.as_deref().is_none_or(str::is_empty)
        || intent.session_epoch != evidence.session_epoch
        || intent.surface != evidence.surface
        || intent.target_ref != evidence.target_ref
        || intent.target_ref != original.binding.as_str()
        || intent.target_ref != current.binding.as_str()
        || original != current
        || intent.binding_proof.as_ref() != Some(current)
        || intent.dependencies != evidence.dependencies
        || dependencies != expected_dependencies
        || evidence
            .dependencies
            .values()
            .any(|revision| *revision == 0)
        || original.row_revisit_navigation_target_semantic() != Some(intent.target_ref.as_str())
        || original.menu_scope.is_some()
        || original.focus_scope.is_some()
        || original.row_popup_scope.is_some()
        || original.modal_scope.is_some()
        || !matches!(
            primitive,
            Primitive::AxAction {
                action: AxActionKind::Press
            }
        )
        || intent.steps.len() != 1
        || intent.steps[0].offset_ms != 0
        || &intent.steps[0].primitive != primitive
    {
        return Err("LIST-01 purpose, target, proof or exact dependencies differ".into());
    }
    let DeviceContextWitness::RowRevisitNavigationV1 { source, .. } = &original.device_context
    else {
        return Err("LIST-01 navigation proof has no direct-child window witness".into());
    };
    if source.session_epoch != evidence.session_epoch
        || source.verified_source_sequence != evidence.source_sequence
        || source.verified_observed_ms != evidence.observed_ms
        || intent.latest_start_ms < evidence.observed_ms
        || intent
            .latest_start_ms
            .checked_add(intent.duration_ms)
            .is_none_or(|end| end > evidence.valid_until_ms)
        || context.authority.command_end_ms > evidence.valid_until_ms
    {
        return Err("LIST-01 navigation exceeds its exact current Source read".into());
    }
    intent.validate_against_observation(evidence)?;
    Ok(())
}

fn validate_row_selection_purpose(
    context: &SubmitContext<'_>,
    primitive: &Primitive,
) -> Result<(), String> {
    let intent = context.intent;
    let evidence = &context.authority.evidence;
    let original = intent
        .binding_proof
        .as_ref()
        .ok_or("row input needs an original table viewport proof")?;
    let current = evidence
        .binding_proof
        .as_ref()
        .ok_or("row input needs current table viewport evidence")?;
    if evidence.purpose != ObservationPurpose::RowSelection
        || !matches!(
            primitive,
            Primitive::AxAction {
                action: AxActionKind::SetSelectedTrue
            }
        )
        || !original.supports_row_selection()
        || !current.supports_row_selection()
        || original.menu_scope.is_some()
        || current.menu_scope.is_some()
        || original.focus_scope.is_some()
        || current.focus_scope.is_some()
        || intent.owned_document_proof.is_some()
        || evidence.owned_document_proof.is_some()
        || !["focus", "layer", "binding", "authorization", "geometry"]
            .iter()
            .all(|name| evidence.dependencies.contains_key(*name))
    {
        return Err(
            "native AXSelected=true requires exact row-selection purpose and dependencies".into(),
        );
    }
    Ok(())
}

fn validate_focus_purpose(
    context: &SubmitContext<'_>,
    primitive: &Primitive,
) -> Result<(), String> {
    let original = context
        .intent
        .binding_proof
        .as_ref()
        .ok_or("missing focus input proof")?;
    let current = context
        .authority
        .evidence
        .binding_proof
        .as_ref()
        .ok_or("missing current focus proof")?;
    let focused = context.authority.evidence.purpose == ObservationPurpose::FocusedControl;
    if !focused {
        if original.focus_scope.is_some()
            || current.focus_scope.is_some()
            || matches!(primitive, Primitive::KeyPress { .. })
        {
            return Err("native key input requires focused-control evidence".into());
        }
        return Ok(());
    }
    let scope = original
        .focus_scope
        .as_ref()
        .ok_or("native key input requires actual focus scope")?;
    let fresh = current
        .focus_scope
        .as_ref()
        .ok_or("native key input requires current focus scope")?;
    if original.menu_scope.is_some()
        || current.menu_scope.is_some()
        || !original.same_instance(current)
        || scope.profile != FocusedKeyProfile::MacosAtomicSpecialKeyV1
        || scope.key != LayoutIndependentSpecialKey::Space
        || original.fingerprint.role != "AXCheckBox"
        || !matches!(primitive, Primitive::KeyPress { key, modifiers }
            if key == scope.key.canonical_name() && *modifiers == Modifiers::default())
        || fresh.context.verified_source_sequence < scope.context.verified_source_sequence
        || fresh.context.verified_observed_ms < scope.context.verified_observed_ms
        || ["focus", "layer", "binding", "authorization", "geometry"]
            .iter()
            .any(|name| !context.authority.evidence.dependencies.contains_key(*name))
    {
        return Err("native focused key profile, receiver or source provenance mismatch".into());
    }
    Ok(())
}

/// Value-level admission only. The native worker independently proves actual
/// AX relationships and the settled opener audit before selecting an item.
fn validate_menu_purpose(context: &SubmitContext<'_>, primitive: &Primitive) -> Result<(), String> {
    let intent = context.intent;
    let evidence = &context.authority.evidence;
    let original = intent
        .binding_proof
        .as_ref()
        .ok_or("native input needs a binding proof")?;
    let current = evidence
        .binding_proof
        .as_ref()
        .ok_or("native input needs current binding proof")?;
    match (evidence.purpose, &original.menu_scope, primitive) {
        (
            ObservationPurpose::MenuSelection,
            Some(MenuBindingScope::Item { opened_by, .. }),
            Primitive::AxAction {
                action: AxActionKind::Press,
            },
        ) => {
            if intent.attempt_id.as_deref() != Some(opened_by.attempt_id.as_str())
                || opened_by.intent_id == intent.intent_id
                || [
                    "focus",
                    "layer",
                    "binding",
                    "authorization",
                    "geometry",
                    "menu",
                ]
                .iter()
                .any(|name| !evidence.dependencies.contains_key(*name))
            {
                return Err("menu selection attempt or source provenance mismatch".into());
            }
        }
        (
            ObservationPurpose::TargetInput,
            Some(MenuBindingScope::Opener { .. }),
            Primitive::AxAction {
                action: AxActionKind::ShowMenu,
            },
        ) => {
            if intent.attempt_id.is_none() {
                return Err("menu opener attempt or source provenance mismatch".into());
            }
        }
        (ObservationPurpose::TargetInput | ObservationPurpose::WindowActivation, None, _) => {}
        _ => return Err("native observation purpose, menu scope and primitive differ".into()),
    }
    if !original.same_instance(current) {
        return Err("native menu proof identity changed".into());
    }
    // Current Source provenance may refresh while protected scope stays exact.
    let anchor = match &current.menu_scope {
        Some(MenuBindingScope::Opener { anchor, .. }) => Some(anchor),
        Some(MenuBindingScope::Item { context, .. }) => Some(&context.opener),
        None => None,
    };
    if anchor.is_some_and(|anchor| {
        anchor.verified_source_sequence != evidence.source_sequence
            || anchor.verified_observed_ms != evidence.observed_ms
    }) {
        return Err("current native menu source provenance mismatch".into());
    }
    let original_anchor = match &original.menu_scope {
        Some(MenuBindingScope::Opener { anchor, .. }) => Some(anchor),
        Some(MenuBindingScope::Item { context, .. }) => Some(&context.opener),
        None => None,
    };
    if original_anchor.zip(anchor).is_some_and(|(old, new)| {
        new.verified_source_sequence < old.verified_source_sequence
            || new.verified_observed_ms < old.verified_observed_ms
    }) {
        return Err("native menu source provenance regressed".into());
    }
    let ceiling = match &original.menu_scope {
        Some(MenuBindingScope::Opener {
            attempt_deadline_ms,
            ..
        }) => Some(*attempt_deadline_ms),
        Some(MenuBindingScope::Item { opened_by, .. }) => Some(opened_by.attempt_deadline_ms),
        None => None,
    };
    if ceiling.is_some_and(|ceiling| context.authority.command_end_ms > ceiling) {
        return Err("native menu command exceeds its owning attempt deadline".into());
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeProbeResponse {
    pub protocol_version: u32,
    pub kind: String,
    pub session_epoch: u64,
    pub request_id: String,
    pub outcome: String,
    pub reason: String,
    pub binding_digest: Option<String>,
    pub input_authorized: bool,
}

impl NativeProbeResponse {
    pub fn valid_for(&self, request: &NativeProbeRequest, epoch: u64) -> bool {
        self.protocol_version == 1
            && self.kind == "authority_probe"
            && self.session_epoch == epoch
            && self.request_id == request.request_id
            && !self.input_authorized
            && self.reason.len() <= 256
            && matches!(
                self.outcome.as_str(),
                "eligible"
                    | "rejected"
                    | "expired"
                    | "revoked"
                    | "stop_latched"
                    | "context_unresolved"
                    | "target_occluded"
            )
            && if self.outcome == "eligible" {
                self.binding_digest.as_deref() == Some(request.binding_digest.as_str())
            } else {
                self.binding_digest.is_none()
            }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::guard::submission::NativeSubmitResponse;
    use execution_core::backend::SubmissionAuthority;
    use interaction_contracts::desktop::{
        device::{ActionIntent, CoordinateSpace, ExecutionIntent, ExecutionObservation},
        ids::ObjectRef,
        message::Message,
        samples,
    };

    fn device_fingerprint(
        fingerprint: &interaction_contracts::desktop::binding::InstanceFingerprint,
    ) -> interaction_contracts::desktop::binding::DeviceContextFingerprint {
        interaction_contracts::desktop::binding::DeviceContextFingerprint {
            app: fingerprint.app.clone(),
            app_pid: fingerprint.app_pid,
            window_id: fingerprint.window_id.clone(),
            ancestor_roles: fingerprint.ancestor_roles.clone(),
            group: fingerprint.group.clone(),
            role: fingerprint.role.clone(),
            subrole: fingerprint.subrole.clone(),
            label: fingerprint.label.clone(),
            sibling_index: fingerprint.sibling_index,
            frame: fingerprint.frame,
        }
    }

    fn row_popup_request(stage: &str) -> NativeProbeRequest {
        use serde_json::json;

        let app = "com.lingxi.computer-user.mvp-fixture";
        let pid = 42;
        let window_id = "window-7";
        let rect = |x, y, width, height| json!({"x": x, "y": y, "width": width, "height": height});
        let popup_frame = rect(1000.0, 300.0, 160.0, 30.0);
        let popup_fingerprint = json!({
            "app": app,
            "app_pid": pid,
            "window_id": window_id,
            "ancestor_roles": ["AXWindow", "AXScrollArea"],
            "group": null,
            "role": "AXPopUpButton",
            "subrole": null,
            "label": "status",
            "sibling_index": 1,
            "frame": [1000, 300, 160, 30],
            "scroll_container": "preferences content"
        });
        let anchor = json!({
            "anchor_id": "row-popup-anchor-1",
            "source_session_id": "native-watch-1",
            "anchor_revision": 1,
            "process": {"pid": pid, "start_seconds": 100, "start_micros": 0},
            "origin_window_id": window_id,
            "origin_window_frame": rect(0.0, 0.0, 1200.0, 800.0),
            "popup_fingerprint": popup_fingerprint,
            "popup_frame": popup_frame,
            "verified_source_sequence": 8,
            "verified_observed_ms": 200,
            "continuity": "observed_lifetime"
        });
        let target = json!({
            "table_scope": {
                "scroll_path": [
                    {"role": "ax_scroll_area", "label": "Preferences content"},
                    {"role": "ax_scroll_area", "label": "Records"}
                ],
                "column_headers": ["Record", "Status", "Updated"]
            },
            "conditions": [{
                "column_name": "Record",
                "value": {"type": "text", "value": "North team record 03"}
            }]
        });
        let static_scope = json!({
            "kind": "row_popup_edit",
            "application": "Interaction Fixture",
            "profile_id": "list04-record-status-en-v1",
            "target": target,
            "value_column": "Status",
            "editor_semantic": "record-status-en",
            "editor_label": "Status",
            "allowed_choices": ["Open", "Reviewed"],
            "desired_choice": "Reviewed",
            "no_unrelated_rows": true,
            "no_unrelated_controls": true
        });

        let menu_frame = rect(995.0, 330.0, 180.0, 70.0);
        let menu_fingerprint = json!({
            "app": app,
            "app_pid": pid,
            "window_id": window_id,
            "ancestor_roles": ["AXWindow", "AXScrollArea", "AXPopUpButton"],
            "group": null,
            "role": "AXMenu",
            "subrole": null,
            "label": "",
            "sibling_index": 0,
            "frame": [995, 330, 180, 70],
            "scroll_container": null
        });
        let menu_context = json!({
            "context_id": "row-popup-menu-1",
            "source_session_id": "native-watch-1",
            "opener": anchor,
            "menu_fingerprint": menu_fingerprint,
            "menu_frame": menu_frame,
            "drawing_window": {
                "window_id": 101,
                "owner_pid": pid,
                "layer": 101,
                "frame": menu_frame
            }
        });
        let row_popup_scope = if stage == "opener" {
            json!({"kind": "opener", "anchor": anchor, "attempt_deadline_ms": 2500})
        } else {
            json!({
                "kind": "item",
                "context": menu_context,
                "opened_by": {
                    "attempt_id": "attempt-1",
                    "intent_id": "list04-open-1",
                    "attempt_deadline_ms": 2500
                }
            })
        };
        let (source_sequence, fingerprint, display_frame, row_popup_purpose, action, x, y) =
            if stage == "opener" {
                (
                    8,
                    popup_fingerprint.clone(),
                    popup_frame.clone(),
                    "row_popup_edit_open",
                    "ax_show_menu",
                    1080.0,
                    315.0,
                )
            } else {
                (
                    9,
                    json!({
                        "app": app,
                        "app_pid": pid,
                        "window_id": window_id,
                        "ancestor_roles": [
                            "AXWindow", "AXScrollArea", "AXPopUpButton", "AXMenu"
                        ],
                        "group": null,
                        "role": "AXMenuItem",
                        "subrole": null,
                        "label": "reviewed",
                        "sibling_index": 1,
                        "frame": [1000, 366, 170, 30],
                        "scroll_container": null
                    }),
                    rect(1000.0, 366.0, 170.0, 30.0),
                    "row_popup_edit_choice",
                    "ax_menu_press",
                    1085.0,
                    381.0,
                )
            };
        let row_popup_stage = if stage == "opener" {
            json!({"kind": "opener"})
        } else {
            json!({
                "kind": "choice",
                "menu_fingerprint": {
                    "app": app,
                    "app_pid": pid,
                    "window_id": window_id,
                    "ancestor_roles": ["AXWindow", "AXScrollArea", "AXPopUpButton"],
                    "group": null,
                    "role": "AXMenu",
                    "subrole": null,
                    "label": "",
                    "sibling_index": 0,
                    "frame": [995, 330, 180, 70]
                },
                "menu_frame": menu_frame,
                "drawing_window": {
                    "window_id": 101,
                    "owner_pid": pid,
                    "layer": 101,
                    "frame": menu_frame
                },
                "items": [
                    {
                        "fingerprint": {
                            "app": app,
                            "app_pid": pid,
                            "window_id": window_id,
                            "ancestor_roles": [
                                "AXWindow", "AXScrollArea", "AXPopUpButton", "AXMenu"
                            ],
                            "group": null,
                            "role": "AXMenuItem",
                            "subrole": null,
                            "label": "open",
                            "sibling_index": 0,
                            "frame": [1000, 330, 170, 30]
                        },
                        "frame": rect(1000.0, 330.0, 170.0, 30.0),
                        "label": "Open",
                        "direct_child": true,
                        "enabled": true,
                        "in_view": true
                    },
                    {
                        "fingerprint": {
                            "app": app,
                            "app_pid": pid,
                            "window_id": window_id,
                            "ancestor_roles": [
                                "AXWindow", "AXScrollArea", "AXPopUpButton", "AXMenu"
                            ],
                            "group": null,
                            "role": "AXMenuItem",
                            "subrole": null,
                            "label": "reviewed",
                            "sibling_index": 1,
                            "frame": [1000, 366, 170, 30]
                        },
                        "frame": rect(1000.0, 366.0, 170.0, 30.0),
                        "label": "Reviewed",
                        "direct_child": true,
                        "enabled": true,
                        "in_view": true
                    }
                ]
            })
        };
        let row_values = [
            "South team record",
            "West team record",
            "North team record 03",
            "East team record",
            "Central team record",
        ];
        let visible_rows: Vec<_> = row_values
            .iter()
            .enumerate()
            .map(|(index, label)| {
                json!({
                    "ax_index": index,
                    "frame": rect(220.0, 300.0 + index as f64 * 30.0, 780.0, 25.0),
                    "selected": index == 2,
                    "selector_values": [{"type": "text", "value": label}]
                })
            })
            .collect();
        let columns: Vec<_> = ["Record", "Status", "Updated"]
            .iter()
            .enumerate()
            .map(|(index, header)| {
                json!({
                    "ax_index": index,
                    "header": header,
                    "frame": rect(220.0 + index as f64 * 260.0, 270.0, 260.0, 1500.0)
                })
            })
            .collect();
        let witness: DeviceContextWitness = serde_json::from_value(json!({
            "scope": "row_popup_edit_v1",
            "stage": row_popup_stage,
            "app": {"bundle_id": app, "pid": pid},
            "window": {
                "window_id": window_id,
                "title": "interaction fixture",
                "frame": rect(0.0, 0.0, 1200.0, 800.0),
                "kind": "window",
                "modal": false,
                "owner_bundle_id": app
            },
            "table": {
                "role": "AXTable",
                "subrole": null,
                "label": "",
                "frame": rect(220.0, 270.0, 780.0, 1500.0)
            },
            "scroll_path": [
                {
                    "role": "AXScrollArea",
                    "subrole": null,
                    "label": "preferences content",
                    "frame": rect(180.0, 120.0, 1000.0, 650.0)
                },
                {
                    "role": "AXScrollArea",
                    "subrole": null,
                    "label": "records",
                    "frame": rect(210.0, 240.0, 800.0, 500.0)
                }
            ],
            "viewport_frame": rect(220.0, 270.0, 780.0, 180.0),
            "table_scope": target["table_scope"].clone(),
            "ordered_columns": columns,
            "selector_columns": [{
                "ax_index": 0,
                "header": "Record",
                "expected_value": {"type": "text", "value": "North team record 03"}
            }],
            "visible_rows": visible_rows,
            "status_cell": {
                "row_ax_index": 2,
                "column_ax_index": 1,
                "header": "Status",
                "frame": rect(480.0, 360.0, 260.0, 25.0),
                "value": {"type": "text", "value": "Open"}
            },
            "popup": {
                "fingerprint": {
                    "app": app,
                    "app_pid": pid,
                    "window_id": window_id,
                    "ancestor_roles": ["AXWindow", "AXScrollArea"],
                    "group": null,
                    "role": "AXPopUpButton",
                    "subrole": null,
                    "label": "status",
                    "sibling_index": 1,
                    "frame": [1000, 300, 160, 30]
                },
                "frame": popup_frame,
                "enabled": true,
                "in_view": true,
                "show_menu_action_available": true,
                "nearest_scroll_container": "preferences content",
                "current_value": {"type": "text", "value": "Open"}
            }
        }))
        .expect("valid bounded LIST-04 value-only witness");
        let source_proof: BindingProof = serde_json::from_value(json!({
            "binding": "record-status-en",
            "instance": "row-popup-target-instance",
            "snapshot_id": "row-popup-source-read",
            "environment_revision": 1,
            "layer_revision": 1,
            "fingerprint": fingerprint,
            "display_frame": display_frame,
            "continuity": {
                "kind": "read_scoped",
                "source_sequence": source_sequence,
                "context_digest": format!("bc1:{}", "a".repeat(64)),
                "scope": static_scope
            },
            "device_context": witness,
            "menu_scope": null,
            "focus_scope": null,
            "row_popup_scope": row_popup_scope
        }))
        .expect("valid LIST-04 proof DTO");
        let purpose: ObservationPurpose = serde_json::from_value(json!(row_popup_purpose))
            .expect("LIST-04 observation purpose is registered");
        NativeProbeRequest {
            request_id: "row-popup-request-1".into(),
            intent_id: if stage == "opener" {
                "list04-open-1".into()
            } else {
                "list04-choice-1".into()
            },
            attempt_id: Some("attempt-1".into()),
            task_id: "root-list04".into(),
            task_revision: 1,
            root_epoch: 1,
            permit: PermitRef {
                id: "permit-1".into(),
                generation: 1,
            },
            stop_seq: 1,
            guard_revision: 10,
            clock_domain: "macos/1/wall".into(),
            surface: SurfaceRef {
                id: "main".into(),
                epoch: 1,
            },
            evidence_id: "row-popup-evidence-1".into(),
            intent_evidence_id: "row-popup-evidence-1".into(),
            source_sequence,
            observed_ms: if stage == "opener" { 200 } else { 300 },
            valid_until_ms: 600,
            command_end_ms: 450,
            started_ms: 350,
            duration_ms: 100,
            latest_start_ms: 350,
            original_proof: source_proof.clone(),
            current_proof: source_proof.clone(),
            context_witness: source_proof.device_context.clone(),
            coordinate_space: None,
            execution_domain: None,
            purpose: Some(purpose),
            binding_digest: source_proof.fingerprint.digest(),
            dependencies: ["authorization", "binding", "focus", "geometry", "layer"]
                .into_iter()
                .chain((stage != "opener").then_some("menu"))
                .map(|key| (key.to_owned(), 1))
                .collect(),
            action,
            x,
            y,
            value: None,
            mouse: None,
            scroll: None,
            key: None,
        }
    }

    #[test]
    fn row_popup_native_requests_serialize_one_full_proof_under_the_8k_cap() {
        for stage in ["opener", "choice"] {
            let request = row_popup_request(stage);
            assert!(
                request.context_witness.validate().is_ok(),
                "{stage}: {:?}",
                request.context_witness.validate()
            );
            assert!(
                request.validate_wire_budget().is_ok(),
                "{stage}: {:?}",
                request.validate_wire_budget()
            );
            assert_eq!(request.original_proof, request.current_proof);

            let bytes = serde_json::to_vec(&request).unwrap();
            assert!(
                bytes.len() <= MAX_NATIVE_PROBE_REQUEST_BYTES,
                "{stage} LIST-04 request is {} bytes",
                bytes.len()
            );
            let atomic_submit =
                crate::guard::bounded_native_probe_command(&request, 7, "atomic_submit")
                    .expect("full LIST-04 atomic_submit envelope fits the guard record limit");
            let mut ndjson_line = serde_json::to_vec(&atomic_submit).unwrap();
            ndjson_line.push(b'\n');
            println!(
                "LIST-04 {stage}: witness={} bytes, probe={} bytes, atomic_submit NDJSON={} bytes including newline",
                serde_json::to_vec(&request.context_witness).unwrap().len(),
                bytes.len(),
                ndjson_line.len()
            );
            assert!(
                ndjson_line.len() as u64 <= crate::guard::RECORD_LIMIT,
                "{stage} LIST-04 atomic_submit line is {} bytes including newline",
                ndjson_line.len()
            );
            let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert!(value.get("row_popup_proof").is_some());
            assert!(value.get("original_proof").is_none());
            assert!(value.get("current_proof").is_none());
            assert_eq!(
                value["context_witness"],
                serde_json::to_value(&request.current_proof.device_context).unwrap()
            );

            let mut changed = request.clone();
            changed.current_proof.row_popup_scope = None;
            assert!(serde_json::to_vec(&changed).is_err());
        }
    }

    /// Keep synthetic Device proofs structurally aligned with their semantic
    /// fingerprint. These fixtures model value-only AX context; they do not
    /// derive or grant production authority.
    fn sync_device_context(proof: &mut BindingProof) {
        use interaction_contracts::desktop::binding::{
            DeviceContextApp, DeviceContextComposition, DeviceContextDrawingWindow,
            DeviceContextFocusRelation, DeviceContextMenuRelation, DeviceContextObject,
            DeviceContextScrollAncestor, DeviceContextWitness,
        };
        use interaction_contracts::desktop::source::LayerKind;

        let DeviceContextWitness::WholeStructureV1 {
            active_layer,
            window: old_window,
            target: old_target,
            ancestry: old_ancestry,
            siblings: old_siblings,
            scroll_ancestors: old_scroll_ancestors,
            ..
        } = &proof.device_context
        else {
            return;
        };
        let mut window = (**old_window).clone();
        let mut target = (**old_target).clone();
        let active_layer = active_layer.clone();
        let old_ancestry = old_ancestry.as_slice().to_vec();
        let old_siblings = old_siblings.as_slice().to_vec();
        let old_scroll_ancestors = old_scroll_ancestors.as_slice().to_vec();
        let fingerprint = &proof.fingerprint;

        let menu = match proof.menu_scope.as_ref() {
            Some(MenuBindingScope::Opener { anchor, .. }) => {
                Some(DeviceContextMenuRelation::OpenerAnchor {
                    origin_window_id: anchor.origin_window_id.clone(),
                    origin_window_frame: anchor.origin_window_frame,
                    opener_fingerprint: Box::new(device_fingerprint(&anchor.opener_fingerprint)),
                    continuity: anchor.continuity,
                })
            }
            Some(MenuBindingScope::Item { context, .. }) => {
                Some(DeviceContextMenuRelation::AnchoredMenu {
                    origin_window_id: context.opener.origin_window_id.clone(),
                    origin_window_frame: context.opener.origin_window_frame,
                    opener_fingerprint: Box::new(device_fingerprint(
                        &context.opener.opener_fingerprint,
                    )),
                    continuity: context.opener.continuity,
                    menu_fingerprint: Box::new(device_fingerprint(&context.menu_fingerprint)),
                    menu_frame: context.menu_frame,
                    drawing_window: DeviceContextDrawingWindow {
                        window_id: context.drawing_window.window_id,
                        owner_pid: context.drawing_window.owner_pid,
                        layer: context.drawing_window.layer,
                        frame: context.drawing_window.frame,
                    },
                })
            }
            None => None,
        };
        let focus = proof.focus_scope.as_ref().map(|scope| {
            let context = &scope.context;
            DeviceContextFocusRelation {
                origin_window_id: context.origin_window_id.clone(),
                origin_window_frame: context.origin_window_frame,
                target_fingerprint: device_fingerprint(&context.target_fingerprint),
                target_frame: context.target_frame,
                relation: context.relation,
                composition: match &context.composition {
                    interaction_contracts::desktop::source::CompositionState::Unknown => {
                        DeviceContextComposition::Unknown
                    }
                    interaction_contracts::desktop::source::CompositionState::NotApplicable => {
                        DeviceContextComposition::NotApplicable
                    }
                    interaction_contracts::desktop::source::CompositionState::Marked { .. } => {
                        DeviceContextComposition::Marked
                    }
                    interaction_contracts::desktop::source::CompositionState::Unmarked {
                        ..
                    } => DeviceContextComposition::Unmarked,
                },
            }
        });

        let context_window_frame = menu
            .as_ref()
            .map(|relation| match relation {
                DeviceContextMenuRelation::OpenerAnchor {
                    origin_window_frame,
                    ..
                }
                | DeviceContextMenuRelation::AnchoredMenu {
                    origin_window_frame,
                    ..
                } => *origin_window_frame,
            })
            .or_else(|| focus.as_ref().map(|relation| relation.origin_window_frame));
        window.window_id = fingerprint.window_id.clone();
        window.owner_bundle_id = fingerprint.app.clone();
        if let Some(frame) = context_window_frame {
            window.frame = frame;
        }

        let mut ancestry = Vec::with_capacity(fingerprint.ancestor_roles.len());
        for (index, role) in fingerprint.ancestor_roles.iter().enumerate() {
            let descriptor = if index == 0 && role == "AXWindow" {
                DeviceContextObject {
                    role: role.clone(),
                    subrole: Some("AXStandardWindow".into()),
                    label: window.title.clone().unwrap_or_default(),
                    frame: window.frame,
                }
            } else if let Some(MenuBindingScope::Item { context, .. }) = proof.menu_scope.as_ref() {
                match role.as_str() {
                    "AXMenuButton" | "AXPopUpButton" => DeviceContextObject {
                        role: role.clone(),
                        subrole: context.opener.opener_fingerprint.subrole.clone(),
                        label: context.opener.opener_fingerprint.label.clone(),
                        frame: context.opener.opener_frame,
                    },
                    "AXMenu" => DeviceContextObject {
                        role: role.clone(),
                        subrole: context.menu_fingerprint.subrole.clone(),
                        label: context.menu_fingerprint.label.clone(),
                        frame: context.menu_frame,
                    },
                    _ => old_ancestry
                        .iter()
                        .find(|object| object.role == *role)
                        .cloned()
                        .unwrap_or_else(|| synthetic_ancestor(role, fingerprint, window.frame)),
                }
            } else {
                old_ancestry
                    .iter()
                    .find(|object| object.role == *role)
                    .cloned()
                    .unwrap_or_else(|| synthetic_ancestor(role, fingerprint, window.frame))
            };
            ancestry.push(descriptor);
        }
        if ancestry.is_empty() && window.kind == LayerKind::Window {
            window.frame = proof.display_frame;
        }

        target.object = DeviceContextObject {
            role: fingerprint.role.clone(),
            subrole: fingerprint.subrole.clone(),
            label: fingerprint.label.clone(),
            frame: proof.display_frame,
        };
        target.group = fingerprint.group.clone();
        let target_sibling_index = fingerprint.sibling_index as usize;
        let mut siblings = old_siblings;
        assert!(target_sibling_index < siblings.len());
        siblings[target_sibling_index] = target.object.clone();
        let nearest_labelled_group_ancestry_index = ancestry
            .iter()
            .enumerate()
            .rev()
            .find(|(_, object)| object.role == "AXGroup" && !object.label.is_empty())
            .map(|(index, _)| index as u8);
        let scroll_ancestors = ancestry
            .iter()
            .enumerate()
            .filter(|(_, object)| object.role == "AXScrollArea")
            .map(|(index, _)| DeviceContextScrollAncestor {
                ancestry_index: index as u8,
                state: old_scroll_ancestors
                    .iter()
                    .find(|old| old.ancestry_index as usize == index)
                    .and_then(|old| old.state.clone()),
            })
            .collect();
        proof.device_context = DeviceContextWitness::WholeStructureV1 {
            table_column: None,
            app: Box::new(DeviceContextApp {
                bundle_id: fingerprint.app.clone(),
                pid: fingerprint.app_pid,
            }),
            active_layer,
            window: Box::new(window),
            target: Box::new(target),
            sibling_parent_ancestry_index: ancestry.len().checked_sub(1).map(|n| n as u8),
            ancestry,
            siblings,
            target_sibling_index: target_sibling_index as u16,
            nearest_labelled_group_ancestry_index,
            scroll_ancestors,
            menu: menu.map(Box::new),
            focus: focus.map(Box::new),
        };
    }

    fn synthetic_ancestor(
        role: &str,
        fingerprint: &interaction_contracts::desktop::binding::InstanceFingerprint,
        frame: interaction_contracts::desktop::source::Rect,
    ) -> interaction_contracts::desktop::binding::DeviceContextObject {
        interaction_contracts::desktop::binding::DeviceContextObject {
            role: role.into(),
            subrole: None,
            label: if role == "AXGroup" {
                fingerprint.group.clone().unwrap_or_default()
            } else {
                String::new()
            },
            frame,
        }
    }

    fn key_fixture() -> (ActionIntent, SubmissionAuthority, Primitive) {
        use interaction_contracts::desktop::binding::FocusedControlScope;
        use interaction_contracts::desktop::source::{
            CompositionState, FocusContext, FocusRelation, KernelProcessIdentity,
            SourceKeyboardContext,
        };
        let (mut intent, mut authority, _) = fixture();
        let proof = intent.binding_proof.as_mut().unwrap();
        proof.fingerprint.role = "AXCheckBox".into();
        let origin_window_frame = match &proof.device_context {
            DeviceContextWitness::WholeStructureV1 { window, .. } => window.frame,
            DeviceContextWitness::TableViewportV1 { window, .. } => window.frame,
            DeviceContextWitness::TableViewportScrollV1 { window, .. } => window.frame,
            DeviceContextWitness::RowPopupEditV1 { window, .. } => window.frame,
            DeviceContextWitness::RowRevisitNavigationV1 { window, .. } => window.frame,
            DeviceContextWitness::ModalParentActivationV1 { context } => context.parent.frame,
            DeviceContextWitness::ModalSheetV1 { context } => context.sheet.window.frame,
            DeviceContextWitness::WindowRootV1 { window, .. } => window.frame,
            DeviceContextWitness::BackgroundAxV1 { source, .. } => {
                source.window.origin_window_frame
            }
            DeviceContextWitness::Unsupported { .. } => {
                panic!("focused key fixture needs an actual Source window context")
            }
        };
        proof.focus_scope = Some(FocusedControlScope {
            profile: FocusedKeyProfile::MacosAtomicSpecialKeyV1,
            key: LayoutIndependentSpecialKey::Space,
            context: FocusContext {
                source_session_id: "actual-watch".into(),
                session_epoch: 7,
                process: KernelProcessIdentity {
                    pid: proof.fingerprint.app_pid,
                    start_seconds: 1,
                    start_micros: 0,
                },
                origin_window_id: proof.fingerprint.window_id.clone(),
                origin_window_frame,
                target_instance: proof.instance.clone(),
                target_fingerprint: proof.fingerprint.clone(),
                target_frame: proof.display_frame,
                focused_instance: proof.instance.clone(),
                relation: FocusRelation::ExactControl,
                composition: CompositionState::NotApplicable,
                keyboard: SourceKeyboardContext {
                    selected_input_source: None,
                    underlying_keyboard_layout: None,
                    keyboard_type: None,
                    caps_lock: Some(false),
                },
                verified_source_sequence: authority.evidence.source_sequence,
                verified_observed_ms: authority.evidence.observed_ms,
            },
        });
        sync_device_context(proof);
        intent.attempt_id = Some("focused-attempt".into());
        intent.dependencies.insert("geometry".into(), 1);
        intent.binding_fingerprint = Some(proof.fingerprint.digest());
        let primitive = Primitive::KeyPress {
            key: "Space".into(),
            modifiers: Modifiers::default(),
        };
        intent.steps[0].primitive = primitive.clone();
        authority.evidence.purpose = ObservationPurpose::FocusedControl;
        authority.evidence.binding_proof = intent.binding_proof.clone();
        authority.evidence.dependencies = intent.dependencies.clone();
        (intent, authority, primitive)
    }

    #[test]
    fn focused_key_wire_preserves_actual_focus_identity_and_has_only_key_payload() {
        let (intent, authority, primitive) = key_fixture();
        let request = NativeProbeRequest::build(
            "key".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        let expected_witness = request.context_witness.clone();
        let wire = serde_json::to_value(&request).unwrap();
        assert_eq!(wire["action"], "key_press");
        assert_eq!(wire["key"]["name"], "Space");
        assert_eq!(
            wire["key"]["modifiers"],
            serde_json::to_value(Modifiers::default()).unwrap()
        );
        assert_eq!(
            wire["original_proof"]["focus_scope"],
            wire["current_proof"]["focus_scope"]
        );
        assert_eq!(
            wire["original_proof"]["focus_scope"]["profile"],
            "macos_atomic_special_key_v1"
        );
        assert!(
            wire.get("mouse").is_none()
                && wire.get("scroll").is_none()
                && wire.get("value").is_none()
        );
        assert_eq!(
            wire["context_witness"],
            serde_json::to_value(expected_witness).unwrap()
        );
        assert!(wire["original_proof"].get("device_context").is_none());
        assert!(wire["current_proof"].get("device_context").is_none());
    }

    #[test]
    fn focused_key_accepts_forward_source_reads_only_for_the_same_actual_receiver() {
        let (intent, mut authority, primitive) = key_fixture();
        assert_eq!(
            intent.binding_proof.as_ref().unwrap().continuity.kind,
            ObjectIdentityContinuity::NotificationCovered
        );
        let fresh_sequence = authority.evidence.source_sequence + 1;
        let current = authority.evidence.binding_proof.as_mut().unwrap();
        current.environment_revision += 1;
        current.snapshot_id =
            interaction_contracts::desktop::ids::RequestId::new("snap-key-forward").unwrap();
        current.continuity.source_sequence = fresh_sequence;
        let focus = &mut current.focus_scope.as_mut().unwrap().context;
        focus.verified_source_sequence += 1;
        focus.verified_observed_ms += 1;
        authority.evidence.source_sequence = focus.verified_source_sequence;
        authority.evidence.observed_ms = focus.verified_observed_ms;
        assert!(
            NativeProbeRequest::build(
                "key".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: authority.clone()
                },
                &primitive,
                0,
                100,
                7
            )
            .is_ok()
        );
        authority
            .evidence
            .binding_proof
            .as_mut()
            .unwrap()
            .focus_scope
            .as_mut()
            .unwrap()
            .context
            .process
            .start_micros += 1;
        assert!(
            NativeProbeRequest::build(
                "key".into(),
                &SubmitContext {
                    intent: &intent,
                    authority
                },
                &primitive,
                0,
                100,
                7
            )
            .is_err()
        );
    }

    #[test]
    fn focused_key_transport_receipt_distinguishes_unknown_return_clock() {
        use crate::guard::submission::NativeSubmitResponse;
        let (intent, authority, primitive) = key_fixture();
        let request = NativeProbeRequest::build(
            "key".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        let mut receipt = serde_json::json!({
            "protocol_version": 1, "kind": "atomic_submit", "session_epoch": 7,
            "request_id": "key", "outcome": "applied", "reason": "actual key pair returned",
            "submitted": true, "committed_ms": 110, "returned_ms": 112,
            "binding_digest": request.binding_digest,
        });
        let known: NativeSubmitResponse = serde_json::from_value(receipt.clone()).unwrap();
        assert!(known.valid_for(&request, 7));

        let mut applied_missing = receipt.clone();
        applied_missing
            .as_object_mut()
            .unwrap()
            .remove("returned_ms");
        let applied_missing: NativeSubmitResponse =
            serde_json::from_value(applied_missing).unwrap();
        assert!(!applied_missing.valid_for(&request, 7));
        let mut applied_null = receipt.clone();
        applied_null["returned_ms"] = serde_json::Value::Null;
        let applied_null: NativeSubmitResponse = serde_json::from_value(applied_null).unwrap();
        assert!(!applied_null.valid_for(&request, 7));

        receipt["outcome"] = serde_json::json!("unknown");
        let mut unknown_missing = receipt.clone();
        unknown_missing
            .as_object_mut()
            .unwrap()
            .remove("returned_ms");
        let unknown_missing: NativeSubmitResponse =
            serde_json::from_value(unknown_missing).unwrap();
        assert!(unknown_missing.valid_for(&request, 7));
        receipt["returned_ms"] = serde_json::Value::Null;
        let unknown_null: NativeSubmitResponse = serde_json::from_value(receipt.clone()).unwrap();
        assert!(unknown_null.valid_for(&request, 7));

        receipt["returned_ms"] = serde_json::json!(109);
        let reversed: NativeSubmitResponse = serde_json::from_value(receipt.clone()).unwrap();
        assert!(!reversed.valid_for(&request, 7));

        receipt["returned_ms"] = serde_json::json!(u64::MAX);
        let overflow: NativeSubmitResponse = serde_json::from_value(receipt.clone()).unwrap();
        assert!(!overflow.valid_for(&request, 7));

        receipt["returned_ms"] = serde_json::Value::Null;
        receipt["binding_digest"] = serde_json::json!("fp1:foreign-context");
        let foreign_context: NativeSubmitResponse = serde_json::from_value(receipt).unwrap();
        assert!(!foreign_context.valid_for(&request, 7));
    }

    #[test]
    fn focused_key_rejects_wrong_purpose_receiver_provenance_profile_and_payload() {
        for change in 0..14 {
            let (mut intent, mut authority, mut primitive) = key_fixture();
            match change {
                0 => authority.evidence.purpose = ObservationPurpose::TargetInput,
                1 => authority.evidence.purpose = ObservationPurpose::WindowActivation,
                2 => authority.evidence.purpose = ObservationPurpose::MenuSelection,
                3 => intent.attempt_id = None,
                4 => {
                    primitive = Primitive::TypeText { text: " ".into() };
                    intent.steps[0].primitive = primitive.clone();
                }
                5 => {
                    primitive = Primitive::KeyPress {
                        key: "Return".into(),
                        modifiers: Default::default(),
                    };
                    intent.steps[0].primitive = primitive.clone();
                    intent
                        .binding_proof
                        .as_mut()
                        .unwrap()
                        .focus_scope
                        .as_mut()
                        .unwrap()
                        .key = LayoutIndependentSpecialKey::Return;
                    authority.evidence.binding_proof = intent.binding_proof.clone();
                }
                6 => {
                    if let Primitive::KeyPress { modifiers, .. } = &mut primitive {
                        modifiers.command = true;
                    }
                    intent.steps[0].primitive = primitive.clone();
                }
                7 => {
                    authority
                        .evidence
                        .binding_proof
                        .as_mut()
                        .unwrap()
                        .focus_scope
                        .as_mut()
                        .unwrap()
                        .context
                        .process
                        .start_seconds += 1
                }
                8 => {
                    authority
                        .evidence
                        .binding_proof
                        .as_mut()
                        .unwrap()
                        .focus_scope
                        .as_mut()
                        .unwrap()
                        .context
                        .keyboard
                        .caps_lock = Some(true)
                }
                9 => {
                    authority
                        .evidence
                        .binding_proof
                        .as_mut()
                        .unwrap()
                        .focus_scope
                        .as_mut()
                        .unwrap()
                        .context
                        .source_session_id = "another-watch".into()
                }
                10 => {
                    authority
                        .evidence
                        .binding_proof
                        .as_mut()
                        .unwrap()
                        .focus_scope
                        .as_mut()
                        .unwrap()
                        .context
                        .verified_source_sequence += 1
                }
                11 => intent.steps[0].offset_ms = 1,
                12 => {
                    intent.binding_proof.as_mut().unwrap().focus_scope = None;
                    authority.evidence.binding_proof = intent.binding_proof.clone();
                }
                _ => {
                    authority.evidence.dependencies.remove("geometry");
                    intent.dependencies.remove("geometry");
                }
            }
            assert!(
                NativeProbeRequest::build(
                    "key".into(),
                    &SubmitContext {
                        intent: &intent,
                        authority
                    },
                    &primitive,
                    0,
                    100,
                    7
                )
                .is_err(),
                "mutation {change} cannot authorize native key input"
            );
        }
    }

    fn menu_fixture() -> (ActionIntent, SubmissionAuthority, Primitive) {
        use interaction_contracts::desktop::binding::MenuOpeningRef;
        use interaction_contracts::desktop::source::{
            KernelProcessIdentity, MenuAnchorContinuity, MenuContext, MenuDrawingWindow,
            MenuOpenerAnchor, Rect,
        };
        let (mut intent, mut authority, primitive) = fixture();
        let proof = intent.binding_proof.as_mut().unwrap();
        let mut opener = proof.fingerprint.clone();
        opener.role = "AXMenuButton".into();
        opener.group = None;
        opener.label = "opener".into();
        opener.subrole = None;
        opener.scroll_container = None;
        let anchor = MenuOpenerAnchor {
            anchor_id: "anchor".into(),
            source_session_id: "source-watch".into(),
            anchor_revision: 1,
            process: KernelProcessIdentity {
                pid: opener.app_pid,
                start_seconds: 1,
                start_micros: 0,
            },
            origin_window_id: opener.window_id.clone(),
            origin_window_frame: Rect {
                x: 0.0,
                y: 0.0,
                width: 800.0,
                height: 600.0,
            },
            opener_instance: ObjectRef::new("opener").unwrap(),
            opener_fingerprint: opener.clone(),
            opener_frame: proof.display_frame,
            verified_source_sequence: authority.evidence.source_sequence,
            verified_observed_ms: authority.evidence.observed_ms,
            continuity: MenuAnchorContinuity::DirectRead,
        };
        let mut menu = opener;
        menu.role = "AXMenu".into();
        menu.label = "".into();
        menu.ancestor_roles.push("AXMenuButton".into());
        let context = MenuContext {
            context_id: "menu-context".into(),
            source_session_id: "source-watch".into(),
            opener: anchor,
            menu_instance: ObjectRef::new("menu").unwrap(),
            menu_fingerprint: menu.clone(),
            menu_frame: proof.display_frame,
            drawing_window: MenuDrawingWindow {
                window_id: 9999,
                owner_pid: menu.app_pid,
                layer: 101,
                frame: proof.display_frame,
            },
        };
        proof.fingerprint = menu;
        proof.fingerprint.role = "AXMenuItem".into();
        proof.fingerprint.label = "choice".into();
        proof.fingerprint.ancestor_roles.push("AXMenu".into());
        proof.menu_scope = Some(MenuBindingScope::Item {
            context,
            opened_by: MenuOpeningRef {
                attempt_id: interaction_contracts::desktop::ids::AttemptId::new("menu-attempt")
                    .unwrap(),
                intent_id: "opening-input".into(),
                attempt_deadline_ms: 5000,
            },
        });
        sync_device_context(proof);
        intent.attempt_id = Some("menu-attempt".into());
        intent.dependencies.insert("menu".into(), 1);
        intent.dependencies.insert("geometry".into(), 1);
        authority.evidence.dependencies = intent.dependencies.clone();
        intent.binding_fingerprint = Some(proof.fingerprint.digest());
        authority.evidence.binding_proof = intent.binding_proof.clone();
        authority.evidence.purpose = ObservationPurpose::MenuSelection;
        (intent, authority, primitive)
    }

    #[test]
    fn menu_selection_wire_preserves_attempt_and_fixed_root_proof() {
        let (intent, authority, primitive) = menu_fixture();
        let request = NativeProbeRequest::build(
            "menu".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        let wire = serde_json::to_value(request).unwrap();
        assert_eq!(wire["action"], "ax_menu_press");
        assert_eq!(wire["attempt_id"], "menu-attempt");
        assert_eq!(wire["original_proof"]["menu_scope"]["kind"], "item");
        assert_eq!(
            wire["original_proof"]["fingerprint"]["window_id"],
            wire["original_proof"]["menu_scope"]["context"]["opener"]["origin_window_id"]
        );
        assert!(
            wire.get("mouse").is_none()
                && wire.get("scroll").is_none()
                && wire.get("value").is_none()
        );
    }

    #[test]
    fn menu_selection_rejects_purpose_primitive_attempt_session_and_context_mixing() {
        for change in 0..11 {
            let (mut intent, mut authority, mut primitive) = menu_fixture();
            match change {
                0 => authority.evidence.purpose = ObservationPurpose::TargetInput,
                1 => authority.evidence.purpose = ObservationPurpose::WindowActivation,
                2 => intent.attempt_id = Some("another-attempt".into()),
                3 => {
                    primitive = Primitive::Scroll { dx: 0, dy: -40 };
                    intent.steps[0].primitive = primitive.clone();
                }
                4 => {
                    intent.binding_proof.as_mut().unwrap().menu_scope = None;
                    authority.evidence.binding_proof = intent.binding_proof.clone();
                }
                5 => authority.evidence.session_epoch += 1,
                change => {
                    let Some(MenuBindingScope::Item { context, .. }) = authority
                        .evidence
                        .binding_proof
                        .as_mut()
                        .unwrap()
                        .menu_scope
                        .as_mut()
                    else {
                        unreachable!()
                    };
                    match change {
                        6 => context.context_id = "replacement-menu".into(),
                        7 => context.opener.anchor_id = "replacement-anchor".into(),
                        8 => {
                            context.source_session_id = "replacement-source".into();
                            context.opener.source_session_id = "replacement-source".into();
                        }
                        9 => {
                            context.menu_frame.width += 1.0;
                            context.menu_fingerprint.frame[2] += 1;
                            context.drawing_window.frame = context.menu_frame;
                        }
                        _ => context.drawing_window.window_id += 1,
                    }
                }
            }
            assert!(
                NativeProbeRequest::build(
                    "menu".into(),
                    &SubmitContext {
                        intent: &intent,
                        authority
                    },
                    &primitive,
                    0,
                    100,
                    7
                )
                .is_err(),
                "accepted mutation {change}"
            );
        }
    }

    #[test]
    fn menu_selection_accepts_only_monotonic_current_source_provenance() {
        let (intent, mut authority, primitive) = menu_fixture();
        authority.evidence.source_sequence += 1;
        authority.evidence.observed_ms += 1;
        authority.evidence.observation_id = "fresh-menu".into();
        assert_eq!(
            intent.binding_proof.as_ref().unwrap().continuity.kind,
            ObjectIdentityContinuity::NotificationCovered
        );
        let fresh_sequence = authority.evidence.source_sequence;
        let current_proof = authority.evidence.binding_proof.as_mut().unwrap();
        current_proof.environment_revision += 1;
        current_proof.snapshot_id =
            interaction_contracts::desktop::ids::RequestId::new("snap-menu-forward").unwrap();
        current_proof.continuity.source_sequence = fresh_sequence;
        let Some(MenuBindingScope::Item { context, .. }) = authority
            .evidence
            .binding_proof
            .as_mut()
            .unwrap()
            .menu_scope
            .as_mut()
        else {
            unreachable!()
        };
        context.opener.verified_source_sequence = authority.evidence.source_sequence;
        context.opener.verified_observed_ms = authority.evidence.observed_ms;
        assert!(
            NativeProbeRequest::build(
                "menu".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: authority.clone()
                },
                &primitive,
                0,
                100,
                7
            )
            .is_ok()
        );
        let Some(MenuBindingScope::Item { context, .. }) = authority
            .evidence
            .binding_proof
            .as_mut()
            .unwrap()
            .menu_scope
            .as_mut()
        else {
            unreachable!()
        };
        context.opener.verified_source_sequence += 1;
        assert!(
            NativeProbeRequest::build(
                "menu".into(),
                &SubmitContext {
                    intent: &intent,
                    authority
                },
                &primitive,
                0,
                100,
                7
            )
            .is_err()
        );
    }

    #[test]
    fn scoped_opener_authorizes_only_show_menu_with_its_owning_attempt() {
        for action in [AxActionKind::ShowMenu, AxActionKind::Press] {
            let (mut intent, mut authority, _) = menu_fixture();
            let proof = intent.binding_proof.as_mut().unwrap();
            let Some(MenuBindingScope::Item { context, opened_by }) = proof.menu_scope.take()
            else {
                unreachable!()
            };
            let anchor = context.opener;
            proof.instance = anchor.opener_instance.clone();
            proof.fingerprint = anchor.opener_fingerprint.clone();
            proof.display_frame = anchor.opener_frame;
            proof.menu_scope = Some(MenuBindingScope::Opener {
                anchor,
                attempt_deadline_ms: opened_by.attempt_deadline_ms,
            });
            sync_device_context(proof);
            intent.binding_fingerprint = Some(proof.fingerprint.digest());
            authority.evidence.binding_proof = intent.binding_proof.clone();
            authority.evidence.purpose = ObservationPurpose::TargetInput;
            let primitive = Primitive::AxAction {
                action: action.clone(),
            };
            intent.steps[0].primitive = primitive.clone();
            let result = NativeProbeRequest::build(
                "opener".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            );
            if action == AxActionKind::ShowMenu {
                assert_eq!(result.unwrap().action, "ax_show_menu");
            } else {
                assert!(result.is_err());
            }
        }
    }
    #[test]
    fn clicks_preserve_every_button_and_modifier_combination_with_fixed_point_proof() {
        for button in [MouseButton::Left, MouseButton::Right, MouseButton::Middle] {
            for mask in 0..16 {
                let (mut intent, authority, _) = fixture();
                let (x, y) = intent
                    .binding_proof
                    .as_ref()
                    .unwrap()
                    .display_frame
                    .center();
                let modifiers = Modifiers {
                    shift: mask & 1 != 0,
                    control: mask & 2 != 0,
                    option: mask & 4 != 0,
                    command: mask & 8 != 0,
                };
                let primitive = Primitive::Click {
                    button,
                    x: x as i32,
                    y: y as i32,
                    modifiers,
                };
                intent.steps[0].primitive = primitive.clone();
                let request = NativeProbeRequest::build(
                    "click".into(),
                    &SubmitContext {
                        intent: &intent,
                        authority: authority.clone(),
                    },
                    &primitive,
                    0,
                    100,
                    7,
                )
                .unwrap();
                assert_eq!(request.action, "click");
                let mouse = request.mouse.unwrap();
                assert_eq!(mouse.button, button);
                assert_eq!(mouse.modifiers, modifiers);
                assert_eq!(
                    (request.x, request.y),
                    (f64::from(x as i32), f64::from(y as i32))
                );
            }
        }
        let (mut intent, authority, _) = fixture();
        let primitive = Primitive::Click {
            button: MouseButton::Left,
            x: 100_000,
            y: 100_000,
            modifiers: Modifiers::default(),
        };
        intent.steps[0].primitive = primitive.clone();
        assert!(
            NativeProbeRequest::build(
                "outside".into(),
                &SubmitContext {
                    intent: &intent,
                    authority
                },
                &primitive,
                0,
                100,
                7
            )
            .is_err()
        );
    }
    #[test]
    fn scroll_wire_is_bounded_and_requires_the_scroll_area_proof() {
        for (role, dx, dy, accepted) in [
            ("AXScrollArea", -120, 120, true),
            ("AXScrollArea", 0, -1, true),
            ("AXScrollArea", 0, 0, false),
            ("AXScrollArea", 121, 1, false),
            ("AXScrollArea", 1, -121, false),
            ("AXButton", 0, 10, false),
        ] {
            let (mut intent, mut authority, _) = fixture();
            let proof = intent.binding_proof.as_mut().unwrap();
            proof.fingerprint.role = role.into();
            sync_device_context(proof);
            intent.binding_fingerprint =
                Some(intent.binding_proof.as_ref().unwrap().fingerprint.digest());
            authority.evidence.binding_proof = intent.binding_proof.clone();
            let primitive = Primitive::Scroll { dx, dy };
            intent.steps[0].primitive = primitive.clone();
            let result = NativeProbeRequest::build(
                "scroll".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            );
            assert_eq!(result.is_ok(), accepted, "{role}: {dx}/{dy}");
            if let Ok(request) = result {
                assert_eq!(request.action, "scroll");
                assert_eq!(
                    (request.x, request.y),
                    request.original_proof.display_frame.center()
                );
                let wire = serde_json::to_value(request).unwrap();
                assert_eq!(wire["scroll"], serde_json::json!({"dx": dx, "dy": dy}));
                assert!(wire.get("mouse").is_none() && wire.get("value").is_none());
            }
        }
    }

    #[test]
    fn scroll_point_uses_the_same_integer_center_as_atomic_position() {
        let (mut intent, mut authority, _) = fixture();
        let proof = intent.binding_proof.as_mut().unwrap();
        proof.fingerprint.role = "AXScrollArea".into();
        proof.display_frame.x += 0.25;
        proof.display_frame.width += 0.5;
        proof.fingerprint.frame = [
            proof.display_frame.x,
            proof.display_frame.y,
            proof.display_frame.width,
            proof.display_frame.height,
        ]
        .map(|v| v.round() as i64);
        sync_device_context(proof);
        intent.binding_fingerprint = Some(proof.fingerprint.digest());
        authority.evidence.binding_proof = intent.binding_proof.clone();
        let (x, y) = intent
            .binding_proof
            .as_ref()
            .unwrap()
            .display_frame
            .center();
        let primitive = Primitive::Scroll { dx: 0, dy: -120 };
        intent.steps[0].primitive = primitive.clone();
        let request = NativeProbeRequest::build(
            "rounded".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        assert_eq!((request.x, request.y), (x.round(), y.round()));
    }

    #[test]
    fn pointer_move_wire_has_no_button_payload_and_rejects_outside_or_editor_points() {
        for (role, outside, valid) in [
            ("AXScrollArea", false, true),
            ("AXButton", false, true),
            ("AXTextField", false, false),
            ("AXScrollArea", true, false),
        ] {
            let (mut intent, mut authority, _) = fixture();
            let proof = intent.binding_proof.as_mut().unwrap();
            proof.fingerprint.role = role.into();
            sync_device_context(proof);
            let (x, y) = proof.display_frame.center();
            intent.binding_fingerprint = Some(proof.fingerprint.digest());
            authority.evidence.binding_proof = intent.binding_proof.clone();
            let primitive = Primitive::PointerPosition {
                x: if outside { 100000 } else { x.round() as i32 },
                y: y.round() as i32,
            };
            intent.steps[0].primitive = primitive.clone();
            let result = NativeProbeRequest::build(
                "move".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            );
            assert_eq!(result.is_ok(), valid);
            if let Ok(request) = result {
                let wire = serde_json::to_value(request).unwrap();
                assert_eq!(wire["action"], "pointer_move");
                assert!(
                    wire.get("mouse").is_none()
                        && wire.get("scroll").is_none()
                        && wire.get("value").is_none()
                );
            }
        }
    }

    #[test]
    fn show_menu_requires_a_menu_control_and_carries_no_pointer_payload() {
        for role in ["AXMenuButton", "AXPopUpButton", "AXButton", "AXMenuItem"] {
            let (mut intent, mut authority, _) = fixture();
            let proof = intent.binding_proof.as_mut().unwrap();
            proof.fingerprint.role = role.into();
            sync_device_context(proof);
            intent.binding_fingerprint =
                Some(intent.binding_proof.as_ref().unwrap().fingerprint.digest());
            authority.evidence.binding_proof = intent.binding_proof.clone();
            let primitive = Primitive::AxAction {
                action: AxActionKind::ShowMenu,
            };
            intent.steps[0].primitive = primitive.clone();
            let result = NativeProbeRequest::build(
                "menu".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            );
            assert_eq!(
                result.is_ok(),
                ["AXMenuButton", "AXPopUpButton"].contains(&role)
            );
            if let Ok(request) = result {
                assert_eq!(request.action, "ax_show_menu");
                let wire = serde_json::to_value(request).unwrap();
                assert!(
                    wire.get("scroll").is_none()
                        && wire.get("mouse").is_none()
                        && wire.get("value").is_none()
                );
            }
        }
    }

    fn fixture() -> (ActionIntent, SubmissionAuthority, Primitive) {
        let messages = samples::all();
        let mut intent = messages
            .iter()
            .find_map(|(_, e)| match &e.message {
                Message::SubmitIntent(r) => match &r.intent {
                    ExecutionIntent::Native { intent } => Some(intent.as_ref().clone()),
                    ExecutionIntent::Browser { .. } => None,
                },
                _ => None,
            })
            .unwrap();
        let mut evidence = messages
            .iter()
            .find_map(|(_, e)| match &e.message {
                Message::Observation(ExecutionObservation::Native { observation }) => {
                    Some(observation.as_ref().clone())
                }
                _ => None,
            })
            .unwrap();
        let primitive = Primitive::AxAction {
            action: AxActionKind::Press,
        };
        intent.steps[0].primitive = primitive.clone();
        intent.session_epoch = 7;
        intent.surface.epoch = 7;
        let proof = intent.binding_proof.as_mut().unwrap();
        proof.fingerprint.role = "AXButton".into();
        proof.fingerprint.group = None;
        proof.fingerprint.ancestor_roles = vec!["AXWindow".into()];
        sync_device_context(proof);
        intent.binding_fingerprint = Some(proof.fingerprint.digest());
        evidence.binding_proof = intent.binding_proof.clone();
        evidence.session_epoch = 7;
        evidence.surface = intent.surface.clone();
        evidence.clock_domain = "macos/7/wall".into();
        let authority = SubmissionAuthority {
            permit: intent.permit.clone(),
            stop_seq: 5,
            valid_until_ms: 200,
            command_end_ms: 200,
            evidence,
        };
        (intent, authority, primitive)
    }

    fn modal_compiler_fixture_entries() -> Vec<serde_json::Value> {
        serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../contracts/desktop-v1/native-binding/modal-fixtures.json"
        )))
        .expect("the eight frozen modal compiler proofs are valid JSON")
    }

    fn modal_probe_from_compiler_fixture(
        index: usize,
    ) -> (
        NativeProbeRequest,
        ActionIntent,
        SubmissionAuthority,
        Primitive,
        u64,
        serde_json::Value,
    ) {
        use interaction_contracts::desktop::device::CoordinateSpace;

        let compiler_fixture = modal_compiler_fixture_entries()
            .get(index)
            .cloned()
            .expect("modal compiler fixture index is in range");
        let proof: interaction_contracts::desktop::binding::BindingProof =
            serde_json::from_value(compiler_fixture["proof"].clone())
                .expect("modal fixture contains its actual compiler BindingProof");
        proof.validate().expect("compiler proof validates");
        let purpose: ObservationPurpose =
            serde_json::from_value(compiler_fixture["purpose"].clone())
                .expect("modal fixture purpose is a closed device purpose");
        let target_ref = compiler_fixture["target_ref"]
            .as_str()
            .expect("modal fixture target reference")
            .to_owned();
        let source_sequence = compiler_fixture["source_sequence"]
            .as_u64()
            .expect("modal fixture source sequence");
        let observed_ms = compiler_fixture["source_observed_ms"]
            .as_u64()
            .expect("modal fixture observation time");
        let task_id = compiler_fixture["profile"]["task_id"]
            .as_str()
            .expect("modal fixture frozen task id")
            .to_owned();
        let primitive = match purpose {
            ObservationPurpose::ModalButton | ObservationPurpose::ModalCategoryChoice => {
                Primitive::AxAction {
                    action: AxActionKind::Press,
                }
            }
            ObservationPurpose::ModalCategoryOpen => Primitive::AxAction {
                action: AxActionKind::ShowMenu,
            },
            _ => panic!("unexpected purpose in the frozen MODAL fixture: {purpose:?}"),
        };
        let attempt_id = match proof.modal_scope.as_ref() {
            Some(ModalBindingScope::CategoryChoice { opened_by, .. }) => {
                opened_by.attempt_id.as_str().to_owned()
            }
            _ => format!("modal-attempt-{index}"),
        };
        let dependency_names: &[&str] = if purpose == ObservationPurpose::ModalCategoryChoice {
            &[
                "authorization",
                "binding",
                "focus",
                "geometry",
                "layer",
                "menu",
            ]
        } else {
            &["authorization", "binding", "focus", "geometry", "layer"]
        };
        let dependencies: BTreeMap<String, u64> = dependency_names
            .iter()
            .map(|name| ((*name).to_owned(), 1))
            .collect();

        let (mut intent, mut authority, _) = fixture();
        // The compiler fixtures' Source session is epoch 2. Category stages
        // carry that provenance in their immutable popup anchor; button
        // stages intentionally do not, so use the fixture's declared session
        // epoch rather than the generic sample's epoch 7.
        let session_epoch = match proof.modal_scope.as_ref() {
            Some(ModalBindingScope::CategoryOpener { anchor, .. }) => anchor.session_epoch,
            Some(ModalBindingScope::CategoryChoice { context, .. }) => context.opener.session_epoch,
            Some(ModalBindingScope::Button) => 2,
            None => panic!("MODAL compiler proof must carry its dedicated scope"),
        };
        intent.session_epoch = session_epoch;
        intent.surface.epoch = session_epoch;
        intent.intent_id = format!("modal-native-intent-{index}");
        intent.attempt_id = Some(attempt_id);
        intent.task_id = task_id;
        intent.task_revision = 1;
        intent.root_epoch = 1;
        intent.execution_domain = ExecutionDomain::ForegroundNative;
        intent.coordinate_space = CoordinateSpace::DisplayPoints;
        intent.target_ref = target_ref.clone();
        intent.binding_proof = Some(proof.clone());
        intent.binding_fingerprint = Some(proof.fingerprint.digest());
        intent.dependencies = dependencies.clone();
        intent.evidence_id = format!("modal-native-evidence-{index}");
        intent.latest_start_ms = observed_ms + 20;
        intent.duration_ms = 10;
        assert!(!intent.steps.is_empty(), "sample intent has a native step");
        intent.steps.truncate(1);
        intent.steps[0].offset_ms = 0;
        intent.steps[0].primitive = primitive.clone();

        let evidence = &mut authority.evidence;
        evidence.observation_id = intent.evidence_id.clone();
        evidence.session_epoch = intent.session_epoch;
        evidence.surface = intent.surface.clone();
        evidence.target_ref = target_ref;
        evidence.clock_domain = format!("macos/{}/wall", intent.session_epoch);
        evidence.source_sequence = source_sequence;
        evidence.observed_ms = observed_ms;
        evidence.valid_until_ms = observed_ms + 100;
        evidence.freshness = SourceFreshness::Verified;
        evidence.execution_domain = ExecutionDomain::ForegroundNative;
        evidence.purpose = purpose;
        evidence.binding_proof = Some(proof);
        evidence.owned_document_proof = None;
        evidence.dependencies = dependencies;
        authority.permit = intent.permit.clone();
        authority.valid_until_ms = observed_ms + 25;
        authority.command_end_ms = observed_ms + 25;

        let now_ms = observed_ms + 16;
        let request = NativeProbeRequest::build(
            format!("modal-native-request-{index}"),
            &SubmitContext {
                intent: &intent,
                authority: authority.clone(),
            },
            &primitive,
            7,
            now_ms,
            intent.session_epoch,
        )
        .unwrap_or_else(|error| panic!("compiled MODAL fixture {index} did not build: {error}"));
        (
            request,
            intent,
            authority,
            primitive,
            now_ms,
            compiler_fixture,
        )
    }

    #[test]
    fn all_eight_compiled_modal_proofs_use_one_compact_proof_and_fit_atomic_submit() {
        use serde_json::Value;

        let fixtures = modal_compiler_fixture_entries();
        assert_eq!(
            fixtures.len(),
            8,
            "the frozen MODAL denominator has eight stages"
        );
        let expected = [
            ("MODAL-01", "button", "modal_button"),
            ("MODAL-01", "button", "modal_button"),
            ("MODAL-02", "category_open", "modal_category_open"),
            ("MODAL-02", "category_choice", "modal_category_choice"),
            ("MODAL-02", "category_open", "modal_category_open"),
            ("MODAL-02", "category_choice", "modal_category_choice"),
            ("MODAL-03", "button", "modal_button"),
            ("MODAL-03", "button", "modal_button"),
        ];

        for (index, (fixture, (task_id, stage, purpose))) in
            fixtures.iter().zip(expected).enumerate()
        {
            assert_eq!(fixture["profile"]["task_id"], task_id);
            assert_eq!(fixture["stage"], stage);
            assert_eq!(fixture["purpose"], purpose);
            let (request, intent, _, _, _, compiler_fixture) =
                modal_probe_from_compiler_fixture(index);
            assert!(request.modal_shape_valid(), "fixture {index}");
            request
                .validate_wire_budget()
                .unwrap_or_else(|error| panic!("fixture {index}: {error}"));
            assert_eq!(request.original_proof, request.current_proof);
            assert_eq!(
                request.purpose,
                Some(serde_json::from_value(compiler_fixture["purpose"].clone()).unwrap())
            );
            assert_eq!(
                request.source_sequence,
                compiler_fixture["source_sequence"].as_u64().unwrap()
            );
            assert_eq!(
                request.observed_ms,
                compiler_fixture["source_observed_ms"].as_u64().unwrap()
            );
            assert_eq!(
                request.original_proof.binding.as_str(),
                compiler_fixture["target_ref"].as_str().unwrap()
            );
            assert_eq!(
                request.original_proof.modal_target_semantic(),
                compiler_fixture["target_ref"].as_str()
            );
            assert_eq!(
                intent.target_ref,
                compiler_fixture["target_ref"].as_str().unwrap()
            );
            assert_eq!(
                intent.task_id,
                compiler_fixture["profile"]["task_id"].as_str().unwrap()
            );
            assert_eq!(
                request.original_proof.device_context,
                serde_json::from_value(compiler_fixture["proof"]["device_context"].clone())
                    .expect("compiler DeviceContextWitness")
            );
            assert_eq!(
                request.action,
                match purpose {
                    "modal_button" => "ax_press",
                    "modal_category_open" => "ax_show_menu",
                    "modal_category_choice" => "ax_menu_press",
                    _ => unreachable!(),
                }
            );

            let bytes = serde_json::to_vec(&request).unwrap();
            assert!(
                bytes.len() <= MAX_NATIVE_PROBE_REQUEST_BYTES,
                "fixture {index} native probe is {} bytes",
                bytes.len()
            );
            let atomic_submit =
                crate::guard::bounded_native_probe_command(&request, 7, "atomic_submit")
                    .expect("the compact modal request fits a full atomic_submit record");
            let envelope_probe = atomic_submit
                .get("probe")
                .expect("atomic_submit retains the validated compact probe");
            assert!(envelope_probe.get("modal_proof").is_some());
            assert!(envelope_probe.get("original_proof").is_none());
            assert!(envelope_probe.get("current_proof").is_none());
            assert_eq!(
                envelope_probe["context_witness"],
                serde_json::to_value(&request.context_witness).unwrap()
            );
            let mut ndjson_line = serde_json::to_vec(&atomic_submit).unwrap();
            ndjson_line.push(b'\n');
            assert!(
                ndjson_line.len() <= MAX_NATIVE_PROBE_REQUEST_BYTES,
                "fixture {index} atomic_submit NDJSON is {} bytes including newline",
                ndjson_line.len()
            );
            assert!(ndjson_line.len() as u64 <= crate::guard::RECORD_LIMIT);

            let value: Value = serde_json::from_slice(&bytes).unwrap();
            assert!(value.get("modal_proof").is_some(), "fixture {index}");
            assert!(value.get("context_witness").is_some(), "fixture {index}");
            assert!(value.get("original_proof").is_none(), "fixture {index}");
            assert!(value.get("current_proof").is_none(), "fixture {index}");
            assert!(
                value.get("row_selection_proof").is_none(),
                "fixture {index}"
            );
            assert!(value.get("row_popup_proof").is_none(), "fixture {index}");
            for key in [
                "binding",
                "instance",
                "snapshot_id",
                "environment_revision",
                "layer_revision",
                "fingerprint",
                "display_frame",
                "continuity",
                "menu_scope",
                "focus_scope",
                "modal_scope",
            ] {
                assert!(
                    value["modal_proof"].get(key).is_some(),
                    "fixture {index} compact modal proof omitted {key}"
                );
            }
            assert_eq!(
                value["modal_proof"]["binding"],
                compiler_fixture["proof"]["binding"]
            );
            assert_eq!(
                value["modal_proof"]["modal_scope"],
                compiler_fixture["proof"]["modal_scope"]
            );
            assert_eq!(
                value["context_witness"],
                compiler_fixture["proof"]["device_context"]
            );
            let serialized = String::from_utf8(bytes).unwrap();
            assert_eq!(serialized.matches("\"modal_proof\"").count(), 1);
            assert_eq!(serialized.matches("\"context_witness\"").count(), 1);
        }
    }

    #[test]
    fn modal_compact_wire_rejects_stage_purpose_attempt_and_current_proof_mismatch() {
        let (mut wrong_stage, button_intent, button_authority, _, button_now, _) =
            modal_probe_from_compiler_fixture(0);
        wrong_stage.purpose = Some(ObservationPurpose::ModalCategoryOpen);
        assert!(!wrong_stage.modal_shape_valid());
        assert!(serde_json::to_vec(&wrong_stage).is_err());
        let wrong_stage_build = NativeProbeRequest::build(
            "modal-wrong-stage".into(),
            &SubmitContext {
                intent: &button_intent,
                authority: {
                    let mut mismatched = button_authority;
                    mismatched.evidence.purpose = ObservationPurpose::ModalCategoryOpen;
                    mismatched
                },
            },
            &Primitive::AxAction {
                action: AxActionKind::ShowMenu,
            },
            7,
            button_now,
            button_intent.session_epoch,
        );
        assert!(wrong_stage_build.is_err());

        let (mut wrong_attempt, intent, authority, primitive, now_ms, _) =
            modal_probe_from_compiler_fixture(3);
        wrong_attempt.attempt_id = Some("different-modal-attempt".into());
        assert!(!wrong_attempt.modal_shape_valid());
        assert!(serde_json::to_vec(&wrong_attempt).is_err());

        let mut mismatched_intent = intent;
        mismatched_intent.attempt_id = Some("different-modal-attempt".into());
        let result = NativeProbeRequest::build(
            "modal-wrong-attempt".into(),
            &SubmitContext {
                intent: &mismatched_intent,
                authority,
            },
            &primitive,
            7,
            now_ms,
            mismatched_intent.session_epoch,
        );
        assert!(
            result.is_err(),
            "choice action must match its opener attempt"
        );

        let (mut wrong_current, _, _, _, _, _) = modal_probe_from_compiler_fixture(0);
        let (other_compiled_proof, ..) = modal_probe_from_compiler_fixture(1);
        wrong_current.current_proof = other_compiled_proof.current_proof.clone();
        wrong_current.context_witness = wrong_current.current_proof.device_context.clone();
        assert_ne!(wrong_current.original_proof, wrong_current.current_proof);
        assert!(!wrong_current.modal_shape_valid());
        assert!(serde_json::to_vec(&wrong_current).is_err());
    }

    fn window_root_fixture() -> (ActionIntent, SubmissionAuthority, Primitive) {
        use interaction_contracts::desktop::binding::{
            derive_window_root_binding_evidence, instance_fingerprint,
        };
        use interaction_contracts::desktop::source::StructureSnapshot;
        // Unit-only projection: this synthetic fixture adds GlobalFocus facts
        // for WindowRoot tests; the preserved raw Source capture has none.
        let snapshot: StructureSnapshot = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
        )))
        .unwrap();
        snapshot.validate().unwrap();
        let scope = &snapshot
            .table_scope_search
            .as_ref()
            .unwrap()
            .requested_scope;
        let window_id = &snapshot.window_context.as_ref().unwrap().origin_window_id;
        let root = snapshot
            .objects
            .iter()
            .find(|object| object.parent.is_none() && &object.window_id == window_id)
            .unwrap();
        let derived = derive_window_root_binding_evidence(&snapshot, root, scope).unwrap();
        let (mut intent, mut authority, _) = fixture();
        let proof = intent.binding_proof.as_mut().unwrap();
        proof.instance = root.instance_ref.clone();
        proof.snapshot_id = snapshot.snapshot_id.clone();
        proof.fingerprint = instance_fingerprint(&snapshot, root);
        proof.display_frame = root.frame;
        proof.continuity = derived.continuity;
        proof.device_context = derived.device_context;
        proof.menu_scope = None;
        proof.focus_scope = None;
        proof.validate().unwrap();
        intent.binding_fingerprint = Some(proof.fingerprint.digest());
        intent.session_epoch = snapshot.session_epoch;
        intent.surface = snapshot.surface.clone();
        intent.dependencies = BTreeMap::from([("authorization".into(), 1), ("window".into(), 1)]);
        intent.latest_start_ms = snapshot.observed_ms + 100;
        let primitive = Primitive::ActivateWindow {
            app: snapshot.app.bundle_id.clone(),
        };
        intent.steps[0].primitive = primitive.clone();
        let evidence = &mut authority.evidence;
        evidence.binding_proof = intent.binding_proof.clone();
        evidence.target_ref = intent.target_ref.clone();
        evidence.session_epoch = snapshot.session_epoch;
        evidence.surface = snapshot.surface.clone();
        evidence.clock_domain = snapshot.clock_domain;
        evidence.source_sequence = snapshot.source_sequence;
        evidence.observed_ms = snapshot.observed_ms;
        evidence.valid_until_ms = snapshot.observed_ms + 500;
        evidence.freshness = SourceFreshness::Verified;
        evidence.purpose = ObservationPurpose::WindowActivation;
        evidence.dependencies = intent.dependencies.clone();
        authority.valid_until_ms = snapshot.observed_ms + 100;
        authority.command_end_ms = snapshot.observed_ms + intent.duration_ms;
        intent.validate().unwrap();
        authority.evidence.validate().unwrap();
        (intent, authority, primitive)
    }

    fn modal_parent_activation_fixture() -> (ActionIntent, SubmissionAuthority, Primitive) {
        use interaction_contracts::desktop::{
            binding::{DeviceContextApp, InstanceFingerprint},
            ids::{BindingRef, RequestId},
            modal::{MODAL_FIXTURE_BUNDLE_ID, ModalAxModalState},
            modal_activation::ModalActivationCensus,
            modal_activation_binding::{
                DeviceContextModalActivationParent, DeviceContextModalActivationSheet,
                DeviceContextModalParentActivationV1, ModalParentActivationBindingEvidence,
                ModalParentActivationBindingScope, modal_parent_activation_context_digest,
            },
            source::{KernelProcessIdentity, LayerKind, ObjectIdentityContinuity, Rect},
            task::{AllowedModalScope, ModalBackgroundPolicy},
        };

        let parent_frame = Rect {
            x: 10.0,
            y: 20.0,
            width: 800.0,
            height: 600.0,
        };
        let scope = ModalParentActivationBindingScope {
            allowed_scope: AllowedModalScope::DismissNotice {
                application: "Interaction Fixture".into(),
                modal: "Important Notice".into(),
                control: "OK".into(),
                background: ModalBackgroundPolicy::Unchanged,
                no_unrelated_controls: true,
            },
            parent_window_id: "window-7".into(),
        };
        let device_context = DeviceContextModalParentActivationV1 {
            app: DeviceContextApp {
                bundle_id: MODAL_FIXTURE_BUNDLE_ID.into(),
                pid: 42,
            },
            source_session_id: "modal-source-session".into(),
            session_epoch: 7,
            process: KernelProcessIdentity {
                pid: 42,
                start_seconds: 100,
                start_micros: 0,
            },
            parent: DeviceContextModalActivationParent {
                window_id: "window-7".into(),
                frame: parent_frame,
                z_index: 1,
                kind: LayerKind::Window,
                modal: false,
            },
            sheet: DeviceContextModalActivationSheet {
                window_id: "window-8".into(),
                parent_window_id: "window-7".into(),
                frame: Rect {
                    x: 200.0,
                    y: 200.0,
                    width: 400.0,
                    height: 300.0,
                },
                z_index: 0,
                kind: LayerKind::Sheet,
                modal: true,
                ax_modal: ModalAxModalState::False,
            },
            census: ModalActivationCensus {
                complete: true,
                scanned_nodes: 2,
                interactive_controls: 1,
                matching_scope_controls: 1,
                secure_nodes: 0,
            },
            verified_source_sequence: 8,
            verified_observed_ms: 200,
        };
        let mut evidence = ModalParentActivationBindingEvidence {
            binding: BindingRef::new("native-window").unwrap(),
            instance: ObjectRef::new("modal-parent-instance").unwrap(),
            fingerprint: InstanceFingerprint {
                app: MODAL_FIXTURE_BUNDLE_ID.into(),
                app_pid: 42,
                window_id: "window-7".into(),
                ancestor_roles: Vec::new(),
                group: None,
                role: "AXWindow".into(),
                subrole: Some("AXStandardWindow".into()),
                label: String::new(),
                sibling_index: 0,
                frame: [10, 20, 800, 600],
                scroll_container: None,
            },
            display_frame: parent_frame,
            snapshot_id: RequestId::new("modal-parent-snapshot").unwrap(),
            source_sequence: 8,
            identity_continuity: ObjectIdentityContinuity::ReadScoped,
            scope,
            device_context,
            context_digest: String::new(),
        };
        evidence.context_digest = modal_parent_activation_context_digest(&evidence).unwrap();
        evidence.validate().unwrap();
        let proof = evidence
            .to_binding_proof(BindingRef::new("modal-parent").unwrap(), 1, 1)
            .unwrap();

        let (mut intent, mut authority, _) = fixture();
        let primitive = Primitive::ActivateWindow {
            app: MODAL_FIXTURE_BUNDLE_ID.into(),
        };
        intent.intent_id = "modal-parent-activation-intent".into();
        intent.attempt_id = Some("modal-parent-activation-attempt".into());
        intent.root_epoch = 1;
        intent.session_epoch = 7;
        intent.execution_domain = ExecutionDomain::ForegroundNative;
        intent.surface.epoch = 7;
        intent.target_ref = "modal-parent".into();
        intent.binding_proof = Some(proof.clone());
        intent.binding_fingerprint = Some(proof.fingerprint.digest());
        intent.coordinate_space = CoordinateSpace::DisplayPoints;
        intent.dependencies = BTreeMap::from([("authorization".into(), 1), ("window".into(), 1)]);
        intent.evidence_id = "modal-parent-activation-evidence".into();
        intent.latest_start_ms = 210;
        intent.duration_ms = 10;
        intent.steps.truncate(1);
        intent.steps[0].offset_ms = 0;
        intent.steps[0].primitive = primitive.clone();

        let observation = &mut authority.evidence;
        observation.binding_proof = Some(proof);
        observation.target_ref = intent.target_ref.clone();
        observation.observation_id = intent.evidence_id.clone();
        observation.session_epoch = 7;
        observation.surface = intent.surface.clone();
        observation.clock_domain = "macos/7/wall".into();
        observation.source_sequence = 8;
        observation.observed_ms = 200;
        observation.valid_until_ms = 400;
        observation.freshness = SourceFreshness::Verified;
        observation.purpose = ObservationPurpose::WindowActivation;
        observation.execution_domain = ExecutionDomain::ForegroundNative;
        observation.dependencies = intent.dependencies.clone();
        authority.valid_until_ms = 210;
        authority.command_end_ms = 210;
        intent.validate().unwrap();
        authority.evidence.validate().unwrap();
        (intent, authority, primitive)
    }

    fn row_revisit_navigation_fixture() -> (ActionIntent, SubmissionAuthority, Primitive) {
        use interaction_contracts::desktop::{
            binding::{
                RowRevisitNavigationBindingScope, derive_row_revisit_navigation_binding_evidence,
            },
            row_revisit::{
                RowRevisitNavigationCensus, RowRevisitPage, RowRevisitReadIdentity,
                RowRevisitScope, RowRevisitSourceProjection,
            },
            source::StructureSnapshot,
            task::{
                ExpectedValue, RowColumnConditionSpec, RowContainerRole, RowContainerScope,
                RowTableScope, RowTargetSpec,
            },
        };

        let mut snapshot_wire: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
        )))
        .unwrap();
        snapshot_wire["table_scope_search"]["requested_scope"]["scroll_path"][1]["label"] =
            serde_json::Value::String("已保存视图".into());
        snapshot_wire["table_scope_search"]["requested_scope"]["column_headers"] =
            serde_json::json!(["条目"]);
        snapshot_wire["table_scope_search"]["candidates"][0]["scroll_path"][1]["label"] =
            serde_json::Value::String("已保存视图".into());
        snapshot_wire["table_scope_search"]["candidates"][0]["column_headers"] =
            serde_json::json!(["条目"]);
        for object in snapshot_wire["objects"].as_array_mut().unwrap() {
            if object["role"] == "AXScrollArea" && object["description"] == "归档" {
                object["description"] = serde_json::Value::String("已保存视图".into());
            }
        }
        let viewport = &mut snapshot_wire["table_viewports"][0];
        viewport["columns"][0]["header"] = serde_json::Value::String("条目".into());
        for (index, row) in viewport["visible_rows"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .enumerate()
        {
            row["selected"] = serde_json::Value::Bool(index == 0);
            for cell in row["cells"].as_array_mut().unwrap() {
                cell["column_header"] = serde_json::Value::String("条目".into());
                if index == 0 {
                    cell["value"] = serde_json::json!({
                        "type": "text", "value": "季度回顾 01"
                    });
                }
            }
        }
        let snapshot: StructureSnapshot = serde_json::from_value(snapshot_wire).unwrap();
        let target = RowTargetSpec {
            table_scope: RowTableScope {
                scroll_path: vec![
                    RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "偏好设置内容".into(),
                    },
                    RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "已保存视图".into(),
                    },
                ],
                column_headers: vec!["条目".into()],
            },
            conditions: vec![RowColumnConditionSpec {
                column_name: "条目".into(),
                value: ExpectedValue::Text {
                    value: "季度回顾 01".into(),
                },
            }],
        };
        let revisit_scope = RowRevisitScope::list01_saved_views_zh(target.clone()).unwrap();
        let window = snapshot.window_context.clone().unwrap();
        let home = snapshot
            .objects
            .iter()
            .find(|object| object.title.as_deref() == Some("设置"))
            .unwrap();
        let away = snapshot
            .objects
            .iter()
            .find(|object| object.title.as_deref() == Some("概览"))
            .unwrap();
        let window_root = home.parent.as_ref().unwrap();
        let direct_child_count = snapshot
            .objects
            .iter()
            .filter(|object| {
                object.window_id == window.origin_window_id
                    && object.parent.as_ref() == Some(window_root)
            })
            .count();
        let projection = RowRevisitSourceProjection {
            profile_id: revisit_scope.profile_id.clone(),
            target: revisit_scope.target.clone(),
            read: RowRevisitReadIdentity {
                snapshot_id: snapshot.snapshot_id.clone(),
                session_epoch: snapshot.session_epoch,
                surface: snapshot.surface.clone(),
                clock_domain: snapshot.clock_domain.clone(),
                source_sequence: snapshot.source_sequence,
                observed_ms: snapshot.observed_ms,
                identity_boundary: snapshot.identity_boundary.clone().unwrap(),
                window,
            },
            navigation_census: RowRevisitNavigationCensus {
                complete: true,
                scanned_nodes: u8::try_from(direct_child_count).unwrap(),
                matching_home: 1,
                matching_away: 1,
                radio_controls: 2,
                secure_nodes: 0,
            },
            home_instance_ref: home.instance_ref.clone(),
            away_instance_ref: away.instance_ref.clone(),
            current_page: RowRevisitPage::Home,
        };
        let navigation_proof = projection
            .transition_for_current_page(&revisit_scope, &snapshot)
            .unwrap();
        let navigation_scope =
            RowRevisitNavigationBindingScope::from_navigation_proof(&navigation_proof).unwrap();
        let binding_evidence = derive_row_revisit_navigation_binding_evidence(
            &snapshot,
            &projection,
            &navigation_proof,
            &navigation_scope,
            snapshot.observed_ms + 1,
            2_000,
        )
        .unwrap();
        let proof = binding_evidence.to_binding_proof(1, 1).unwrap();
        proof.validate().unwrap();
        let primitive = Primitive::AxAction {
            action: AxActionKind::Press,
        };
        let (mut intent, mut authority, _) = fixture();
        intent.intent_id = "row-revisit-navigation-intent".into();
        intent.attempt_id = Some("row-revisit-navigation-attempt".into());
        intent.task_id = "LIST-01".into();
        intent.task_revision = 1;
        intent.root_epoch = 1;
        intent.session_epoch = snapshot.session_epoch;
        intent.surface = snapshot.surface.clone();
        intent.target_ref = proof.binding.as_str().into();
        intent.binding_fingerprint = Some(proof.fingerprint.digest());
        intent.binding_proof = Some(proof.clone());
        intent.execution_domain = ExecutionDomain::ForegroundNative;
        intent.coordinate_space = CoordinateSpace::DisplayPoints;
        intent.dependencies = BTreeMap::from([
            ("authorization".into(), 1),
            ("binding".into(), 1),
            ("focus".into(), 1),
            ("geometry".into(), 1),
            ("layer".into(), 1),
        ]);
        intent.evidence_id = "row-revisit-navigation-evidence".into();
        intent.latest_start_ms = snapshot.observed_ms + 10;
        intent.duration_ms = 10;
        intent.steps.truncate(1);
        intent.steps[0].offset_ms = 0;
        intent.steps[0].primitive = primitive.clone();

        let observation = &mut authority.evidence;
        observation.binding_proof = Some(proof);
        observation.target_ref = intent.target_ref.clone();
        observation.observation_id = intent.evidence_id.clone();
        observation.session_epoch = snapshot.session_epoch;
        observation.surface = snapshot.surface.clone();
        observation.clock_domain = snapshot.clock_domain.clone();
        observation.source_sequence = snapshot.source_sequence;
        observation.observed_ms = snapshot.observed_ms;
        observation.valid_until_ms = snapshot.observed_ms + 100;
        observation.freshness = SourceFreshness::Verified;
        observation.purpose = ObservationPurpose::RowRevisitNavigation;
        observation.execution_domain = ExecutionDomain::ForegroundNative;
        observation.dependencies = intent.dependencies.clone();
        authority.valid_until_ms = snapshot.observed_ms + 10;
        authority.command_end_ms = snapshot.observed_ms + 10;
        intent.validate().unwrap();
        authority.evidence.validate().unwrap();
        (intent, authority, primitive)
    }

    #[test]
    fn row_revisit_navigation_compacts_one_proof_and_rejects_stale_or_unpinned_requests() {
        let (intent, authority, primitive) = row_revisit_navigation_fixture();
        let request = NativeProbeRequest::build(
            "row-revisit-navigation-request".into(),
            &SubmitContext {
                intent: &intent,
                authority: authority.clone(),
            },
            &primitive,
            1,
            authority.evidence.observed_ms,
            intent.session_epoch,
        )
        .unwrap();
        assert!(request.row_revisit_navigation_shape_valid());
        assert_eq!(request.action, "ax_press");
        assert_eq!(
            request.purpose,
            Some(ObservationPurpose::RowRevisitNavigation)
        );
        assert_eq!((request.x, request.y), (0.0, 0.0));
        assert!(
            serde_json::to_vec(&request.context_witness).unwrap().len()
                <= MAX_ROW_REVISIT_NAVIGATION_WITNESS_BYTES
        );
        assert!(serde_json::to_vec(&request).unwrap().len() <= MAX_NATIVE_PROBE_REQUEST_BYTES);
        let wire = serde_json::to_value(&request).unwrap();
        assert!(wire.get("row_revisit_proof").is_some());
        assert!(wire.get("original_proof").is_none());
        assert!(wire.get("current_proof").is_none());
        assert_eq!(wire["row_revisit_proof"]["binding"], "page-overview-zh");
        assert_eq!(wire["purpose"], "row_revisit_navigation");
        assert_eq!(
            wire["context_witness"]["scope"],
            "row_revisit_navigation_v1"
        );

        let receipt = NativeSubmitResponse {
            protocol_version: 1,
            kind: "atomic_submit".into(),
            session_epoch: intent.session_epoch,
            request_id: request.request_id.clone(),
            outcome: "applied".into(),
            reason: "ok".into(),
            submitted: true,
            committed_ms: Some(request.started_ms),
            returned_ms: Some(request.started_ms + 1),
            binding_digest: Some(request.binding_digest.clone()),
            row_trace: None,
            ax_trace: Some(crate::guard::submission::NativeAxTrace {
                primitive: crate::guard::submission::NativeAxTracePrimitive::AxPress,
                ax_call_count: 1,
                ax_error_code: Some(0),
                clock_domain:
                    crate::guard::submission::NativeAxTraceClockDomain::DispatchTimeUptime,
                call_started_uptime_ns: Some(100),
                call_finished_uptime_ns: Some(101),
            }),
            background_ax_trace: None,
        };
        assert!(receipt.valid_for(&request, intent.session_epoch));
        let mut missing_press_trace = receipt.clone();
        missing_press_trace.ax_trace = None;
        assert!(!missing_press_trace.valid_for(&request, intent.session_epoch));
        let mut repeated_press_trace = receipt.clone();
        repeated_press_trace
            .ax_trace
            .as_mut()
            .unwrap()
            .ax_call_count = 2;
        assert!(!repeated_press_trace.valid_for(&request, intent.session_epoch));

        let mut wrong_purpose = authority.clone();
        wrong_purpose.evidence.purpose = ObservationPurpose::TargetInput;
        assert!(
            NativeProbeRequest::build(
                "row-revisit-wrong-purpose".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: wrong_purpose,
                },
                &primitive,
                1,
                authority.evidence.observed_ms,
                intent.session_epoch,
            )
            .is_err()
        );

        let mut missing_attempt = intent.clone();
        missing_attempt.attempt_id = None;
        assert!(
            NativeProbeRequest::build(
                "row-revisit-missing-attempt".into(),
                &SubmitContext {
                    intent: &missing_attempt,
                    authority: authority.clone(),
                },
                &primitive,
                1,
                authority.evidence.observed_ms,
                intent.session_epoch,
            )
            .is_err()
        );

        let mut empty_attempt = intent.clone();
        empty_attempt.attempt_id = Some(String::new());
        assert!(
            NativeProbeRequest::build(
                "row-revisit-empty-attempt".into(),
                &SubmitContext {
                    intent: &empty_attempt,
                    authority: authority.clone(),
                },
                &primitive,
                1,
                authority.evidence.observed_ms,
                intent.session_epoch,
            )
            .is_err()
        );

        let mut stale = authority.clone();
        stale.evidence.observed_ms += 1;
        assert!(
            NativeProbeRequest::build(
                "row-revisit-stale-read".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: stale,
                },
                &primitive,
                1,
                authority.evidence.observed_ms + 1,
                intent.session_epoch,
            )
            .is_err()
        );

        let proof = intent.binding_proof.as_ref().unwrap();
        let configured_target = (proof.fingerprint.app_pid, proof.fingerprint.app.clone());
        let configured_window = proof.fingerprint.window_id.as_str();
        assert!(
            crate::backend::native::row_revisit_navigation_matches_configured_target(
                proof,
                &configured_target,
                configured_window,
            )
        );
        assert!(
            !crate::backend::native::row_revisit_navigation_matches_configured_target(
                proof,
                &configured_target,
                "window-foreign",
            )
        );
        assert!(
            !crate::backend::native::row_revisit_navigation_matches_configured_target(
                proof,
                &(configured_target.0 + 1, configured_target.1.clone()),
                configured_window,
            )
        );

        let mut wrong_purpose_wire = request.clone();
        wrong_purpose_wire.purpose = None;
        assert!(serde_json::to_vec(&wrong_purpose_wire).is_err());
        let mut wrong_dependency = request.clone();
        wrong_dependency.dependencies.insert("menu".into(), 1);
        assert!(serde_json::to_vec(&wrong_dependency).is_err());
        let mut changed_digest = request.clone();
        changed_digest.binding_digest.push('0');
        assert!(serde_json::to_vec(&changed_digest).is_err());
        let mut changed_current = request;
        changed_current.current_proof.continuity.source_sequence += 1;
        assert!(serde_json::to_vec(&changed_current).is_err());
    }

    #[test]
    fn modal_parent_activation_compacts_one_exact_parent_proof_and_rejects_bad_scope() {
        let (intent, authority, primitive) = modal_parent_activation_fixture();
        let request = NativeProbeRequest::build(
            "modal-parent-activation-request".into(),
            &SubmitContext {
                intent: &intent,
                authority: authority.clone(),
            },
            &primitive,
            1,
            authority.evidence.observed_ms,
            intent.session_epoch,
        )
        .unwrap();
        assert!(request.modal_parent_activation_shape_valid());
        assert_eq!(request.action, "activate_window");
        assert_eq!((request.x, request.y), (410.0, 320.0));
        let wire = serde_json::to_value(&request).unwrap();
        assert!(
            serde_json::to_vec(&request.context_witness).unwrap().len()
                <= MAX_MODAL_PARENT_ACTIVATION_WITNESS_BYTES
        );
        assert!(serde_json::to_vec(&request).unwrap().len() <= MAX_NATIVE_PROBE_REQUEST_BYTES);
        assert!(wire.get("modal_parent_activation_proof").is_some());
        assert!(wire.get("original_proof").is_none());
        assert!(wire.get("current_proof").is_none());
        assert!(wire.get("modal_proof").is_none());
        assert_eq!(wire["purpose"], "window_activation");
        assert_eq!(
            wire["context_witness"]["scope"],
            "modal_parent_activation_v1"
        );
        assert!(
            wire["modal_parent_activation_proof"]
                .get("modal_scope")
                .is_none()
        );
        let mut wrong_purpose_wire = request.clone();
        wrong_purpose_wire.purpose = Some(ObservationPurpose::TargetInput);
        assert!(serde_json::to_vec(&wrong_purpose_wire).is_err());

        let mut wrong_purpose = authority.clone();
        wrong_purpose.evidence.purpose = ObservationPurpose::TargetInput;
        assert!(
            NativeProbeRequest::build(
                "wrong-parent-activation-purpose".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: wrong_purpose,
                },
                &primitive,
                1,
                authority.evidence.observed_ms,
                intent.session_epoch,
            )
            .is_err()
        );

        let mut missing_attempt = intent.clone();
        missing_attempt.attempt_id = None;
        assert!(
            NativeProbeRequest::build(
                "parent-activation-without-attempt".into(),
                &SubmitContext {
                    intent: &missing_attempt,
                    authority: authority.clone(),
                },
                &primitive,
                1,
                authority.evidence.observed_ms,
                intent.session_epoch,
            )
            .is_err()
        );

        let mut stale = authority.clone();
        stale.evidence.observed_ms += 1;
        assert!(
            NativeProbeRequest::build(
                "stale-parent-activation".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: stale,
                },
                &primitive,
                1,
                authority.evidence.observed_ms + 1,
                intent.session_epoch,
            )
            .is_err()
        );

        let proof = intent.binding_proof.as_ref().unwrap();
        assert!(
            crate::backend::native::modal_parent_activation_matches_configured_target(
                proof,
                &(42, "com.lingxi.computer-user.mvp-fixture".into()),
                "window-7",
            )
        );
        assert!(
            !crate::backend::native::modal_parent_activation_matches_configured_target(
                proof,
                &(42, "com.lingxi.computer-user.mvp-fixture".into()),
                "window-foreign",
            )
        );

        let mut digest_changed = intent.clone();
        let proof = digest_changed.binding_proof.as_mut().unwrap();
        proof.continuity.context_digest.push('0');
        digest_changed.binding_fingerprint = Some(proof.fingerprint.digest());
        assert!(
            NativeProbeRequest::build(
                "tampered-parent-activation-digest".into(),
                &SubmitContext {
                    intent: &digest_changed,
                    authority: authority.clone(),
                },
                &primitive,
                1,
                authority.evidence.observed_ms,
                intent.session_epoch,
            )
            .is_err()
        );

        let mut mismatched_current = authority;
        let proof = mismatched_current.evidence.binding_proof.as_mut().unwrap();
        proof.continuity.source_sequence += 1;
        assert!(
            NativeProbeRequest::build(
                "changed-parent-activation-proof".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: mismatched_current,
                },
                &primitive,
                1,
                200,
                intent.session_epoch,
            )
            .is_err()
        );
    }

    #[test]
    fn actual_partial_source_replay_builds_only_a_window_activation_probe() {
        let (intent, authority, primitive) = window_root_fixture();
        let request = NativeProbeRequest::build(
            "window-root-replay".into(),
            &SubmitContext {
                intent: &intent,
                authority: authority.clone(),
            },
            &primitive,
            0,
            authority.evidence.observed_ms,
            intent.session_epoch,
        )
        .unwrap();
        assert_eq!(request.action, "activate_window");
        assert!(!request.current_proof.supports_native_input());
        assert!(!request.current_proof.supports_row_selection());
        assert!(request.current_proof.supports_window_activation());
        let wire = serde_json::to_value(request).unwrap();
        assert_eq!(wire["context_witness"]["scope"], "window_root_v1");
        assert!(wire["context_witness"].get("siblings").is_none());
        assert!(wire["context_witness"].get("instance_ref").is_none());
        for purpose in [
            ObservationPurpose::TargetInput,
            ObservationPurpose::RowSelection,
            ObservationPurpose::FocusedControl,
            ObservationPurpose::MenuSelection,
        ] {
            let mut changed = authority.clone();
            changed.evidence.purpose = purpose;
            assert!(
                NativeProbeRequest::build(
                    "wrong-purpose".into(),
                    &SubmitContext {
                        intent: &intent,
                        authority: changed.clone()
                    },
                    &primitive,
                    0,
                    authority.evidence.observed_ms,
                    intent.session_epoch
                )
                .is_err()
            );
        }
    }

    #[test]
    fn window_root_probe_rejects_changed_scope_process_provenance_and_root() {
        let (intent, authority, primitive) = window_root_fixture();
        for mutation in 0..7 {
            let mut changed = authority.clone();
            let proof = changed.evidence.binding_proof.as_mut().unwrap();
            match mutation {
                0 => {
                    if let BindingProofScope::WindowRoot { table_scope } =
                        &mut proof.continuity.scope
                    {
                        table_scope.column_headers[0] = "another header".into();
                    }
                }
                1 => {
                    if let DeviceContextWitness::WindowRootV1 { source, .. } =
                        &mut proof.device_context
                    {
                        source.process.start_seconds += 1;
                    }
                }
                2 => {
                    if let DeviceContextWitness::WindowRootV1 { source, .. } =
                        &mut proof.device_context
                    {
                        source.session_epoch += 1;
                    }
                }
                3 => {
                    if let DeviceContextWitness::WindowRootV1 { source, .. } =
                        &mut proof.device_context
                    {
                        source.verified_source_sequence += 1;
                    }
                }
                4 => {
                    if let DeviceContextWitness::WindowRootV1 { root, .. } =
                        &mut proof.device_context
                    {
                        root.frame.x += 1.0;
                    }
                }
                5 => changed.evidence.valid_until_ms = changed.evidence.observed_ms + 2001,
                6 => {
                    proof.continuity.kind = match proof.continuity.kind {
                        ObjectIdentityContinuity::NotificationCovered => {
                            ObjectIdentityContinuity::ReadScoped
                        }
                        ObjectIdentityContinuity::ReadScoped => {
                            ObjectIdentityContinuity::NotificationCovered
                        }
                    }
                }
                _ => unreachable!(),
            }
            assert!(
                NativeProbeRequest::build(
                    format!("changed-root-{mutation}"),
                    &SubmitContext {
                        intent: &intent,
                        authority: changed.clone()
                    },
                    &primitive,
                    0,
                    authority.evidence.observed_ms,
                    intent.session_epoch
                )
                .is_err(),
                "mutation {mutation}"
            );
        }
    }

    #[test]
    fn covered_window_activation_keeps_identity_and_requires_real_current_read_provenance() {
        let (intent, mut authority, primitive) = window_root_fixture();
        let proof = authority.evidence.binding_proof.as_mut().unwrap();
        assert_eq!(
            proof.continuity.kind,
            ObjectIdentityContinuity::NotificationCovered
        );
        proof.environment_revision += 1;
        proof.snapshot_id =
            interaction_contracts::desktop::ids::RequestId::new("new-window-read").unwrap();
        proof.continuity.source_sequence += 1;
        let DeviceContextWitness::WindowRootV1 { source, .. } = &mut proof.device_context else {
            unreachable!()
        };
        source.verified_source_sequence += 1;
        source.verified_observed_ms += 1;
        authority.evidence.source_sequence += 1;
        authority.evidence.observed_ms += 1;
        let result = NativeProbeRequest::build(
            "current-window-read".into(),
            &SubmitContext {
                intent: &intent,
                authority: authority.clone(),
            },
            &primitive,
            0,
            authority.evidence.observed_ms,
            intent.session_epoch,
        );
        assert!(result.is_ok(), "{result:?}");
        authority.evidence.observed_ms += 1;
        assert!(
            NativeProbeRequest::build(
                "mismatched-window-read".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: authority.clone()
                },
                &primitive,
                0,
                authority.evidence.observed_ms,
                intent.session_epoch
            )
            .is_err()
        );
    }

    fn row_selection_fixture() -> (ActionIntent, SubmissionAuthority, Primitive) {
        use interaction_contracts::desktop::binding::{
            BindingProofScope, DeviceContextApp, DeviceContextObject, DeviceContextPoint,
            DeviceContextRowSelectorColumn, DeviceContextTableColumn, DeviceContextTarget,
            DeviceContextVisibleRow, DeviceContextWindow, DeviceContextWitness,
        };
        use interaction_contracts::desktop::device::ObservationPurpose;
        use interaction_contracts::desktop::primitive::AxActionKind;
        use interaction_contracts::desktop::source::{LayerKind, Rect, UiValue};

        let (mut intent, mut authority, _) = fixture();
        let source_sequence = authority.evidence.source_sequence;
        let proof = {
            let proof = intent.binding_proof.as_mut().unwrap();
            let bundle_id = proof.fingerprint.app.clone();
            let pid = proof.fingerprint.app_pid;
            let window_id = proof.fingerprint.window_id.clone();
            let window_frame = Rect {
                x: 0.0,
                y: 0.0,
                width: 800.0,
                height: 600.0,
            };
            let viewport_frame = Rect {
                x: 10.0,
                y: 10.0,
                width: 500.0,
                height: 180.0,
            };
            let table_frame = viewport_frame;
            let target_frame = Rect {
                x: 20.0,
                y: 30.0,
                width: 480.0,
                height: 30.0,
            };
            let other_frame = Rect {
                x: 20.0,
                y: 60.0,
                width: 480.0,
                height: 30.0,
            };

            proof.fingerprint.ancestor_roles =
                vec!["AXWindow".into(), "AXScrollArea".into(), "AXTable".into()];
            proof.fingerprint.group = None;
            proof.fingerprint.role = "AXRow".into();
            proof.fingerprint.subrole = None;
            proof.fingerprint.label.clear();
            proof.fingerprint.sibling_index = 0;
            proof.fingerprint.frame = [20, 30, 480, 30];
            proof.fingerprint.scroll_container = None;
            proof.instance = ObjectRef::new("row-42").unwrap();
            proof.snapshot_id =
                interaction_contracts::desktop::ids::RequestId::new("row-snapshot").unwrap();
            proof.display_frame = target_frame;
            proof.continuity.kind = ObjectIdentityContinuity::ReadScoped;
            proof.continuity.source_sequence = source_sequence;
            proof.continuity.context_digest = format!("bc1:{source_sequence:064x}");
            proof.continuity.scope = BindingProofScope::TableViewport {
                table_instance_ref: ObjectRef::new("table-1").unwrap(),
                scroll_container_instance_ref: ObjectRef::new("scroll-1").unwrap(),
                viewport_frame,
                visible_rows_complete: true,
                columns_complete: true,
            };
            proof.menu_scope = None;
            proof.focus_scope = None;
            proof.device_context = DeviceContextWitness::TableViewportV1 {
                table_ax_enabled:
                    interaction_contracts::desktop::source::AxEnabledObservation::Enabled,
                target_ax_enabled:
                    interaction_contracts::desktop::source::AxEnabledObservation::Enabled,
                app: Box::new(DeviceContextApp {
                    bundle_id: bundle_id.clone(),
                    pid,
                }),
                window: Box::new(DeviceContextWindow {
                    window_id,
                    title: Some("records".into()),
                    frame: window_frame,
                    kind: LayerKind::Window,
                    modal: false,
                    owner_bundle_id: bundle_id,
                }),
                table: DeviceContextObject {
                    role: "AXTable".into(),
                    subrole: None,
                    label: "Records".into(),
                    frame: table_frame,
                },
                target: Box::new(DeviceContextTarget {
                    object: DeviceContextObject {
                        role: "AXRow".into(),
                        subrole: None,
                        label: String::new(),
                        frame: target_frame,
                    },
                    group: None,
                    scroll: None,
                }),
                scroll_path: vec![DeviceContextObject {
                    role: "AXScrollArea".into(),
                    subrole: None,
                    label: "Records content".into(),
                    frame: window_frame,
                }],
                viewport_frame,
                ordered_columns: vec![DeviceContextTableColumn {
                    ax_index: 0,
                    header: "Owner".into(),
                    frame: Rect {
                        x: 10.0,
                        y: 10.0,
                        width: 250.0,
                        height: 180.0,
                    },
                }],
                selector_columns: vec![DeviceContextRowSelectorColumn {
                    ax_index: 0,
                    header: "Owner".into(),
                    expected_value: UiValue::Text("Ada".into()),
                }],
                visible_rows: vec![
                    DeviceContextVisibleRow {
                        ax_index: 42,
                        frame: target_frame,
                        selector_values: vec![UiValue::Text("Ada".into())],
                    },
                    DeviceContextVisibleRow {
                        ax_index: 43,
                        frame: other_frame,
                        selector_values: vec![UiValue::Text("Bea".into())],
                    },
                ],
                target_row_ax_index: 42,
                target_selected: false,
                target_ax_selected_settable: true,
                hit_point: DeviceContextPoint { x: 21.0, y: 45.0 },
            };
            proof.clone()
        };

        let primitive = Primitive::AxAction {
            action: AxActionKind::SetSelectedTrue,
        };
        intent.steps[0].primitive = primitive.clone();
        intent.binding_fingerprint = Some(proof.fingerprint.digest());
        intent.binding_proof = Some(proof);
        let dependencies: BTreeMap<_, _> =
            ["focus", "layer", "binding", "authorization", "geometry"]
                .into_iter()
                .map(|name| (name.to_string(), 1))
                .collect();
        intent.dependencies = dependencies.clone();
        authority.evidence.purpose = ObservationPurpose::RowSelection;
        authority.evidence.source_sequence = source_sequence;
        authority.evidence.dependencies = dependencies;
        authority.evidence.binding_proof = intent.binding_proof.clone();
        (intent, authority, primitive)
    }

    fn list03_row_selection_fixture() -> (ActionIntent, SubmissionAuthority, Primitive) {
        use interaction_contracts::desktop::binding::{
            BindingProofScope, DeviceContextObject, DeviceContextPoint,
            DeviceContextRowSelectorColumn, DeviceContextTableColumn, DeviceContextTarget,
            DeviceContextVisibleRow, DeviceContextWitness,
        };
        use interaction_contracts::desktop::ids::{BindingRef, ObjectRef, RequestId};
        use interaction_contracts::desktop::source::{AxEnabledObservation, Rect, UiValue};

        let (mut intent, mut authority, primitive) = row_selection_fixture();
        let source_sequence = authority.evidence.source_sequence;
        let proof = intent.binding_proof.as_mut().unwrap();
        let app = "com.lingxi.computer-user.mvp-fixture";
        let window_id = "window-7";
        let window_frame = Rect {
            x: 286.0,
            y: 92.0,
            width: 940.0,
            height: 728.0,
        };
        let outer_scroll_frame = Rect {
            x: 304.0,
            y: 165.0,
            width: 904.0,
            height: 637.0,
        };
        let viewport_frame = Rect {
            x: 322.0,
            y: 259.0,
            width: 670.0,
            height: 500.0,
        };
        let table_frame = Rect {
            x: 322.0,
            y: 287.0,
            width: 655.0,
            height: 472.0,
        };
        let target_ax_index: u32 = 101;
        let target_row_offset = target_ax_index - 92;
        let row_frame = Rect {
            x: 323.0,
            y: 288.0 + f64::from(target_row_offset) * 22.0,
            width: 653.0,
            height: 22.0,
        };
        let window_title = "interaction fixture";
        let row_label = format!("Archived item {target_ax_index}");

        proof.binding = BindingRef::new("archive-row").unwrap();
        proof.instance = ObjectRef::new("archive-row-101").unwrap();
        proof.snapshot_id = RequestId::new("list03-source-read").unwrap();
        proof.display_frame = row_frame;
        proof.fingerprint.app = app.into();
        proof.fingerprint.app_pid = 42;
        proof.fingerprint.window_id = window_id.into();
        proof.fingerprint.ancestor_roles = vec![
            "AXWindow".into(),
            "AXScrollArea".into(),
            "AXScrollArea".into(),
            "AXTable".into(),
        ];
        proof.fingerprint.role = "AXRow".into();
        proof.fingerprint.label.clear();
        proof.fingerprint.sibling_index = target_ax_index;
        proof.fingerprint.frame = [323, row_frame.y.round() as i64, 653, 22];
        proof.fingerprint.scroll_container = None;
        proof.continuity.kind = ObjectIdentityContinuity::ReadScoped;
        proof.continuity.source_sequence = source_sequence;
        proof.continuity.context_digest = format!("bc1:{source_sequence:064x}");
        proof.continuity.scope = BindingProofScope::TableViewport {
            table_instance_ref: ObjectRef::new("list03-table").unwrap(),
            scroll_container_instance_ref: ObjectRef::new("list03-archive-scroll").unwrap(),
            viewport_frame,
            visible_rows_complete: true,
            columns_complete: true,
        };
        proof.menu_scope = None;
        proof.focus_scope = None;
        proof.device_context = DeviceContextWitness::TableViewportV1 {
            table_ax_enabled: AxEnabledObservation::Enabled,
            target_ax_enabled: AxEnabledObservation::AttributeUnsupported,
            app: Box::new(interaction_contracts::desktop::binding::DeviceContextApp {
                bundle_id: app.into(),
                pid: 42,
            }),
            window: Box::new(
                interaction_contracts::desktop::binding::DeviceContextWindow {
                    window_id: window_id.into(),
                    title: Some(window_title.into()),
                    frame: window_frame,
                    kind: interaction_contracts::desktop::source::LayerKind::Window,
                    modal: false,
                    owner_bundle_id: app.into(),
                },
            ),
            table: DeviceContextObject {
                role: "AXTable".into(),
                subrole: None,
                label: "Archive".into(),
                frame: table_frame,
            },
            target: Box::new(DeviceContextTarget {
                object: DeviceContextObject {
                    role: "AXRow".into(),
                    subrole: None,
                    label: String::new(),
                    frame: row_frame,
                },
                group: None,
                scroll: None,
            }),
            scroll_path: vec![
                DeviceContextObject {
                    role: "AXScrollArea".into(),
                    subrole: None,
                    label: "Preferences content".into(),
                    frame: outer_scroll_frame,
                },
                DeviceContextObject {
                    role: "AXScrollArea".into(),
                    subrole: None,
                    label: "Archive".into(),
                    frame: viewport_frame,
                },
            ],
            viewport_frame,
            ordered_columns: vec![DeviceContextTableColumn {
                ax_index: 0,
                header: "Archive item".into(),
                frame: Rect {
                    x: 323.0,
                    y: 288.0,
                    width: 653.0,
                    height: 470.0,
                },
            }],
            selector_columns: vec![DeviceContextRowSelectorColumn {
                ax_index: 0,
                header: "Archive item".into(),
                expected_value: UiValue::Text(row_label.clone()),
            }],
            visible_rows: (92..112)
                .map(|ax_index| DeviceContextVisibleRow {
                    ax_index,
                    frame: Rect {
                        x: 323.0,
                        y: 288.0 + f64::from(ax_index - 92) * 22.0,
                        width: 653.0,
                        height: 22.0,
                    },
                    selector_values: vec![UiValue::Text(format!("Archived item {ax_index}"))],
                })
                .collect(),
            target_row_ax_index: target_ax_index,
            target_selected: false,
            target_ax_selected_settable: true,
            hit_point: DeviceContextPoint {
                x: 330.0,
                y: row_frame.y + 4.0,
            },
        };
        let source_proof = proof.clone();
        intent.binding_fingerprint = Some(source_proof.fingerprint.digest());
        intent.target_ref = "archive-row".into();
        authority.evidence.binding_proof = Some(source_proof);
        authority.evidence.target_ref = intent.target_ref.clone();
        (intent, authority, primitive)
    }

    fn row_viewport_scroll_fixture() -> (ActionIntent, SubmissionAuthority, Primitive) {
        use interaction_contracts::desktop::binding::{
            BindingProof, derive_row_viewport_scroll_binding_evidence, instance_fingerprint,
        };
        use interaction_contracts::desktop::device::ObservationPurpose;
        use interaction_contracts::desktop::source::{
            AppIdentity, GlobalFocusObservation, ObservationFact, StructureSnapshot,
        };
        use interaction_contracts::desktop::task::{
            ExpectedValue, RowColumnConditionSpec, RowTargetSpec,
        };

        let (mut intent, mut authority, _) = fixture();
        let mut snapshot: StructureSnapshot = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
        )))
        .unwrap();
        let source_sequence = authority.evidence.source_sequence;
        let observed_ms = authority.evidence.observed_ms;
        snapshot.snapshot_id = interaction_contracts::desktop::ids::RequestId::new(format!(
            "archive-scroll-read-{source_sequence}"
        ))
        .unwrap();
        snapshot.session_epoch = intent.session_epoch;
        snapshot.surface = intent.surface.clone();
        snapshot.clock_domain = authority.evidence.clock_domain.clone();
        snapshot.source_sequence = source_sequence;
        snapshot.observed_ms = observed_ms;
        let window_id = snapshot
            .window_context
            .as_ref()
            .unwrap()
            .origin_window_id
            .clone();
        let app = AppIdentity {
            bundle_id: snapshot.app.bundle_id.clone(),
            name: snapshot.app.name.clone(),
            pid: snapshot.app.pid,
        };
        snapshot.global_focus = GlobalFocusObservation {
            app: ObservationFact::Known { value: app },
            window_id: ObservationFact::Known { value: window_id },
        };
        let window_context = snapshot.window_context.as_mut().unwrap();
        window_context.session_epoch = intent.session_epoch;
        window_context.verified_source_sequence = source_sequence;
        window_context.verified_observed_ms = observed_ms;

        let row_target = RowTargetSpec {
            table_scope: snapshot
                .table_scope_search
                .as_ref()
                .unwrap()
                .requested_scope
                .clone(),
            conditions: vec![RowColumnConditionSpec {
                column_name: "归档项目".into(),
                value: ExpectedValue::Text {
                    value: "已归档项目 101".into(),
                },
            }],
        };
        let scroll_ref = snapshot
            .table_scope_search
            .as_ref()
            .unwrap()
            .unique_candidate()
            .unwrap()
            .scroll_container_instance_ref
            .clone();
        let scroll = snapshot
            .objects
            .iter()
            .find(|object| object.instance_ref == scroll_ref)
            .unwrap();
        let evidence = derive_row_viewport_scroll_binding_evidence(
            &snapshot,
            &row_target,
            &scroll_ref,
            observed_ms,
            5_000,
        )
        .unwrap();
        let proof = BindingProof {
            binding: interaction_contracts::desktop::ids::BindingRef::new("scroll-archive-zh")
                .unwrap(),
            instance: scroll_ref,
            snapshot_id: snapshot.snapshot_id.clone(),
            environment_revision: 1,
            layer_revision: 1,
            fingerprint: instance_fingerprint(&snapshot, scroll),
            display_frame: scroll.frame,
            continuity: evidence.continuity,
            device_context: evidence.device_context,
            menu_scope: None,
            focus_scope: None,
            row_popup_scope: None,
            modal_scope: None,
        };

        intent.attempt_id = Some("archive-scroll-attempt".into());
        intent.task_id = "root".into();
        intent.task_revision = 1;
        intent.root_epoch = 1;
        intent.session_epoch = snapshot.session_epoch;
        intent.surface = snapshot.surface.clone();
        intent.execution_domain = ExecutionDomain::ForegroundNative;
        intent.target_ref = proof.binding.as_str().to_owned();
        intent.evidence_id = "archive-scroll-observation".into();
        intent.latest_start_ms = observed_ms;
        intent.duration_ms = 100;
        intent.dependencies = ["focus", "layer", "binding", "authorization", "geometry"]
            .into_iter()
            .map(|name| (name.to_string(), 1))
            .collect();
        intent.binding_fingerprint = Some(proof.fingerprint.digest());
        intent.binding_proof = Some(proof.clone());
        let primitive = Primitive::Scroll { dx: 0, dy: -120 };
        intent.steps = vec![interaction_contracts::desktop::device::ScheduledPrimitive {
            offset_ms: 0,
            primitive: primitive.clone(),
        }];
        authority.evidence.observation_id = intent.evidence_id.clone();
        authority.evidence.session_epoch = intent.session_epoch;
        authority.evidence.surface = intent.surface.clone();
        authority.evidence.target_ref = intent.target_ref.clone();
        authority.evidence.source_sequence = source_sequence;
        authority.evidence.observed_ms = observed_ms;
        authority.evidence.valid_until_ms = observed_ms + 1_000;
        authority.evidence.execution_domain = ExecutionDomain::ForegroundNative;
        authority.evidence.dependencies = intent.dependencies.clone();
        authority.evidence.purpose = ObservationPurpose::RowViewportScroll;
        authority.evidence.binding_proof = Some(proof);
        authority.valid_until_ms = observed_ms + 100;
        authority.command_end_ms = observed_ms + 100;
        (intent, authority, primitive)
    }

    fn row_viewport_scroll_prepare_fixture() -> (ActionIntent, SubmissionAuthority, Primitive) {
        let (mut intent, mut authority, _) = row_viewport_scroll_fixture();
        let proof = intent.binding_proof.as_ref().unwrap();
        let (x, y) = proof.row_viewport_scroll_prepare_point().unwrap();
        intent.intent_id = "archive-scroll-prepare-intent".into();
        intent.evidence_id = "archive-scroll-prepare-observation".into();
        let primitive = Primitive::PointerPosition { x, y };
        intent.steps[0].primitive = primitive.clone();
        authority.evidence.observation_id = intent.evidence_id.clone();
        authority.evidence.purpose = ObservationPurpose::RowViewportScrollPrepare;
        (intent, authority, primitive)
    }

    #[test]
    fn row_viewport_scroll_emits_only_a_bound_downward_wheel_at_the_viewport_center() {
        for dy in [-120, -1] {
            let (mut intent, authority, _) = row_viewport_scroll_fixture();
            let primitive = Primitive::Scroll { dx: 0, dy };
            intent.steps[0].primitive = primitive.clone();
            let request = NativeProbeRequest::build(
                format!("archive-scroll-{dy}"),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            )
            .unwrap();
            let witness_bytes = serde_json::to_vec(&request.context_witness).unwrap();
            assert!(witness_bytes.len() > MAX_DEVICE_CONTEXT_WITNESS_BYTES);
            assert!(witness_bytes.len() <= MAX_TABLE_VIEWPORT_SCROLL_WITNESS_BYTES);
            let request_bytes = serde_json::to_vec(&request).unwrap();
            assert!(request_bytes.len() <= MAX_NATIVE_PROBE_REQUEST_BYTES);
            let guard_record = serde_json::to_vec(&serde_json::json!({
                "protocol_version": 1,
                "session_epoch": request.surface.epoch,
                "command": "atomic_submit",
                "probe": &request,
            }))
            .unwrap();
            assert!(guard_record.len() < 8192);
            let DeviceContextWitness::TableViewportScrollV1 { viewport_frame, .. } =
                &request.context_witness
            else {
                panic!("row scroll must retain its typed table viewport witness");
            };
            let (center_x, center_y) = viewport_frame.center();
            assert_eq!(request.action, "scroll");
            assert_eq!(request.purpose, Some(ObservationPurpose::RowViewportScroll));
            assert_eq!((request.x, request.y), (center_x.round(), center_y.round()));
            assert_eq!(
                request.scroll.as_ref().map(|scroll| (scroll.dx, scroll.dy)),
                Some((0, dy))
            );
            assert!(request.matches_row_viewport_scroll_lane());

            let response: NativeSubmitResponse = serde_json::from_value(serde_json::json!({
                "protocol_version": 1,
                "kind": "atomic_submit",
                "session_epoch": 7,
                "request_id": request.request_id.clone(),
                "outcome": "applied",
                "reason": "ok",
                "submitted": true,
                "committed_ms": request.started_ms,
                "returned_ms": request.started_ms + 1,
                "binding_digest": request.binding_digest.clone(),
            }))
            .unwrap();
            assert!(response.valid_for(&request, 7));
        }
    }

    #[test]
    fn row_viewport_scroll_prepare_is_only_the_exact_center_position_action() {
        let (intent, authority, primitive) = row_viewport_scroll_prepare_fixture();
        let request = NativeProbeRequest::build(
            "archive-scroll-prepare".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        let witness_bytes = serde_json::to_vec(&request.context_witness).unwrap();
        assert!(witness_bytes.len() > MAX_DEVICE_CONTEXT_WITNESS_BYTES);
        assert!(witness_bytes.len() <= MAX_ROW_SELECTION_WITNESS_BYTES);
        let request_bytes = serde_json::to_vec(&request).unwrap();
        assert!(request_bytes.len() <= MAX_NATIVE_PROBE_REQUEST_BYTES);
        let guard_record = serde_json::to_vec(&serde_json::json!({
            "protocol_version": 1,
            "session_epoch": request.surface.epoch,
            "command": "atomic_submit",
            "probe": &request,
        }))
        .unwrap();
        assert!(guard_record.len() < 8192);

        assert_eq!(request.action, "row_viewport_scroll_prepare");
        assert_eq!(
            request.purpose,
            Some(ObservationPurpose::RowViewportScrollPrepare)
        );
        let expected = request
            .original_proof
            .row_viewport_scroll_prepare_point()
            .unwrap();
        assert_eq!(
            (request.x, request.y),
            (f64::from(expected.0), f64::from(expected.1))
        );
        assert!(request.scroll.is_none());
        assert!(request.matches_row_viewport_scroll_prepare_lane());

        let response: NativeSubmitResponse = serde_json::from_value(serde_json::json!({
            "protocol_version": 1,
            "kind": "atomic_submit",
            "session_epoch": 7,
            "request_id": request.request_id.clone(),
            "outcome": "applied",
            "reason": "ok",
            "submitted": true,
            "committed_ms": request.started_ms,
            "returned_ms": request.started_ms + 1,
            "binding_digest": request.binding_digest.clone(),
        }))
        .unwrap();
        assert!(response.valid_for(&request, 7));

        let mut downgraded = request;
        downgraded.action = "pointer_move";
        assert!(!downgraded.matches_row_viewport_scroll_prepare_lane());
        assert!(!response.valid_for(&downgraded, 7));

        let (mut wrong_point_intent, wrong_point_authority, _) =
            row_viewport_scroll_prepare_fixture();
        let Primitive::PointerPosition { x, .. } = &mut wrong_point_intent.steps[0].primitive
        else {
            unreachable!();
        };
        *x += 1;
        let wrong_point = wrong_point_intent.steps[0].primitive.clone();
        assert!(
            NativeProbeRequest::build(
                "wrong-prepare-point".into(),
                &SubmitContext {
                    intent: &wrong_point_intent,
                    authority: wrong_point_authority,
                },
                &wrong_point,
                0,
                100,
                7,
            )
            .is_err()
        );
    }

    #[test]
    fn row_viewport_scroll_rejects_other_directions_oversize_and_non_scroll_steps() {
        for (dx, dy) in [(0, 0), (1, -1), (0, 1), (0, -121), (1, -120)] {
            let (mut intent, authority, _) = row_viewport_scroll_fixture();
            let primitive = Primitive::Scroll { dx, dy };
            intent.steps[0].primitive = primitive.clone();
            assert!(
                NativeProbeRequest::build(
                    "bad-wheel".into(),
                    &SubmitContext {
                        intent: &intent,
                        authority,
                    },
                    &primitive,
                    0,
                    100,
                    7,
                )
                .is_err(),
                "accepted {dx}/{dy}"
            );
        }

        let (mut intent, authority, _) = row_viewport_scroll_fixture();
        let second_step = intent.steps[0].clone();
        intent.steps.push(second_step);
        assert!(
            NativeProbeRequest::build(
                "two-wheel-steps".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &intent.steps[0].primitive,
                0,
                100,
                7,
            )
            .is_err()
        );
    }

    #[test]
    fn row_viewport_scroll_rejects_missing_attempt_wrong_purpose_and_stale_or_changed_scope() {
        let (mut intent, authority, primitive) = row_viewport_scroll_fixture();
        intent.attempt_id = None;
        assert!(
            NativeProbeRequest::build(
                "missing-attempt".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            )
            .is_err()
        );

        let (intent, mut authority, primitive) = row_viewport_scroll_fixture();
        authority.evidence.purpose = ObservationPurpose::TargetInput;
        assert!(
            NativeProbeRequest::build(
                "wrong-purpose".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            )
            .is_err()
        );

        let (intent, mut authority, primitive) = row_viewport_scroll_fixture();
        authority.evidence.source_sequence += 1;
        assert!(
            NativeProbeRequest::build(
                "stale-source".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            )
            .is_err()
        );

        let (intent, mut authority, primitive) = row_viewport_scroll_fixture();
        let current = authority.evidence.binding_proof.as_mut().unwrap();
        current.fingerprint.app_pid += 1;
        assert!(
            NativeProbeRequest::build(
                "changed-process".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            )
            .is_err()
        );
    }

    #[test]
    fn row_viewport_scroll_rejects_a_changed_witness_and_cannot_be_downgraded() {
        let (intent, mut authority, primitive) = row_viewport_scroll_fixture();
        let current = authority.evidence.binding_proof.as_mut().unwrap();
        let DeviceContextWitness::TableViewportScrollV1 { visible_rows, .. } =
            &mut current.device_context
        else {
            panic!("fixture must use the dedicated witness");
        };
        visible_rows[0].selector_values[0] =
            interaction_contracts::desktop::source::UiValue::Text("已归档项目 101".into());
        assert!(
            NativeProbeRequest::build(
                "visible-target".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            )
            .is_err()
        );

        let (intent, authority, primitive) = row_viewport_scroll_fixture();
        let mut request = NativeProbeRequest::build(
            "row-scroll-response".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        request.purpose = None;
        let response: NativeSubmitResponse = serde_json::from_value(serde_json::json!({
            "protocol_version": 1,
            "kind": "atomic_submit",
            "session_epoch": 7,
            "request_id": request.request_id.clone(),
            "outcome": "applied",
            "reason": "ok",
            "submitted": true,
            "committed_ms": request.started_ms,
            "returned_ms": request.started_ms + 1,
            "binding_digest": request.binding_digest.clone(),
        }))
        .unwrap();
        assert!(!response.valid_for(&request, 7));

        let (intent, authority, primitive) = row_viewport_scroll_fixture();
        let mut request = NativeProbeRequest::build(
            "row-scroll-correlation".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        request.intent_evidence_id.push_str("-alias");
        assert!(!request.matches_row_viewport_scroll_lane());
    }

    #[test]
    fn row_selection_emits_only_its_proof_bound_point_and_ax_set_selected_true() {
        let (intent, authority, primitive) = row_selection_fixture();
        let request = NativeProbeRequest::build(
            "row-select".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            3,
            100,
            7,
        )
        .unwrap();
        assert_eq!(request.action, "ax_set_selected_true");
        assert_eq!((request.x, request.y), (21.0, 45.0));
        assert_ne!(
            request.x,
            intent
                .binding_proof
                .as_ref()
                .unwrap()
                .display_frame
                .center()
                .0
        );
        assert!(request.value.is_none());
        assert!(request.mouse.is_none());
        assert!(request.scroll.is_none());
        assert!(request.key.is_none());
        assert!(matches!(
            &request.context_witness,
            DeviceContextWitness::TableViewportV1 {
                target_row_ax_index,
                ..
            } if *target_row_ax_index == 42
        ));
        assert_eq!(
            serde_json::to_value(&request).unwrap()["action"],
            "ax_set_selected_true"
        );
    }

    #[test]
    fn list03_archive_census_uses_one_proof_and_fits_the_full_atomic_submit_record() {
        use interaction_contracts::desktop::device::ObservationPurpose;

        let (intent, authority, primitive) = list03_row_selection_fixture();
        let request = NativeProbeRequest::build(
            "list03-row-select".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            3,
            100,
            7,
        )
        .unwrap();
        assert_eq!(request.action, "ax_set_selected_true");
        assert_eq!(request.purpose, Some(ObservationPurpose::RowSelection));

        let witness_bytes = serde_json::to_vec(&request.context_witness).unwrap();
        assert!(witness_bytes.len() > MAX_DEVICE_CONTEXT_WITNESS_BYTES);
        assert!(witness_bytes.len() <= MAX_ROW_SELECTION_WITNESS_BYTES);
        let request_bytes = serde_json::to_vec(&request).unwrap();
        let wire: serde_json::Value = serde_json::from_slice(&request_bytes).unwrap();
        assert!(wire.get("row_selection_proof").is_some());
        assert!(wire.get("original_proof").is_none());
        assert!(wire.get("current_proof").is_none());
        assert!(wire.get("row_popup_proof").is_none());
        assert_eq!(wire["row_selection_proof"]["binding"], "archive-row");
        assert_eq!(
            wire["context_witness"],
            serde_json::to_value(&request.context_witness).unwrap()
        );
        assert_eq!(
            wire["context_witness"]["visible_rows"]
                .as_array()
                .unwrap()
                .len(),
            20,
            "LIST-03 carries the complete visible Archive viewport census"
        );
        assert_eq!(
            wire["context_witness"]["selector_columns"][0]["expected_value"]["value"],
            "Archived item 101"
        );

        let atomic_submit =
            crate::guard::bounded_native_probe_command(&request, 7, "atomic_submit")
                .expect("the complete compact LIST-03 command must fit the native record");
        let mut ndjson_line = serde_json::to_vec(&atomic_submit).unwrap();
        ndjson_line.push(b'\n');
        println!(
            "LIST-03 selection: witness={} bytes, probe={} bytes, atomic_submit NDJSON={} bytes including newline",
            witness_bytes.len(),
            request_bytes.len(),
            ndjson_line.len()
        );
        println!(
            "LIST-03 compact atomic_submit fixture: {}",
            String::from_utf8_lossy(&ndjson_line[..ndjson_line.len() - 1])
        );
        assert!(
            ndjson_line.len() as u64 <= crate::guard::RECORD_LIMIT,
            "full LIST-01 atomic_submit line is {} bytes including newline",
            ndjson_line.len()
        );

        let mut changed = request.clone();
        changed.current_proof.environment_revision += 1;
        assert!(serde_json::to_vec(&changed).is_err());

        let mut wrong_purpose = request;
        wrong_purpose.purpose = Some(ObservationPurpose::TargetInput);
        assert!(serde_json::to_vec(&wrong_purpose).is_err());
    }

    #[test]
    fn row_trace_requires_the_real_row_submit_and_single_recorded_ax_call() {
        use crate::guard::submission::{
            NativeRowTrace, NativeRowTraceClockDomain, NativeRowTracePrimitive,
            NativeSubmitResponse,
        };
        use interaction_contracts::desktop::binding::BindingProofScope;
        use interaction_contracts::desktop::device::ObservationPurpose;

        let (intent, authority, primitive) = row_selection_fixture();
        let request = NativeProbeRequest::build(
            "row-trace".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            3,
            100,
            7,
        )
        .unwrap();
        let trace = NativeRowTrace {
            primitive: NativeRowTracePrimitive::AxSetSelectedTrue,
            ax_call_count: 1,
            ax_error_code: Some(0),
            clock_domain: NativeRowTraceClockDomain::DispatchTimeUptime,
            call_started_uptime_ns: Some(1_000),
            call_finished_uptime_ns: Some(1_025),
        };
        let mut receipt = NativeSubmitResponse {
            protocol_version: 1,
            kind: "atomic_submit".into(),
            session_epoch: 7,
            request_id: request.request_id.clone(),
            outcome: "applied".into(),
            reason: "atomic input call returned; effect unverified".into(),
            submitted: true,
            committed_ms: Some(request.started_ms),
            returned_ms: Some(request.command_end_ms),
            binding_digest: Some(request.binding_digest.clone()),
            row_trace: Some(trace.clone()),
            ax_trace: None,
            background_ax_trace: None,
        };
        assert_eq!(request.purpose, Some(ObservationPurpose::RowSelection));
        assert_eq!(request.action, "ax_set_selected_true");
        assert!(
            serde_json::to_vec(&request).is_ok(),
            "frozen compact row request should serialize"
        );
        assert!(receipt.valid_for(&request, 7));

        let mut purpose_downgrade = request.clone();
        purpose_downgrade.purpose = Some(ObservationPurpose::TargetInput);
        assert!(serde_json::to_vec(&purpose_downgrade).is_err());
        assert!(!receipt.valid_for(&purpose_downgrade, 7));

        let mut missing_purpose = request.clone();
        missing_purpose.purpose = None;
        assert!(serde_json::to_vec(&missing_purpose).is_err());
        assert!(!receipt.valid_for(&missing_purpose, 7));

        let mut extra_lane_field = request.clone();
        extra_lane_field.coordinate_space = Some(CoordinateSpace::DisplayPoints);
        assert!(serde_json::to_vec(&extra_lane_field).is_err());
        assert!(!receipt.valid_for(&extra_lane_field, 7));

        let mut wrong_scope = request.clone();
        wrong_scope.original_proof.continuity.scope = BindingProofScope::WholeStructure;
        wrong_scope.current_proof.continuity.scope = BindingProofScope::WholeStructure;
        assert!(serde_json::to_vec(&wrong_scope).is_err());
        assert!(!receipt.valid_for(&wrong_scope, 7));

        let (generic_intent, generic_authority, generic_primitive) = fixture();
        let generic_request = NativeProbeRequest::build(
            "row-trace-wrong-witness".into(),
            &SubmitContext {
                intent: &generic_intent,
                authority: generic_authority,
            },
            &generic_primitive,
            3,
            100,
            7,
        )
        .unwrap();
        let mut wrong_witness = request.clone();
        wrong_witness.context_witness = generic_request.context_witness;
        assert!(serde_json::to_vec(&wrong_witness).is_err());
        assert!(!receipt.valid_for(&wrong_witness, 7));

        assert!(request.started_ms > 0);
        let valid_returned_ms = receipt.returned_ms;
        receipt.committed_ms = Some(request.started_ms - 1);
        assert!(
            !receipt.valid_for(&request, 7),
            "commit before request start must remain invalid"
        );
        receipt.committed_ms = Some(request.started_ms);
        receipt.returned_ms = Some(request.valid_until_ms.saturating_add(501));
        assert!(
            !receipt.valid_for(&request, 7),
            "late receipt must remain invalid"
        );
        receipt.returned_ms = valid_returned_ms;
        assert!(receipt.valid_for(&request, 7));

        // AX success can still be unknown to the Core clock; the native trace
        // remains independent of that wall-clock outcome classification.
        receipt.outcome = "unknown".into();
        assert!(receipt.valid_for(&request, 7));
        receipt.outcome = "applied".into();
        receipt.row_trace.as_mut().unwrap().ax_error_code = Some(-25200);
        assert!(!receipt.valid_for(&request, 7));

        receipt.outcome = "unknown".into();
        assert!(receipt.valid_for(&request, 7));
        receipt.row_trace = None;
        assert!(!receipt.valid_for(&request, 7));

        receipt.outcome = "rejected".into();
        receipt.submitted = false;
        receipt.committed_ms = None;
        receipt.returned_ms = None;
        receipt.binding_digest = None;
        assert!(receipt.valid_for(&request, 7));
        receipt.row_trace = Some(NativeRowTrace {
            ax_call_count: 0,
            ax_error_code: None,
            call_started_uptime_ns: None,
            call_finished_uptime_ns: None,
            ..trace
        });
        assert!(receipt.valid_for(&request, 7));

        let (intent, authority, primitive) = fixture();
        let non_row_request = NativeProbeRequest::build(
            "non-row-trace".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            3,
            100,
            7,
        )
        .unwrap();
        receipt.request_id = non_row_request.request_id.clone();
        receipt.submitted = true;
        receipt.outcome = "applied".into();
        receipt.committed_ms = Some(non_row_request.started_ms);
        receipt.returned_ms = Some(non_row_request.command_end_ms);
        receipt.binding_digest = Some(non_row_request.binding_digest.clone());
        assert!(!receipt.valid_for(&non_row_request, 7));
        receipt.row_trace = None;
        assert!(receipt.valid_for(&non_row_request, 7));
    }

    #[test]
    fn ax_press_trace_is_optional_but_strict_when_reported() {
        use crate::guard::submission::{
            NativeAxTrace, NativeAxTraceClockDomain, NativeAxTracePrimitive,
            NativeBackgroundAxTrace, NativeBackgroundAxTraceStage, NativeSubmitResponse,
        };

        let (intent, authority, primitive) = fixture();
        let request = NativeProbeRequest::build(
            "ax-press-trace".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            3,
            100,
            7,
        )
        .unwrap();
        assert_eq!(request.action, "ax_press");
        let called = NativeAxTrace {
            primitive: NativeAxTracePrimitive::AxPress,
            ax_call_count: 1,
            ax_error_code: Some(0),
            clock_domain: NativeAxTraceClockDomain::DispatchTimeUptime,
            call_started_uptime_ns: Some(1_000),
            call_finished_uptime_ns: Some(1_025),
        };
        let mut receipt = NativeSubmitResponse {
            protocol_version: 1,
            kind: "atomic_submit".into(),
            session_epoch: 7,
            request_id: request.request_id.clone(),
            outcome: "applied".into(),
            reason: "effect remains unverified".into(),
            submitted: true,
            committed_ms: Some(110),
            returned_ms: Some(210),
            binding_digest: Some(request.binding_digest.clone()),
            row_trace: None,
            ax_trace: Some(called.clone()),
            // A diagnostic marker cannot change the authority of a valid
            // foreground receipt.
            background_ax_trace: Some(NativeBackgroundAxTrace {
                stage: NativeBackgroundAxTraceStage::Preflight,
                process_identity_matches: false,
                application_boundary_matches: false,
                window_boundary_matches: false,
                target_traversal_complete: false,
                target_matches: false,
                initial_stability_passed: false,
                final_revalidation_passed: false,
                commit_ready: false,
                submitted: false,
            }),
        };
        assert!(receipt.valid_for(&request, 7));

        receipt.outcome = "unknown".into();
        receipt.ax_trace.as_mut().unwrap().ax_error_code = Some(-25200);
        assert!(receipt.valid_for(&request, 7));
        receipt.outcome = "applied".into();
        assert!(!receipt.valid_for(&request, 7));

        // Optional absence means no trace was observable. It is never
        // synthesized into a call result and does not change receipt authority.
        receipt.ax_trace = None;
        assert!(receipt.valid_for(&request, 7));

        receipt.submitted = false;
        receipt.outcome = "stop_latched".into();
        receipt.committed_ms = None;
        receipt.returned_ms = None;
        receipt.binding_digest = None;
        receipt.ax_trace = Some(NativeAxTrace {
            primitive: NativeAxTracePrimitive::AxPress,
            ax_call_count: 0,
            ax_error_code: None,
            clock_domain: NativeAxTraceClockDomain::DispatchTimeUptime,
            call_started_uptime_ns: None,
            call_finished_uptime_ns: None,
        });
        assert!(receipt.valid_for(&request, 7));
        receipt.ax_trace.as_mut().unwrap().ax_call_count = 1;
        receipt.ax_trace.as_mut().unwrap().ax_error_code = Some(-25200);
        receipt.ax_trace.as_mut().unwrap().call_started_uptime_ns = Some(1_000);
        receipt.ax_trace.as_mut().unwrap().call_finished_uptime_ns = Some(1_025);
        assert!(!receipt.valid_for(&request, 7));

        let (intent, authority, primitive) = row_selection_fixture();
        let row_request = NativeProbeRequest::build(
            "ax-trace-wrong-action".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        receipt.request_id = row_request.request_id.clone();
        receipt.ax_trace = Some(called);
        assert!(!receipt.valid_for(&row_request, 7));
    }

    #[test]
    fn row_selection_rejects_other_purposes_actions_and_mixed_current_witnesses() {
        use interaction_contracts::desktop::device::ObservationPurpose;

        for mutation in 0..4 {
            let (mut intent, mut authority, mut primitive) = row_selection_fixture();
            match mutation {
                0 => authority.evidence.purpose = ObservationPurpose::TargetInput,
                1 => {
                    primitive = Primitive::AxAction {
                        action: AxActionKind::Press,
                    };
                    intent.steps[0].primitive = primitive.clone();
                }
                2 => {
                    let proof = authority.evidence.binding_proof.as_mut().unwrap();
                    let DeviceContextWitness::TableViewportV1 { hit_point, .. } =
                        &mut proof.device_context
                    else {
                        unreachable!();
                    };
                    hit_point.x += 1.0;
                }
                _ => {
                    let proof = intent.binding_proof.as_mut().unwrap();
                    let DeviceContextWitness::TableViewportV1 {
                        target_selected, ..
                    } = &mut proof.device_context
                    else {
                        unreachable!();
                    };
                    *target_selected = true;
                    authority.evidence.binding_proof = intent.binding_proof.clone();
                }
            }
            assert!(
                NativeProbeRequest::build(
                    "bad-row-selection".into(),
                    &SubmitContext {
                        intent: &intent,
                        authority,
                    },
                    &primitive,
                    0,
                    100,
                    7,
                )
                .is_err()
            );
        }
    }

    #[test]
    fn row_selection_rejects_a_later_notification_covered_source_read() {
        use interaction_contracts::desktop::ids::RequestId;

        let (mut intent, mut authority, primitive) = row_selection_fixture();
        let original = intent.binding_proof.as_mut().unwrap();
        original.continuity.kind = ObjectIdentityContinuity::NotificationCovered;
        original.continuity.context_digest = format!("bc1:{}", "d".repeat(64));
        authority.evidence.binding_proof = intent.binding_proof.clone();

        let next_source_sequence = authority.evidence.source_sequence + 1;
        authority.evidence.source_sequence = next_source_sequence;
        let current = authority.evidence.binding_proof.as_mut().unwrap();
        current.continuity.source_sequence = next_source_sequence;
        current.snapshot_id = RequestId::new("row-snapshot-next").unwrap();

        assert!(
            NativeProbeRequest::build(
                "later-covered-row-read".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            )
            .is_err()
        );
    }

    #[test]
    fn native_requests_preserve_absolute_core_deadline_and_raw_proof() {
        let (intent, authority, primitive) = fixture();
        let expected_witness = authority
            .evidence
            .binding_proof
            .as_ref()
            .unwrap()
            .device_context
            .clone();
        let request = NativeProbeRequest::build(
            "p1".into(),
            &SubmitContext {
                intent: &intent,
                authority: authority.clone(),
            },
            &primitive,
            3,
            100,
            7,
        )
        .unwrap();
        assert_eq!(request.valid_until_ms, 200);
        assert_eq!(request.started_ms, 100);
        assert_eq!(request.guard_revision, 3);
        assert_eq!(request.stop_seq, 5);
        assert_eq!(request.original_proof, intent.binding_proof.unwrap());
        assert_eq!(
            request.current_proof,
            authority.evidence.binding_proof.unwrap()
        );
        assert_eq!((request.x, request.y), (30.0, 20.0));
        assert_eq!(request.context_witness, expected_witness);
        let wire = serde_json::to_value(&request).unwrap();
        assert_eq!(
            wire["context_witness"],
            serde_json::to_value(expected_witness).unwrap()
        );
        assert!(wire["original_proof"].get("device_context").is_none());
        assert!(wire["current_proof"].get("device_context").is_none());
    }

    #[test]
    fn unsupported_device_context_and_table_viewport_never_reach_native() {
        for mutation in 0..3 {
            let (mut intent, mut authority, primitive) = fixture();
            if mutation == 0 {
                intent
                    .binding_proof
                    .as_mut()
                    .unwrap()
                    .device_context = DeviceContextWitness::Unsupported {
                    reason: interaction_contracts::desktop::binding::DeviceContextUnsupportedReason::TableViewport,
                };
            } else if mutation == 1 {
                authority
                    .evidence
                    .binding_proof
                    .as_mut()
                    .unwrap()
                    .device_context = DeviceContextWitness::Unsupported {
                    reason: interaction_contracts::desktop::binding::DeviceContextUnsupportedReason::TableViewport,
                };
            } else {
                let proof = intent.binding_proof.as_mut().unwrap();
                proof.continuity.scope = BindingProofScope::TableViewport {
                    table_instance_ref: ObjectRef::new("table").unwrap(),
                    scroll_container_instance_ref: ObjectRef::new("scroll").unwrap(),
                    viewport_frame: proof.display_frame,
                    visible_rows_complete: true,
                    columns_complete: true,
                };
                proof.device_context = DeviceContextWitness::Unsupported {
                    reason: interaction_contracts::desktop::binding::DeviceContextUnsupportedReason::TableViewport,
                };
                authority.evidence.binding_proof = intent.binding_proof.clone();
            }
            assert!(
                NativeProbeRequest::build(
                    "unsupported-context".into(),
                    &SubmitContext {
                        intent: &intent,
                        authority,
                    },
                    &primitive,
                    0,
                    100,
                    7,
                )
                .is_err(),
                "mutation {mutation} must not acquire a native input comparator"
            );
        }
    }

    #[test]
    fn native_request_and_context_wire_budgets_fail_closed() {
        let (intent, authority, primitive) = fixture();
        let mut request = NativeProbeRequest::build(
            "bounded".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        let DeviceContextWitness::WholeStructureV1 { target, .. } = &mut request.context_witness
        else {
            unreachable!();
        };
        target.object.label = "x".repeat(MAX_DEVICE_CONTEXT_WITNESS_BYTES + 1);
        assert!(request.validate_wire_budget().is_err());

        let (intent, authority, primitive) = fixture();
        let mut request = NativeProbeRequest::build(
            "bounded".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        request.task_id = "x".repeat(MAX_NATIVE_PROBE_REQUEST_BYTES);
        assert!(request.validate_wire_budget().is_err());
    }
    #[test]
    fn changed_source_identity_clock_or_permission_generation_never_reaches_native() {
        for kind in 0..3 {
            let (intent, mut authority, primitive) = fixture();
            match kind {
                0 => {
                    authority.evidence.binding_proof.as_mut().unwrap().instance =
                        ObjectRef::new("replacement").unwrap()
                }
                1 => authority.evidence.clock_domain = "macos/7/monotonic".into(),
                _ => authority.permit.generation += 1,
            }
            assert!(
                NativeProbeRequest::build(
                    "p1".into(),
                    &SubmitContext {
                        intent: &intent,
                        authority
                    },
                    &primitive,
                    0,
                    100,
                    7
                )
                .is_err()
            );
        }
    }

    #[test]
    fn read_scoped_binding_is_admitted_only_for_its_exact_source_read() {
        let (mut intent, mut authority, primitive) = fixture();
        let proof = intent.binding_proof.as_mut().unwrap();
        proof.continuity.kind = ObjectIdentityContinuity::ReadScoped;
        proof.continuity.source_sequence = 1;
        proof.continuity.context_digest = format!("bc1:{}", "b".repeat(64));
        authority.evidence.binding_proof = intent.binding_proof.clone();
        let request = NativeProbeRequest::build(
            "read-scoped".into(),
            &SubmitContext {
                intent: &intent,
                authority: authority.clone(),
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        assert_eq!(request.source_sequence, 1);

        let mut refreshed = authority.clone();
        refreshed.evidence.source_sequence = 2;
        let current = refreshed.evidence.binding_proof.as_mut().unwrap();
        current.continuity.source_sequence = 2;
        current.continuity.context_digest = format!("bc1:{}", "c".repeat(64));
        current.snapshot_id =
            interaction_contracts::desktop::ids::RequestId::new("snap-2").unwrap();
        assert!(
            NativeProbeRequest::build(
                "read-scoped-refresh".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: refreshed
                },
                &primitive,
                0,
                100,
                7,
            )
            .is_err(),
            "a later Source read requires a new binding, decision, and permit"
        );

        let mut mismatched = authority;
        mismatched.evidence.source_sequence = 2;
        assert!(
            NativeProbeRequest::build(
                "read-scoped-sequence-mismatch".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: mismatched
                },
                &primitive,
                0,
                100,
                7,
            )
            .is_err(),
            "the proof sequence must equal the current evidence sequence"
        );
    }

    #[test]
    fn ordinary_ax_press_cannot_use_a_table_viewport_proof() {
        use interaction_contracts::desktop::source::Rect;

        let (mut intent, mut authority, primitive) = fixture();
        let proof = intent.binding_proof.as_mut().unwrap();
        proof.continuity.scope = BindingProofScope::TableViewport {
            table_instance_ref: ObjectRef::new("table-1").unwrap(),
            scroll_container_instance_ref: ObjectRef::new("scroll-1").unwrap(),
            viewport_frame: Rect {
                x: 0.0,
                y: 0.0,
                width: 100.0,
                height: 100.0,
            },
            visible_rows_complete: true,
            columns_complete: true,
        };
        authority.evidence.binding_proof = intent.binding_proof.clone();
        assert!(
            NativeProbeRequest::build(
                "viewport-scope".into(),
                &SubmitContext {
                    intent: &intent,
                    authority
                },
                &primitive,
                0,
                100,
                7,
            )
            .is_err(),
            "only the dedicated AXSelected=true row route accepts a table viewport proof"
        );
    }

    #[test]
    fn expired_or_fabricated_command_windows_are_rejected_before_writing() {
        let (intent, mut authority, primitive) = fixture();
        authority.valid_until_ms = 100;
        assert!(
            NativeProbeRequest::build(
                "p1".into(),
                &SubmitContext {
                    intent: &intent,
                    authority: authority.clone()
                },
                &primitive,
                0,
                100,
                7
            )
            .is_err()
        );
        authority.valid_until_ms = 200;
        authority.command_end_ms = 1000;
        assert!(
            NativeProbeRequest::build(
                "p1".into(),
                &SubmitContext {
                    intent: &intent,
                    authority
                },
                &primitive,
                0,
                100,
                7
            )
            .is_err()
        );
    }
    #[test]
    fn eligible_native_replies_cannot_become_input_tokens_or_cross_request_epochs() {
        let (intent, authority, primitive) = fixture();
        let request = NativeProbeRequest::build(
            "p1".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        let mut response = NativeProbeResponse {
            protocol_version: 1,
            kind: "authority_probe".into(),
            session_epoch: 7,
            request_id: "p1".into(),
            outcome: "eligible".into(),
            reason: "read only".into(),
            binding_digest: Some(request.binding_digest.clone()),
            input_authorized: false,
        };
        assert!(response.valid_for(&request, 7));
        assert!(!response.valid_for(&request, 8));
        response.input_authorized = true;
        assert!(!response.valid_for(&request, 7));
        response.input_authorized = false;
        response.outcome = "revoked".into();
        assert!(!response.valid_for(&request, 7));
        response.binding_digest = None;
        assert!(response.valid_for(&request, 7));
    }

    #[test]
    fn atomic_receipts_preserve_uncertainty_after_submission() {
        use crate::guard::submission::NativeSubmitResponse;
        let (intent, authority, primitive) = fixture();
        let request = NativeProbeRequest::build(
            "p1".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        let mut receipt = NativeSubmitResponse {
            protocol_version: 1,
            kind: "atomic_submit".into(),
            session_epoch: 7,
            request_id: "p1".into(),
            outcome: "applied".into(),
            reason: "effect unverified".into(),
            submitted: true,
            committed_ms: Some(110),
            returned_ms: Some(210),
            binding_digest: Some(request.binding_digest.clone()),
            row_trace: None,
            ax_trace: None,
            background_ax_trace: None,
        };
        // A receipt may arrive after the fixed authority expired.
        assert!(receipt.valid_for(&request, 7));
        receipt.outcome = "unknown".into();
        assert!(receipt.valid_for(&request, 7));
        receipt.outcome = "rejected".into();
        assert!(!receipt.valid_for(&request, 7));
        receipt.submitted = false;
        assert!(!receipt.valid_for(&request, 7));
        receipt.committed_ms = None;
        receipt.returned_ms = None;
        receipt.binding_digest = None;
        assert!(receipt.valid_for(&request, 7));
        assert!(!receipt.valid_for(&request, 8));
        receipt.request_id = "other".into();
        assert!(!receipt.valid_for(&request, 7));
    }

    #[test]
    fn atomic_receipts_cannot_claim_a_commit_outside_the_core_window() {
        use crate::guard::submission::NativeSubmitResponse;
        let (intent, authority, primitive) = fixture();
        let request = NativeProbeRequest::build(
            "p1".into(),
            &SubmitContext {
                intent: &intent,
                authority,
            },
            &primitive,
            0,
            100,
            7,
        )
        .unwrap();
        let mut receipt = NativeSubmitResponse {
            protocol_version: 1,
            kind: "atomic_submit".into(),
            session_epoch: 7,
            request_id: "p1".into(),
            outcome: "applied".into(),
            reason: "ok".into(),
            submitted: true,
            committed_ms: Some(200),
            returned_ms: Some(201),
            binding_digest: Some(request.binding_digest.clone()),
            row_trace: None,
            ax_trace: None,
            background_ax_trace: None,
        };
        assert!(!receipt.valid_for(&request, 7));
        receipt.committed_ms = Some(99);
        assert!(!receipt.valid_for(&request, 7));
        receipt.committed_ms = Some(110);
        receipt.returned_ms = Some(109);
        assert!(!receipt.valid_for(&request, 7));
        receipt.returned_ms = Some(111);
        receipt.binding_digest = Some("wrong".into());
        assert!(!receipt.valid_for(&request, 7));
    }
    #[test]
    fn set_value_enforces_registered_text_boolean_and_utf8_byte_policies() {
        for (role, app, subrole, value, allowed) in [
            (
                "AXTextField",
                "com.apple.TextEdit",
                None,
                "中文\nHello 👋".to_string(),
                true,
            ),
            (
                "AXTextField",
                "com.lingxi.computer-user.mvp-fixture",
                None,
                "Alert threshold".to_string(),
                true,
            ),
            (
                "AXTextArea",
                "com.lingxi.computer-user.mvp-fixture",
                None,
                "Notes".to_string(),
                true,
            ),
            (
                "AXTextArea",
                "com.apple.TextEdit",
                None,
                "a".repeat(2048),
                true,
            ),
            (
                "AXTextArea",
                "com.apple.TextEdit",
                None,
                "中".repeat(683),
                false,
            ),
            (
                "AXTextField",
                "unregistered.app",
                None,
                "text".into(),
                false,
            ),
            (
                "AXTextField",
                "com.apple.TextEdit",
                Some("AXSecureTextField"),
                "secret".into(),
                false,
            ),
            (
                "AXTextField",
                "com.apple.TextEdit",
                Some("AXUnknown"),
                "text".into(),
                false,
            ),
            (
                "AXTextField",
                "com.apple.TextEdit",
                None,
                "bad\0".into(),
                false,
            ),
            ("AXCheckBox", "test.app", None, "on".into(), true),
            ("AXCheckBox", "test.app", None, "true".into(), false),
        ] {
            let (mut intent, mut authority, _) = fixture();
            let primitive = Primitive::AxAction {
                action: AxActionKind::SetValue { value },
            };
            intent.steps[0].primitive = primitive.clone();
            let proof = intent.binding_proof.as_mut().unwrap();
            proof.fingerprint.role = role.into();
            proof.fingerprint.app = app.into();
            proof.fingerprint.subrole = subrole.map(str::to_string);
            sync_device_context(proof);
            intent.binding_fingerprint = Some(proof.fingerprint.digest());
            authority.evidence.binding_proof = intent.binding_proof.clone();
            let result = NativeProbeRequest::build(
                "value".into(),
                &SubmitContext {
                    intent: &intent,
                    authority,
                },
                &primitive,
                0,
                100,
                7,
            );
            assert_eq!(result.is_ok(), allowed, "{role}/{app}/{subrole:?}");
            if let Ok(request) = result {
                assert_eq!(request.action, "ax_set_value");
            }
        }
    }
}
