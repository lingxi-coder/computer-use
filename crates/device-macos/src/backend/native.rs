//! Nonblocking production backend: the same native worker validates the target
//! and submits on that AX handle. No simulated authority or input log is used.
use crate::guard::owned_value::owned_action_value_is_valid;
use crate::guard::submission::NativeSubmitResponse;
use crate::guard::{GuardClient, GuardSnapshot};
use execution_core::backend::{
    HitTestOutcome, HitTestRequest, OwnedFirstSaveSubmitContext, SubmitCompletion, SubmitContext,
    SubmitOutcome,
};
use interaction_contracts::desktop::binding::{
    BindingProofScope, DeviceContextWitness, FocusedKeyProfile, LayoutIndependentSpecialKey,
    MenuBindingScope, RowRevisitNavigationBindingScope,
};
use interaction_contracts::desktop::device::{ObservationPurpose, PermitRef};
use interaction_contracts::desktop::error::FailureCode;
use interaction_contracts::desktop::modal_activation_binding::ModalParentActivationBindingScope;
use interaction_contracts::desktop::owned_registration::OwnedDocumentRegistration;
use interaction_contracts::desktop::owned_first_save::{
    OwnedFirstSaveBootstrap, OwnedFirstSaveDeviceAuthorization,
    OwnedFirstSaveExecutionRequest, OwnedFirstSaveOneShotGrant,
};
use interaction_contracts::desktop::primitive::{AxActionKind, Modifiers, Primitive};

pub struct NativeAxBackend {
    target: (u32, String),
    window: Option<String>,
    guard: Option<GuardClient>,
    ready: bool,
    keyboard_ready: bool,
    guard_revision: Option<u64>,
    sequence: u64,
    pending: Option<(u64, u64, String)>,
    preflight_rejection: Option<NativeSubmitResponse>,
    owned_registration: Option<Box<OwnedDocumentRegistration>>,
    owned_save_enabled: bool,
    owned_first_save_bootstrap: Option<Box<OwnedFirstSaveBootstrap>>,
}

fn modal_parent_activation_proof(proof: &interaction_contracts::desktop::binding::BindingProof) -> bool {
    matches!(
        &proof.continuity.scope,
        BindingProofScope::ModalParentActivationV1 { .. }
    ) || matches!(
        &proof.device_context,
        DeviceContextWitness::ModalParentActivationV1 { .. }
    )
}

pub(crate) fn modal_parent_activation_matches_configured_target(
    proof: &interaction_contracts::desktop::binding::BindingProof,
    target: &(u32, String),
    configured_parent_window: &str,
) -> bool {
    let (
        BindingProofScope::ModalParentActivationV1 {
            allowed_scope,
            parent_window_id,
        },
        DeviceContextWitness::ModalParentActivationV1 { context },
    ) = (&proof.continuity.scope, &proof.device_context)
    else {
        return false;
    };
    let scope = ModalParentActivationBindingScope {
        allowed_scope: allowed_scope.clone(),
        parent_window_id: parent_window_id.clone(),
    };
    parent_window_id.as_str() == configured_parent_window
        && context.validate(&scope).is_ok()
        && context.parent.window_id.as_str() == configured_parent_window
        && context.app.pid == target.0
        && context.app.bundle_id.as_str() == target.1.as_str()
        && context.process.pid == target.0
        && proof.fingerprint.app_pid == target.0
        && proof.fingerprint.app.as_str() == target.1.as_str()
        && proof.fingerprint.window_id.as_str() == configured_parent_window
        && proof.supports_window_activation()
        && proof.menu_scope.is_none()
        && proof.focus_scope.is_none()
        && proof.row_popup_scope.is_none()
        && proof.modal_scope.is_none()
}

fn row_revisit_navigation_proof(proof: &interaction_contracts::desktop::binding::BindingProof) -> bool {
    matches!(
        &proof.continuity.scope,
        BindingProofScope::RowRevisitNavigationV1 { .. }
    ) || matches!(
        &proof.device_context,
        DeviceContextWitness::RowRevisitNavigationV1 { .. }
    )
}

