//! The host's menu transaction identity and its separately scoped evidence.
use interaction_contracts::desktop::{
    binding::{
        BindingProof, BindingProofScope, MenuBindingScope, MenuOpeningRef, RowPopupBindingScope,
        derive_row_popup_edit_binding_evidence, instance_fingerprint, normalize_label,
    },
    device::{ObservationPurpose, Receipt, ReceiptStatus},
    effect::{Admission, EffectClass},
    ids::{BindingRef, SemanticTargetRef},
    planning::PlanBundle,
    primitive::{AxActionKind, Primitive},
    task::ExpectedValue,
};

use super::Engine;
use crate::execution::DispatchPlan;
use crate::reaction::{
    candidates::{Scope, gate},
    skills::{ActionPlan, RowPopupEditActionKind, Skill, SkillRun},
};

pub(super) fn frozen_row_popup_binding_scope(
    goal: &interaction_contracts::desktop::task::GoalSpec,
    pack: &crate::environment::pack::AppPack,
) -> Option<(BindingProofScope, SemanticTargetRef)> {
    let allowed = goal.allowed_row_edit_scope.as_ref()?;
    allowed.validate().ok()?;
    let operation = pack.row_edit_operation(
        &goal.target.semantic_target,
        &allowed.target,
        &goal.target.label,
        &allowed.editor,
        &allowed.desired,
    )?;
    let editor_semantic = SemanticTargetRef::new(operation.editor_semantic.clone()).ok()?;
    let scope = BindingProofScope::RowPopupEdit {
        application: allowed.application.clone(),
        profile_id: operation.profile_id.clone(),
        target: allowed.target.clone(),
        value_column: operation.value_column.clone(),
        editor_semantic: editor_semantic.clone(),
        editor_label: operation.editor_label.clone(),
        allowed_choices: operation.choices.clone(),
        desired_choice: allowed.desired.clone(),
        no_unrelated_rows: true,
        no_unrelated_controls: true,
    };
    scope.validate().ok()?;
    Some((scope, editor_semantic))
}

pub(super) fn valid_menu_plan(
    bundle: &PlanBundle,
    target: &SemanticTargetRef,
    desired: &ExpectedValue,
) -> bool {
    bundle.subgoals.iter().all(|step| {
        step.skill != "ui.select_by_label" || step.select.as_ref().is_some_and(|select| {
            step.target.is_some()
                && step.scroll.is_none()
                && select.validate().is_ok()
                && (step.target.as_ref() != Some(target)
                    || matches!(desired, ExpectedValue::Text { value } if value == &select.choice_label))
        })
    })
}

