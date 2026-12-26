//! The operator's commands (design 27.1). The operator can create, confirm,
//! pause, resume and stop tasks and choose the mode; nothing else in the
//! system can, and no model can raise the mode.

use std::collections::BTreeSet;

use interaction_contracts::desktop::device::{
    ReleaseStatus, RootGrant, StopCommand, StopDisposition, StopScope, StopSource,
};
use interaction_contracts::desktop::ids::{DecisionId, RootTaskId};
use interaction_contracts::desktop::operator::{OperatorCommand, RunMode, StopStatus};
use interaction_contracts::desktop::task::{GoalSpec, RootState};

use super::{Engine, EngineError, Input, RootRun};
use crate::execution::{DeviceCommand, DeviceNotice, Expect};
use crate::memory::Memory;
use crate::ports::DecisionLifecycle;
use crate::tasks::{ConfirmOutcome, StopDirective, TaskError};
use crate::verification::Verification;

impl Engine {
    /// A release confirmed for a previous stop does not mean the new or
    /// resumed task is stopped. An unresolved release remains visible.
    pub(super) fn clear_confirmed_stop(&mut self) {
        if self.stop_status == StopStatus::StoppedConfirmed
            && matches!(
                self.cleanup,
                ReleaseStatus::Released | ReleaseStatus::NotNeeded
            )
        {
            self.stop_status = StopStatus::NotStopped;
            self.cleanup = ReleaseStatus::NotNeeded;
        }
    }

    pub(super) fn on_operator(&mut self, command: OperatorCommand) -> Result<(), EngineError> {
        match command {
            OperatorCommand::CreateTask { text } => self.start_task(&text),
            OperatorCommand::CreateScopedTask {
                objective,
                allowed_scope,
            } => self.start_scoped_task(&objective, allowed_scope),
            OperatorCommand::CreateFrozenTask {
                objective,
                allowed_scope,
                profile,
            } => self.start_frozen_task(&objective, allowed_scope, profile),
            OperatorCommand::CreateFrozenRowTask {
                objective,
                allowed_row_scope,
                profile,
            } => self.start_frozen_row_task(&objective, allowed_row_scope, profile),
            OperatorCommand::CreateFrozenRowEditTask {
                objective,
                allowed_row_edit_scope,
                profile,
            } => self.start_frozen_row_edit_task(&objective, allowed_row_edit_scope, profile),
            OperatorCommand::CreateFrozenModalTask {
                objective,
                allowed_modal_scope,
                profile,
            } => self.start_frozen_modal_task(&objective, allowed_modal_scope, profile),
            OperatorCommand::CreateFrozenOwnedDocumentTask {
                objective,
                allowed_owned_document_scope,
                profile,
            } => self.start_frozen_owned_document_task(
                &objective,
                allowed_owned_document_scope,
                profile,
            ),
            OperatorCommand::ConfirmGoal {
                confirmation_id,
                approved,
            } => {
                let pending_goal = self
                    .tasks
                    .active()
                    .is_some_and(|active| active.row.draft.is_some() && active.row.goal.is_none());
                if approved && pending_goal {
                    let frozen_domain = self
                        .tasks
                        .active()
                        .and_then(|active| active.row.draft.as_ref())
                        .map(|draft| draft.execution_domain);
                    let frozen_browser_profile = self
                        .tasks
                        .active()
                        .and_then(|active| active.row.draft.as_ref())
                        .and_then(|draft| draft.browser_page_profile);
                    let current_manifest = self.device.manifest();
                    if current_manifest.is_none_or(|manifest| {
                        Some(manifest.execution_domain) != frozen_domain
                            || frozen_browser_profile != self.cfg.browser_page_profile
                            || manifest.validate().is_err()
                            || !self.device.execution_domain_available()
                    }) {
                        self.note(
                            "goal confirmation was refused because the trusted execution profile changed or is unavailable",
                        );
                        return Ok(());
                    }
                }
                let outcome = match self.tasks.answer_confirmation(
                    &mut self.storage,
                    self.now_ms,
                    &confirmation_id,
                    approved,
                ) {
                    Ok(outcome) => outcome,
                    // A click on a prompt that is no longer there changes nothing.
                    Err(TaskError::UnknownConfirmation) => {
                        self.note("that confirmation is no longer pending");
                        return Ok(());
                    }
                    Err(error) => return Err(error.into()),
                };
                match outcome {
                    ConfirmOutcome::GoalFrozen { goal, grant } => self.begin_run(*goal, grant),
                    ConfirmOutcome::GoalDeclined => {
                        self.note("the goal was declined; nothing was run");
                        Ok(())
                    }
                    ConfirmOutcome::EffectApproved { decision } => self.effect_approved(&decision),
                    ConfirmOutcome::EffectDenied => {
                        self.note("the action was not confirmed; the task is being stopped");
                        self.after_stop_requested(StopDirective::AwaitRelease)
                    }
                }
            }
            OperatorCommand::StopTask { root_task_id } => self.stop_task(root_task_id),
            OperatorCommand::PauseTask { root_task_id } => self.pause_task(&root_task_id),
            OperatorCommand::ResumeTask { root_task_id } => self.resume_task(&root_task_id),
            OperatorCommand::SetMode { mode } => {
                let lowered = self.mode == RunMode::Execute && mode != RunMode::Execute;
                self.mode = mode;
                self.note(format!("mode is now {}", mode_name(mode)));
                if lowered && self.run.is_some() {
                    // Nothing may be submitted outside execute mode.
                    self.pause_root("the mode was lowered")?;
                }
                Ok(())
            }
        }
    }

