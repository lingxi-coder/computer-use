//! Registered, budgeted startup navigation to the fixed authorized window.
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use super::{Engine, Step};
use crate::{
    execution::{DeviceCommand, DispatchPlan, Expect, Stage},
    infrastructure::storage::StoreError,
    reaction::{candidates::scoped_radio_choice_values, skills::Skill, store::ReactionStore},
};
use interaction_contracts::desktop::{
    binding::{BindingProofScope, DeviceContextWitness, instance_fingerprint},
    decision::{Candidate, DecisionSource, Precondition},
    effect::EffectClass,
    ids::{CandidateId, DecisionId},
    task::RowTableScope,
};

const MAX_ROW_EVIDENCE_DIAGNOSTICS: usize = 16;
static ROW_EVIDENCE_DIAGNOSTIC_COUNT: AtomicUsize = AtomicUsize::new(0);
static ROW_EVIDENCE_GATE_DIAGNOSTIC_LOGGED: AtomicBool = AtomicBool::new(false);

impl Engine {
    pub(super) fn take_row_evidence_diagnostic_slot(&self) -> bool {
        if !row_evidence_diagnostics_enabled() {
            return false;
        }
        ROW_EVIDENCE_DIAGNOSTIC_COUNT
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                (count < MAX_ROW_EVIDENCE_DIAGNOSTICS).then_some(count + 1)
            })
            .is_ok()
    }

    fn take_first_row_evidence_gate_diagnostic_slot(&self) -> bool {
        row_evidence_diagnostics_enabled()
            && ROW_EVIDENCE_GATE_DIAGNOSTIC_LOGGED
                .compare_exchange(false, true, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
            && self.take_row_evidence_diagnostic_slot()
    }

    fn log_row_evidence_gate(&self, attempt_id: &str) {
        let Some(run) = self.run.as_ref() else {
            return;
        };
        let Some(row) = run.goal.target.row.as_ref() else {
            return;
        };
        let root_id = run.goal.root_task_id.as_str();
        let root_revision = run.goal.task_revision;
        let root_epoch = run.grant.root_epoch;
        let root_deadline = run.goal.budget.deadline_ms;
        let attempt_deadline = run.attempt.as_ref().map(|attempt| attempt.deadline_ms);
        let row_scope_usable = self.state.row_scope_usable(
            &row.table_scope,
            self.now_ms,
            self.cfg.evidence_max_age_ms,
        );
        let post_frame_wait = self.state.row_scope_waits_for_post_frame_structure(
            &row.table_scope,
            self.now_ms,
            self.cfg.evidence_max_age_ms,
        );
        let startup_wait = self.cfg.native_window_scope.as_ref().is_some_and(|scope| {
            self.state.row_scope_waits_for_startup_window_context(
                &row.table_scope,
                &scope.app,
                scope.pid,
                &scope.window,
                self.now_ms,
                self.cfg.evidence_max_age_ms.min(2_000),
            )
        });
        let latest = self.state.latest().map(|env| &env.snapshot);
        let (
            latest_sequence,
            latest_observed_ms,
            latest_complete,
            window_context,
            observer_state,
            table_search_state,
            table_candidates,
        ) = latest.map_or((None, None, None, None, None, None, None), |snapshot| {
            let search = snapshot.table_scope_search.as_ref();
            (
                Some(snapshot.source_sequence),
                Some(snapshot.observed_ms),
                Some(snapshot.complete),
                Some(snapshot.window_context.is_some()),
                Some(snapshot.observer_coverage.state),
                search.map(|search| format!("{:?}", search.state)),
                search.map(|search| search.candidates.len()),
            )
        });
        let view = self.state.observation_view(self.now_ms);
        let source_state = |kind| {
            view.as_ref()
                .and_then(|view| view.sources.iter().find(|health| health.source == kind))
                .map(|health| {
                    (
                        health.state,
                        health
                            .provenance
                            .as_ref()
                            .map(|stamp| stamp.source_sequence),
                    )
                })
        };
        let frame = view.as_ref().and_then(|view| view.frame.as_ref());
        let frame_status = frame.map(|frame| frame.status);
        let frame_stream = frame.map(|frame| frame.stream_id.as_str());
        let frame_id = frame.and_then(|frame| frame.frame_id.as_deref());
        let frame_healthy = frame.map(|frame| frame.healthy);
        let frame_pixel_age_ms = frame.and_then(|frame| frame.pixel_age_ms);
        let frame_confirmation_age_ms = frame.and_then(|frame| frame.confirmation_age_ms);
        let state_gates = self.state.row_scope_gate_diagnostics(
            &row.table_scope,
            self.now_ms,
            self.cfg.evidence_max_age_ms,
        );

        eprintln!(
            "[row-evidence] attempt={attempt_id} root={root_id} revision={root_revision} epoch={root_epoch} now={} root_deadline={root_deadline} attempt_deadline={attempt_deadline:?} row_root_usable={} row_scope_usable={row_scope_usable} same_watch_wait={} startup_wait={startup_wait} post_frame_wait={post_frame_wait} latest_seq={latest_sequence:?} latest_observed_ms={latest_observed_ms:?} complete={latest_complete:?} window_context={window_context:?} observer={observer_state:?} table_search={table_search_state:?} table_candidates={table_candidates:?} ax={:?} screenshot={:?} frame_status={frame_status:?} frame_healthy={frame_healthy:?} frame_stream={frame_stream:?} frame_id={frame_id:?} pixel_age_ms={frame_pixel_age_ms:?} confirmation_age_ms={frame_confirmation_age_ms:?} state_gates={state_gates:?}",
            self.now_ms,
            self.row_root_evidence_usable(),
            self.row_selection_same_watch_required(),
            source_state(interaction_contracts::desktop::source::SourceKind::Ax),
            source_state(interaction_contracts::desktop::source::SourceKind::Screenshot),
        );
    }

    pub(super) fn activation_pending(&self) -> bool {
        self.cfg.native_window_scope.is_some()
            && self.run.as_ref().is_some_and(|r| {
                r.goal.execution_domain
                    != interaction_contracts::desktop::domain::ExecutionDomain::BackgroundAx
                    && !r.window_activated
                    && !r.effect_verification_only
            })
    }
    pub(super) fn window_attempt(&self) -> bool {
        self.run
            .as_ref()
            .and_then(|r| r.attempt.as_ref())
            .is_some_and(|a| a.skill.skill() == Skill::ActivateWindow)
    }
    /// A completed, known scoped WindowActivation is still waiting for its
    /// independent Source witness. Replacing the Native watch would discard
    /// the exact Source session that authorized the input.
    pub(super) fn window_same_watch_required(&self) -> bool {
        let Some(run) = self.run.as_ref() else {
            return false;
        };
        if !self.activation_pending() {
            return false;
        }
        let Some(attempt) = run.attempt.as_ref() else {
            return false;
        };
        if attempt.skill.skill() != Skill::ActivateWindow
            || !attempt.input_reached
            || attempt.mechanical_unknown
            || attempt.dispatch.is_some()
        {
            return false;
        }
        let Some(binding) = attempt.last_input_binding.as_ref() else {
            return false;
        };
        if binding.rule != "window_activation" {
            return false;
        }
        match (&binding.continuity.scope, &binding.device_context) {
            (
                BindingProofScope::ModalParentActivationV1 {
                    allowed_scope,
                    parent_window_id,
                },
                DeviceContextWitness::ModalParentActivationV1 { context },
            ) => {
                let Some(env) = self.state.latest() else {
                    return false;
                };
                let Some(root) = super::modal::parent_activation_root_for_goal(
                    &run.goal,
                    &env.snapshot,
                    self.cfg.native_window_scope.as_ref(),
                    env.snapshot.observed_ms.saturating_add(1),
                    self.cfg.evidence_max_age_ms.min(2_000),
                ) else {
                    return false;
                };
                let Some(current) = env.snapshot.modal_parent_activation_context.as_ref() else {
                    return false;
                };
                let Ok(current_evidence) =
                    interaction_contracts::desktop::modal_activation_binding::derive_modal_parent_activation_binding_evidence(
                        &env.snapshot,
                        allowed_scope,
                        parent_window_id,
                        self.now_ms,
                        self.cfg.evidence_max_age_ms.min(2_000),
                    )
                else {
                    return false;
                };
                current.allowed_scope == *allowed_scope
                    && current.parent.window_id == *parent_window_id
                    && root.window_id == *parent_window_id
                    && env.snapshot.snapshot_id == binding.snapshot_id
                    && env.snapshot.source_sequence == binding.continuity.source_sequence
                    && env.snapshot.observed_ms == binding.observed_ms
                    && context.verified_source_sequence == binding.continuity.source_sequence
                    && context.verified_observed_ms == binding.observed_ms
                    && context.source_session_id == current.source_session_id
                    && context.session_epoch == current.session_epoch
                    && context.process == current.process
                    && context.as_ref() == &current_evidence.device_context
                    && binding.continuity.context_digest == current_evidence.context_digest
            }
            (
                BindingProofScope::WindowRoot { table_scope },
                DeviceContextWitness::WindowRootV1 { source, .. },
            ) => self.frozen_window_row_scope().is_some_and(|row_scope| {
                table_scope == &row_scope
                    && binding.continuity.source_sequence == source.verified_source_sequence
            }),
            _ => false,
        }
    }

    /// Before a row's one selection input, preserve the healthy original
    /// Native watch only when the exact frozen row census is waiting for the
    /// post-frame AX read. A stale or missing frame, a changed fixed window,
    /// faulted Source, Stop, or any submitted/unknown row attempt cannot use
    /// this wait path.
    pub(super) fn row_selection_preinput_deadline(&self) -> Option<u64> {
        let run = self.run.as_ref()?;
        let active = self.tasks.active()?;
        if self.cfg.native_window_scope.is_none()
            || run.goal.execution_domain
                != interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
            || run.goal.target.row.is_none()
            || !run.window_activated
            || run.stop_wait_since.is_some()
            || self.stop_status != interaction_contracts::desktop::operator::StopStatus::NotStopped
            || active.row.root_id != run.goal.root_task_id
            || active.row.task_revision != run.goal.task_revision
            || active.row.root_epoch != run.grant.root_epoch
            || active.row.cancel_requested
        {
            return None;
        }
        let root_deadline = active
            .row
            .deadline_ms
            .unwrap_or(run.grant.deadline_ms)
            .min(run.grant.deadline_ms);
        let Some(attempt) = run.attempt.as_ref() else {
            return (!run.effect_verification_only
                && self
                    .next_subgoal()
                    .is_some_and(|subgoal| subgoal.skill == Skill::SelectRow.name()))
            .then_some(root_deadline);
        };
        if attempt.skill.skill() != Skill::SelectRow
            || attempt.input_reached
            || attempt.mechanical_unknown
            || attempt.last_input_intent_id.is_some()
            || attempt.dispatch.as_ref().is_some_and(|dispatch| {
                dispatch.attempt != attempt.id
                    || dispatch.intent_id.is_some()
                    || !matches!(&dispatch.plan, DispatchPlan::RowSelection(_))
                    || !matches!(dispatch.stage, Stage::Observing | Stage::Granting)
            })
        {
            return None;
        }
        Some(attempt.deadline_ms.min(root_deadline))
    }

    pub(super) fn row_selection_same_watch_required(&self) -> bool {
        let Some(deadline_ms) = self.row_selection_preinput_deadline() else {
            return false;
        };
        if self.now_ms >= deadline_ms {
            return false;
        }
        let Some(row) = self
            .run
            .as_ref()
            .and_then(|run| run.goal.target.row.as_ref())
        else {
            return false;
        };
        let Some(scope) = self.cfg.native_window_scope.as_ref() else {
            return false;
        };
        let Some(_root) = self.state.row_window_root_for_same_watch_wait(
            &row.table_scope,
            &scope.app,
            scope.pid,
            &scope.window,
            self.now_ms,
            self.cfg.evidence_max_age_ms.min(2_000),
        ) else {
            return self.row_selection_startup_same_watch_required(
                &row.table_scope,
                &scope.app,
                scope.pid,
                &scope.window,
            );
        };
        self.state.row_scope_waits_for_post_frame_structure(
            &row.table_scope,
            self.now_ms,
            self.cfg.evidence_max_age_ms,
        )
    }

    fn row_selection_startup_same_watch_required(
        &self,
        table_scope: &interaction_contracts::desktop::task::RowTableScope,
        app: &str,
        pid: u32,
        window: &str,
    ) -> bool {
        let Some(deadline_ms) = self.row_selection_preinput_deadline() else {
            return false;
        };
        if self.now_ms >= deadline_ms {
            return false;
        }
        let Some(attempt) = self.run.as_ref().and_then(|run| run.attempt.as_ref()) else {
            return false;
        };
        if attempt.skill.skill() != Skill::SelectRow
            || attempt.input_reached
            || attempt.mechanical_unknown
            || attempt.last_input_intent_id.is_some()
        {
            return false;
        }
        self.state.row_scope_waits_for_startup_window_context(
            table_scope,
            app,
            pid,
            window,
            self.now_ms,
            self.cfg.evidence_max_age_ms.min(2_000),
        )
    }

    pub(super) fn window_evidence_usable(&self) -> bool {
        self.window_activation_root().is_some()
    }
    fn modal_parent_activation_post_input_evidence_available(&self) -> bool {
        let Some(attempt) = self.run.as_ref().and_then(|run| run.attempt.as_ref()) else {
            return false;
        };
        if attempt.skill.skill() != Skill::ActivateWindow
            || !attempt.input_reached
            || attempt.mechanical_unknown
            || attempt.dispatch.is_some()
        {
            return false;
        }
        let Some(input_end_ms) = attempt.skill.input_floor() else {
            return false;
        };
        let Some(binding) = attempt.last_input_binding.as_ref() else {
            return false;
        };
        let (
            BindingProofScope::ModalParentActivationV1 { .. },
            DeviceContextWitness::ModalParentActivationV1 { context },
        ) = (&binding.continuity.scope, &binding.device_context)
        else {
            return false;
        };
        let Some(snapshot) = self.state.latest().map(|env| &env.snapshot) else {
            return false;
        };
        snapshot.observer_coverage.state
            != interaction_contracts::desktop::source::SourceState::Unavailable
            && snapshot.source_sequence > context.verified_source_sequence
            && snapshot.observed_ms > input_end_ms
            && snapshot.observed_ms <= self.now_ms
            && self.now_ms.saturating_sub(snapshot.observed_ms)
                < self.cfg.evidence_max_age_ms.min(2_000)
    }
    fn frozen_window_row_scope(&self) -> Option<RowTableScope> {
        self.run
            .as_ref()?
            .goal
            .target
            .row
            .as_ref()
            .map(|row| row.table_scope.clone())
    }
    fn partial_row_window_activation_scope(&self) -> Option<RowTableScope> {
        let scope = self.frozen_window_row_scope()?;
        let snapshot = &self.state.latest()?.snapshot;
        (!snapshot.complete).then_some(scope)
    }
    fn modal_parent_activation_active_source_root<'a>(
        &self,
        run: &super::RootRun,
        env: &'a crate::environment::state_core::EnvSnapshot,
    ) -> Option<&'a interaction_contracts::desktop::source::UiObject> {
        let allowed_scope = run.goal.allowed_modal_scope.as_ref()?;
        let trusted_window = self.cfg.native_window_scope.as_ref()?;
        let attempt = run.attempt.as_ref()?;
        if run.goal.validate().is_err()
            || run.goal.execution_domain
                != interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
            || !attempt.input_reached
            || attempt.mechanical_unknown
            || attempt.dispatch.is_some()
            || attempt.skill.skill() != Skill::ActivateWindow
            || trusted_window.app != interaction_contracts::desktop::modal::MODAL_FIXTURE_BUNDLE_ID
        {
            return None;
        }
        let input_end_ms = attempt.skill.input_floor()?;
        let binding = attempt.last_input_binding.as_ref()?;
        let (
            interaction_contracts::desktop::binding::BindingProofScope::ModalParentActivationV1 {
                allowed_scope: proof_scope,
                parent_window_id,
            },
            interaction_contracts::desktop::binding::DeviceContextWitness::ModalParentActivationV1 {
                context,
            },
        ) = (&binding.continuity.scope, &binding.device_context)
        else {
            return None;
        };
        let snapshot = &env.snapshot;
        let source = snapshot.modal_context.as_ref()?;
        if binding.rule != "window_activation"
            || binding.identity_boundary != snapshot.identity_boundary
            || proof_scope != allowed_scope
            || parent_window_id != &trusted_window.window
            || trusted_window.pid != snapshot.app.pid
            || trusted_window.app != snapshot.app.bundle_id
            || context.app.bundle_id != snapshot.app.bundle_id
            || context.app.pid != snapshot.app.pid
            || context.parent.window_id != trusted_window.window
            || snapshot.session_epoch != context.session_epoch
            || snapshot.observer_coverage.state
                == interaction_contracts::desktop::source::SourceState::Unavailable
            || snapshot.observed_ms > self.now_ms
            || self.now_ms.saturating_sub(snapshot.observed_ms)
                >= self.cfg.evidence_max_age_ms.min(2_000)
            || snapshot.source_sequence <= context.verified_source_sequence
            || snapshot.observed_ms <= input_end_ms
            || source.allowed_scope != *allowed_scope
            || source.source_session_id != context.source_session_id
            || source.session_epoch != context.session_epoch
            || source.process != context.process
            || source.parent.window_id != context.parent.window_id
            || source.parent.frame != context.parent.frame
            || source.sheet.window_id != context.sheet.window_id
            || source.sheet.parent_window_id != context.sheet.parent_window_id
            || source.sheet.frame != context.sheet.frame
            || source.verified_source_sequence != snapshot.source_sequence
            || source.verified_observed_ms != snapshot.observed_ms
            || source.verified_source_sequence <= context.verified_source_sequence
            || source.verified_observed_ms <= input_end_ms
            || source.validate_against_snapshot(snapshot).is_err()
        {
            return None;
        }
        snapshot.objects.iter().find(|object| {
            object.instance_ref == source.parent.instance_ref
                && object.parent.is_none()
                && object.window_id == trusted_window.window
                && object.role == "AXWindow"
                && object.subrole.as_deref() == Some("AXStandardWindow")
                && object.in_view
                && !object.secure
        })
    }
    /// Resolve only the root registered for this run. A frozen row goal may
    /// use its exact local census as metadata for WindowActivation; the generic
    /// input path still requires the globally complete window root.
    fn window_activation_root(&self) -> Option<&interaction_contracts::desktop::source::UiObject> {
        let scope = self.cfg.native_window_scope.as_ref()?;
        let max_age_ms = self.cfg.evidence_max_age_ms.min(2000);
        if let Some(run) = self
            .run
            .as_ref()
            .filter(|run| run.goal.allowed_modal_scope.is_some())
        {
            let env = self.state.latest()?;
            if let Some(root) = self.modal_parent_activation_active_source_root(run, env) {
                return Some(root);
            }
            let known_modal_activation_input = run.attempt.as_ref().is_some_and(|attempt| {
                attempt.skill.skill() == Skill::ActivateWindow
                    && attempt.input_reached
                    && !attempt.mechanical_unknown
                    && attempt.dispatch.is_none()
                    && attempt.last_input_binding.as_ref().is_some_and(|binding| {
                        matches!(
                            &binding.continuity.scope,
                            BindingProofScope::ModalParentActivationV1 { .. }
                        )
                    })
            });
            let evidence_now_ms = if known_modal_activation_input {
                env.snapshot.observed_ms.saturating_add(1)
            } else {
                self.now_ms
            };
            return super::modal::parent_activation_root_for_goal(
                &run.goal,
                &env.snapshot,
                Some(scope),
                evidence_now_ms,
                max_age_ms,
            );
        }
        match self.partial_row_window_activation_scope() {
            Some(row_scope) => self.state.row_window_root(
                &row_scope,
                &scope.app,
                scope.pid,
                &scope.window,
                self.now_ms,
                max_age_ms,
            ),
            None => self.state.window_root(
                &scope.app,
                scope.pid,
                &scope.window,
                self.now_ms,
                max_age_ms,
            ),
        }
    }
    pub(super) fn attempt_evidence_usable(&self) -> bool {
        if let Some(dispatch) = self
            .run
            .as_ref()
            .and_then(|run| run.attempt.as_ref())
            .and_then(|attempt| attempt.dispatch.as_ref())
            && let Some(observation) = dispatch.observation.native()
        {
            match observation.purpose {
                interaction_contracts::desktop::device::ObservationPurpose::RowRevisitNavigation => {
                    return self.row_revisit_navigation_dispatch_matches_current(dispatch);
                }
                interaction_contracts::desktop::device::ObservationPurpose::ModalButton
                | interaction_contracts::desktop::device::ObservationPurpose::ModalCategoryOpen
                | interaction_contracts::desktop::device::ObservationPurpose::ModalCategoryChoice => {
                    return self.modal_dispatch_matches_current(dispatch);
                }
                interaction_contracts::desktop::device::ObservationPurpose::RowPopupEditOpen
                | interaction_contracts::desktop::device::ObservationPurpose::RowPopupEditChoice => {
                    return self.row_popup_edit_dispatch_matches_current(dispatch);
                }
                interaction_contracts::desktop::device::ObservationPurpose::RowViewportScroll
                | interaction_contracts::desktop::device::ObservationPurpose::RowViewportScrollPrepare => {
                    return self.row_viewport_scroll_dispatch_matches_current(dispatch);
                }
                _ => {}
            }
        }
        if let Some((scope, finished, has_dispatch)) = self
            .run
            .as_ref()
            .and_then(|run| run.attempt.as_ref())
            .filter(|attempt| attempt.skill.skill() == Skill::Revisit)
            .and_then(|attempt| {
                Some((
                    attempt.skill.row_revisit_scope()?.clone(),
                    attempt.skill.is_finished(),
                    attempt.dispatch.is_some(),
                ))
            })
        {
            if finished {
                // A rejected or unknown result is terminal for this one-shot
                // navigation skill and must be reported without replay.
                return true;
            }
            if has_dispatch {
                // The typed dispatch path above must have matched its exact
                // same-read proof and current Device observation.
                return false;
            }
            let frozen_scope = self.tasks.active().and_then(|active| {
                self.run.as_ref().and_then(|run| {
                    super::row_revisit::frozen_list01_row_revisit_scope(
                        active, &run.goal, &run.pack,
                    )
                })
            });
            return frozen_scope.as_ref() == Some(&scope)
                && self.state.row_revisit_usable(
                    &scope,
                    self.now_ms,
                    self.cfg.evidence_max_age_ms,
                );
        }
        if self.modal_parent_activation_post_input_evidence_available() {
            // Only the dedicated ActivateWindow skill can consume this
            // read-only post-input evidence; its verifier compares the fresh
            // active sheet with the original inactive parent certificate.
            return true;
        }
        if self.run.as_ref().is_some_and(|run| {
            run.goal.execution_domain
                == interaction_contracts::desktop::domain::ExecutionDomain::BackgroundAx
        }) {
            let expected_hash = self
                .run
                .as_ref()
                .and_then(|run| run.attempt.as_ref())
                .and_then(|attempt| attempt.dispatch.as_ref())
                .and_then(|dispatch| dispatch.observation.native())
                .and_then(|observation| observation.binding_proof.as_ref())
                .and_then(|proof| match &proof.continuity.scope {
                    interaction_contracts::desktop::binding::BindingProofScope::BackgroundAx {
                        target_context_hash,
                    } => Some(target_context_hash.as_str()),
                    _ => None,
                });
            return self.goal_evidence_usable()
                && self.background_ax_evidence_usable(expected_hash);
        }
        if self.run.as_ref().is_some_and(|run| {
            run.goal.execution_domain
                == interaction_contracts::desktop::domain::ExecutionDomain::HeadlessBrowser
        }) {
            return self.browser_goal_evidence_usable() && self.browser_dispatch_matches_current();
        }
        if self
            .run
            .as_ref()
            .is_some_and(|run| run.goal.allowed_modal_scope.is_some())
            && !self.window_attempt()
        {
            return self.modal_source_evidence_usable();
        }
        if self.owned_document_attempt_active() {
            return self.owned_document_attempt_evidence_usable();
        }
        if self
            .run
            .as_ref()
            .and_then(|run| run.attempt.as_ref())
            .is_some_and(|attempt| attempt.skill.row_popup_edit_choice_pending())
        {
            return self.row_popup_edit_choice_source_usable();
        }
        if self
            .run
            .as_ref()
            .and_then(|run| run.attempt.as_ref())
            .and_then(|attempt| attempt.dispatch.as_ref())
            .is_some_and(|dispatch| {
                dispatch.observation.native().is_some_and(|observation| {
                    observation.purpose
                        == interaction_contracts::desktop::device::ObservationPurpose::FocusedControl
                })
            })
        {
            return self.evidence_usable() && self.keyboard_dispatch_matches_current();
        }
        // A rejected pre-input row dispatch can retire its Attempt before the
        // recovery observation arrives. Resume that pending row step through
        // its scoped census; requiring a globally complete tree here would
        // leave a valid partial-table observation waiting forever.
        if self.run.as_ref().is_some_and(|run| {
            run.attempt.is_none()
                && run.wait.is_some()
                && run.stop_wait_since.is_none()
                && !run.effect_verification_only
                && run.goal.execution_domain
                    == interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
                && run.goal.target.row.is_some()
        }) && self.tasks.active_state()
            == Some(interaction_contracts::desktop::task::RootState::WaitingEvidence)
            && self.row_root_evidence_usable()
        {
            return true;
        }
        if self.tasks.active_state()
            == Some(interaction_contracts::desktop::task::RootState::WaitingEvidence)
            && self.run.as_ref().is_some_and(|run| {
                run.attempt.is_none() && run.wait.is_some() && run.stop_wait_since.is_none()
            })
            && self.row_revisit_root_source_usable()
        {
            return true;
        }
        if let Some(attempt) = self
            .run
            .as_ref()
            .filter(|run| {
                run.goal.execution_domain
                    == interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
            })
            .and_then(|run| run.attempt.as_ref())
            .filter(|attempt| attempt.skill.skill() == Skill::SelectRow)
        {
            // Scoped row evidence may advance only the frozen SelectRow path.
            // Device dispatch and permit handling still revalidate the exact
            // NativeRowSelection binding before they can grant or submit input.
            let mechanical_unknown = attempt.mechanical_unknown;
            let input_reached = attempt.input_reached;
            let attempt_id = attempt.id.to_string();
            let usable = !mechanical_unknown && self.row_root_evidence_usable();
            if !usable
                && !input_reached
                && !mechanical_unknown
                && self.take_first_row_evidence_gate_diagnostic_slot()
            {
                self.log_row_evidence_gate(&attempt_id);
            }
            return usable;
        }
        let radio_choice_attempt = self.run.as_ref().is_some_and(|run| {
            run.attempt.as_ref().is_some_and(|attempt| {
                attempt.skill.skill() == Skill::SelectByLabel
                    && scoped_radio_choice_values(&run.goal, &run.pack).is_some()
            })
        });
        if radio_choice_attempt {
            let Some(dispatch) = self
                .run
                .as_ref()
                .and_then(|run| run.attempt.as_ref())
                .and_then(|attempt| attempt.dispatch.as_ref())
            else {
                return self.evidence_usable();
            };
            let Some(observation) = dispatch.observation.native() else {
                return false;
            };
            return observation.purpose
                == interaction_contracts::desktop::device::ObservationPurpose::TargetInput
                && self.evidence_usable()
                && self.scoped_revisit_dispatch_matches_current(dispatch);
        }
        if self.menu_attempt() {
            let purpose = self
                .run
                .as_ref()
                .and_then(|run| run.attempt.as_ref())
                .and_then(|attempt| attempt.dispatch.as_ref())
                .filter(|dispatch| {
                    matches!(
                        dispatch.stage,
                        crate::execution::Stage::Observing | crate::execution::Stage::Granting
                    )
                })
                .and_then(|dispatch| dispatch.observation.native())
                .map(|observation| observation.purpose);
            let usable = match purpose {
                Some(interaction_contracts::desktop::device::ObservationPurpose::MenuSelection) => {
                    self.state
                        .menu_usable(self.now_ms, self.cfg.evidence_max_age_ms)
                }
                Some(
                    interaction_contracts::desktop::device::ObservationPurpose::ModalButton
                    | interaction_contracts::desktop::device::ObservationPurpose::ModalCategoryOpen
                    | interaction_contracts::desktop::device::ObservationPurpose::ModalCategoryChoice,
                ) => false,
                Some(interaction_contracts::desktop::device::ObservationPurpose::TargetInput) => {
                    self.evidence_usable()
                }
                Some(
                    interaction_contracts::desktop::device::ObservationPurpose::WindowActivation,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::FocusedControl,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::OwnedDocumentValueSetter,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::OwnedDocumentSave,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::RowSelection,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::RowViewportScroll,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::RowViewportScrollPrepare,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::RowPopupEditOpen,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::RowPopupEditChoice,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::RowRevisitNavigation,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::OwnedFirstSave,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::OwnedDocumentOverwrite,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::BackgroundAxAction,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::HeadlessBrowserAction,
                )
                | Some(
                    interaction_contracts::desktop::device::ObservationPurpose::AppIntegrationAction,
                ) => false,
                None => self.current_execution_evidence(),
            };
            usable && (purpose.is_none() || self.menu_dispatch_matches_current())
        } else if self.window_attempt()
            || (self.activation_pending() && self.run.as_ref().is_some_and(|r| r.attempt.is_none()))
        {
            self.window_evidence_usable()
        } else {
            self.evidence_usable()
        }
    }

    fn browser_dispatch_matches_current(&self) -> bool {
        let Some(dispatch) = self
            .run
            .as_ref()
            .and_then(|run| run.attempt.as_ref())
            .and_then(|attempt| attempt.dispatch.as_ref())
        else {
            return true;
        };
        let crate::execution::DispatchPlan::Browser(plan) = &dispatch.plan else {
            return false;
        };
        let Some(observation) = dispatch.observation.browser() else {
            return false;
        };
        let Some(scope) = self.state.browser_scope() else {
            return false;
        };
        let Some(latest) = self.state.browser_latest() else {
            return false;
        };
        let Some(reference) = self.browser_read_binding_ref.as_ref() else {
            return false;
        };
        self.state
            .current_browser_binding(reference)
            .is_some_and(|current| {
                latest.scope_id == scope.scope_id
                    && latest.generation == scope.generation
                    && observation.scope.as_ref() == scope
                    && observation.environment_revision == latest.revision
                    && observation.observation_id == latest.snapshot.snapshot_id
                    && observation.binding_ref == current.binding_ref
                    && observation.binding.as_ref() == &current.proof
                    && plan.binding == current.proof
            })
    }

    pub(super) fn sync_window_evidence(&mut self) -> Result<(), super::EngineError> {
        if self.cfg.native_window_scope.is_none()
            || self.run.as_ref().is_some_and(|run| {
                run.goal.execution_domain
                    == interaction_contracts::desktop::domain::ExecutionDomain::BackgroundAx
            })
        {
            return Ok(());
        }
        let signature = self.window_activation_root().and_then(|root| {
            self.state
                .latest()
                .map(|e| instance_fingerprint(&e.snapshot, root).digest())
        });
        if signature != self.window_context {
            let valid = signature.is_some();
            self.window_context = signature;
            self.send(
                Expect::Dependency,
                DeviceCommand::UpdateDependency(
                    interaction_contracts::desktop::device::DependencyUpdate {
                        name: "window".into(),
                        valid: Some(valid),
                    },
                ),
            );
            if self.window_attempt() {
                let unresolved = self
                    .run
                    .as_ref()
                    .and_then(|r| r.attempt.as_ref())
                    .is_some_and(|a| {
                        a.dispatch.as_ref().is_some_and(|d| {
                            matches!(
                                d.stage,
                                crate::execution::Stage::Submitting
                                    | crate::execution::Stage::Running
                            )
                        })
                    });
                if unresolved {
                    self.pause_root("window metadata changed during an unresolved activation")?;
                } else if self
                    .run
                    .as_ref()
                    .and_then(|r| r.attempt.as_ref())
                    .is_some_and(|a| !a.input_reached)
                {
                    self.end_attempt_cancelled()?;
                }
            }
        }
        Ok(())
    }
    pub(super) fn start_window_attempt(&mut self) -> Step {
        if !self.window_evidence_usable() || self.native_context_settling() {
            return Ok(false);
        }
        if self.device.is_waiting(|e| matches!(e, Expect::Dependency)) {
            return Ok(false);
        }
        let env = self.state.latest().cloned().unwrap();
        let Some(instance) = self
            .window_activation_root()
            .map(|root| root.instance_ref.clone())
        else {
            return Ok(false);
        };
        let modal_goal = self
            .run
            .as_ref()
            .map(|run| run.goal.clone())
            .expect("window activation requires an active goal");
        let trusted_window = self.cfg.native_window_scope.clone();
        let binding = if modal_goal.allowed_modal_scope.is_some() {
            match super::modal::bind_parent_activation_for_goal(
                &modal_goal,
                &env,
                &mut self.bindings,
                trusted_window.as_ref(),
                self.now_ms,
                self.cfg.evidence_max_age_ms,
            ) {
                Ok(Some(binding)) => Some(binding),
                Ok(None) => return Ok(false),
                Err(reason) => {
                    self.note(format!(
                        "MODAL parent activation was not admitted: {reason}"
                    ));
                    return Ok(false);
                }
            }
        } else {
            match self.partial_row_window_activation_scope() {
                Some(row_scope) => self.bindings.bind_window_root(&env, &instance, &row_scope),
                None => self.bindings.bind_window(&env, &instance),
            }
        };
        let Some(binding) = binding else {
            return Ok(false);
        };
        let root = self.run.as_ref().unwrap().goal.root_task_id.clone();
        let decision = DecisionId::new(format!(
            "window-decision-{}",
            ReactionStore::next_seq(self.storage.read())?
        ))
        .unwrap();
        self.storage.transaction::<_, StoreError>(|tx| {
            ReactionStore::open_decision(tx, &decision, &root, 1, self.now_ms)
        })?;
        self.admit_candidate(
            decision,
            1,
            Candidate {
                candidate_id: CandidateId::new("activate-authorized-window").unwrap(),
                skill: Skill::ActivateWindow.name().into(),
                semantic_target: Some(binding.semantic_target.clone()),
                binding: Some(binding.binding_ref),
                parameters: Default::default(),
                effect_class: EffectClass::Navigation,
                precondition: Precondition::Executable,
                description: "activate the authorized task window".into(),
            },
            DecisionSource::Plan,
            false,
        )
    }
}

fn row_evidence_diagnostics_enabled() -> bool {
    matches!(std::env::var("CU_ROW_EVIDENCE_DIAGNOSTICS"), Ok(value) if value == "1")
}
