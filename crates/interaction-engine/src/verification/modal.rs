//! MODAL verification binds one known modal input receipt to a later, same
//! watch Source completion read. The proof is read-only and never authorizes
//! another action.

use interaction_contracts::desktop::binding::{
    BindingProof, BindingProofScope, DeviceContextWitness,
};
use interaction_contracts::desktop::ids::RequestId;
use interaction_contracts::desktop::modal::{
    DeviceContextModalV1, ModalBindingScope, ModalCompletionResult, ModalSourceContext,
    ModalSourceMenuStage, modal_control_semantic,
};
use interaction_contracts::desktop::source::{KernelProcessIdentity, Rect, SourceIdentityBoundary};
use interaction_contracts::desktop::task::{AllowedModalScope, Predicate};
use interaction_contracts::desktop::verification::TimeSpan;

use crate::environment::state_core::{EvidenceFreshness, ModalCompletionSourceRead};

use super::{EvidenceContext, Verification};

const MAX_MODAL_CLOCK_MS: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ModalActionInputRejection {
    UnknownInput,
    AlreadyRegistered,
    Stopped,
    InvalidScope,
    InvalidSource,
    InvalidBinding,
    InvalidSpan,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ModalActionStage {
    Button,
    CategoryChoice,
}

/// Value-only anchor for the Source read used to authorize the one committed
/// modal action. No Source object references or control values cross reads.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct ModalInputAnchor {
    allowed_scope: AllowedModalScope,
    stage: ModalActionStage,
    source_session_id: String,
    session_epoch: u64,
    process: KernelProcessIdentity,
    identity_boundary: SourceIdentityBoundary,
    source_sequence: u64,
    observed_ms: u64,
    parent_window_id: String,
    parent_window_frame: Rect,
    parent_z_index: u32,
    sheet_window_id: String,
    sheet_frame: Rect,
    input_span: TimeSpan,
}

impl Verification {
    /// Register only the final known Button/CategoryChoice input for one
    /// modal attempt. The opener ShowMenu stage is deliberately excluded.
    pub(crate) fn record_modal_action_input(
        &mut self,
        allowed_scope: AllowedModalScope,
        proof: BindingProof,
        source: ModalSourceContext,
        identity_boundary: SourceIdentityBoundary,
        input_span: TimeSpan,
    ) -> Result<(), ModalActionInputRejection> {
        if self.modal_action_revoked {
            return Err(ModalActionInputRejection::Stopped);
        }
        if self.unknown_input_floor_ms.is_some() {
            return Err(ModalActionInputRejection::UnknownInput);
        }
        let anchor = validate_modal_action_input(
            allowed_scope,
            proof,
            source,
            identity_boundary,
            input_span,
        )?;
        if let Some(current) = &self.modal_action_input {
            return if current == &anchor {
                Ok(())
            } else {
                Err(ModalActionInputRejection::AlreadyRegistered)
            };
        }
        self.modal_action_input = Some(anchor);
        self.record_input(input_span.from_ms, input_span.to_ms);
        Ok(())
    }

    /// Permanently close this Verification's modal completion path after Stop,
    /// cancellation, or other terminal handling. A later Source read cannot
    /// turn the already terminated attempt into success.
    pub(crate) fn revoke_modal_action_input(&mut self) {
        self.modal_action_revoked = true;
    }

    pub(crate) fn modal_action_input_matches(&self, scope: &AllowedModalScope) -> bool {
        !self.modal_action_revoked
            && self.unknown_input_floor_ms.is_none()
            && self
                .modal_action_input
                .as_ref()
                .is_some_and(|input| &input.allowed_scope == scope)
    }