impl Engine {
    fn row_popup_edit_open_binding_proof(&self) -> Option<BindingProof> {
        let run = self.run.as_ref()?;
        let attempt = run.attempt.as_ref()?;
        let active = self.tasks.active()?;
        if run.goal.allowed_row_edit_scope.is_none()
            || run.goal.validate().is_err()
            || run.goal.execution_domain
                != interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
            || run.goal.scope.app != run.pack.bundle_id
            || run.goal.root_task_id != active.row.root_id
            || run.goal.task_revision != active.row.task_revision
            || run.grant.root_epoch != active.row.root_epoch
            || active.row.cancel_requested
            || attempt.subgoal != "choose-status"
            || attempt.skill.skill() != Skill::SelectByLabel
            || attempt.skill.actions() != 1
            || self.now_ms >= attempt.deadline_ms
        {
            return None;
        }
        let dispatch = attempt.dispatch.as_ref()?;
        let DispatchPlan::RowPopupEdit(plan) = &dispatch.plan else {
            return None;
        };
        if plan.kind != RowPopupEditActionKind::Open
            || dispatch.attempt != attempt.id
            || !matches!(
                dispatch.stage,
                crate::execution::Stage::Observing
                    | crate::execution::Stage::Granting
                    | crate::execution::Stage::Submitting
                    | crate::execution::Stage::Running
            )
        {
            return None;
        }
        let (scope, semantic) = frozen_row_popup_binding_scope(&run.goal, &run.pack)?;
        let allowed = run.goal.allowed_row_edit_scope.as_ref()?;
        if active.row.allowed_row_edit_scope.as_ref() != Some(allowed) {
            return None;
        }
        let row_target = run.goal.target.row.as_ref()?;
        let env = self.state.latest()?;
        if !self.state.row_scope_usable(
            &row_target.table_scope,
            self.now_ms,
            self.cfg.evidence_max_age_ms,
        ) {
            return None;
        }
        let RowPopupBindingScope::Opener {
            anchor,
            attempt_deadline_ms,
        } = &plan.binding.dynamic_scope
        else {
            return None;
        };
        if *attempt_deadline_ms != attempt.deadline_ms
            || plan.binding.target != row_target.clone()
            || plan.binding.semantic_target != semantic
            || plan.binding.proof.continuity.scope != scope
            || plan.binding.proof.snapshot_id != env.snapshot.snapshot_id
            || plan.binding.proof.continuity.source_sequence != env.snapshot.source_sequence
            || env.snapshot.session_epoch == 0
        {
            return None;
        }
        let evidence = derive_row_popup_edit_binding_evidence(
            &env.snapshot,
            &scope,
            &plan.binding.dynamic_scope,
            self.now_ms,
            self.cfg.evidence_max_age_ms,
        )
        .ok()?;
        if evidence.instance != plan.binding.proof.instance
            || evidence.fingerprint != plan.binding.proof.fingerprint
            || evidence.display_frame != plan.binding.proof.display_frame
            || evidence.continuity != plan.binding.proof.continuity
            || evidence.device_context != plan.binding.proof.device_context
            || !anchor.same_identity(
                env.snapshot
                    .table_scope_search
                    .as_ref()?
                    .row_popup_edit
                    .as_ref()?
                    .anchor
                    .as_ref()?,
            )
        {
            return None;
        }
        let proof = plan.binding.proof.clone();
        proof.supports_row_popup_edit_open().then_some(proof)
    }

