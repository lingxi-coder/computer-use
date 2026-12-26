//! Engine-side authority for the fixed LIST-01 away/home row revisit.
//!
//! The Source projection proves one exact page pair, and the row table is
//! available only on Home. This module keeps the admitted Goal/Profile check
//! and the completed Away receipt that gates the only permitted return.

use interaction_contracts::desktop::ids::AttemptId;
use interaction_contracts::desktop::row_revisit::{
    RowRevisitNavigationProof, RowRevisitPage, RowRevisitReadIdentity, RowRevisitScope,
    RowRevisitTransition,
};
use interaction_contracts::desktop::source::SourceWindowContext;
use interaction_contracts::desktop::task::{
    AllowedRowScope, ConfirmationScope, FrozenTaskProfile, GoalSpec,
};
use interaction_contracts::desktop::verification::TimeSpan;

use super::Engine;
use crate::environment::pack::AppPack;
use crate::tasks::runtime::ActiveRoot;
use crate::tasks::store::RootRow;

const MVP_FIXTURE_BUNDLE: &str = "com.lingxi.computer-user.mvp-fixture";
const LIST01_ROW_SEMANTIC: &str = "saved-view-row";

pub(crate) fn row_revisit_page_label(scope: &RowRevisitScope, page: RowRevisitPage) -> &str {
    match page {
        RowRevisitPage::Home => &scope.revisit.home.label,
        RowRevisitPage::Away => &scope.revisit.away.label,
    }
}

fn same_source_window_identity(left: &SourceWindowContext, right: &SourceWindowContext) -> bool {
    left.source_session_id == right.source_session_id
        && left.session_epoch == right.session_epoch
        && left.process == right.process
        && left.origin_window_id == right.origin_window_id
        && left.origin_window_frame == right.origin_window_frame
}

/// Receipt facts retained only inside the active revisit attempt. Without this
/// exact known completion, Engine cannot build Away→Home authority.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RowRevisitAwayCompletion {
    pub attempt_id: AttemptId,
    pub intent_id: String,
    pub session_epoch: u64,
    pub source_snapshot_id: String,
    pub source_sequence: u64,
    pub source_read: RowRevisitReadIdentity,
    pub input_span: TimeSpan,
}

/// Per-attempt continuation authority. It deliberately is not restored from a
/// goal, binding cache, page label, or Source observation after a restart.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct RowRevisitAttemptAuthority {
    pub scope: RowRevisitScope,
    pub away_completion: Option<RowRevisitAwayCompletion>,
}

impl RowRevisitAttemptAuthority {
    pub fn new(scope: RowRevisitScope) -> Self {
        Self {
            scope,
            away_completion: None,
        }
    }

    pub fn record_away_completion(
        &mut self,
        attempt_id: &AttemptId,
        intent_id: &str,
        session_epoch: u64,
        proof: &RowRevisitNavigationProof,
        input_span: TimeSpan,
    ) -> bool {
        if self.away_completion.is_some()
            || proof.profile_id != self.scope.profile_id
            || proof.target != self.scope.target
            || proof.transition != RowRevisitTransition::HomeToAway
            || proof.read.session_epoch != session_epoch
            || proof.read.source_sequence == 0
            || proof.read.snapshot_id.as_str().is_empty()
            || proof.read.window.verified_source_sequence != proof.read.source_sequence
            || proof.read.window.verified_observed_ms != proof.read.observed_ms
            || intent_id.trim().is_empty()
            || input_span.from_ms > input_span.to_ms
        {
            return false;
        }
        self.away_completion = Some(RowRevisitAwayCompletion {
            attempt_id: attempt_id.clone(),
            intent_id: intent_id.to_owned(),
            session_epoch,
            source_snapshot_id: proof.read.snapshot_id.to_string(),
            source_sequence: proof.read.source_sequence,
            source_read: proof.read.clone(),
            input_span,
        });
        true
    }