    /// Return the current modal-completion Source ID only when the goal,
    /// registered action, source stream, process, windows, and completion all
    /// still match the frozen operation.
    pub(crate) fn modal_completion_evidence(
        &self,
        ctx: &EvidenceContext<'_>,
        allowed_scope: &AllowedModalScope,
    ) -> Option<RequestId> {
        let input = self.modal_action_input.as_ref()?;
        if self.modal_action_revoked
            || self.unknown_input_floor_ms.is_some()
            || input.allowed_scope != *allowed_scope
            || ctx.goal.allowed_modal_scope.as_ref() != Some(allowed_scope)
            || ctx.goal.confirmation_scope
                != interaction_contracts::desktop::task::ConfirmationScope::ModalCompletion
            || ctx.goal.execution_domain
                != interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
            || ctx.goal.scope.app != "com.lingxi.computer-user.mvp-fixture"
            || ctx.goal.target.semantic_target.as_str()
                != modal_control_semantic(allowed_scope).ok()?
            || ctx.goal.validate().is_err()
            || !predicate_is_exact_modal_completion(&ctx.goal.required, allowed_scope)
        {
            return None;
        }

        let env = ctx.state.modal_completion_snapshot_after(
            ModalCompletionSourceRead {
                source_session_id: &input.source_session_id,
                session_epoch: input.session_epoch,
                identity_boundary: &input.identity_boundary,
                source_sequence: input.source_sequence,
                observed_ms: input.observed_ms,
                input_end_ms: input.input_span.to_ms,
            },
            EvidenceFreshness {
                now_ms: ctx.now_ms,
                max_age_ms: ctx.max_age_ms,
            },
        )?;
        let snapshot = &env.snapshot;
        if snapshot.app.bundle_id != ctx.goal.scope.app
            || snapshot.app.bundle_id
                != interaction_contracts::desktop::modal::MODAL_FIXTURE_BUNDLE_ID
        {
            return None;
        }
        let completion = snapshot.modal_completion_context.as_ref()?;
        if completion.allowed_scope != *allowed_scope
            || completion.source_session_id != input.source_session_id
            || completion.session_epoch != input.session_epoch
            || completion.process != input.process
            || completion.validate_against_snapshot(snapshot).is_err()
            || !completion_matches_input_anchor(completion, input)
        {
            return None;
        }
        Some(snapshot.snapshot_id.clone())
    }
}

fn validate_modal_action_input(
    allowed_scope: AllowedModalScope,
    proof: BindingProof,
    source: ModalSourceContext,
    identity_boundary: SourceIdentityBoundary,
    input_span: TimeSpan,
) -> Result<ModalInputAnchor, ModalActionInputRejection> {
    allowed_scope
        .validate()
        .map_err(|_| ModalActionInputRejection::InvalidScope)?;
    identity_boundary
        .validate()
        .map_err(|_| ModalActionInputRejection::InvalidSource)?;
    source
        .validate()
        .map_err(|_| ModalActionInputRejection::InvalidSource)?;
    proof
        .validate()
        .map_err(|_| ModalActionInputRejection::InvalidBinding)?;
    if input_span.from_ms < source.verified_observed_ms
        || input_span.to_ms < input_span.from_ms
        || input_span.to_ms > MAX_MODAL_CLOCK_MS
    {
        return Err(ModalActionInputRejection::InvalidSpan);
    }

    let stage = match &proof.continuity.scope {
        BindingProofScope::ModalV1 {
            allowed_scope: bound,
        } if bound == &allowed_scope => match (&allowed_scope, &proof.modal_scope) {
            (
                AllowedModalScope::DismissNotice { .. } | AllowedModalScope::KeepPreferences { .. },
                Some(ModalBindingScope::Button),
            ) if proof.supports_modal_button() => ModalActionStage::Button,
            (
                AllowedModalScope::SetReminderCategory { .. },
                Some(ModalBindingScope::CategoryChoice { context, .. }),
            ) if proof.supports_modal_category_choice()
                && matches!(
                    source.menu_stage.as_ref(),
                    Some(ModalSourceMenuStage::Choice { context: source_context })
                        if source_context == context
                ) =>
            {
                ModalActionStage::CategoryChoice
            }
            _ => return Err(ModalActionInputRejection::InvalidBinding),
        },
        _ => return Err(ModalActionInputRejection::InvalidBinding),
    };

    let source_stream =
        source_stream_id(proof.snapshot_id.as_str(), source.verified_source_sequence)
            .ok_or(ModalActionInputRejection::InvalidBinding)?;
    let DeviceContextWitness::ModalSheetV1 { context } = &proof.device_context else {
        return Err(ModalActionInputRejection::InvalidBinding);
    };
    if source.allowed_scope != allowed_scope
        || source_stream != source.source_session_id
        || proof.continuity.source_sequence != source.verified_source_sequence
        || !modal_device_context_matches_source(context, &source)
        || modal_control_semantic(&allowed_scope).ok() != Some(proof.binding.as_str())
    {
        return Err(ModalActionInputRejection::InvalidBinding);
    }

    Ok(ModalInputAnchor {
        allowed_scope,
        stage,
        source_session_id: source.source_session_id,
        session_epoch: source.session_epoch,
        process: source.process,
        identity_boundary,
        source_sequence: source.verified_source_sequence,
        observed_ms: source.verified_observed_ms,
        parent_window_id: source.parent.window_id,
        parent_window_frame: source.parent.frame,
        parent_z_index: source.parent.z_index,
        sheet_window_id: source.sheet.window_id,
        sheet_frame: source.sheet.frame,
        input_span,
    })
}