    fn row_popup_edit_choice_binding_proof(&self) -> Option<BindingProof> {
        let run = self.run.as_ref()?;
        let attempt = run.attempt.as_ref()?;
        let active = self.tasks.active()?;
        if run.goal.allowed_row_edit_scope.is_none()
            || run.goal.validate().is_err()
            || run.goal.execution_domain
                != interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
            || run.goal.scope.app != run.pack.bundle_id
            || run.goal.root_task_id != active.row.root_id
            || run.goal.task_revision != active.row.task_revision
            || run.grant.root_epoch != active.row.root_epoch
            || active.row.cancel_requested
            || attempt.subgoal != "choose-status"
            || attempt.skill.skill() != Skill::SelectByLabel
            || !attempt.input_reached
            || attempt.mechanical_unknown
            || self.now_ms >= attempt.deadline_ms
        {
            return None;
        }
        let (scope, semantic) = frozen_row_popup_binding_scope(&run.goal, &run.pack)?;
        let allowed = run.goal.allowed_row_edit_scope.as_ref()?;
        if active.row.allowed_row_edit_scope.as_ref() != Some(allowed) {
            return None;
        }
        let row_popup_choice_dispatch = attempt.dispatch.as_ref().is_some_and(|dispatch| {
            matches!(
                &dispatch.plan,
                DispatchPlan::RowPopupEdit(plan)
                    if plan.kind == RowPopupEditActionKind::Choice
                        && dispatch.attempt == attempt.id
            )
        });
        if !attempt.skill.row_popup_edit_choice_pending() && !row_popup_choice_dispatch {
            return None;
        }
        let opening = attempt.row_popup_opening.as_ref()?;
        let opened_by = attempt.menu_opening.as_ref()?;
        if opening.input_end_ms == 0
            || opening.source_sequence == 0
            || opening.source_session_epoch == 0
            || opened_by.attempt_id != attempt.id
            || opened_by.attempt_deadline_ms != attempt.deadline_ms
            || opened_by.attempt_deadline_ms <= opening.input_end_ms
        {
            return None;
        }
        if let Some(dispatch) = attempt.dispatch.as_ref() {
            let DispatchPlan::RowPopupEdit(plan) = &dispatch.plan else {
                return None;
            };
            if plan.kind != RowPopupEditActionKind::Choice
                || !matches!(
                    dispatch.stage,
                    crate::execution::Stage::Observing
                        | crate::execution::Stage::Granting
                        | crate::execution::Stage::Submitting
                        | crate::execution::Stage::Running
                )
            {
                return None;
            }
        }
        let env = self.state.latest()?;
        let row_target = run.goal.target.row.as_ref()?;
        let snapshot = &env.snapshot;
        if snapshot.session_epoch != opening.source_session_epoch
            || snapshot.source_sequence <= opening.source_sequence
            || snapshot.observed_ms <= opening.input_end_ms
            || snapshot.observed_ms > self.now_ms
            || !self.state.row_popup_ax_read_available(
                &row_target.table_scope,
                self.now_ms,
                self.cfg.evidence_max_age_ms,
            )
        {
            return None;
        }
        let projection = snapshot
            .table_scope_search
            .as_ref()
            .filter(|search| search.requested_scope == row_target.table_scope)
            .and_then(|search| search.row_popup_edit.as_ref())?;
        let context = projection.menu_context.as_ref()?;
        if !context.opener.same_identity(&opening.anchor)
            || context.opener.verified_source_sequence != opening.source_sequence
            || context.opener.verified_observed_ms >= opening.input_end_ms
        {
            return None;
        }
        let dynamic_scope = RowPopupBindingScope::Item {
            context: Box::new(context.clone()),
            opened_by: opened_by.clone(),
        };
        let evidence = derive_row_popup_edit_binding_evidence(
            snapshot,
            &scope,
            &dynamic_scope,
            self.now_ms,
            self.cfg.evidence_max_age_ms,
        )
        .ok()?;
        let proof = BindingProof {
            binding: BindingRef::new(semantic.as_str()).ok()?,
            instance: evidence.instance,
            snapshot_id: snapshot.snapshot_id.clone(),
            environment_revision: env.revision,
            layer_revision: env.layer_revision,
            fingerprint: evidence.fingerprint,
            display_frame: evidence.display_frame,
            continuity: evidence.continuity,
            device_context: evidence.device_context,
            menu_scope: None,
            focus_scope: None,
            row_popup_scope: Some(dynamic_scope),
            modal_scope: None,
        };
        proof.supports_row_popup_edit_choice().then_some(proof)
    }

    /// A frozen LIST-04 task may keep only the exact current RowPopupEditV1
    /// Choice proof alive through Screenshot/OCR loss. This grants no pixels
    /// and never retains a generic menu binding.
    pub(super) fn row_popup_edit_choice_source_usable(&self) -> bool {
        self.row_popup_edit_choice_binding_proof().is_some()
    }

    pub(super) fn row_popup_edit_dispatch_matches_current(
        &self,
        dispatch: &crate::execution::Dispatch,
    ) -> bool {
        let DispatchPlan::RowPopupEdit(plan) = &dispatch.plan else {
            return true;
        };
        let Some(observation) = dispatch.observation.native() else {
            return false;
        };
        let Some(proof) = observation.binding_proof.as_ref() else {
            return false;
        };
        let current = match plan.kind {
            RowPopupEditActionKind::Open => {
                self.row_popup_edit_open_binding_proof().as_ref() == Some(proof)
            }
            RowPopupEditActionKind::Choice => {
                self.row_popup_edit_choice_binding_proof().as_ref() == Some(proof)
            }
        };
        let expected_purpose = match plan.kind {
            RowPopupEditActionKind::Open => ObservationPurpose::RowPopupEditOpen,
            RowPopupEditActionKind::Choice => ObservationPurpose::RowPopupEditChoice,
        };
        current
            && observation.purpose == expected_purpose
            && observation.freshness
                == interaction_contracts::desktop::device::SourceFreshness::Verified
            && observation.source_sequence == proof.continuity.source_sequence
            && observation.target_ref == plan.binding.semantic_target.as_str()
            && proof == &plan.binding.proof
    }

    pub(super) fn menu_attempt(&self) -> bool {
        self.run
            .as_ref()
            .and_then(|run| run.attempt.as_ref())
            .is_some_and(|attempt| attempt.skill.skill() == Skill::SelectByLabel)
    }