    pub fn permits_return(
        &self,
        attempt_id: &AttemptId,
        session_epoch: u64,
        proof: &RowRevisitNavigationProof,
    ) -> bool {
        let Some(away) = self.away_completion.as_ref() else {
            return false;
        };
        away.attempt_id == *attempt_id
            && away.session_epoch == session_epoch
            && proof.read.session_epoch == session_epoch
            && proof.profile_id == self.scope.profile_id
            && proof.target == self.scope.target
            && proof.transition == RowRevisitTransition::AwayToHome
            && proof.read.surface == away.source_read.surface
            && proof.read.clock_domain == away.source_read.clock_domain
            && proof.read.identity_boundary == away.source_read.identity_boundary
            && same_source_window_identity(&proof.read.window, &away.source_read.window)
            && proof.read.window.verified_source_sequence == proof.read.source_sequence
            && proof.read.window.verified_observed_ms == proof.read.observed_ms
            && proof.read.source_sequence > away.source_sequence
            && proof.read.observed_ms > away.input_span.to_ms
    }
}

/// Derive the LIST-01 contract only from the immutable admitted Root row and
/// current frozen Goal. The task id, public row scope, exact plan, and
/// registered pack all have to agree.
pub(crate) fn frozen_list01_row_revisit_scope(
    active: &ActiveRoot,
    goal: &GoalSpec,
    pack: &AppPack,
) -> Option<RowRevisitScope> {
    let row = &active.row;
    let allowed = row.allowed_row_scope.as_ref()?;
    let profile = row.frozen_profile.as_ref()?;
    list01_scope_from_frozen_row(row, allowed, profile, goal, pack)
}

fn list01_scope_from_frozen_row(
    row: &RootRow,
    allowed: &AllowedRowScope,
    profile: &FrozenTaskProfile,
    goal: &GoalSpec,
    pack: &AppPack,
) -> Option<RowRevisitScope> {
    if profile.validate().is_err()
        || profile.task_id != "LIST-01"
        || goal.validate().is_err()
        || row.goal.as_ref() != Some(goal)
        || goal.execution_domain
            != interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
        || goal.confirmation_scope != ConfirmationScope::UiRevisit
        || goal.max_effect_class != interaction_contracts::desktop::effect::EffectClass::Navigation
        || goal.scope.app != MVP_FIXTURE_BUNDLE
        || allowed.target != goal.target.row.as_ref()?.clone()
        || !matches!(
            allowed.application.as_str(),
            "Interaction Fixture" | MVP_FIXTURE_BUNDLE
        )
        || goal.target.semantic_target.as_str() != LIST01_ROW_SEMANTIC
        || goal.target.label.trim().is_empty()
        || goal.target.group.is_some()
        || goal.target.role_hint.as_deref() != Some("AXRow")
        || goal.scoped_revisit.is_some()
        || goal.allowed_row_edit_scope.is_some()
        || goal.allowed_modal_scope.is_some()
        || goal.allowed_scope.is_some()
        || goal.target.row.as_ref() != Some(&allowed.target)
        || pack.bundle_id != MVP_FIXTURE_BUNDLE
        || row.plan.as_ref().is_none_or(|plan| {
            crate::tasks::goal::validate_frozen_row_plan(goal, plan, allowed).is_err()
        })
    {
        return None;
    }

    let scope = if RowRevisitScope::list01_saved_views_en(allowed.target.clone()).is_ok() {
        RowRevisitScope::list01_saved_views_en(allowed.target.clone()).ok()?
    } else {
        RowRevisitScope::list01_saved_views_zh(allowed.target.clone()).ok()?
    };
    if pack.row_selection_effect_class(
        &goal.target.semantic_target,
        &allowed.target,
        &goal.target.label,
    ) != Some(interaction_contracts::desktop::effect::EffectClass::Navigation)
    {
        return None;
    }
    Some(scope)
}

impl Engine {
    /// Let the exact frozen LIST-01 Revisit step start from its typed partial
    /// Home read. This only moves the root through its evidence wait; the
    /// Revisit skill and Device still rederive their own same-read proofs.
    pub(super) fn row_revisit_root_evidence_usable(&self) -> bool {
        !self.source_gate_closed && self.row_revisit_root_source_usable()
    }