    /// The goal is frozen: everything a live root needs is created.
    fn begin_run(&mut self, goal: GoalSpec, grant: RootGrant) -> Result<(), EngineError> {
        let Some(active) = self.tasks.active() else {
            return Ok(());
        };
        let pack = active.pack.clone().ok_or_else(|| {
            EngineError::Task(TaskError::Invalid(
                "the goal has no environment pack".into(),
            ))
        })?;
        let original_browser_scope = if goal.execution_domain
            == interaction_contracts::desktop::domain::ExecutionDomain::HeadlessBrowser
            && goal.browser_page_profile == self.cfg.browser_page_profile
        {
            self.state.browser_scope().cloned()
        } else {
            None
        };
        let frozen_ms = active.row.frozen_ms.unwrap_or(self.now_ms);
        if goal.execution_domain
            == interaction_contracts::desktop::domain::ExecutionDomain::BackgroundAx
        {
            self.state.require_fresh_source_after(frozen_ms);
        }
        let mut plan_targets: BTreeSet<String> = active
            .row
            .plan
            .as_ref()
            .map(|plan| {
                plan.subgoals
                    .iter()
                    .filter_map(|subgoal| subgoal.target.as_ref())
                    .map(|target| target.as_str().to_string())
                    .collect()
            })
            .unwrap_or_default();
        plan_targets.insert(goal.target.semantic_target.as_str().to_string());
        let root = goal.root_task_id.clone();
        self.run = Some(RootRun {
            window_activated: false,
            keyboard_result_context: None,
            verification: Verification::new(frozen_ms),
            original_browser_scope,
            goal,
            pack,
            grant,
            registered: false,
            registering: false,
            done: BTreeSet::new(),
            attempt: None,
            wait: None,
            refined_group: None,
            chosen: None,
            plan_targets,
            recent: Vec::new(),
            failures: 0,
            decision_failures: 0,
            decision_resume_ms: 0,
            decision_retry_at: None,
            stalls: 0,
            bind_seq: 0,
            resume_authorized: false,
            reconcile: Vec::new(),
            reconciling: None,
            reconciliation_retries: 0,
            reconciled_input: BTreeSet::new(),
            effect_verification_only: false,
            revalidate_floor: None,
            permits: Vec::new(),
            stop_wait_since: None,
            paused_session: None,
            last_attempt: None,
        });
        // The knowledge the root may use is fixed now; a later release changes
        // what new roots pin, never this one.
        match Memory::pin(&mut self.storage, &root) {
            Ok(Some(release)) => self.note(format!("task {root} uses knowledge release {release}")),
            Ok(None) => {}
            Err(error) => return Err(error.into()),
        }
        self.note("the goal is confirmed and frozen");
        Ok(())
    }

    fn effect_approved(&mut self, decision: &DecisionId) -> Result<(), EngineError> {
        let Some(pending) = self.decisions.pending() else {
            self.note("the approved action is no longer waiting");
            return Ok(());
        };
        if pending.decision_id() != decision {
            self.note("the approval is for a decision that is no longer open");
            return Ok(());
        }
        let generation = pending.generation();
        let basis = pending.basis.clone();
        let Some(held) = self.decisions.release_hold() else {
            return Ok(());
        };
        // The user confirmed one action in the situation they were shown.
        // If that situation is gone the approval lapses with it.
        let now = self.current_basis();
        if let Some(reason) = now.as_ref().and_then(|now| basis.broken_by(now)) {
            self.note(format!("the approval lapsed: {reason}"));
            if let Some(cancel) = self
                .decisions
                .close(&mut self.storage, DecisionLifecycle::Superseded)?
            {
                self.emit(super::Output::CancelDecision(cancel));
            }
            return Ok(());
        }
        self.admit_candidate(
            decision.clone(),
            generation,
            held.candidate,
            held.source,
            true,
        )
        .map(|_| ())
    }

    // ---- Stopping, pausing, resuming -------------------------------------------------

    fn stop_task(&mut self, root: Option<RootTaskId>) -> Result<(), EngineError> {
        let Some(active) = self.tasks.active() else {
            self.note("there is no task to stop");
            return Ok(());
        };
        if root
            .as_ref()
            .is_some_and(|named| named != &active.row.root_id)
        {
            self.note("the stop names another task; it was ignored");
            return Ok(());
        }
        let directive = self.tasks.stop_requested(&mut self.storage, self.now_ms)?;
        self.note("the operator stopped the task");
        self.after_stop_requested(directive)
    }

    /// The root is cancelling. Drop whatever was in flight for it and make sure
    /// the device releases its input, even if the direct stop path already did.
    pub(super) fn after_stop_requested(
        &mut self,
        directive: StopDirective,
    ) -> Result<(), EngineError> {
        self.clear_source_table_scope(false);
        self.abandon_work()?;
        match directive {
            StopDirective::Finished => {
                self.stop_status = StopStatus::StoppedConfirmed;
            }
            StopDirective::AwaitRelease => {
                self.stop_status = StopStatus::Stopping;
                if let Some(root) = self.tasks.active().map(|a| a.row.root_id.clone()) {
                    self.send_host_stop(root.as_str(), "the operator stopped the task");
                }
            }
        }
        Ok(())
    }