    pub(super) fn menu_same_watch_required(&self) -> bool {
        if self.menu_readonly_result_ready() {
            return false;
        }
        self.run
            .as_ref()
            .and_then(|run| run.attempt.as_ref())
            .is_some_and(|attempt| {
                // A mechanical unknown can never inherit the known-result
                // observation permission from a later semantic state.
                attempt.skill.menu_same_watch_required()
                    || attempt.skill.menu_readonly_result_ready()
            })
    }

    pub(super) fn menu_readonly_result_ready(&self) -> bool {
        self.run
            .as_ref()
            .and_then(|run| run.attempt.as_ref())
            .is_some_and(|attempt| {
                attempt.dispatch.is_none()
                    && !attempt.mechanical_unknown
                    && attempt.menu_opening.is_some()
                    && attempt.skill.menu_readonly_result_ready()
            })
    }

    /// Re-evaluate the immutable result scope against current Source and the
    /// current normal binding. Completion cannot reuse last tick's verdict.
    pub(super) fn menu_readonly_result_scope_valid(
        &self,
        skill: &SkillRun,
        mechanical_unknown: bool,
    ) -> bool {
        if mechanical_unknown || !self.evidence_usable() {
            return false;
        }
        let (Some(env), Some(target)) = (self.state.latest(), skill.menu_target()) else {
            return false;
        };
        let Some(binding) = self.bindings.current(target) else {
            return false;
        };
        skill.menu_readonly_result_scope_matches(env, binding)
    }

    /// A healthy menu read keeps the known opening's observation phase alive.
    /// Input itself still goes through the purpose-specific canonical builder.
    pub(super) fn current_execution_evidence(&self) -> bool {
        if self.run.as_ref().is_some_and(|run| {
            run.goal.execution_domain
                == interaction_contracts::desktop::domain::ExecutionDomain::BackgroundAx
        }) {
            return self.background_ax_evidence_usable(None);
        }
        if self.menu_readonly_result_ready() {
            return self.evidence_usable();
        }
        self.row_popup_edit_choice_source_usable()
            || self.modal_source_evidence_usable()
            || self.evidence_usable()
            || self.row_root_evidence_usable()
            || self.row_revisit_root_source_usable()
            || self.menu_attempt()
                && self
                    .state
                    .menu_usable(self.now_ms, self.cfg.evidence_max_age_ms)
    }

    pub(super) fn menu_dispatch_matches_current(&self) -> bool {
        let Some(attempt) = self.run.as_ref().and_then(|run| run.attempt.as_ref()) else {
            return false;
        };
        let Some(dispatch) = attempt.dispatch.as_ref() else {
            return true;
        };
        let Some(proof) = dispatch
            .observation
            .native()
            .and_then(|observation| observation.binding_proof.as_ref())
        else {
            return false;
        };
        let Some(scope) = proof.menu_scope.as_ref() else {
            return false;
        };
        let Some(env) = self.state.latest() else {
            return false;
        };
        let Some(object) = env
            .snapshot
            .objects
            .iter()
            .find(|o| o.instance_ref == proof.instance)
        else {
            return false;
        };
        if object.frame != proof.display_frame
            || instance_fingerprint(&env.snapshot, object) != proof.fingerprint
        {
            return false;
        }
        match scope {
            MenuBindingScope::Opener { anchor, .. } => {
                env.snapshot.menu_context.is_none()
                    && env.snapshot.menu_anchors.iter().any(|current| {
                        current.same_identity(anchor) && current.opener_instance == proof.instance
                    })
            }
            MenuBindingScope::Item { context, .. } => {
                env.snapshot.menu_context.as_ref().is_some_and(|current| {
                    current.same_identity(context)
                        && object.parent.as_ref() == Some(&current.menu_instance)
                }) && matches!(
                    &dispatch.plan,
                    DispatchPlan::Generic(plan) if self.menu_choice_authorized(plan)
                )
            }
        }
    }