pub(crate) fn row_revisit_navigation_matches_configured_target(
    proof: &interaction_contracts::desktop::binding::BindingProof,
    target: &(u32, String),
    configured_window: &str,
) -> bool {
    let (
        BindingProofScope::RowRevisitNavigationV1 { scope },
        DeviceContextWitness::RowRevisitNavigationV1 {
            app,
            window,
            source,
            children,
            target_child_index,
            ..
        },
    ) = (&proof.continuity.scope, &proof.device_context)
    else {
        return false;
    };
    let static_scope = RowRevisitNavigationBindingScope {
        profile_id: scope.profile_id.clone(),
        target: scope.target.clone(),
        transition: scope.transition,
    };
    let Some(target_child) = children.get(usize::from(*target_child_index)) else {
        return false;
    };
    scope.validate().is_ok()
        && static_scope.destination_semantic().ok()
            == proof.row_revisit_navigation_target_semantic()
        && app.bundle_id.as_str() == target.1.as_str()
        && app.pid == target.0
        && window.owner_bundle_id.as_str() == target.1.as_str()
        && window.window_id.as_str() == configured_window
        && source.process.pid == target.0
        && source.origin_window_id.as_str() == configured_window
        && source.verified_source_sequence == proof.continuity.source_sequence
        && target_child.object.frame == proof.display_frame
        && proof.binding.as_str() == proof.row_revisit_navigation_target_semantic().unwrap_or_default()
        && proof.supports_row_revisit_navigation()
        && proof.menu_scope.is_none()
        && proof.focus_scope.is_none()
        && proof.row_popup_scope.is_none()
        && proof.modal_scope.is_none()
}

