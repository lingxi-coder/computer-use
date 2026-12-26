//! The one-shot Engine consumer for frozen MODAL operations.
//!
//! MODAL input stays outside generic menu, window, and AX dispatch. Each
//! action is rebuilt from the current typed Source modal context and carries
//! its exact stage proof into Device observation and intent validation.

use interaction_contracts::desktop::binding::{
    BindingProofScope, MenuOpeningRef, derive_modal_binding_evidence,
};
use interaction_contracts::desktop::decision::{Candidate, Precondition};
use interaction_contracts::desktop::device::ObservationPurpose;
use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::effect::EffectClass;
use interaction_contracts::desktop::ids::{AttemptId, BindingRef, CandidateId, SemanticTargetRef};
use interaction_contracts::desktop::modal::{
    MODAL_FIXTURE_BUNDLE_ID, ModalBindingScope, ModalMenuAnchor, ModalSourceMenuStage,
    modal_control_semantic,
};
use interaction_contracts::desktop::modal_activation_binding::derive_modal_parent_activation_binding_evidence;
use interaction_contracts::desktop::planning::PlanBundle;
use interaction_contracts::desktop::source::{StructureSnapshot, UiObject};
use interaction_contracts::desktop::task::{AllowedModalScope, FrozenTaskProfile, GoalSpec};

use crate::environment::binding::{Binding, BindingReducer, ModalActionBinding};
use crate::environment::pack::AppPack;
use crate::environment::state_core::{EnvSnapshot, EvidenceFreshness};
use crate::execution::{Dispatch, DispatchPlan};