    pub(super) fn menu_input_scope(
        &self,
        plan: &ActionPlan,
    ) -> Result<Option<MenuBindingScope>, &'static str> {
        let Some(run) = self.run.as_ref() else {
            return Err("no active root");
        };
        let Some(attempt) = run.attempt.as_ref() else {
            return Err("no active attempt");
        };
        if attempt.skill.skill() != Skill::SelectByLabel {
            return Ok(None);
        }
        if self.menu_readonly_result_ready() {
            return Err(
                "the completed menu choice permits only result observation, not another input",
            );
        }
        let env = self.state.latest().ok_or("no current menu evidence")?;
        let deadline = self
            .tasks
            .active()
            .and_then(|active| active.row.deadline_ms)
            .ok_or("menu root has no frozen deadline")?
            .min(attempt.deadline_ms);
        match &plan.primitive {
            Primitive::AxAction {
                action: AxActionKind::ShowMenu,
            } => {
                if attempt.menu_opening.is_some()
                    || attempt.sequence != 0
                    || env.snapshot.menu_context.is_some()
                {
                    return Err("this menu opening cannot be repeated");
                }
                let anchor = attempt
                    .skill
                    .menu_anchor()
                    .ok_or("the skill has no current source opener anchor")?;
                Ok(Some(MenuBindingScope::Opener {
                    anchor: anchor.clone(),
                    attempt_deadline_ms: deadline,
                }))
            }
            Primitive::AxAction {
                action: AxActionKind::Press,
            } => {
                let opening = attempt
                    .menu_opening
                    .as_ref()
                    .ok_or("menu selection lacks a known completed opening")?;
                let floor = attempt
                    .skill
                    .menu_opening_end_ms()
                    .ok_or("menu opening has no actual input end")?;
                let context = attempt
                    .skill
                    .menu_context()
                    .ok_or("the skill has no current menu context")?;
                if opening.attempt_id != attempt.id
                    || opening.attempt_deadline_ms != deadline
                    || env.snapshot.observed_ms <= floor
                    || env.snapshot.menu_context.as_ref() != Some(context)
                    || plan.binding.rule != "menu_item"
                    || attempt.sequence != 1
                    || !self.menu_choice_authorized(plan)
                {
                    return Err(
                        "the current menu choice is not authorized by the original opening and root",
                    );
                }
                Ok(Some(MenuBindingScope::Item {
                    context: context.clone(),
                    opened_by: opening.clone(),
                }))
            }
            _ => Err("menu selection only submits one ShowMenu and one AXPress"),
        }
    }

    pub(super) fn menu_choice_authorized(&self, plan: &ActionPlan) -> bool {
        let Some(run) = self.run.as_ref() else {
            return false;
        };
        let Some(attempt) = run.attempt.as_ref() else {
            return false;
        };
        let Some(env) = self.state.latest() else {
            return false;
        };
        let Some(object) = env
            .snapshot
            .objects
            .iter()
            .find(|o| o.instance_ref == plan.binding.instance)
        else {
            return false;
        };
        let label = object
            .title
            .as_deref()
            .or(object.description.as_deref())
            .unwrap_or("");
        let class = run.pack.effect_class(&object.role, label);
        object.role == "AXMenuItem"
            && object.enabled
            && object.in_view
            && !object.secure
            && matches!(attempt.skill.menu_desired(), Some(ExpectedValue::Text { value }) if normalize_label(value) == normalize_label(label))
            && class <= EffectClass::ReversibleEdit
            && attempt.skill.skill() == Skill::SelectByLabel
            && gate(
                &Scope {
                    goal: &run.goal,
                    plan_targets: &run.plan_targets,
                    pack: &run.pack,
                    env,
                },
                class,
                attempt.skill.menu_target(),
                false,
            ) == Admission::Allow
    }

    /// Only a receipt for the exact submitted opener action establishes the
    /// historical fact needed by a later menu item proof; it grants no permit.
    pub(super) fn record_menu_opening(&mut self, receipt: &Receipt) -> bool {
        let Some(attempt) = self.run.as_mut().and_then(|run| run.attempt.as_mut()) else {
            return false;
        };
        let Some(dispatch) = attempt.dispatch.as_ref() else {
            return false;
        };
        if let DispatchPlan::RowPopupEdit(plan) = &dispatch.plan {
            if plan.kind != RowPopupEditActionKind::Open {
                return true;
            }
            if receipt.status != ReceiptStatus::Completed {
                return true;
            }
            let Some(observation) = dispatch.observation.native() else {
                return false;
            };
            let Some(proof) = observation.binding_proof.as_ref() else {
                return false;
            };
            let Some(RowPopupBindingScope::Opener {
                anchor,
                attempt_deadline_ms,
            }) = proof.row_popup_scope.as_ref()
            else {
                return false;
            };
            let Some(end_ms) = receipt.input_end_ms else {
                return false;
            };
            if !proof.supports_row_popup_edit_open()
                || observation.purpose != ObservationPurpose::RowPopupEditOpen
                || proof != &plan.binding.proof
                || !matches!(
                    &plan.binding.dynamic_scope,
                    RowPopupBindingScope::Opener {
                        anchor: planned,
                        attempt_deadline_ms: planned_deadline,
                    } if planned.same_identity(anchor)
                        && planned_deadline == attempt_deadline_ms
                )
                || receipt.attempt_id.as_deref() != Some(attempt.id.as_str())
                || receipt.session_epoch != observation.session_epoch
                || dispatch.intent_id.as_deref() != Some(receipt.intent_id.as_str())
                || *attempt_deadline_ms != attempt.deadline_ms
                || end_ms > *attempt_deadline_ms
                || end_ms
                    < receipt
                        .submitted
                        .first()
                        .map_or(end_ms, |input| input.at_ms())
                || receipt.submitted.len() != 1
                || receipt.submitted[0].cleanup()
                || receipt.submitted[0].native_primitive()
                    != Some(&Primitive::AxAction {
                        action: AxActionKind::ShowMenu,
                    })
                || attempt.menu_opening.is_some()
                || attempt.row_popup_opening.is_some()
            {
                return false;
            }
            let opening = MenuOpeningRef {
                attempt_id: attempt.id.clone(),
                intent_id: receipt.intent_id.clone(),
                attempt_deadline_ms: *attempt_deadline_ms,
            };
            if !attempt.skill.record_row_popup_edit_opening(opening.clone()) {
                return false;
            }
            attempt.menu_opening = Some(opening);
            attempt.row_popup_opening = Some(super::attempt::RowPopupOpening {
                anchor: anchor.as_ref().clone(),
                source_sequence: observation.source_sequence,
                source_session_epoch: observation.session_epoch,
                input_end_ms: end_ms,
            });
            return true;
        }
        if attempt.skill.skill() != Skill::SelectByLabel
            || !matches!(
                &dispatch.plan,
                DispatchPlan::Generic(plan)
                    if matches!(
                        plan.primitive,
                        Primitive::AxAction {
                            action: AxActionKind::ShowMenu
                        }
                    )
            )
        {
            return true;
        }
        if receipt.status != ReceiptStatus::Completed {
            return true;
        }
        let Some(MenuBindingScope::Opener {
            attempt_deadline_ms,
            ..
        }) = dispatch
            .observation
            .native()
            .and_then(|observation| observation.binding_proof.as_ref())
            .and_then(|proof| proof.menu_scope.as_ref())
        else {
            return false;
        };
        let Some(end_ms) = receipt.input_end_ms else {
            return false;
        };
        if receipt.attempt_id.as_deref() != Some(attempt.id.as_str())
            || dispatch.intent_id.as_deref() != Some(receipt.intent_id.as_str())
            || end_ms > *attempt_deadline_ms
            || receipt.submitted.len() != 1
            || receipt.submitted[0].cleanup()
            || end_ms < receipt.submitted[0].at_ms()
            || receipt.submitted[0].native_primitive()
                != Some(&Primitive::AxAction {
                    action: AxActionKind::ShowMenu,
                })
            || attempt.menu_opening.is_some()
        {
            return false;
        }
        attempt.menu_opening = Some(MenuOpeningRef {
            attempt_id: attempt.id.clone(),
            intent_id: receipt.intent_id.clone(),
            attempt_deadline_ms: *attempt_deadline_ms,
        });
        true
    }
}