    /// Forget every request that belonged to the root that is ending.
    pub(super) fn abandon_work(&mut self) -> Result<(), EngineError> {
        self.cancel_computer_lane("the root's current work was abandoned");
        if let Some(runtime) = self.owned_first_save.as_mut() {
            // Pause, Stop, and root replacement invalidate any unsent grant.
            // Consumed stages are terminal and cannot be replayed.
            runtime.state.terminate();
            runtime.terminal = true;
        }
        if let Some(cancel) = self
            .decisions
            .close(&mut self.storage, DecisionLifecycle::Superseded)?
        {
            self.emit(super::Output::CancelDecision(cancel));
        }
        if let Some(request) = self.planning.cancel() {
            self.emit(super::Output::CancelPlan(Box::new(request)));
        }
        if let Some(run) = self.run.as_mut() {
            run.wait = None;
            run.verification.revoke_modal_action_input();
        }
        self.end_attempt_cancelled()
    }

    pub(super) fn send_host_stop(&mut self, root: &str, reason: &str) {
        self.send(
            Expect::Stop,
            DeviceCommand::Stop(StopCommand {
                scope: StopScope::Root {
                    root_id: root.to_string(),
                },
                disposition: StopDisposition::Cancel,
                source: StopSource::Host,
                reason: reason.to_string(),
            }),
        );
    }

    fn pause_task(&mut self, root: &RootTaskId) -> Result<(), EngineError> {
        let Some(active) = self.tasks.active() else {
            self.note("there is no task to pause");
            return Ok(());
        };
        if &active.row.root_id != root {
            self.note("the pause names another task; it was ignored");
            return Ok(());
        }
        self.pause_root("the operator paused the task")
    }

    /// Release the input and keep the progress. Only an explicit resume goes on.
    pub(super) fn pause_root(&mut self, reason: &str) -> Result<(), EngineError> {
        let Some(active) = self.tasks.active() else {
            return Ok(());
        };
        if !matches!(
            active.row.state,
            RootState::Running
                | RootState::WaitingEvidence
                | RootState::WaitingPlan
                | RootState::NeedsInput
        ) {
            self.note("the task cannot be paused in its current state");
            return Ok(());
        }
        let root_id = active.row.root_id.as_str().to_string();
        self.tasks.pause_requested(&mut self.storage, self.now_ms)?;
        self.clear_source_table_scope(false);
        self.abandon_work()?;
        let session = self.device.session_epoch();
        if let Some(run) = self.run.as_mut() {
            run.paused_session = session;
        }
        self.stop_status = StopStatus::Stopping;
        self.send(
            Expect::Stop,
            DeviceCommand::Stop(StopCommand {
                scope: StopScope::Root { root_id },
                disposition: StopDisposition::Pause,
                source: StopSource::Host,
                reason: reason.to_string(),
            }),
        );
        self.note(format!("the task is being paused: {reason}"));
        Ok(())
    }

    /// A backend handed the task back: the same as a pause, so the person decides.
    pub(super) fn yield_to_user(&mut self) -> Result<(), EngineError> {
        self.pause_root("the decision backend handed the task back")
    }

    fn resume_task(&mut self, root: &RootTaskId) -> Result<(), EngineError> {
        let Some(active) = self.tasks.active() else {
            self.note("there is no task to resume");
            return Ok(());
        };
        if &active.row.root_id != root {
            self.note("the resume names another task; it was ignored");
            return Ok(());
        }
        let browser_root = active.row.goal.as_ref().is_some_and(|goal| {
            goal.execution_domain
                == interaction_contracts::desktop::domain::ExecutionDomain::HeadlessBrowser
        });
        if browser_root
            && (!self.browser_preproof_scope_matches(root, false)
                || !self.browser_resume_stop_latch_is_clear())
        {
            self.note(
                "the browser task cannot resume without its original pre-proof page scope and a confirmed Stop release",
            );
            return Ok(());
        }
        match active.row.state {
            RootState::Suspended => {
                self.clear_computer_block();
                if let Some(run) = self.run.as_mut() {
                    run.resume_authorized = true;
                }
                self.send(
                    Expect::Resume,
                    DeviceCommand::Resume(interaction_contracts::desktop::device::ResumeCommand {
                        scope: StopScope::Root {
                            root_id: root.as_str().to_string(),
                        },
                    }),
                );
                self.note("the operator asked to resume the task");
            }
            RootState::NeedsRevalidation => {
                self.clear_computer_block();
                self.clear_confirmed_stop();
                if browser_root {
                    self.require_fresh_browser_read_after(self.now_ms);
                }
                if let Some(run) = self.run.as_mut() {
                    run.resume_authorized = true;
                    run.revalidate_floor = None;
                }
                self.note("the operator resumed the task; it is being revalidated");
            }
            _ => self.note("the task is not paused"),
        }
        Ok(())
    }