    /// Fresh scoped evidence can reopen an evidence wait, but it does not
    /// itself reopen the Device dependencies or grant an input permit.
    pub(super) fn row_revisit_root_source_usable(&self) -> bool {
        let Some(run) = self.run.as_ref() else {
            return false;
        };
        let Some(active) = self.tasks.active() else {
            return false;
        };
        let Some(next) = self.next_subgoal() else {
            return false;
        };
        let Some(scope) = frozen_list01_row_revisit_scope(active, &run.goal, &run.pack) else {
            return false;
        };

        if run.attempt.is_some()
            || run.stop_wait_since.is_some()
            || self.stop_status != interaction_contracts::desktop::operator::StopStatus::NotStopped
            || self.faulted.is_some()
            || !matches!(
                self.tasks.active_state(),
                Some(
                    interaction_contracts::desktop::task::RootState::Ready
                        | interaction_contracts::desktop::task::RootState::Running
                        | interaction_contracts::desktop::task::RootState::WaitingEvidence
                )
            )
            || active.row.cancel_requested
            || active.row.root_id != run.goal.root_task_id
            || active.row.task_revision != run.goal.task_revision
            || active.row.root_epoch != run.grant.root_epoch
            || run.goal.scope.app != run.pack.bundle_id
            || next.id != "revisit"
            || next.skill != "ui.revisit"
            || next.target.as_ref() != Some(&run.goal.target.semantic_target)
            || next.scroll.is_some()
            || next.select.is_some()
        {
            return false;
        }

        let Some(env) = self.state.latest() else {
            return false;
        };
        let Some(projection) = env.snapshot.row_revisit.as_ref() else {
            return false;
        };
        if self
            .bindings
            .current_row(&run.goal.target.semantic_target)
            .is_some_and(|binding| {
                // A row binding is read-scoped and normally expires as soon as
                // this fresh partial read arrives. Its stable Source identity
                // can still fence a cached row from another registry/window;
                // it cannot supply the current row or navigation proof.
                binding.semantic_target != run.goal.target.semantic_target
                    || binding.table_scope != scope.target.table_scope
                    || binding.identity_boundary.as_ref()
                        != Some(&projection.read.identity_boundary)
                    || binding.source.identity_boundary != projection.read.identity_boundary
                    || binding.source.session_epoch != projection.read.session_epoch
                    || binding.source.surface != projection.read.surface
                    || binding.source.clock_domain != projection.read.clock_domain
                    || binding.source.app_bundle_id != env.snapshot.app.bundle_id
                    || binding.source.process_id != env.snapshot.app.pid
                    || binding.source.window_id != projection.read.window.origin_window_id
            })
        {
            return false;
        }
        projection.current_page == RowRevisitPage::Home
            && self
                .state
                .row_revisit_usable(&scope, self.now_ms, self.cfg.evidence_max_age_ms)
            && self.state.row_scope_usable(
                &scope.target.table_scope,
                self.now_ms,
                self.cfg.evidence_max_age_ms,
            )
            && self
                .state
                .row_revisit_frame_deadline(&scope, self.now_ms, self.cfg.evidence_max_age_ms)
                .is_some()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use interaction_contracts::desktop::device::SurfaceRef;
    use interaction_contracts::desktop::ids::AttemptId;
    use interaction_contracts::desktop::ids::{ObjectRef, RequestId};
    use interaction_contracts::desktop::row_revisit::{RowRevisitNavigationProof, RowRevisitPage};
    use interaction_contracts::desktop::source::{
        KernelProcessIdentity, Rect, SourceIdentityBoundary, SourceWindowContext,
    };
    use interaction_contracts::desktop::task::{
        ExpectedValue, RowColumnConditionSpec, RowContainerRole, RowContainerScope, RowTableScope,
        RowTargetSpec,
    };

    fn scope() -> RowRevisitScope {
        RowRevisitScope::list01_saved_views_en(RowTargetSpec {
            table_scope: RowTableScope {
                scroll_path: vec![
                    RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "Preferences content".into(),
                    },
                    RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "Saved views".into(),
                    },
                ],
                column_headers: vec!["Entry".into()],
            },
            conditions: vec![RowColumnConditionSpec {
                column_name: "Entry".into(),
                value: ExpectedValue::Text {
                    value: "Quarterly review 03".into(),
                },
            }],
        })
        .unwrap()
    }

    fn away_proof() -> RowRevisitNavigationProof {
        let row_scope = scope();
        RowRevisitNavigationProof {
            profile_id: row_scope.profile_id.clone(),
            target: row_scope.target.clone(),
            transition: RowRevisitTransition::HomeToAway,
            from_page: RowRevisitPage::Home,
            to_page: RowRevisitPage::Away,
            navigation_target: row_scope.revisit.away,
            target_instance_ref: ObjectRef::new("overview-radio").unwrap(),
            navigation_frame: Rect {
                x: 10.0,
                y: 10.0,
                width: 100.0,
                height: 30.0,
            },
            home_instance_ref: ObjectRef::new("settings-radio").unwrap(),
            away_instance_ref: ObjectRef::new("overview-radio").unwrap(),
            navigation_census:
                interaction_contracts::desktop::row_revisit::RowRevisitNavigationCensus {
                    complete: true,
                    scanned_nodes: 4,
                    matching_home: 1,
                    matching_away: 1,
                    radio_controls: 2,
                    secure_nodes: 0,
                },
            read: interaction_contracts::desktop::row_revisit::RowRevisitReadIdentity {
                snapshot_id: RequestId::new("read-1").unwrap(),
                session_epoch: 7,
                surface: SurfaceRef {
                    id: "surface-1".into(),
                    epoch: 7,
                },
                clock_domain: "macos/7/wall".into(),
                source_sequence: 10,
                observed_ms: 100,
                identity_boundary: SourceIdentityBoundary {
                    namespace: "11111111-1111-4111-8111-111111111111".into(),
                    generation: 1,
                },
                window: SourceWindowContext {
                    source_session_id: "source-watch".into(),
                    session_epoch: 7,
                    process: KernelProcessIdentity {
                        pid: 10,
                        start_seconds: 1,
                        start_micros: 0,
                    },
                    origin_window_id: "window-1".into(),
                    origin_window_frame: Rect {
                        x: 0.0,
                        y: 0.0,
                        width: 800.0,
                        height: 600.0,
                    },
                    verified_source_sequence: 10,
                    verified_observed_ms: 100,
                },
            },
        }
    }

    #[test]
    fn return_requires_same_attempt_known_completed_away_receipt_and_later_source() {
        let attempt = AttemptId::new("attempt-1").unwrap();
        let mut authority = RowRevisitAttemptAuthority::new(scope());
        let away = away_proof();
        let input_span = TimeSpan {
            from_ms: 110,
            to_ms: 120,
        };
        assert!(authority.record_away_completion(&attempt, "intent-1", 7, &away, input_span,));

        let mut home = away;
        home.transition = RowRevisitTransition::AwayToHome;
        home.from_page = RowRevisitPage::Away;
        home.to_page = RowRevisitPage::Home;
        home.navigation_target = authority.scope.revisit.home.clone();
        home.target_instance_ref = home.home_instance_ref.clone();
        home.read.snapshot_id = RequestId::new("read-2").unwrap();
        home.read.source_sequence = 11;
        home.read.observed_ms = 120;
        home.read.window.verified_source_sequence = 11;
        home.read.window.verified_observed_ms = 120;
        assert!(!authority.permits_return(&attempt, 7, &home));
        home.read.observed_ms = 122;
        home.read.window.verified_observed_ms = 122;
        assert!(authority.permits_return(&attempt, 7, &home));

        let another_attempt = AttemptId::new("attempt-2").unwrap();
        assert!(!authority.permits_return(&another_attempt, 7, &home));
        assert!(!authority.permits_return(&attempt, 8, &home));
    }

    #[test]
    fn unknown_away_receipt_is_not_representable_as_return_authority() {
        let authority = RowRevisitAttemptAuthority::new(scope());
        let mut home = away_proof();
        home.transition = RowRevisitTransition::AwayToHome;
        home.from_page = RowRevisitPage::Away;
        home.to_page = RowRevisitPage::Home;
        home.navigation_target = authority.scope.revisit.home.clone();
        home.target_instance_ref = home.home_instance_ref.clone();
        assert!(!authority.permits_return(&AttemptId::new("attempt-1").unwrap(), 7, &home,));
    }
}
