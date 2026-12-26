//! A revisit is two inputs in one attempt, joined by the actual away receipt.
//! Reading an Away radio value alone never authorizes the return input.

use super::*;
use interaction_contracts::desktop::binding::DeviceContextWitness;
use interaction_contracts::desktop::row_revisit::RowRevisitTransition;

impl<B: InputBackend> ExecutionCore<B> {
    pub(super) fn check_row_revisit_intent(
        &self,
        intent: &ActionIntent,
        issue: &Observation,
        current: &Observation,
    ) -> Result<(), String> {
        let claim = intent.binding_proof.as_ref().is_some_and(|proof| {
            matches!(
                proof.continuity.scope,
                BindingProofScope::RowRevisitNavigationV1 { .. }
            ) || matches!(
                proof.device_context,
                DeviceContextWitness::RowRevisitNavigationV1 { .. }
            )
        });
        if claim != (issue.purpose == ObservationPurpose::RowRevisitNavigation) {
            return Err("row navigation proof is restricted to its dedicated purpose".into());
        }
        if !claim {
            return Ok(());
        }
        let proof = intent
            .binding_proof
            .as_ref()
            .ok_or("row navigation proof missing")?;
        if issue != current
            || intent.evidence_id != issue.observation_id
            || issue.binding_proof.as_ref() != Some(proof)
            || intent.attempt_id.as_deref().is_none_or(|id| id.is_empty())
            || !proof.supports_row_revisit_navigation()
            || proof.row_revisit_navigation_target_semantic() != Some(intent.target_ref.as_str())
            || intent.steps.len() != 1
            || intent.steps[0].offset_ms != 0
            || !matches!(
                intent.steps[0].primitive,
                Primitive::AxAction {
                    action: interaction_contracts::desktop::primitive::AxActionKind::Press
                }
            )
        {
            return Err("row navigation needs one exact same-read single-press attempt".into());
        }
        let BindingProofScope::RowRevisitNavigationV1 { scope } = &proof.continuity.scope else {
            return Err("row navigation binding scope missing".into());
        };
        let DeviceContextWitness::RowRevisitNavigationV1 {
            source,
            app,
            window,
            ..
        } = &proof.device_context
        else {
            return Err("row navigation current window witness missing".into());
        };
        let attempt =
            row_popup_edit_attempt_key(intent).ok_or("row navigation attempt key missing")?;
        let mut away = None;
        for record in self.records.values() {
            let Some(previous) = record.intent.native() else {
                continue;
            };
            if (previous.intent_id == intent.intent_id
                && previous.session_epoch == intent.session_epoch)
                || row_popup_edit_attempt_key(previous).as_ref() != Some(&attempt)
            {
                continue;
            }
            let old = self
                .observations
                .get(&previous.evidence_id)
                .and_then(ExecutionObservation::native)
                .ok_or("row navigation prior attempt evidence unavailable")?;
            let old_proof = old
                .binding_proof
                .as_ref()
                .ok_or("row navigation prior proof missing")?;
            let BindingProofScope::RowRevisitNavigationV1 { scope: old_scope } =
                &old_proof.continuity.scope
            else {
                return Err("row navigation attempt already admitted a different input".into());
            };
            let DeviceContextWitness::RowRevisitNavigationV1 {
                source: old_source,
                app: old_app,
                window: old_window,
                ..
            } = &old_proof.device_context
            else {
                return Err("row navigation prior window witness missing".into());
            };
            if scope.transition != RowRevisitTransition::AwayToHome
                || old_scope.transition != RowRevisitTransition::HomeToAway
                || away.is_some()
                || scope.profile_id != old_scope.profile_id
                || scope.target != old_scope.target
                || issue.session_epoch != old.session_epoch
                || issue.surface != old.surface
                || app != old_app
                || window != old_window
                || source.process != old_source.process
                || source.source_session_id != old_source.source_session_id
                || source.session_epoch != old_source.session_epoch
                || issue.source_sequence <= old.source_sequence
                || record.receipt.status != ReceiptStatus::Completed
                || record.receipt.submitted.is_empty()
                || !matches!(
                    record.receipt.release_status,
                    ReleaseStatus::NotNeeded | ReleaseStatus::Released
                )
                || record
                    .receipt
                    .input_end_ms
                    .is_none_or(|end| issue.observed_ms <= end)
            {
                return Err("row return needs its one known completed same-attempt away input and a newer read".into());
            }
            away = Some(previous.intent_id.as_str());
        }
        if scope.transition == RowRevisitTransition::AwayToHome && away.is_none() {
            return Err("row return has no known completed away input".into());
        }
        Ok(())
    }
}