    /// Keep a fixed browser Source scope across a pause or explicit resume
    /// only when it is still the exact scope captured for this Root, and no
    /// attempt, input, or unknown receipt has ever existed.
    pub(super) fn browser_preproof_scope_matches(
        &self,
        root: &RootTaskId,
        allow_active_state: bool,
    ) -> bool {
        let Some(active) = self.tasks.active() else {
            return false;
        };
        let Some(run) = self.run.as_ref() else {
            return false;
        };
        let Some(original_scope) = run.original_browser_scope.as_ref() else {
            return false;
        };
        let Some(current_scope) = self.state.browser_scope() else {
            return false;
        };
        let Some(profile) = run.goal.browser_page_profile else {
            return false;
        };
        let state_is_allowed = if allow_active_state {
            matches!(
                active.row.state,
                RootState::Running
                    | RootState::WaitingEvidence
                    | RootState::WaitingPlan
                    | RootState::NeedsInput
                    | RootState::Pausing
            )
        } else {
            matches!(
                active.row.state,
                RootState::Suspended | RootState::NeedsRevalidation
            )
        };
        let identity_matches = self.device.identity().is_some_and(|identity| {
            identity.session_epoch == original_scope.context.session_epoch
                && identity.surface.id == original_scope.context.page_target_id
                && identity.surface.epoch == original_scope.context.session_epoch
                && identity.clock_domain == original_scope.clock_domain
        });
        active.row.root_id.as_str() == root.as_str()
            && state_is_allowed
            && run.goal.execution_domain
                == interaction_contracts::desktop::domain::ExecutionDomain::HeadlessBrowser
            && self.cfg.browser_page_profile == Some(profile)
            && run.goal.scope.app == profile.app()
            && run.goal.target.semantic_target.as_str() == profile.semantic_target()
            && active
                .row
                .deadline_ms
                .is_some_and(|deadline| self.now_ms < deadline)
            && original_scope == current_scope
            && identity_matches
            && run.attempt.is_none()
            && run.last_attempt.is_none()
            && run.reconcile.is_empty()
            && run.reconciling.is_none()
            && run.reconciled_input.is_empty()
            && self
                .tasks
                .attempts(&self.storage)
                .is_ok_and(|attempts| attempts.is_empty())
    }

    /// Browser pause/resume acknowledgements are part of the same explicit
    /// lifecycle. Keep the scope only for this Root's original pre-proof page;
    /// all other stop events still retire it.
    pub(super) fn browser_scope_preservable_for_lifecycle(&self, input: &Input) -> bool {
        use interaction_contracts::desktop::device::DeviceEventKind;
        use interaction_contracts::desktop::device::{StopDisposition, StopScope, StopSource};

        let root_scope_matches = |scope: &StopScope, allow_active_state: bool| {
            let StopScope::Root { root_id } = scope else {
                return false;
            };
            self.tasks.active().is_some_and(|active| {
                active.row.root_id.as_str() == root_id
                    && self.browser_preproof_scope_matches(&active.row.root_id, allow_active_state)
            })
        };

        match input {
            Input::Operator(command) => match command.as_ref() {
                interaction_contracts::desktop::operator::OperatorCommand::PauseTask {
                    root_task_id,
                } => self.browser_preproof_scope_matches(root_task_id, true),
                interaction_contracts::desktop::operator::OperatorCommand::ResumeTask {
                    root_task_id,
                } => self.browser_preproof_scope_matches(root_task_id, false),
                _ => false,
            },
            Input::Device {
                corr,
                reply: crate::execution::DeviceReply::Stopped(ack),
            } => {
                self.device.expected_reply(*corr) == Some(&Expect::Stop)
                    && ack.disposition == StopDisposition::Pause
                    && ack.source == StopSource::Host
                    && matches!(
                        ack.cleanup,
                        ReleaseStatus::Released | ReleaseStatus::NotNeeded
                    )
                    && (root_scope_matches(&ack.scope, true)
                        || root_scope_matches(&ack.scope, false))
            }
            Input::DeviceNotice(DeviceNotice::Event(
                interaction_contracts::desktop::device::DeviceEvent {
                    event: DeviceEventKind::Stopped { ack },
                    ..
                },
            )) if ack.disposition == StopDisposition::Pause
                && ack.source == StopSource::Host
                && matches!(
                    ack.cleanup,
                    ReleaseStatus::Released | ReleaseStatus::NotNeeded
                ) =>
            {
                root_scope_matches(&ack.scope, true) || root_scope_matches(&ack.scope, false)
            }
            Input::Device {
                corr,
                reply: crate::execution::DeviceReply::Resumed(_),
            } => {
                self.device.expected_reply(*corr) == Some(&Expect::Resume)
                    && self.tasks.active().is_some_and(|active| {
                        self.browser_preproof_scope_matches(&active.row.root_id, false)
                    })
            }
            Input::DeviceNotice(DeviceNotice::Event(
                interaction_contracts::desktop::device::DeviceEvent {
                    event: DeviceEventKind::Resumed { scope },
                    ..
                },
            )) => root_scope_matches(scope, false),
            _ => false,
        }
    }

    pub(super) fn browser_resume_stop_latch_is_clear(&self) -> bool {
        matches!(
            self.stop_status,
            StopStatus::NotStopped | StopStatus::StoppedConfirmed
        ) && matches!(
            self.cleanup,
            ReleaseStatus::Released | ReleaseStatus::NotNeeded
        ) && !self.device.behind_on_stops()
    }
}

fn mode_name(mode: RunMode) -> &'static str {
    match mode {
        RunMode::Observe => "observe",
        RunMode::Shadow => "shadow",
        RunMode::Execute => "execute",
    }
}