use super::Engine;
use super::NativeWindowScope;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ModalActionKind {
    Button,
    CategoryOpen,
    CategoryChoice,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ModalActionPlan {
    pub(crate) binding: ModalActionBinding,
    pub(crate) kind: ModalActionKind,
    pub(crate) attempt_id: AttemptId,
    pub(crate) deadline_ms: u64,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ModalTargetBinding {
    pub(crate) binding_ref: BindingRef,
    pub(crate) semantic_target: SemanticTargetRef,
    pub(crate) allowed_scope: AllowedModalScope,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ModalAttemptProgress {
    Ready,
    MenuOpened {
        anchor: Box<ModalMenuAnchor>,
        opened_by: MenuOpeningRef,
    },
    Completed,
    Failed {
        code: interaction_contracts::desktop::error::FailureCode,
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ModalAttempt {
    pub(crate) allowed_scope: AllowedModalScope,
    pub(crate) semantic_target: SemanticTargetRef,
    pub(crate) attempt_id: AttemptId,
    pub(crate) deadline_ms: u64,
    pub(crate) progress: ModalAttemptProgress,
    pub(crate) actions_submitted: u32,
}

impl ModalAttempt {
    pub(crate) fn new(
        allowed_scope: AllowedModalScope,
        semantic_target: SemanticTargetRef,
        attempt_id: AttemptId,
        deadline_ms: u64,
    ) -> Self {
        Self {
            allowed_scope,
            semantic_target,
            attempt_id,
            deadline_ms,
            progress: ModalAttemptProgress::Ready,
            actions_submitted: 0,
        }
    }

    pub(crate) fn opener_completed(&mut self, anchor: ModalMenuAnchor, intent_id: String) -> bool {
        if !matches!(
            &self.allowed_scope,
            AllowedModalScope::SetReminderCategory { .. }
        ) || self.progress != ModalAttemptProgress::Ready
            || self.actions_submitted != 1
        {
            return false;
        }
        let opened_by = MenuOpeningRef {
            attempt_id: self.attempt_id.clone(),
            intent_id,
            attempt_deadline_ms: self.deadline_ms,
        };
        if opened_by.validate().is_err() || anchor.validate().is_err() {
            return false;
        }
        self.progress = ModalAttemptProgress::MenuOpened {
            anchor: Box::new(anchor),
            opened_by,
        };
        true
    }

    pub(crate) fn final_action_completed(&mut self) -> bool {
        let allowed = match &self.allowed_scope {
            AllowedModalScope::SetReminderCategory { .. } => {
                matches!(&self.progress, ModalAttemptProgress::MenuOpened { .. })
                    && self.actions_submitted == 2
            }
            AllowedModalScope::DismissNotice { .. } | AllowedModalScope::KeepPreferences { .. } => {
                self.progress == ModalAttemptProgress::Ready && self.actions_submitted == 1
            }
        };
        if allowed {
            self.progress = ModalAttemptProgress::Completed;
        }
        allowed
    }

    pub(crate) fn fail(
        &mut self,
        code: interaction_contracts::desktop::error::FailureCode,
        reason: impl Into<String>,
    ) {
        if self.progress != ModalAttemptProgress::Completed {
            self.progress = ModalAttemptProgress::Failed {
                code,
                reason: reason.into(),
            };
        }
    }

    pub(crate) fn action_plan(
        &self,
        env: &EnvSnapshot,
        bindings: &mut BindingReducer,
        trusted_window: Option<&NativeWindowScope>,
        now_ms: u64,
        max_age_ms: u64,
    ) -> Result<Option<ModalActionPlan>, &'static str> {
        if now_ms >= self.deadline_ms || self.actions_submitted >= 2 {
            return Err("MODAL handler exhausted its attempt deadline or action bound");
        }
        let Some(trusted_window) = trusted_window else {
            return Err("MODAL requires the Host-authorized parent window identity");
        };
        if trusted_window.app != "com.lingxi.computer-user.mvp-fixture"
            || trusted_window.window.trim().is_empty()
            || trusted_window.window.len() > 256
        {
            return Err("MODAL parent window is outside the frozen fixture identity");
        }
        let Some(source) = env.snapshot.modal_context.as_ref() else {
            return Ok(None);
        };
        if source.allowed_scope != self.allowed_scope
            || source.parent.window_id != trusted_window.window
            || source.process.pid != trusted_window.pid
            || source.validate_against_snapshot(&env.snapshot).is_err()
            || env.snapshot.identity_boundary.is_none()
        {
            return Ok(None);
        }

        let (dynamic_scope, kind) = match (&self.allowed_scope, &self.progress) {
            (
                AllowedModalScope::DismissNotice { .. } | AllowedModalScope::KeepPreferences { .. },
                ModalAttemptProgress::Ready,
            ) if source.menu_stage.is_none() => {
                (ModalBindingScope::Button, ModalActionKind::Button)
            }
            (AllowedModalScope::SetReminderCategory { .. }, ModalAttemptProgress::Ready) => {
                let Some(ModalSourceMenuStage::Anchor { anchor }) = source.menu_stage.as_ref()
                else {
                    return Ok(None);
                };
                if anchor.allowed_scope != self.allowed_scope
                    || anchor.source_session_id != source.source_session_id
                    || anchor.session_epoch != source.session_epoch
                    || anchor.process != source.process
                    || anchor.parent_window_id != source.parent.window_id
                    || anchor.sheet_window_id != source.sheet.window_id
                    || anchor.verified_source_sequence != source.verified_source_sequence
                    || anchor.verified_observed_ms != source.verified_observed_ms
                {
                    return Ok(None);
                }
                (
                    ModalBindingScope::CategoryOpener {
                        anchor: anchor.clone(),
                        attempt_deadline_ms: self.deadline_ms,
                    },
                    ModalActionKind::CategoryOpen,
                )
            }
            (
                AllowedModalScope::SetReminderCategory { .. },
                ModalAttemptProgress::MenuOpened { anchor, opened_by },
            ) => {
                let Some(ModalSourceMenuStage::Choice { context }) = source.menu_stage.as_ref()
                else {
                    return Ok(None);
                };
                if !context.opener.same_identity(anchor)
                    || context.source_session_id != source.source_session_id
                    || context.opener.allowed_scope != self.allowed_scope
                    || opened_by.attempt_id != self.attempt_id
                    || opened_by.attempt_deadline_ms != self.deadline_ms
                    || context.verified_source_sequence <= anchor.verified_source_sequence
                    || context.verified_observed_ms <= anchor.verified_observed_ms
                {
                    return Ok(None);
                }
                (
                    ModalBindingScope::CategoryChoice {
                        context: context.clone(),
                        opened_by: opened_by.clone(),
                    },
                    ModalActionKind::CategoryChoice,
                )
            }
            (_, ModalAttemptProgress::Completed | ModalAttemptProgress::Failed { .. }) => {
                return Ok(None);
            }
            _ => return Ok(None),
        };

        let binding = bindings
            .bind_modal_action(
                env,
                &self.semantic_target,
                &self.allowed_scope,
                &dynamic_scope,
                &trusted_window.window,
                EvidenceFreshness { now_ms, max_age_ms },
            )
            .map_err(|_| "current Source cannot compile the exact MODAL stage proof")?;
        Ok(Some(ModalActionPlan {
            binding,
            kind,
            attempt_id: self.attempt_id.clone(),
            deadline_ms: self.deadline_ms,
        }))
    }
}

impl Engine {
    /// Keep the original typed MODAL watch alive while an admitted handler is
    /// waiting for its first current sheet proof or for a fresh menu Choice
    /// read after ShowMenu. This is only a refresh-suppression signal; every
    /// action still needs a new exact BindingProof.
    pub(super) fn modal_same_watch_required(&self) -> bool {
        let Some(run) = self.run.as_ref() else {
            return false;
        };
        let Some(attempt) = run.attempt.as_ref() else {
            return false;
        };
        let Some(modal) = attempt.modal.as_ref() else {
            return false;
        };
        let Some(parent) = self.cfg.native_window_scope.as_ref() else {
            return false;
        };
        let Some(active) = self.tasks.active() else {
            return false;
        };
        if run.stop_wait_since.is_some()
            || self.stop_status != interaction_contracts::desktop::operator::StopStatus::NotStopped
            || active.row.cancel_requested
            || active.row.root_id != run.goal.root_task_id
            || active.row.task_revision != run.goal.task_revision
            || active.row.root_epoch != run.grant.root_epoch
            || run.goal.allowed_modal_scope.as_ref() != Some(&modal.allowed_scope)
            || run.goal.execution_domain
                != interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
            || run.goal.scope.app != parent.app
            || self.now_ms >= attempt.deadline_ms
            || attempt.mechanical_unknown
            || attempt
                .dispatch
                .as_ref()
                .is_some_and(|dispatch| dispatch.stage == crate::execution::Stage::Running)
            || matches!(
                &modal.progress,
                ModalAttemptProgress::Completed | ModalAttemptProgress::Failed { .. }
            )
        {
            return false;
        }
        let Some(identity) = self.state.modal_source_session_for_scope(
            &modal.allowed_scope,
            &parent.app,
            parent.pid,
            &parent.window,
            self.now_ms,
            self.cfg.evidence_max_age_ms,
        ) else {
            return false;
        };
        let Some(source) = self
            .state
            .latest()
            .and_then(|env| env.snapshot.modal_context.as_ref())
        else {
            return false;
        };
        if source.allowed_scope != modal.allowed_scope
            || source.source_session_id != identity.source_session_id
            || source.session_epoch != identity.session_epoch
        {
            return false;
        }
        match (&modal.progress, &source.menu_stage) {
            (ModalAttemptProgress::Ready, Some(ModalSourceMenuStage::Anchor { anchor }))
                if matches!(
                    &modal.allowed_scope,
                    AllowedModalScope::SetReminderCategory { .. }
                ) =>
            {
                anchor.allowed_scope == modal.allowed_scope
                    && anchor.source_session_id == identity.source_session_id
                    && anchor.session_epoch == identity.session_epoch
            }
            (ModalAttemptProgress::Ready, None) => {
                matches!(
                    &modal.allowed_scope,
                    AllowedModalScope::DismissNotice { .. }
                        | AllowedModalScope::KeepPreferences { .. }
                )
            }
            (
                ModalAttemptProgress::MenuOpened { anchor, opened_by },
                Some(ModalSourceMenuStage::Anchor {
                    anchor: current_anchor,
                }),
            ) => {
                current_anchor.same_identity(anchor)
                    && anchor.source_session_id == identity.source_session_id
                    && anchor.session_epoch == identity.session_epoch
                    && opened_by.attempt_id == attempt.id
                    && opened_by.attempt_deadline_ms == attempt.deadline_ms
            }
            (
                ModalAttemptProgress::MenuOpened { anchor, opened_by },
                Some(ModalSourceMenuStage::Choice { context }),
            ) => {
                context.opener.same_identity(anchor)
                    && context.source_session_id == identity.source_session_id
                    && context.opener.session_epoch == identity.session_epoch
                    && context.verified_source_sequence > anchor.verified_source_sequence
                    && context.verified_observed_ms > anchor.verified_observed_ms
                    && opened_by.attempt_id == attempt.id
                    && opened_by.attempt_deadline_ms == attempt.deadline_ms
            }
            _ => false,
        }
    }

    /// Revalidate a MODAL dispatch against the exact same Source read before
    /// accepting its observation or permit. This is a read-only check; the
    /// dedicated Device guard remains the final input authority.
    pub(super) fn modal_dispatch_matches_current(&self, dispatch: &Dispatch) -> bool {
        let DispatchPlan::Modal(plan) = &dispatch.plan else {
            return true;
        };
        let Some(run) = self.run.as_ref() else {
            return false;
        };
        let Some(attempt) = run.attempt.as_ref() else {
            return false;
        };
        let Some(modal) = attempt.modal.as_ref() else {
            return false;
        };
        let Some(parent) = self.cfg.native_window_scope.as_ref() else {
            return false;
        };
        let Some(env) = self.state.latest() else {
            return false;
        };
        let Some(active) = self.tasks.active() else {
            return false;
        };
        if run.stop_wait_since.is_some()
            || self.stop_status != interaction_contracts::desktop::operator::StopStatus::NotStopped
            || active.row.cancel_requested
            || active.row.root_id != run.goal.root_task_id
            || active.row.task_revision != run.goal.task_revision
            || active.row.root_epoch != run.grant.root_epoch
            || attempt.mechanical_unknown
            || self.now_ms >= attempt.deadline_ms
            || run.goal.allowed_modal_scope.as_ref() != Some(&modal.allowed_scope)
            || run.goal.execution_domain
                != interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
            || run.goal.scope.app != parent.app
            || run.goal.validate().is_err()
        {
            return false;
        }
        let Some(observation) = dispatch.observation.native() else {
            return false;
        };
        let proof = &plan.binding.proof;
        let Some(device_proof) = observation.binding_proof.as_ref() else {
            return false;
        };
        let Some(dynamic_scope) = proof.modal_scope.as_ref() else {
            return false;
        };
        let Some(source) = env.snapshot.modal_context.as_ref() else {
            return false;
        };
        let expected = match plan.kind {
            ModalActionKind::Button => ObservationPurpose::ModalButton,
            ModalActionKind::CategoryOpen => ObservationPurpose::ModalCategoryOpen,
            ModalActionKind::CategoryChoice => ObservationPurpose::ModalCategoryChoice,
        };
        let stage_index = match plan.kind {
            ModalActionKind::Button | ModalActionKind::CategoryOpen => 0,
            ModalActionKind::CategoryChoice => 1,
        };
        let one_stage_in_flight = attempt.sequence == modal.actions_submitted
            && (attempt.sequence == stage_index || attempt.sequence == stage_index + 1);
        let stage_matches = match (&plan.kind, dynamic_scope, &modal.progress) {
            (ModalActionKind::Button, ModalBindingScope::Button, ModalAttemptProgress::Ready) => {
                one_stage_in_flight
            }
            (
                ModalActionKind::CategoryOpen,
                ModalBindingScope::CategoryOpener {
                    anchor,
                    attempt_deadline_ms,
                },
                ModalAttemptProgress::Ready,
            ) => {
                one_stage_in_flight
                    && *attempt_deadline_ms == attempt.deadline_ms
                    && source.menu_stage.as_ref().is_some_and(|stage| {
                        matches!(stage, ModalSourceMenuStage::Anchor { anchor: current }
                            if current.same_identity(anchor))
                    })
            }
            (
                ModalActionKind::CategoryChoice,
                ModalBindingScope::CategoryChoice { context, opened_by },
                ModalAttemptProgress::MenuOpened {
                    anchor,
                    opened_by: saved_opening,
                },
            ) => {
                one_stage_in_flight
                    && context.opener.same_identity(anchor)
                    && opened_by == saved_opening
                    && opened_by.attempt_id == attempt.id
                    && opened_by.attempt_deadline_ms == attempt.deadline_ms
                    && source.menu_stage.as_ref().is_some_and(|stage| {
                        matches!(stage, ModalSourceMenuStage::Choice { context: current }
                            if current == context)
                    })
            }
            _ => false,
        };
        let BindingProofScope::ModalV1 { allowed_scope } = &proof.continuity.scope else {
            return false;
        };
        if !stage_matches
            || allowed_scope != &modal.allowed_scope
            || source.allowed_scope != modal.allowed_scope
            || plan.binding.semantic_target != modal.semantic_target
            || plan.attempt_id != attempt.id
            || plan.deadline_ms != attempt.deadline_ms
            || dispatch.attempt != attempt.id
            || dispatch.observation.source_sequence() != proof.continuity.source_sequence
            || observation.purpose != expected
            || observation.freshness
                != interaction_contracts::desktop::device::SourceFreshness::Verified
            || observation.target_ref != modal.semantic_target.as_str()
            || observation.session_epoch != env.snapshot.session_epoch
            || observation.source_sequence != env.snapshot.source_sequence
            || proof.snapshot_id != env.snapshot.snapshot_id
            || proof.environment_revision != env.revision
            || proof.layer_revision != env.layer_revision
            || plan.binding.identity_boundary.as_ref() != env.snapshot.identity_boundary.as_ref()
            || plan.binding.source_context != *source
            || !self.state.modal_action_source_available(
                &modal.allowed_scope,
                &parent.app,
                parent.pid,
                &parent.window,
                self.now_ms,
                self.cfg.evidence_max_age_ms,
            )
            || !current_source_matches(&env.snapshot, &modal.allowed_scope, &parent.window)
            || env.snapshot.app.bundle_id != parent.app
            || env.snapshot.app.pid != parent.pid
            || device_proof != proof
        {
            return false;
        }
        let Ok(derived) = derive_modal_binding_evidence(
            &env.snapshot,
            &modal.allowed_scope,
            dynamic_scope,
            &parent.window,
            self.now_ms,
            self.cfg.evidence_max_age_ms,
        ) else {
            return false;
        };
        derived.instance == proof.instance
            && derived.fingerprint == proof.fingerprint
            && derived.display_frame == proof.display_frame
            && derived.continuity == proof.continuity
            && derived.device_context == proof.device_context
            && derived.modal_scope == *dynamic_scope
            && proof.validate().is_ok()
    }
}

/// Return a candidate only for the single plan installed from the frozen
/// modal profile. The readiness hint is not an input proof; dispatch rebuilds
/// the proof again from current Source.
pub(crate) fn handler_candidate(
    goal: &GoalSpec,
    pack: &AppPack,
    profile: Option<&FrozenTaskProfile>,
    plan: Option<&PlanBundle>,
    next: Option<&interaction_contracts::desktop::planning::Subgoal>,
    env: &EnvSnapshot,
) -> Option<Candidate> {
    let scope = goal.allowed_modal_scope.as_ref()?;
    let profile = profile?;
    let plan = plan?;
    let next = next?;
    if goal.validate().is_err()
        || profile.validate().is_err()
        || scope.validate_for_profile(profile).is_err()
        || pack.modal_operation_for_scope(scope, profile).is_none()
        || plan.validate().is_err()
        || plan.subgoals.len() != 1
        || !plan.dependencies.is_empty()
        || !plan.recovery_branches.is_empty()
        || next.id != "handle-modal"
        || next.skill != "ui.handle_modal"
        || next.target.as_ref() != Some(&goal.target.semantic_target)
        || next.scroll.is_some()
        || next.select.is_some()
        || !next.expects.is_empty()
        || plan.subgoals.first() != Some(next)
    {
        return None;
    }
    let semantic = modal_control_semantic(scope).ok()?;
    if goal.target.semantic_target.as_str() != semantic {
        return None;
    }
    let binding = BindingRef::new(semantic).ok()?;
    let ready = env.snapshot.modal_context.as_ref().is_some_and(|source| {
        source.allowed_scope == *scope && source.validate_against_snapshot(&env.snapshot).is_ok()
    });
    let effect_class = expected_effect(scope);
    let description = handler_description(scope);
    Some(Candidate {
        candidate_id: CandidateId::new("modal-handler").ok()?,
        skill: "ui.handle_modal".into(),
        semantic_target: Some(goal.target.semantic_target.clone()),
        binding: Some(binding),
        parameters: Default::default(),
        effect_class,
        precondition: if ready {
            Precondition::Executable
        } else {
            Precondition::NeedsObservation
        },
        description,
    })
}

fn handler_description(scope: &AllowedModalScope) -> String {
    let (modal, control) = match scope {
        AllowedModalScope::DismissNotice { modal, control, .. }
        | AllowedModalScope::SetReminderCategory { modal, control, .. }
        | AllowedModalScope::KeepPreferences { modal, control, .. } => (modal, control),
    };
    format!("Handle the frozen action on \"{control}\" in \"{modal}\"")
}

/// The trusted scope named by a current modal Source read. Kept here to make
/// tests and all engine call sites use the same strict equality gate.
pub(crate) fn current_source_matches(
    snapshot: &StructureSnapshot,
    scope: &AllowedModalScope,
    trusted_parent_window_id: &str,
) -> bool {
    snapshot.modal_context.as_ref().is_some_and(|source| {
        source.allowed_scope == *scope
            && source.parent.window_id == trusted_parent_window_id
            && source.validate_against_snapshot(snapshot).is_ok()
    })
}

/// Derive the sole pre-focus MODAL activation binding from the immutable goal
/// and Host-pinned parent identity. The partial Source certificate is usable
/// only for this activation edge; later MODAL actions still require a fresh,
/// focused `modal_context` and the dedicated sheet binding path.
pub(crate) fn bind_parent_activation_for_goal(
    goal: &GoalSpec,
    env: &EnvSnapshot,
    bindings: &mut BindingReducer,
    trusted_window: Option<&NativeWindowScope>,
    now_ms: u64,
    max_age_ms: u64,
) -> Result<Option<Binding>, String> {
    let Some(scope) = goal.allowed_modal_scope.as_ref() else {
        return Ok(None);
    };
    let Some(trusted_window) = trusted_window else {
        return Err("MODAL parent activation has no Host-pinned native window".into());
    };
    if env.snapshot.modal_parent_activation_context.is_none() {
        return Ok(None);
    }
    if parent_activation_root_for_goal(
        goal,
        &env.snapshot,
        Some(trusted_window),
        now_ms,
        max_age_ms,
    )
    .is_none()
    {
        return Err(
            "MODAL parent activation differs from its frozen goal or current Source proof".into(),
        );
    }

    bindings
        .bind_modal_parent_activation(env, scope, &trusted_window.window, now_ms, max_age_ms)
        .map(Some)
}

/// Resolve only the fixed structural parent from the inactive Source
/// projection, and only when it is the exact parent of the frozen MODAL goal.
/// The dedicated compiler keeps this exception separate from global complete
/// and focus gates used by ordinary targets.
pub(crate) fn parent_activation_root_for_goal<'a>(
    goal: &GoalSpec,
    snapshot: &'a StructureSnapshot,
    trusted_window: Option<&NativeWindowScope>,
    now_ms: u64,
    max_age_ms: u64,
) -> Option<&'a UiObject> {
    let allowed_scope = goal.allowed_modal_scope.as_ref()?;
    let trusted_window = trusted_window?;
    if goal.validate().is_err()
        || allowed_scope.validate().is_err()
        || goal.execution_domain != ExecutionDomain::ForegroundNative
        || goal.allowed_scope.is_some()
        || goal.allowed_row_edit_scope.is_some()
        || goal.scoped_revisit.is_some()
        || goal.scoped_commit.is_some()
        || goal.scope.app != MODAL_FIXTURE_BUNDLE_ID
        || goal.scope.account.is_some()
        || goal.target.row.is_some()
        || goal.target.semantic_target.as_str() != modal_control_semantic(allowed_scope).ok()?
        || trusted_window.app != MODAL_FIXTURE_BUNDLE_ID
        || trusted_window.pid == 0
        || trusted_window.window.trim().is_empty()
        || trusted_window.window.len() > 256
        || trusted_window.window.chars().any(char::is_control)
        || snapshot.app.bundle_id != trusted_window.app
        || snapshot.app.pid != trusted_window.pid
    {
        return None;
    }
    let evidence = derive_modal_parent_activation_binding_evidence(
        snapshot,
        allowed_scope,
        &trusted_window.window,
        now_ms,
        max_age_ms.min(2_000),
    )
    .ok()?;
    snapshot
        .objects
        .iter()
        .find(|object| object.instance_ref == evidence.instance)
}

pub(crate) fn expected_effect(scope: &AllowedModalScope) -> EffectClass {
    if matches!(scope, AllowedModalScope::SetReminderCategory { .. }) {
        EffectClass::ReversibleEdit
    } else {
        EffectClass::Navigation
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use interaction_contracts::desktop::error::FailureCode;
    use interaction_contracts::desktop::task::ModalBackgroundPolicy;

    fn button_scope() -> AllowedModalScope {
        AllowedModalScope::DismissNotice {
            application: "Interaction Fixture".into(),
            modal: "Session notice".into(),
            control: "Continue".into(),
            background: ModalBackgroundPolicy::Unchanged,
            no_unrelated_controls: true,
        }
    }

    fn category_scope() -> AllowedModalScope {
        AllowedModalScope::SetReminderCategory {
            application: "Interaction Fixture".into(),
            modal: "Create reminder".into(),
            control: "Reminder category".into(),
            desired: "Personal".into(),
            no_unrelated_controls: true,
        }
    }

    fn category_anchor() -> ModalMenuAnchor {
        serde_json::from_value(serde_json::json!({
            "anchor_id": "modal-anchor-1",
            "anchor_revision": 1,
            "allowed_scope": {
                "kind": "set_reminder_category",
                "application": "Interaction Fixture",
                "modal": "Create reminder",
                "control": "Reminder category",
                "desired": "Personal",
                "no_unrelated_controls": true
            },
            "source_session_id": "source-session-1",
            "session_epoch": 2,
            "process": {"pid": 42, "start_seconds": 123, "start_micros": 456},
            "parent_window_id": "parent-1",
            "parent_window_frame": {"x": 0.0, "y": 0.0, "width": 1000.0, "height": 700.0},
            "sheet_window_id": "sheet-1",
            "sheet_frame": {"x": 100.0, "y": 120.0, "width": 500.0, "height": 300.0},
            "popup_fingerprint": {
                "app": "com.lingxi.computer-user.mvp-fixture",
                "app_pid": 42,
                "role": "AXPopUpButton",
                "label": "reminder category",
                "group": null,
                "sibling_index": 0,
                "subrole": null,
                "window_id": "sheet-1",
                "frame": [250, 260, 220, 32],
                "ancestor_roles": ["AXWindow", "AXSheet"],
                "scroll_container": null
            },
            "popup_frame": {"x": 250.0, "y": 260.0, "width": 220.0, "height": 32.0},
            "verified_source_sequence": 10,
            "verified_observed_ms": 100,
            "continuity": "observed_lifetime"
        }))
        .expect("valid fixed MODAL category anchor")
    }

    #[test]
    fn button_modal_attempt_completes_once_after_its_single_submitted_action() {
        let mut attempt = ModalAttempt::new(
            button_scope(),
            SemanticTargetRef::new("modal-session-notice-continue-en").unwrap(),
            AttemptId::new("attempt-modal-button").unwrap(),
            2_000,
        );

        assert!(!attempt.final_action_completed());
        attempt.actions_submitted = 1;
        assert!(attempt.final_action_completed());
        assert!(!attempt.final_action_completed());
    }

    #[test]
    fn category_attempt_requires_known_opener_then_allows_only_one_choice() {
        let mut attempt = ModalAttempt::new(
            category_scope(),
            SemanticTargetRef::new("modal-reminder-category-en").unwrap(),
            AttemptId::new("attempt-modal-category").unwrap(),
            2_000,
        );

        attempt.actions_submitted = 2;
        assert!(!attempt.final_action_completed());

        attempt.actions_submitted = 1;
        assert!(attempt.opener_completed(category_anchor(), "intent-modal-open".into()));
        assert!(!attempt.final_action_completed());

        attempt.actions_submitted = 2;
        assert!(attempt.final_action_completed());
        assert!(!attempt.final_action_completed());
    }

    #[test]
    fn cancelled_modal_attempt_cannot_transition_back_to_completion() {
        let mut attempt = ModalAttempt::new(
            button_scope(),
            SemanticTargetRef::new("modal-session-notice-continue-en").unwrap(),
            AttemptId::new("attempt-modal-cancelled").unwrap(),
            2_000,
        );
        attempt.actions_submitted = 1;
        attempt.fail(FailureCode::Cancelled, "cancelled");

        assert!(!attempt.final_action_completed());
        assert!(matches!(
            attempt.progress,
            ModalAttemptProgress::Failed {
                code: FailureCode::Cancelled,
                ..
            }
        ));
    }
}