impl NativeAxBackend {
    pub fn new(target: (u32, String), window: Option<String>) -> Self {
        Self {
            target,
            window,
            guard: None,
            ready: false,
            keyboard_ready: false,
            guard_revision: None,
            sequence: 0,
            pending: None,
            preflight_rejection: None,
            owned_registration: None,
            owned_save_enabled: false,
            owned_first_save_bootstrap: None,
        }
    }
    pub fn new_owned_value(
        target: (u32, String),
        registration: Box<OwnedDocumentRegistration>,
        owned_save_enabled: bool,
    ) -> Self {
        let mut backend = Self::new(target, None);
        backend.owned_registration = Some(registration);
        backend.owned_save_enabled = owned_save_enabled;
        backend
    }
    pub fn new_owned_first_save(
        target: (u32, String),
        bootstrap: Box<OwnedFirstSaveBootstrap>,
    ) -> Self {
        let mut backend = Self::new(target, None);
        backend.owned_first_save_bootstrap = Some(bootstrap);
        backend
    }
    pub fn owned_first_save_authorization(
        &self,
        grant: &OwnedFirstSaveOneShotGrant,
    ) -> Result<OwnedFirstSaveDeviceAuthorization, String> {
        self.owned_first_save_bootstrap
            .as_deref()
            .ok_or("private first-save startup bootstrap unavailable")?
            .authorization(grant)
    }
    pub fn attach(&mut self, guard: GuardClient) -> Result<(), String> {
        if self.guard.is_some()
            || guard.execution_target() != Some((self.target.0, self.target.1.as_str()))
            || guard.execution_window() != self.window.as_deref()
            || guard.is_owned_value_execution() != self.owned_registration.is_some()
            || guard.is_owned_save_execution() != self.owned_save_enabled
            || guard.is_owned_first_save_execution()
                != self.owned_first_save_bootstrap.is_some()
        {
            return Err("native guard scope mismatch or already attached".into());
        }
        self.guard = Some(guard);
        Ok(())
    }
    pub fn guard_mut(&mut self) -> Option<&mut GuardClient> {
        self.guard.as_mut()
    }
    pub fn ready(&self) -> bool {
        self.ready && self.guard.is_some()
    }
    pub fn snapshot(&mut self, snapshot: &GuardSnapshot) {
        self.guard_revision = Some(snapshot.revision());
        self.ready = snapshot.accessibility
            && snapshot.human_input
            && snapshot.startup_mouse_buttons_clear
            && snapshot.authority_clock_ready
            && snapshot.host_alive
            && snapshot.supervisor_alive;
        self.keyboard_ready = snapshot.keyboard_input_available && snapshot.startup_keyboard_clear;
    }
    pub fn disable(&mut self) {
        if let Some(reply) = self.guard.as_mut().and_then(|guard| {
            guard.reject_key_preflight("native guard lost before key atomic submission")
        }) {
            self.preflight_rejection = Some(reply);
        }
        self.ready = false;
        self.keyboard_ready = false;
        self.guard = None;
    }
    fn supported(&self, primitive: &Primitive, context: &SubmitContext<'_>) -> bool {
        if self.owned_registration.is_some() {
            return false;
        }
        let row_selection = context.authority.evidence.purpose == ObservationPurpose::RowSelection
            && matches!(
                primitive,
                Primitive::AxAction {
                    action: AxActionKind::SetSelectedTrue
                }
            );
        let row_viewport_scroll = context.authority.evidence.purpose
            == ObservationPurpose::RowViewportScroll
            && matches!(primitive, Primitive::Scroll { dx: 0, dy } if (-120..=-1).contains(dy));
        let row_viewport_scroll_prepare = context.authority.evidence.purpose
            == ObservationPurpose::RowViewportScrollPrepare
            && matches!(primitive, Primitive::PointerPosition { .. });
        let row_popup_edit_open = context.authority.evidence.purpose
            == ObservationPurpose::RowPopupEditOpen
            && matches!(
                primitive,
                Primitive::AxAction {
                    action: AxActionKind::ShowMenu
                }
            );
        let row_popup_edit_choice = context.authority.evidence.purpose
            == ObservationPurpose::RowPopupEditChoice
            && matches!(
                primitive,
                Primitive::AxAction {
                    action: AxActionKind::Press
                }
            );
        let row_revisit_navigation = context.authority.evidence.purpose
            == ObservationPurpose::RowRevisitNavigation
            && matches!(
                primitive,
                Primitive::AxAction {
                    action: AxActionKind::Press
                }
            );
        let row_revisit_navigation_claim = context
            .intent
            .binding_proof
            .as_ref()
            .is_some_and(row_revisit_navigation_proof)
            || context
                .authority
                .evidence
                .binding_proof
                .as_ref()
                .is_some_and(row_revisit_navigation_proof);
        if row_revisit_navigation_claim != row_revisit_navigation {
            return false;
        }
        let window_activation = context.authority.evidence.purpose
            == ObservationPurpose::WindowActivation
            && matches!(primitive, Primitive::ActivateWindow { .. });
        let modal_parent_activation = window_activation
            && (context
                .intent
                .binding_proof
                .as_ref()
                .is_some_and(modal_parent_activation_proof)
                || context
                    .authority
                    .evidence
                    .binding_proof
                    .as_ref()
                    .is_some_and(modal_parent_activation_proof));
        let modal = matches!(
            context.authority.evidence.purpose,
            ObservationPurpose::ModalButton
                | ObservationPurpose::ModalCategoryOpen
                | ObservationPurpose::ModalCategoryChoice
        );
        let proof_supported =
            |proof: Option<&interaction_contracts::desktop::binding::BindingProof>| {
                proof.is_some_and(|proof| {
                    if row_selection {
                        proof.supports_row_selection()
                    } else if row_viewport_scroll || row_viewport_scroll_prepare {
                        proof.supports_row_viewport_scroll()
                    } else if row_popup_edit_open {
                        proof.supports_row_popup_edit_open()
                    } else if row_popup_edit_choice {
                        proof.supports_row_popup_edit_choice()
                    } else if row_revisit_navigation {
                        proof.supports_row_revisit_navigation()
                    } else if modal {
                        match context.authority.evidence.purpose {
                            ObservationPurpose::ModalButton => proof.supports_modal_button(),
                            ObservationPurpose::ModalCategoryOpen => {
                                proof.supports_modal_category_open()
                            }
                            ObservationPurpose::ModalCategoryChoice => {
                                proof.supports_modal_category_choice()
                            }
                            _ => false,
                        }
                    } else if window_activation {
                        proof.supports_window_activation()
                    } else {
                        proof.supports_native_input()
                    }
                })
            };
        if !proof_supported(context.intent.binding_proof.as_ref())
            || !proof_supported(context.authority.evidence.binding_proof.as_ref())
        {
            return false;
        }
        self.ready()
            && self.pending.is_none()
            && match primitive {
                Primitive::AxAction { action } if modal => {
                    let correct_action = match context.authority.evidence.purpose {
                        ObservationPurpose::ModalCategoryOpen => *action == AxActionKind::ShowMenu,
                        ObservationPurpose::ModalButton
                        | ObservationPurpose::ModalCategoryChoice => *action == AxActionKind::Press,
                        _ => false,
                    };
                    correct_action
                        && self.window.is_some()
                        && context
                            .intent
                            .attempt_id
                            .as_deref()
                            .is_some_and(|id| !id.is_empty())
                        && context.intent.binding_proof == context.authority.evidence.binding_proof
                        && context
                            .intent
                            .validate_against_observation(&context.authority.evidence)
                            .is_ok()
                }
                Primitive::KeyPress { key, modifiers } => {
                    self.keyboard_ready
                        && self.window.is_some()
                        && context.authority.evidence.purpose == ObservationPurpose::FocusedControl
                        && *modifiers == Modifiers::default()
                        && context.intent.binding_proof.as_ref().is_some_and(|p| {
                            p.menu_scope.is_none()
                                && p.fingerprint.role == "AXCheckBox"
                                && p.focus_scope.as_ref().is_some_and(|focus| {
                                    focus.profile == FocusedKeyProfile::MacosAtomicSpecialKeyV1
                                        && focus.key == LayoutIndependentSpecialKey::Space
                                        && key == focus.key.canonical_name()
                                })
                        })
                }
                Primitive::AxAction {
                    action: AxActionKind::ShowMenu,
                } if row_popup_edit_open => {
                    self.window.is_some()
                        && context
                            .intent
                            .attempt_id
                            .as_deref()
                            .is_some_and(|attempt| !attempt.is_empty())
                        && context.intent.binding_proof == context.authority.evidence.binding_proof
                        && context.intent.binding_proof.as_ref().is_some_and(|proof| {
                            proof.menu_scope.is_none()
                                && proof.focus_scope.is_none()
                                && proof.row_popup_edit_open_point().is_some()
                                && proof.row_popup_edit_target_semantic()
                                    == Some(context.intent.target_ref.as_str())
                        })
                }
                Primitive::AxAction {
                    action: AxActionKind::Press,
                } if row_popup_edit_choice => {
                    self.window.is_some()
                        && context
                            .intent
                            .attempt_id
                            .as_deref()
                            .is_some_and(|attempt| !attempt.is_empty())
                        && context.intent.binding_proof == context.authority.evidence.binding_proof
                        && context.intent.binding_proof.as_ref().is_some_and(|proof| {
                            proof.menu_scope.is_none()
                                && proof.focus_scope.is_none()
                                && proof.row_popup_edit_choice_point().is_some()
                                && proof.row_popup_edit_target_semantic()
                                    == Some(context.intent.target_ref.as_str())
                        })
                }
                Primitive::AxAction {
                    action: AxActionKind::Press,
                } if row_revisit_navigation => {
                    self.window.as_deref().is_some_and(|window| {
                        context.intent.attempt_id.as_deref().is_some_and(|attempt| !attempt.is_empty())
                            && context.intent.binding_proof == context.authority.evidence.binding_proof
                            && context.intent.validate_against_observation(&context.authority.evidence).is_ok()
                            && context.intent.binding_proof.as_ref().is_some_and(|proof| {
                                row_revisit_navigation_matches_configured_target(
                                    proof,
                                    &self.target,
                                    window,
                                )
                            })
                            && context.authority.evidence.binding_proof.as_ref().is_some_and(
                                |proof| {
                                    matches!(
                                        &proof.device_context,
                                        DeviceContextWitness::RowRevisitNavigationV1 { source, .. }
                                            if source.session_epoch == context.authority.evidence.session_epoch
                                                && source.verified_source_sequence == context.authority.evidence.source_sequence
                                                && source.verified_observed_ms == context.authority.evidence.observed_ms
                                    )
                                },
                            )
                    })
                }
                Primitive::AxAction {
                    action: AxActionKind::Press,
                } if context.authority.evidence.purpose == ObservationPurpose::MenuSelection => {
                    self.window.is_some()
                        && context.intent.binding_proof.as_ref().is_some_and(|p| {
                            matches!(p.menu_scope, Some(MenuBindingScope::Item { .. }))
                                && p.focus_scope.is_none()
                        })
                }
                Primitive::AxAction {
                    action: AxActionKind::SetSelectedTrue,
                } => {
                    row_selection
                        && context.intent.binding_proof.as_ref().is_some_and(|proof| {
                            proof.menu_scope.is_none() && proof.focus_scope.is_none()
                        })
                }
                Primitive::AxAction {
                    action:
                        AxActionKind::Press | AxActionKind::SetValue { .. } | AxActionKind::ShowMenu,
                }
                | Primitive::Click { .. }
                | Primitive::PointerPosition { .. } => {
                    if row_viewport_scroll_prepare {
                        let expected = context
                            .intent
                            .binding_proof
                            .as_ref()
                            .and_then(|proof| proof.row_viewport_scroll_prepare_point());
                        self.window.is_some()
                            && context
                                .intent
                                .attempt_id
                                .as_deref()
                                .is_some_and(|attempt| !attempt.is_empty())
                            && expected.is_some_and(|point| {
                                matches!(primitive,
                                    Primitive::PointerPosition { x, y } if (*x, *y) == point
                                )
                            })
                            && context.intent.binding_proof.as_ref().is_some_and(|proof| {
                                proof.menu_scope.is_none()
                                    && proof.focus_scope.is_none()
                                    && proof.row_viewport_scroll_target_semantic()
                                        == Some(context.intent.target_ref.as_str())
                            })
                    } else {
                        context.authority.evidence.purpose == ObservationPurpose::TargetInput
                            && context.intent.binding_proof.as_ref().is_some_and(|p| {
                                p.focus_scope.is_none()
                                    && match &p.menu_scope {
                                        None => true,
                                        Some(MenuBindingScope::Opener { .. }) => matches!(
                                            primitive,
                                            Primitive::AxAction {
                                                action: AxActionKind::ShowMenu
                                            }
                                        ),
                                        Some(MenuBindingScope::Item { .. }) => false,
                                    }
                            })
                    }
                }
                Primitive::Scroll { dx, dy } => {
                    if row_viewport_scroll {
                        self.window.is_some()
                            && *dx == 0
                            && (-120..=-1).contains(dy)
                            && context.intent.attempt_id.is_some()
                            && context.intent.binding_proof.as_ref().is_some_and(|proof| {
                                proof.menu_scope.is_none() && proof.focus_scope.is_none()
                            })
                    } else {
                        context.authority.evidence.purpose == ObservationPurpose::TargetInput
                            && context.intent.binding_proof.as_ref().is_some_and(|proof| {
                                proof.focus_scope.is_none()
                                    && match &proof.menu_scope {
                                        None => true,
                                        Some(MenuBindingScope::Opener { .. }) => false,
                                        Some(MenuBindingScope::Item { .. }) => false,
                                    }
                            })
                    }
                }
                Primitive::ActivateWindow { app } => {
                    app == &self.target.1
                        && self.window.is_some()
                        && context.authority.evidence.purpose
                            == ObservationPurpose::WindowActivation
                        && context
                            .intent
                            .binding_proof
                            .as_ref()
                            .is_some_and(|p| p.menu_scope.is_none() && p.focus_scope.is_none())
                        && (!modal_parent_activation
                            || (context.intent.binding_proof
                                == context.authority.evidence.binding_proof
                                && context
                                    .intent
                                    .attempt_id
                                    .as_deref()
                                    .is_some_and(|attempt| !attempt.is_empty())
                                && context
                                    .intent
                                    .validate_against_observation(&context.authority.evidence)
                                    .is_ok()
                                && context.intent.binding_proof.as_ref().is_some_and(|proof| {
                                    self.window.as_deref().is_some_and(|parent| {
                                        modal_parent_activation_matches_configured_target(
                                            proof,
                                            &self.target,
                                            parent,
                                        )
                                    })
                                })))
                }
                _ => false,
            }
            && context.intent.steps.len() == 1
            && context.intent.steps[0].offset_ms == 0
            && context.intent.binding_proof.as_ref().is_some_and(|p| {
                p.fingerprint.app_pid == self.target.0
                    && p.fingerprint.app == self.target.1
                    && if modal {
                        match (
                            &p.continuity.scope,
                            &p.device_context,
                            p.modal_scope.as_ref(),
                            self.window.as_deref(),
                        ) {
                            (
                                BindingProofScope::ModalV1 { allowed_scope },
                                DeviceContextWitness::ModalSheetV1 { context },
                                Some(stage),
                                Some(parent),
                            ) => {
                                context.sheet.window.window_id == p.fingerprint.window_id
                                    && context
                                        .validate_against_scope(allowed_scope, parent, stage)
                                        .is_ok()
                            }
                            _ => false,
                        }
                    } else {
                        self.window
                            .as_ref()
                            .is_none_or(|w| &p.fingerprint.window_id == w)
                    }
                    && (!modal_parent_activation
                        || (context.intent.binding_proof
                            == context.authority.evidence.binding_proof
                            && context
                                .intent
                                .attempt_id
                                .as_deref()
                                .is_some_and(|attempt| !attempt.is_empty())
                            && context
                                .intent
                                .validate_against_observation(&context.authority.evidence)
                                .is_ok()
                            && context.authority.evidence.binding_proof.as_ref().is_some_and(
                                |current| {
                                    self.window.as_deref().is_some_and(|parent| {
                                        modal_parent_activation_matches_configured_target(
                                            current,
                                            &self.target,
                                            parent,
                                        )
                                    }) && matches!(
                                        &current.device_context,
                                        DeviceContextWitness::ModalParentActivationV1 { context: modal_context }
                                            if modal_context.session_epoch == context.authority.evidence.session_epoch
                                                && modal_context.verified_source_sequence == context.authority.evidence.source_sequence
                                                && modal_context.verified_observed_ms == context.authority.evidence.observed_ms
                                    )
                                },
                            )))
                    && (!row_revisit_navigation
                        || (context.intent.binding_proof
                            == context.authority.evidence.binding_proof
                            && context
                                .intent
                                .attempt_id
                                .as_deref()
                                .is_some_and(|attempt| !attempt.is_empty())
                            && context
                                .intent
                                .validate_against_observation(&context.authority.evidence)
                                .is_ok()
                            && self.window.as_deref().is_some_and(|window| {
                                context.authority.evidence.binding_proof.as_ref().is_some_and(
                                    |proof| {
                                        row_revisit_navigation_matches_configured_target(
                                            proof,
                                            &self.target,
                                            window,
                                        )
                                    },
                                )
                            })))
            })
    }
    fn supported_owned_value(&self, primitive: &Primitive, context: &SubmitContext<'_>) -> bool {
        let Some(registration) = self.owned_registration.as_deref() else {
            return false;
        };
        let Some(original) = context.intent.owned_document_proof.as_deref() else {
            return false;
        };
        let Some(current) = context.authority.evidence.owned_document_proof.as_deref() else {
            return false;
        };
        let action_is_authorized = match primitive {
            Primitive::AxAction {
                action: AxActionKind::SetValue { value },
            } => {
                context.authority.evidence.purpose == ObservationPurpose::OwnedDocumentValueSetter
                    && owned_action_value_is_valid("ax_set_owned_document_value", value)
            }
            Primitive::AxAction {
                action: AxActionKind::SaveOwnedDocument { expected_value },
            } => {
                self.owned_save_enabled
                    && context.authority.evidence.purpose == ObservationPurpose::OwnedDocumentSave
                    && owned_action_value_is_valid("ax_save_document", expected_value)
            }
            _ => false,
        };
        self.ready()
            && self.pending.is_none()
            && action_is_authorized
            && context.intent.binding_proof.is_none()
            && context.intent.owned_document_proof.is_some()
            && context.authority.evidence.binding_proof.is_none()
            && context.authority.evidence.owned_document_proof.is_some()
            && original.validate_registration(registration).is_ok()
            && current.validate_registration(registration).is_ok()
            && original.same_instance(current)
            && context.intent.session_epoch == original.session_epoch
            && context.authority.evidence.session_epoch == current.session_epoch
            && context.intent.target_ref == original.binding.as_str()
            && context.authority.evidence.target_ref == current.binding.as_str()
            && original.receiver.process == registration.process_identity()
    }
    pub fn hit_test(&mut self, request: &HitTestRequest<'_>) -> HitTestOutcome {
        if self.owned_registration.is_some() || self.owned_first_save_bootstrap.is_some() {
            HitTestOutcome::Unresolved
        } else if self.supported(request.primitive, request.context) {
            HitTestOutcome::CheckedDuringSubmit
        } else {
            HitTestOutcome::Unresolved
        }
    }
    pub fn submit(&mut self, primitive: &Primitive, context: &SubmitContext<'_>) -> SubmitOutcome {
        if self.owned_first_save_bootstrap.is_some() {
            return SubmitOutcome::Rejected;
        }
        if self.owned_registration.is_some() {
            if !self.supported_owned_value(primitive, context) {
                return SubmitOutcome::Rejected;
            }
            let Some(sequence) = self.sequence.checked_add(1) else {
                return SubmitOutcome::Rejected;
            };
            self.preflight_rejection = None;
            let Some(guard) = self.guard.as_mut() else {
                return SubmitOutcome::Rejected;
            };
            if let Err(error) = guard.submit_owned_value_at_revision(
                context,
                primitive,
                self.guard_revision.unwrap(),
                self.owned_registration.as_deref().unwrap(),
            ) {
                eprintln!("owned value submission could not enqueue: {error}");
                return SubmitOutcome::Rejected;
            }
            self.sequence = sequence;
            self.pending = Some((
                sequence,
                context.intent.session_epoch,
                context.intent.intent_id.clone(),
            ));
            return SubmitOutcome::Pending {
                sequence,
                reply_deadline_ms: context.authority.valid_until_ms.saturating_add(500),
            };
        }
        if !self.supported(primitive, context) {
            return SubmitOutcome::Rejected;
        }
        let Some(sequence) = self.sequence.checked_add(1) else {
            return SubmitOutcome::Rejected;
        };
        self.preflight_rejection = None;
        let guard = self.guard.as_mut().unwrap();
        if let Err(error) =
            guard.submit_press_at_revision(context, primitive, self.guard_revision.unwrap())
        {
            eprintln!("native submission could not enqueue: {error}");
            return SubmitOutcome::Rejected;
        }
        self.sequence = sequence;
        self.pending = Some((
            sequence,
            context.intent.session_epoch,
            context.intent.intent_id.clone(),
        ));
        SubmitOutcome::Pending {
            sequence,
            reply_deadline_ms: context.authority.valid_until_ms.saturating_add(500),
        }
    }