#[cfg(test)]
mod browser_resume_tests {
    use super::*;
    use crate::engine::{DeviceReply, EngineConfig, Input, Output};
    use crate::environment::pack::AppPack;
    use crate::execution::{DeviceCommand, Expect};
    use crate::infrastructure::storage::Storage;
    use crate::tasks::TaskConfig;
    use crate::tasks::store::TaskStore;
    use interaction_contracts::desktop::browser::{
        BrowserObservedBool, BrowserObservedTextInput, BrowserPageNode, BrowserPageProfile,
        BrowserPageSnapshot, BrowserReadScope, BrowserSourceControl, BrowserTargetContext,
        BrowserTextInputKind, browser_target_context_hash,
    };
    use interaction_contracts::desktop::device::{
        BackendKind, CapabilityState, ExecutionDomainCapability, ReleaseStatus, ResumeAck, StopAck,
        StopDisposition, StopScope, StopSource, SurfaceRef,
    };
    use interaction_contracts::desktop::domain::{DomainAction, ExecutionDomain};
    use interaction_contracts::desktop::effect::EffectClass;
    use interaction_contracts::desktop::ids::{AttemptId, RootTaskId, SemanticTargetRef};
    use interaction_contracts::desktop::planning::{GoalDraft, PlanBundle, Subgoal};
    use interaction_contracts::desktop::task::{
        ConfirmationScope, ExpectedValue, RootState, TargetSpec,
    };

    const BROWSER_CLOCK: &str = "headless/1/wall";
    const BROWSER_PAGE: &str = "owned-page-target";

    fn headless_manifest() -> interaction_contracts::desktop::device::CapabilityManifest {
        let mut manifest = interaction_contracts::desktop::samples::manifest();
        manifest.identity.surface = SurfaceRef {
            id: BROWSER_PAGE.into(),
            epoch: 1,
        };
        manifest.identity.clock_domain = BROWSER_CLOCK.into();
        manifest.backend = BackendKind::HeadlessBrowser;
        manifest.execution_domain = ExecutionDomain::HeadlessBrowser;
        manifest.human_input = CapabilityState::Unavailable;
        manifest.hit_test = CapabilityState::Unavailable;
        manifest.input = CapabilityState::Available;
        manifest.domains = ExecutionDomainCapability::all_unavailable();
        let browser = manifest
            .domains
            .iter_mut()
            .find(|capability| capability.domain == ExecutionDomain::HeadlessBrowser)
            .unwrap();
        browser.state = CapabilityState::Available;
        browser.actions = vec![DomainAction::HeadlessBrowserAction];
        manifest
    }

    fn browser_scope(generation: u64, issued_ms: u64) -> BrowserReadScope {
        BrowserReadScope {
            scope_id: format!("00000000-0000-4000-8000-{generation:012x}"),
            generation,
            context: BrowserTargetContext {
                browser_session_id: "owned-session-1".into(),
                browser_context_id: "owned-context-1".into(),
                page_target_id: BROWSER_PAGE.into(),
                cdp_session_id: "owned-cdp-1".into(),
                frame_id: "owned-frame-1".into(),
                document_loader_id: "owned-document-1".into(),
                fixture_file_url: "file:///tmp/fixtures/headless/readonly-page.html".into(),
                session_epoch: 1,
            },
            clock_domain: BROWSER_CLOCK.into(),
            issued_ms,
        }
    }

    fn browser_snapshot(
        profile: BrowserPageProfile,
        sequence: u64,
        snapshot_id: &str,
        observed_ms: u64,
        read_finished_ms: u64,
        context: BrowserTargetContext,
    ) -> BrowserPageSnapshot {
        let target_node = BrowserPageNode {
            ax_node_id: "target".into(),
            backend_dom_node_id: Some(2),
            parent_ax_node_id: Some("root".into()),
            child_ax_node_ids: vec![],
            ignored: false,
            role: Some(profile.role().into()),
            name: Some(profile.label().into()),
            disabled: BrowserObservedBool::False,
            checked: if profile.is_text_input() {
                BrowserObservedBool::Unknown
            } else {
                BrowserObservedBool::False
            },
            text_input: profile.is_text_input().then_some(BrowserObservedTextInput {
                kind: BrowserTextInputKind::InputText,
                value: String::new(),
                read_only: false,
            }),
        };
        BrowserPageSnapshot {
            snapshot_id: snapshot_id.into(),
            source_sequence: sequence,
            observed_ms,
            read_finished_ms,
            clock_domain: BROWSER_CLOCK.into(),
            target_context_hash: browser_target_context_hash(&context).unwrap(),
            context,
            root_ax_node_id: "root".into(),
            nodes: vec![
                BrowserPageNode {
                    ax_node_id: "root".into(),
                    backend_dom_node_id: Some(1),
                    parent_ax_node_id: None,
                    child_ax_node_ids: vec!["target".into()],
                    ignored: false,
                    role: Some("rootWebArea".into()),
                    name: Some("Read-only fixture".into()),
                    disabled: BrowserObservedBool::Unknown,
                    checked: BrowserObservedBool::Unknown,
                    text_input: None,
                },
                target_node,
            ],
        }
    }