fn modal_device_context_matches_source(
    device: &DeviceContextModalV1,
    source: &ModalSourceContext,
) -> bool {
    device.app.bundle_id == interaction_contracts::desktop::modal::MODAL_FIXTURE_BUNDLE_ID
        && device.app.pid == source.process.pid
        && device.parent.window_id == source.parent.window_id
        && device.parent.frame == source.parent.frame
        && device.parent.kind == interaction_contracts::desktop::source::LayerKind::Window
        && !device.parent.modal
        && device.sheet.window.window_id == source.sheet.window_id
        && device.sheet.window.frame == source.sheet.frame
        && device.sheet.parent_window_id == source.parent.window_id
        && device.focused_window_id == source.focused_window_id
        && device.verified_source_sequence == source.verified_source_sequence
        && device.verified_observed_ms == source.verified_observed_ms
        && device.controls_complete == source.controls_complete
        && device.controls.len() == source.controls.len()
        && device
            .controls
            .first()
            .zip(source.controls.first())
            .is_some_and(|(device_control, source_control)| {
                device_control.frame == source_control.frame
                    && device_control.enabled == source_control.enabled
                    && device_control.in_view == source_control.in_view
                    && device_control.secure == source_control.secure
                    && device_control.actions == source_control.actions
                    && device_control.value == source_control.value
                    && device_control.fingerprint.label == source_control.fingerprint.label
                    && device_control.fingerprint.role == source_control.fingerprint.role
                    && device_control.fingerprint.window_id == source.sheet.window_id
                    && device_control.fingerprint.app_pid == source.process.pid
            })
}

fn completion_matches_input_anchor(
    completion: &interaction_contracts::desktop::modal::ModalCompletionContext,
    input: &ModalInputAnchor,
) -> bool {
    use interaction_contracts::desktop::task::AllowedModalScope;

    match (&input.allowed_scope, &completion.result) {
        (
            AllowedModalScope::DismissNotice { .. } | AllowedModalScope::KeepPreferences { .. },
            ModalCompletionResult::Closed {
                parent_window_id,
                parent_window_frame,
                parent_z_index,
                focused_window_id,
                matching_sheet_absent: true,
                ..
            },
        ) => {
            input.stage == ModalActionStage::Button
                && parent_window_id == &input.parent_window_id
                && parent_window_frame == &input.parent_window_frame
                && *parent_z_index == input.parent_z_index
                && focused_window_id == &input.parent_window_id
        }
        (
            AllowedModalScope::SetReminderCategory { .. },
            ModalCompletionResult::CategoryReadback {
                parent_window_id,
                parent_window_frame,
                sheet_window_id,
                sheet_frame,
                focused_window_id,
                ..
            },
        ) => {
            input.stage == ModalActionStage::CategoryChoice
                && parent_window_id == &input.parent_window_id
                && parent_window_frame == &input.parent_window_frame
                && sheet_window_id == &input.sheet_window_id
                && sheet_frame == &input.sheet_frame
                && focused_window_id == &input.sheet_window_id
        }
        _ => false,
    }
}

fn source_stream_id(snapshot_id: &str, sequence: u64) -> Option<&str> {
    let suffix = format!("-tree-{sequence}");
    snapshot_id
        .strip_suffix(&suffix)
        .filter(|stream| !stream.is_empty())
}