    pub fn submit_owned_first_save(
        &mut self,
        primitive: &Primitive,
        context: &OwnedFirstSaveSubmitContext<'_>,
    ) -> SubmitOutcome {
        let Some(bootstrap) = self.owned_first_save_bootstrap.as_deref() else {
            return SubmitOutcome::Rejected;
        };
        if !self.ready()
            || self.pending.is_some()
            || self.owned_registration.is_some()
            || self.target.0 != bootstrap.registration.pid
            || self.target.1 != bootstrap.registration.bundle_id
        {
            return SubmitOutcome::Rejected;
        }
        let Ok(authorization) = bootstrap.authorization(context.grant) else {
            return SubmitOutcome::Rejected;
        };
        let request = OwnedFirstSaveExecutionRequest {
            grant: Box::new(context.grant.clone()),
            intent: Box::new(context.intent.clone()),
            acked_stop_seq: context.stop_seq,
        };
        if request.validate_for_authorization(&authorization).is_err()
            || context.intent.binding_proof.is_some()
            || context.intent.binding_fingerprint.is_some()
            || context.intent.owned_document_proof.is_some()
        {
            return SubmitOutcome::Rejected;
        }
        let Some(sequence) = self.sequence.checked_add(1) else {
            return SubmitOutcome::Rejected;
        };
        let Some(guard_revision) = self.guard_revision else {
            return SubmitOutcome::Rejected;
        };
        self.preflight_rejection = None;
        let Some(guard) = self.guard.as_mut() else {
            return SubmitOutcome::Rejected;
        };
        if let Err(error) = guard.submit_owned_first_save_at_revision(
            context,
            primitive,
            guard_revision,
            bootstrap,
        ) {
            eprintln!("typed first-save submission could not enqueue: {error}");
            return SubmitOutcome::Rejected;
        }
        self.sequence = sequence;
        self.pending = Some((
            sequence,
            context.intent.session_epoch,
            context.intent.intent_id.clone(),
        ));
        SubmitOutcome::Pending {
            sequence,
            reply_deadline_ms: context.valid_until_ms.saturating_add(500),
        }
    }