    fn browser_root(profile: BrowserPageProfile) -> (Engine, RootTaskId) {
        let mut tasks = TaskConfig::new(vec![AppPack::browser_fixture()]);
        tasks.default_budget.max_observations = 1;
        let mut config = EngineConfig::new(tasks);
        config.browser_page_profile = Some(profile);
        config.initial_mode = RunMode::Execute;
        config.refresh_timeout_ms = 5;
        let mut engine = Engine::new(config, Storage::open_in_memory().unwrap());
        let manifest = headless_manifest();
        engine.state.set_identity(&manifest.identity, false);
        engine.device.install_manifest(manifest);
        let scope = browser_scope(1, 1);
        engine
            .control_browser_source(
                1,
                BrowserSourceControl::Install {
                    scope: Box::new(scope.clone()),
                },
            )
            .unwrap();
        engine
            .admit_browser_page(
                3,
                browser_snapshot(
                    profile,
                    1,
                    "browser-snapshot-1",
                    2,
                    3,
                    scope.context.clone(),
                ),
            )
            .unwrap();

        let root = match engine
            .tasks
            .create_root(
                &mut engine.storage,
                0,
                if profile.is_text_input() {
                    "Set browser fixture text entry"
                } else {
                    "Enable browser fixture checkbox"
                },
            )
            .unwrap()
        {
            crate::tasks::CreateOutcome::Started(root) => root,
            crate::tasks::CreateOutcome::Queued => panic!("no root should already be active"),
        };
        let target = SemanticTargetRef::new(profile.semantic_target()).unwrap();
        let draft = GoalDraft {
            app: profile.app().into(),
            account: None,
            target: TargetSpec {
                row: None,
                semantic_target: target.clone(),
                label: profile.label().into(),
                group: None,
                role_hint: Some(profile.role().into()),
            },
            desired: if profile.is_text_input() {
                ExpectedValue::Text {
                    value: "resume text".into(),
                }
            } else {
                ExpectedValue::Bool { value: true }
            },
            confirmation_scope: ConfirmationScope::CurrentUi,
            max_effect_class: EffectClass::ReversibleEdit,
        };
        let bundle = PlanBundle {
            subgoals: vec![Subgoal {
                id: "ensure".into(),
                description: "enable the registered checkbox".into(),
                skill: "ui.ensure_value".into(),
                target: Some(target),
                expects: vec!["value".into()],
                scroll: None,
                select: None,
            }],
            dependencies: vec![],
            required_observations: vec![],
            expected_effects: vec!["goal".into()],
            recovery_branches: vec![],
            termination: vec!["goal.required".into()],
        };
        let confirmation = engine
            .tasks
            .accept_draft_with_profile(
                &mut engine.storage,
                1,
                &draft,
                ExecutionDomain::HeadlessBrowser,
                Some(profile),
                &bundle,
            )
            .unwrap();
        let crate::tasks::ConfirmOutcome::GoalFrozen { goal, grant } = engine
            .tasks
            .answer_confirmation(&mut engine.storage, 2, &confirmation.confirmation_id, true)
            .unwrap()
        else {
            panic!("the fixed checkbox goal should freeze")
        };
        engine
            .tasks
            .admission_passed(&mut engine.storage, 3)
            .unwrap();
        engine.begin_run(*goal, grant).unwrap();
        engine.run.as_mut().unwrap().registered = true;
        (engine, root)
    }

    fn output_corr_for(
        outputs: &[Output],
        matches_command: impl Fn(&DeviceCommand) -> bool,
    ) -> u64 {
        outputs
            .iter()
            .find_map(|output| match output {
                Output::Device { corr, command } if matches_command(command) => Some(*corr),
                _ => None,
            })
            .expect("expected correlated device command")
    }

    fn pause_browser_root(engine: &mut Engine, root: &RootTaskId, now_ms: u64) {
        let outputs = engine.handle(
            now_ms,
            Input::operator(OperatorCommand::PauseTask {
                root_task_id: root.clone(),
            }),
        );
        let corr = output_corr_for(
            &outputs,
            |command| matches!(command, DeviceCommand::Stop(stop) if stop.disposition == StopDisposition::Pause),
        );
        engine.handle(
            now_ms + 1,
            Input::Device {
                corr,
                reply: DeviceReply::Stopped(StopAck {
                    stop_seq: 1,
                    stop_floor: 0,
                    scope: StopScope::Root {
                        root_id: root.as_str().into(),
                    },
                    disposition: StopDisposition::Pause,
                    source: StopSource::Host,
                    revoked_permits: 0,
                    cleanup: ReleaseStatus::Released,
                    at_ms: now_ms + 1,
                }),
            },
        );
        assert_eq!(engine.root_state(), Some(RootState::Suspended));
    }

    fn resume_browser_root(engine: &mut Engine, root: &RootTaskId, now_ms: u64) {
        let outputs = engine.handle(
            now_ms,
            Input::operator(OperatorCommand::ResumeTask {
                root_task_id: root.clone(),
            }),
        );
        let corr = output_corr_for(&outputs, |command| {
            matches!(command, DeviceCommand::Resume(_))
        });
        engine.handle(
            now_ms + 1,
            Input::Device {
                corr,
                reply: DeviceReply::Resumed(ResumeAck {
                    resumed: true,
                    reason: None,
                }),
            },
        );
    }

    fn host_pause_ack(root: &RootTaskId, at_ms: u64) -> StopAck {
        StopAck {
            stop_seq: 1,
            stop_floor: 0,
            scope: StopScope::Root {
                root_id: root.as_str().into(),
            },
            disposition: StopDisposition::Pause,
            source: StopSource::Host,
            revoked_permits: 0,
            cleanup: ReleaseStatus::Released,
            at_ms,
        }
    }