fn predicate_is_exact_modal_completion(
    predicate: &Predicate,
    allowed_scope: &AllowedModalScope,
) -> bool {
    let expected = Predicate::And {
        of: vec![
            Predicate::ContextMatches {
                app: "com.lingxi.computer-user.mvp-fixture".into(),
            },
            Predicate::ModalCompleted {
                allowed_scope: allowed_scope.clone(),
            },
        ],
    };
    predicate == &expected
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::environment::binding::BindingReducer;
    use crate::environment::pack::AppPack;
    use crate::environment::state_core::StateCore;
    use interaction_contracts::desktop::device::SurfaceRef;
    use interaction_contracts::desktop::domain::ExecutionDomain;
    use interaction_contracts::desktop::effect::EffectClass;
    use interaction_contracts::desktop::ids::{ObjectRef, RootTaskId, SemanticTargetRef};
    use interaction_contracts::desktop::modal::ModalCompletionContext;
    use interaction_contracts::desktop::source::StructureSnapshot;
    use interaction_contracts::desktop::source::{
        AppIdentity, AxActionName, GlobalFocusObservation, LayerKind, ObjectIdentityContinuity,
        ObservationFact, ObserverCoverage, UiObject, WindowInfo,
    };
    use interaction_contracts::desktop::task::{
        ConfirmationScope, ExpectedValue, Predicate, RootBudgetSpec, TargetSpec, TaskScope,
    };

    const APP: &str = interaction_contracts::desktop::modal::MODAL_FIXTURE_BUNDLE_ID;
    const SOURCE_SESSION: &str = "modal-watch";

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    fn scope() -> AllowedModalScope {
        AllowedModalScope::DismissNotice {
            application: "Interaction Fixture".into(),
            modal: "Session notice".into(),
            control: "Continue".into(),
            background: interaction_contracts::desktop::task::ModalBackgroundPolicy::Unchanged,
            no_unrelated_controls: true,
        }
    }

    fn identity_boundary(generation: u64) -> SourceIdentityBoundary {
        SourceIdentityBoundary {
            namespace: "11111111-1111-4111-8111-111111111111".into(),
            generation,
        }
    }

    fn process(pid: u32) -> KernelProcessIdentity {
        KernelProcessIdentity {
            pid,
            start_seconds: 1_700_000_000,
            start_micros: 123,
        }
    }

    fn input_anchor(scope: &AllowedModalScope) -> ModalInputAnchor {
        ModalInputAnchor {
            allowed_scope: scope.clone(),
            stage: ModalActionStage::Button,
            source_session_id: SOURCE_SESSION.into(),
            session_epoch: 2,
            process: process(42),
            identity_boundary: identity_boundary(1),
            source_sequence: 10,
            observed_ms: 100,
            parent_window_id: "parent-1".into(),
            parent_window_frame: rect(0.0, 0.0, 1000.0, 700.0),
            parent_z_index: 3,
            sheet_window_id: "sheet-1".into(),
            sheet_frame: rect(100.0, 120.0, 500.0, 300.0),
            input_span: TimeSpan {
                from_ms: 101,
                to_ms: 102,
            },
        }
    }

    fn goal(scope: &AllowedModalScope) -> interaction_contracts::desktop::task::GoalSpec {
        let semantic = SemanticTargetRef::new(modal_control_semantic(scope).unwrap()).unwrap();
        interaction_contracts::desktop::task::GoalSpec {
            root_task_id: RootTaskId::new("modal-root").unwrap(),
            task_revision: 1,
            execution_domain: ExecutionDomain::ForegroundNative,
            browser_page_profile: None,
            user_text: "Dismiss the session notice".into(),
            scope: TaskScope {
                app: APP.into(),
                account: None,
            },
            allowed_scope: None,
            allowed_row_edit_scope: None,
            allowed_modal_scope: Some(scope.clone()),
            allowed_owned_document_scope: None,
            scoped_revisit: None,
            scoped_commit: None,
            target: TargetSpec {
                semantic_target: semantic,
                label: "Continue".into(),
                group: Some("Session notice".into()),
                role_hint: Some("AXButton".into()),
                row: None,
            },
            desired: ExpectedValue::Bool { value: true },
            confirmation_scope: ConfirmationScope::ModalCompletion,
            max_effect_class: EffectClass::Navigation,
            required: Predicate::And {
                of: vec![
                    Predicate::ContextMatches { app: APP.into() },
                    Predicate::ModalCompleted {
                        allowed_scope: scope.clone(),
                    },
                ],
            },
            budget: RootBudgetSpec {
                deadline_ms: 60_000,
                max_attempts: 2,
                max_observations: 8,
                max_recoveries: 0,
                max_replans: 0,
            },
        }
    }

    fn closed_snapshot(
        completion: ModalCompletionContext,
        boundary: SourceIdentityBoundary,
    ) -> StructureSnapshot {
        let ModalCompletionResult::Closed {
            parent_window_id,
            parent_window_frame,
            parent_z_index,
            ..
        } = &completion.result
        else {
            unreachable!("closed snapshot fixtures use a closed completion result");
        };
        let app = AppIdentity {
            bundle_id: APP.into(),
            name: "Interaction Fixture".into(),
            pid: completion.process.pid,
        };
        let objects = vec![UiObject {
            instance_ref: ObjectRef::new("parent-root").unwrap(),
            parent: None,
            window_id: parent_window_id.as_str().to_owned(),
            role: "AXWindow".into(),
            subrole: Some("AXStandardWindow".into()),
            title: None,
            description: None,
            value: None,
            enabled: true,
            focused: true,
            frame: *parent_window_frame,
            actions: Vec::<AxActionName>::new(),
            ax_action_names: None,
            in_view: true,
            group: None,
            secure: false,
            scroll: None,
            identity_continuity: ObjectIdentityContinuity::ReadScoped,
        }];
        let windows = vec![WindowInfo {
            window_id: parent_window_id.as_str().to_owned(),
            title: None,
            frame: *parent_window_frame,
            z_index: *parent_z_index,
            kind: LayerKind::Window,
            modal: false,
            owner_bundle_id: APP.into(),
        }];
        StructureSnapshot {
            snapshot_id: RequestId::new(format!(
                "{}-tree-{}",
                completion.source_session_id, completion.verified_source_sequence
            ))
            .unwrap(),
            session_epoch: completion.session_epoch,
            surface: SurfaceRef {
                id: "main".into(),
                epoch: completion.session_epoch,
            },
            clock_domain: format!("macos/{}/wall", completion.session_epoch),
            identity_boundary: Some(boundary),
            frame_ref: None,
            source_sequence: completion.verified_source_sequence,
            observed_ms: completion.verified_observed_ms,
            app: app.clone(),
            windows,
            global_focus: GlobalFocusObservation {
                app: ObservationFact::Known { value: app },
                window_id: ObservationFact::Known {
                    value: parent_window_id.as_str().to_owned(),
                },
            },
            target_context: None,
            complete: false,
            incomplete_reason: Some("scoped modal completion read".into()),
            observer_coverage: ObserverCoverage::for_projected_objects(&objects),
            objects,
            menu_anchors: vec![],
            menu_context: None,
            focus_context: None,
            window_context: None,
            modal_context: None,
            modal_completion_context: Some(completion),
            modal_parent_activation_context: None,
            row_revisit: None,
            table_viewports: vec![],
            table_scope_search: None,
            owned_document_evidence: None,
            owned_untitled_document_evidence: None,
        }
    }

    fn state_with(snapshot: StructureSnapshot, now_ms: u64) -> StateCore {
        let mut state = StateCore::new();
        state.set_session(snapshot.session_epoch);
        state
            .admit(snapshot, now_ms, &AppPack::settings_fixture())
            .expect("fixture modal completion snapshot should be admitted");
        state
    }

    fn evidence<'a>(
        state: &'a StateCore,
        bindings: &'a BindingReducer,
        pack: &'a AppPack,
        goal: &'a interaction_contracts::desktop::task::GoalSpec,
        now_ms: u64,
    ) -> EvidenceContext<'a> {
        EvidenceContext {
            state,
            bindings,
            pack,
            goal,
            now_ms,
            max_age_ms: 2_000,
        }
    }

    #[test]
    fn modal_completion_requires_same_watch_fresh_read_and_original_window_identity() {
        let allowed = scope();
        let goal = goal(&allowed);
        assert!(goal.validate().is_ok());
        let process = process(42);
        let boundary = identity_boundary(1);
        let snapshot = closed_snapshot(
            ModalCompletionContext {
                allowed_scope: allowed.clone(),
                source_session_id: SOURCE_SESSION.into(),
                session_epoch: 2,
                process: process.clone(),
                result: ModalCompletionResult::Closed {
                    parent_window_id: "parent-1".into(),
                    parent_window_frame: rect(0.0, 0.0, 1000.0, 700.0),
                    parent_z_index: 3,
                    focused_window_id: "parent-1".into(),
                    matching_sheet_absent: true,
                    background_policy:
                        interaction_contracts::desktop::task::ModalBackgroundPolicy::Unchanged,
                },
                verified_source_sequence: 11,
                verified_observed_ms: 104,
            },
            boundary.clone(),
        );
        assert!(snapshot.validate().is_ok());
        let state = state_with(snapshot.clone(), 105);
        let bindings = BindingReducer::new();
        let pack = AppPack::settings_fixture();
        let ctx = evidence(&state, &bindings, &pack, &goal, 105);
        let mut verification = Verification {
            modal_action_input: Some(input_anchor(&allowed)),
            ..Verification::default()
        };

        assert_eq!(
            verification.evaluate(&goal.required, &ctx),
            interaction_contracts::desktop::verification::TriState::True
        );
        assert_eq!(
            verification.modal_completion_evidence(&ctx, &allowed),
            Some(snapshot.snapshot_id.clone())
        );

        verification.revoke_modal_action_input();
        assert_eq!(
            verification.evaluate(&goal.required, &ctx),
            interaction_contracts::desktop::verification::TriState::Unknown
        );
    }

    #[test]
    fn modal_completion_rejects_replacement_stream_process_boundary_and_pre_input_reads() {
        let allowed = scope();
        let goal = goal(&allowed);
        let bindings = BindingReducer::new();
        let pack = AppPack::settings_fixture();

        for (stream, sequence, observed, epoch, boundary, process, parent) in [
            (
                "replacement-watch",
                11,
                104,
                2,
                identity_boundary(1),
                process(42),
                "parent-1",
            ),
            (
                SOURCE_SESSION,
                11,
                104,
                3,
                identity_boundary(1),
                process(42),
                "parent-1",
            ),
            (
                SOURCE_SESSION,
                11,
                104,
                2,
                identity_boundary(2),
                process(42),
                "parent-1",
            ),
            (
                SOURCE_SESSION,
                11,
                104,
                2,
                identity_boundary(1),
                process(43),
                "parent-1",
            ),
            (
                SOURCE_SESSION,
                10,
                101,
                2,
                identity_boundary(1),
                process(42),
                "parent-1",
            ),
            (
                SOURCE_SESSION,
                11,
                104,
                2,
                identity_boundary(1),
                process(42),
                "replacement-parent",
            ),
        ] {
            let snapshot = closed_snapshot(
                ModalCompletionContext {
                    allowed_scope: allowed.clone(),
                    source_session_id: stream.into(),
                    session_epoch: epoch,
                    process,
                    result: ModalCompletionResult::Closed {
                        parent_window_id: parent.into(),
                        parent_window_frame: rect(0.0, 0.0, 1000.0, 700.0),
                        parent_z_index: 3,
                        focused_window_id: parent.into(),
                        matching_sheet_absent: true,
                        background_policy: interaction_contracts::desktop::task::ModalBackgroundPolicy::Unchanged,
                    },
                    verified_source_sequence: sequence,
                    verified_observed_ms: observed,
                },
                boundary,
            );
            assert!(snapshot.validate().is_ok());
            let now_ms = observed + 1;
            let state = state_with(snapshot, now_ms);
            let ctx = evidence(&state, &bindings, &pack, &goal, now_ms);
            let verification = Verification {
                modal_action_input: Some(input_anchor(&allowed)),
                ..Verification::default()
            };
            assert_eq!(
                verification.evaluate(&goal.required, &ctx),
                interaction_contracts::desktop::verification::TriState::Unknown
            );
        }
    }

    #[test]
    fn modal_completion_unknown_input_cannot_be_registered_or_verified() {
        let allowed = scope();
        let goal = goal(&allowed);
        let snapshot = closed_snapshot(
            ModalCompletionContext {
                allowed_scope: allowed.clone(),
                source_session_id: SOURCE_SESSION.into(),
                session_epoch: 2,
                process: process(42),
                result: ModalCompletionResult::Closed {
                    parent_window_id: "parent-1".into(),
                    parent_window_frame: rect(0.0, 0.0, 1000.0, 700.0),
                    parent_z_index: 3,
                    focused_window_id: "parent-1".into(),
                    matching_sheet_absent: true,
                    background_policy:
                        interaction_contracts::desktop::task::ModalBackgroundPolicy::Unchanged,
                },
                verified_source_sequence: 11,
                verified_observed_ms: 104,
            },
            identity_boundary(1),
        );
        let state = state_with(snapshot, 105);
        let bindings = BindingReducer::new();
        let pack = AppPack::settings_fixture();
        let ctx = evidence(&state, &bindings, &pack, &goal, 105);
        let mut verification = Verification {
            modal_action_input: Some(input_anchor(&allowed)),
            ..Verification::default()
        };
        verification.record_unknown_input(103);
        assert_eq!(
            verification.evaluate(&goal.required, &ctx),
            interaction_contracts::desktop::verification::TriState::Unknown
        );
    }
}