    pub fn poll_completion(&mut self) -> Option<SubmitCompletion> {
        let (sequence, session_epoch, intent_id) = self.pending.as_ref()?.clone();
        let polled = self
            .preflight_rejection
            .take()
            .map(|reply| Ok(Some(reply)))
            .or_else(|| self.guard.as_mut().map(|guard| guard.poll_submission()));
        let response = match polled {
            Some(Ok(None)) => return None,
            Some(Ok(Some(reply))) => {
                if !reply.submitted {
                    eprintln!(
                        "native submission refused: {}: {}",
                        reply.outcome, reply.reason
                    );
                }
                (
                    match reply.outcome.as_str() {
                        "applied" => SubmitOutcome::Applied,
                        "unknown" => SubmitOutcome::Unknown,
                        _ => SubmitOutcome::Rejected,
                    },
                    reply.committed_ms,
                    reply.returned_ms,
                    match reply.outcome.as_str() {
                        "applied" => None,
                        "target_occluded" => Some(FailureCode::TargetOccluded),
                        "context_unresolved" => Some(FailureCode::ContextUnresolved),
                        "expired" => Some(FailureCode::EvidenceExpired),
                        "stop_latched" => Some(FailureCode::StopLatched),
                        "revoked" => Some(FailureCode::Cancelled),
                        "unknown" => Some(FailureCode::EffectUnknown),
                        _ => Some(FailureCode::InputRejected),
                    },
                )
            }
            _ => {
                self.ready = false;
                (
                    SubmitOutcome::Unknown,
                    None,
                    None,
                    Some(FailureCode::EffectUnknown),
                )
            }
        };
        self.pending = None;
        Some(SubmitCompletion {
            sequence,
            session_epoch,
            intent_id,
            outcome: response.0,
            submitted_at_ms: response.1,
            input_end_ms: response.2,
            failure_code: response.3,
        })
    }
    pub fn revoke(&mut self, permit: &PermitRef) {
        if let Some(guard) = &mut self.guard {
            guard.revoke(permit);
        }
    }
    pub fn abandon_pending(&mut self) {
        self.ready = false;
        self.pending = None;
        self.preflight_rejection = None;
        if let Some(guard) = &mut self.guard {
            guard.terminate();
        }
    }
}