    #[test]
    fn fixed_browser_profiles_resume_only_from_fresh_same_scope_reads() {
        for profile in [
            BrowserPageProfile::FixtureBackgroundOption,
            BrowserPageProfile::FixtureTextInput,
        ] {
            let (mut engine, root) = browser_root(profile);
            let original_scope = engine.state.browser_scope().unwrap().clone();
            let original_row = engine.tasks.active().unwrap().row.clone();
            let budget_before =
                TaskStore::load_budget(engine.storage().read(), root.as_str()).unwrap();

            pause_browser_root(&mut engine, &root, 4);
            assert_eq!(engine.state.browser_scope(), Some(&original_scope));
            resume_browser_root(&mut engine, &root, 10);
            assert_eq!(engine.root_state(), Some(RootState::NeedsRevalidation));
            assert!(!engine.browser_revalidation_source_ready(11));

            // A read whose start is not strictly after ResumeAck cannot
            // revalidate the root, even if it belongs to the right document.
            assert!(
                engine
                    .admit_browser_page(
                        12,
                        browser_snapshot(
                            profile,
                            2,
                            "browser-snapshot-prefloor",
                            11,
                            12,
                            original_scope.context.clone(),
                        ),
                    )
                    .is_err()
            );
            assert!(!engine.step_revalidating().unwrap());
            assert_eq!(engine.root_state(), Some(RootState::NeedsRevalidation));

            let mut incomplete = browser_snapshot(
                profile,
                2,
                "browser-snapshot-incomplete",
                12,
                13,
                original_scope.context.clone(),
            );
            incomplete.nodes.pop();
            assert!(engine.admit_browser_page(13, incomplete).is_err());
            assert!(!engine.browser_revalidation_source_ready(11));

            engine
                .admit_browser_page(
                    15,
                    browser_snapshot(
                        profile,
                        2,
                        "browser-snapshot-fresh",
                        14,
                        15,
                        original_scope.context.clone(),
                    ),
                )
                .unwrap();
            assert!(engine.browser_revalidation_source_ready(11));
            assert!(engine.step_revalidating().unwrap());
            assert_eq!(engine.root_state(), Some(RootState::Running));
            let resumed_row = &engine.tasks.active().unwrap().row;
            assert_eq!(resumed_row.root_id, original_row.root_id);
            assert_eq!(resumed_row.root_epoch, original_row.root_epoch);
            assert_eq!(resumed_row.activation_seq, original_row.activation_seq);
            assert_eq!(resumed_row.task_revision, original_row.task_revision);
            assert_eq!(resumed_row.deadline_ms, original_row.deadline_ms);
            assert_eq!(
                TaskStore::load_budget(engine.storage().read(), root.as_str()).unwrap(),
                budget_before,
            );
            assert!(engine.tasks.attempts(&engine.storage).unwrap().is_empty());
            assert_eq!(engine.state.browser_scope(), Some(&original_scope));
        }
    }

    #[test]
    fn browser_resume_refuses_input_unknown_receipts_and_an_unconfirmed_stop() {
        for input_state in ["attempt", "unknown"] {
            let (mut engine, root) = browser_root(BrowserPageProfile::FixtureBackgroundOption);
            if input_state == "attempt" {
                engine.run.as_mut().unwrap().last_attempt = Some((
                    AttemptId::new("already-submitted-attempt").unwrap(),
                    Some("already-submitted-intent".into()),
                ));
            } else {
                engine.run.as_mut().unwrap().reconcile.push((
                    AttemptId::new("unknown-browser-attempt").unwrap(),
                    "unknown-browser-intent".into(),
                ));
            }
            pause_browser_root(&mut engine, &root, 4);
            assert!(engine.state.browser_scope().is_none());
            let outputs = engine.handle(
                10,
                Input::operator(OperatorCommand::ResumeTask {
                    root_task_id: root.clone(),
                }),
            );
            assert!(outputs.iter().all(|output| !matches!(
                output,
                Output::Device { command, .. } if matches!(command.as_ref(), DeviceCommand::Resume(_))
            )));
            assert_eq!(engine.root_state(), Some(RootState::Suspended));
            assert!(!engine.run.as_ref().unwrap().resume_authorized);
        }

        let (mut engine, root) = browser_root(BrowserPageProfile::FixtureBackgroundOption);
        pause_browser_root(&mut engine, &root, 4);
        engine.stop_status = StopStatus::StopUnconfirmed;
        engine.cleanup = ReleaseStatus::Unknown;
        let outputs = engine.handle(
            10,
            Input::operator(OperatorCommand::ResumeTask { root_task_id: root }),
        );
        assert!(outputs.iter().all(|output| !matches!(
            output,
            Output::Device { command, .. } if matches!(command.as_ref(), DeviceCommand::Resume(_))
        )));
        assert_eq!(engine.stop_status(), StopStatus::StopUnconfirmed);
        assert_eq!(engine.root_state(), Some(RootState::Suspended));
        assert!(!engine.run.as_ref().unwrap().resume_authorized);
    }

    #[test]
    fn unmatched_browser_lifecycle_replies_retire_the_original_source_scope() {
        let (mut unknown_stop, root) = browser_root(BrowserPageProfile::FixtureBackgroundOption);
        assert!(unknown_stop.state.browser_scope().is_some());
        unknown_stop.handle(
            4,
            Input::Device {
                corr: u64::MAX,
                reply: DeviceReply::Stopped(host_pause_ack(&root, 4)),
            },
        );
        assert!(unknown_stop.state.browser_scope().is_none());
        assert_eq!(unknown_stop.root_state(), Some(RootState::WaitingEvidence));

        let (mut wrong_stop, root) = browser_root(BrowserPageProfile::FixtureBackgroundOption);
        let wrong_stop_corr = wrong_stop.device.send(4, Expect::Register);
        wrong_stop.handle(
            5,
            Input::Device {
                corr: wrong_stop_corr,
                reply: DeviceReply::Stopped(host_pause_ack(&root, 5)),
            },
        );
        assert!(wrong_stop.state.browser_scope().is_none());
        assert_eq!(wrong_stop.root_state(), Some(RootState::WaitingEvidence));
        assert_eq!(
            wrong_stop.device.expected_reply(wrong_stop_corr),
            Some(&Expect::Register)
        );

        let (mut unknown_resume, root) = browser_root(BrowserPageProfile::FixtureBackgroundOption);
        pause_browser_root(&mut unknown_resume, &root, 4);
        assert!(unknown_resume.state.browser_scope().is_some());
        unknown_resume.handle(
            10,
            Input::Device {
                corr: u64::MAX,
                reply: DeviceReply::Resumed(ResumeAck {
                    resumed: true,
                    reason: None,
                }),
            },
        );
        assert!(unknown_resume.state.browser_scope().is_none());
        assert_eq!(unknown_resume.root_state(), Some(RootState::Suspended));
        assert!(!unknown_resume.run.as_ref().unwrap().resume_authorized);

        let (mut wrong_resume, root) = browser_root(BrowserPageProfile::FixtureBackgroundOption);
        pause_browser_root(&mut wrong_resume, &root, 4);
        let wrong_resume_corr = wrong_resume.device.send(10, Expect::Register);
        wrong_resume.handle(
            11,
            Input::Device {
                corr: wrong_resume_corr,
                reply: DeviceReply::Resumed(ResumeAck {
                    resumed: true,
                    reason: None,
                }),
            },
        );
        assert!(wrong_resume.state.browser_scope().is_none());
        assert_eq!(wrong_resume.root_state(), Some(RootState::Suspended));
        assert!(!wrong_resume.run.as_ref().unwrap().resume_authorized);
        assert_eq!(
            wrong_resume.device.expected_reply(wrong_resume_corr),
            Some(&Expect::Register)
        );
    }

    #[test]
    fn recovered_browser_root_cannot_resume_on_a_newly_installed_scope() {
        let profile = BrowserPageProfile::FixtureBackgroundOption;
        let (mut engine, root) = browser_root(profile);
        let original_context = engine.state.browser_scope().unwrap().context.clone();
        engine.recover(10);
        assert_eq!(engine.root_state(), Some(RootState::NeedsRevalidation));
        assert!(
            engine
                .run
                .as_ref()
                .unwrap()
                .original_browser_scope
                .is_none()
        );

        // Even a matching-looking fresh fixture context cannot be asserted as
        // the original Root context after the in-memory provenance was lost.
        let replacement = browser_scope(2, 11);
        assert_eq!(replacement.context, original_context);
        engine
            .control_browser_source(
                11,
                BrowserSourceControl::Install {
                    scope: Box::new(replacement.clone()),
                },
            )
            .unwrap();
        engine
            .admit_browser_page(
                13,
                browser_snapshot(
                    profile,
                    1,
                    "replacement-browser-snapshot",
                    12,
                    13,
                    replacement.context,
                ),
            )
            .unwrap();
        let outputs = engine.handle(
            14,
            Input::operator(OperatorCommand::ResumeTask { root_task_id: root }),
        );
        assert!(outputs.iter().all(|output| !matches!(
            output,
            Output::Device { command, .. } if matches!(command.as_ref(), DeviceCommand::Resume(_))
        )));
        assert_eq!(engine.root_state(), Some(RootState::NeedsRevalidation));
        assert!(!engine.run.as_ref().unwrap().resume_authorized);
    }

    #[test]
    fn explicitly_cancelled_browser_root_is_terminal_and_cannot_resume() {
        let (mut engine, root) = browser_root(BrowserPageProfile::FixtureBackgroundOption);
        pause_browser_root(&mut engine, &root, 4);
        let outputs = engine.handle(
            6,
            Input::operator(OperatorCommand::StopTask {
                root_task_id: Some(root.clone()),
            }),
        );
        let corr = output_corr_for(
            &outputs,
            |command| matches!(command, DeviceCommand::Stop(stop) if stop.disposition == StopDisposition::Cancel),
        );
        engine.handle(
            7,
            Input::Device {
                corr,
                reply: DeviceReply::Stopped(StopAck {
                    stop_seq: 2,
                    stop_floor: 1,
                    scope: StopScope::Root {
                        root_id: root.as_str().into(),
                    },
                    disposition: StopDisposition::Cancel,
                    source: StopSource::Host,
                    revoked_permits: 0,
                    cleanup: ReleaseStatus::Released,
                    at_ms: 7,
                }),
            },
        );
        assert_eq!(
            TaskStore::load_root(engine.storage().read(), root.as_str())
                .unwrap()
                .unwrap()
                .state,
            RootState::Cancelled,
        );
        let outputs = engine.handle(
            8,
            Input::operator(OperatorCommand::ResumeTask {
                root_task_id: root.clone(),
            }),
        );
        assert!(outputs.iter().all(|output| !matches!(
            output,
            Output::Device { command, .. } if matches!(command.as_ref(), DeviceCommand::Resume(_))
        )));
        assert_eq!(
            TaskStore::load_root(engine.storage().read(), root.as_str())
                .unwrap()
                .unwrap()
                .state,
            RootState::Cancelled,
        );
    }
}
