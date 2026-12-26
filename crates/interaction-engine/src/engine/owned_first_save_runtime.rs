//! Normal Root/Attempt runtime for the frozen TextEdit first-save transaction.
//!
//! The reducer owns the one-shot proof/receipt chain. This module only routes
//! its current stage through the ordinary TaskRuntime Attempt and the typed
//! Device permit path, then waits for Main promotion and a fresh read-only
//! file-backed Source proof.

use std::collections::BTreeMap;

use interaction_contracts::desktop::decision::DecisionSource;
use interaction_contracts::desktop::device::{
    ActionIntent, BackendKind, CapabilityManifest, CapabilityState, CoordinateSpace,
    ExecutionObservation, GrantOutcome, Receipt, ReceiptStatus, ScheduledPrimitive,
};
use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::effect::EffectClass;
use interaction_contracts::desktop::ids::{AttemptId, RootTaskId};
use interaction_contracts::desktop::owned_first_save::{
    OwnedFirstSaveOneShotGrant, OwnedFirstSaveScope, OwnedFirstSaveSourceEvent,
    OwnedFirstSaveSourceFact, OwnedFirstSaveSourceProof, OwnedFirstSaveStage, directory_commitment,
    requested_content_commitment, target_path_commitment, target_path_commitment_for_untitled,
};
use interaction_contracts::desktop::owned_untitled_document::OwnedUntitledDocumentRegistration;
use interaction_contracts::desktop::primitive::{AxActionKind, Primitive};
use interaction_contracts::desktop::source::{SourceIdentityBoundary, SourceWindowContext};
use interaction_contracts::desktop::task::{AttemptState, ExpectedValue};
use sha2::{Digest, Sha256};

use super::{Engine, EngineError, Output, Step};
use crate::environment::owned_first_save::{OwnedFirstSavePhase, OwnedFirstSaveState};
use crate::environment::owned_untitled_document::OwnedUntitledDocumentObservation;
use crate::execution::{DeviceCommand, Expect};
use crate::reaction::skills::{ActionOutcome, Skill};
use crate::tasks::TaskError;
use crate::tasks::budget::BudgetKind;
use crate::tasks::store::TaskStore;

const OWNED_FIRST_SAVE_DEPENDENCIES: [&str; 4] =
    ["authorization", "focus", "window", "owned_scope"];
const OWNED_FIRST_SAVE_GRANT_TTL_MS: u64 = 1_000;
const OWNED_FIRST_SAVE_SOURCE_TTL_MS: u64 = 5_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingSourceRead {
    Stage(OwnedFirstSaveStage),
    SavedDocument,
}

/// Private attempt chain metadata. The retained raw objective and destination
/// live only inside `OwnedFirstSaveState` and Main bootstrap, never in a plan
/// payload or generic Binding.
pub(super) struct OwnedFirstSaveRuntime {
    pub state: OwnedFirstSaveState,
    pub root_task_id: RootTaskId,
    pub attempt_id: AttemptId,
    pub(super) awaiting_handoff: bool,
    pub(super) terminal: bool,
    source_session_id: String,
    source_identity_boundary: SourceIdentityBoundary,
    initial_source_sequence: u64,
    initial_source_observed_ms: u64,
    pending_source: Option<PendingSourceRead>,
    source_generation: Option<u64>,
    source_requested_ms: Option<u64>,
    source_acknowledged: bool,
    pending_observation: Option<ExecutionObservation>,
    observe_corr: Option<u64>,
    grant_corr: Option<u64>,
    submit_corr: Option<u64>,
    pending_grant: Option<Box<OwnedFirstSaveOneShotGrant>>,
    pending_intent: Option<Box<ActionIntent>>,
    pub(super) handoff_ready: bool,
    handoff_floor_ms: Option<u64>,
    handoff_session_epoch: Option<u64>,
}

impl std::fmt::Debug for OwnedFirstSaveRuntime {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("OwnedFirstSaveRuntime")
            .field("root_task_id", &self.root_task_id)
            .field("attempt_id", &self.attempt_id)
            .field("phase", &self.state.phase())
            .field("source_generation", &self.source_generation)
            .field("observe_corr", &self.observe_corr)
            .field("grant_corr", &self.grant_corr)
            .field("submit_corr", &self.submit_corr)
            .field("awaiting_handoff", &self.awaiting_handoff)
            .field("handoff_ready", &self.handoff_ready)
            .field("terminal", &self.terminal)
            .finish_non_exhaustive()
    }
}

impl OwnedFirstSaveRuntime {
    pub(super) fn from_current_receiver(
        engine: &Engine,
        attempt_id: AttemptId,
        receiver: &OwnedUntitledDocumentObservation,
    ) -> Result<Self, String> {
        let active = engine
            .tasks
            .active()
            .ok_or_else(|| "first-save requires an admitted active Root".to_owned())?;
        let scope = active
            .row
            .allowed_owned_document_scope
            .as_ref()
            .ok_or_else(|| "active Root has no frozen first-save scope".to_owned())?;
        let profile = active
            .row
            .frozen_profile
            .as_ref()
            .ok_or_else(|| "active first-save Root lost its frozen profile".to_owned())?;
        let bootstrap = engine
            .cfg
            .owned_first_save_bootstrap
            .as_deref()
            .ok_or_else(|| "private Main first-save bootstrap is unavailable".to_owned())?;
        bootstrap.validate()?;
        let registration = engine
            .cfg
            .owned_untitled_document_registration
            .as_deref()
            .ok_or_else(|| "private untitled registration is unavailable".to_owned())?;
        if bootstrap.registration.as_ref() != registration
            || scope.task_id != profile.task_id
            || scope.task_id != registration.task_id
            || active.row.goal.as_ref().is_none_or(|goal| {
                goal.allowed_owned_document_scope.as_ref() != Some(scope)
                    || goal.execution_domain != ExecutionDomain::ForegroundNative
                    || !matches!(
                        &goal.desired,
                        ExpectedValue::Text { value } if value == &bootstrap.requested_contents
                    )
            })
        {
            return Err("active Root differs from Main's frozen first-save pin".into());
        }
        scope.validate_for_profile(profile, &registration.output_directory)?;
        let evidence = receiver.evidence();
        evidence.validate_at(engine.now_ms)?;
        if evidence.validate_registration(registration).is_err()
            || receiver.session_epoch() != engine.device.session_epoch().unwrap_or(0)
            || engine
                .device
                .identity()
                .is_none_or(|identity| identity.surface != *receiver.surface())
        {
            return Err("current typed untitled receiver differs from the admitted Device".into());
        }
        let snapshot = engine
            .state
            .latest()
            .map(|env| &env.snapshot)
            .ok_or_else(|| "first-save receiver has no admitted Source snapshot".to_owned())?;
        let source_window = snapshot
            .window_context
            .as_ref()
            .ok_or_else(|| "first-save receiver has no typed Source window identity".to_owned())?;
        validate_starting_source_window(
            source_window,
            receiver,
            registration,
            snapshot.identity_boundary.as_ref(),
        )?;

        let (requested_content_sha256, requested_content_byte_count) =
            requested_content_commitment(&bootstrap.requested_contents)?;
        let owner_process = registration.process_identity();
        let target_path_sha256 = target_path_commitment_for_untitled(registration)?;
        let target_directory_sha256 = directory_commitment(&registration.output_directory)?;
        let frozen_scope = OwnedFirstSaveScope {
            root_task_id: active.row.root_id.clone(),
            task_revision: active.row.task_revision,
            root_epoch: active.row.root_epoch,
            attempt_id: attempt_id.clone(),
            session_epoch: receiver.session_epoch(),
            task_id: registration.task_id.clone(),
            untitled_registration_id: registration.registration_id.clone(),
            owner_process,
            owner_window_id: receiver.window_id().to_owned(),
            target_path_sha256,
            target_directory_sha256,
            requested_content_sha256,
            requested_content_byte_count,
        };
        frozen_scope.validate_for_untitled_registration(registration)?;
        let target_path = format!(
            "{}/{}",
            registration.output_directory, registration.document_name
        );
        let state = OwnedFirstSaveState::new(
            frozen_scope,
            registration.clone(),
            target_path,
            bootstrap.requested_contents.clone(),
        )?;
        Ok(Self {
            state,
            root_task_id: active.row.root_id.clone(),
            attempt_id,
            source_session_id: source_window.source_session_id.clone(),
            source_identity_boundary: receiver.evidence().provenance.identity_boundary.clone(),
            initial_source_sequence: snapshot.source_sequence,
            initial_source_observed_ms: snapshot.observed_ms,
            pending_source: None,
            source_generation: None,
            source_requested_ms: None,
            source_acknowledged: false,
            pending_observation: None,
            observe_corr: None,
            grant_corr: None,
            submit_corr: None,
            pending_grant: None,
            pending_intent: None,
            awaiting_handoff: false,
            handoff_ready: false,
            handoff_floor_ms: None,
            handoff_session_epoch: None,
            terminal: false,
        })
    }

    pub(super) fn owns_attempt(&self, root: &RootTaskId, attempt: &AttemptId) -> bool {
        self.root_task_id == *root && self.attempt_id == *attempt && !self.terminal
    }

    fn pending_source(&self, generation: u64) -> bool {
        self.source_generation == Some(generation) && self.pending_source.is_some()
    }

    fn source_identity_matches(
        &self,
        session: &str,
        epoch: u64,
        boundary: &SourceIdentityBoundary,
    ) -> bool {
        session == self.source_session_id
            && epoch == self.state.scope().session_epoch
            && boundary == &self.source_identity_boundary
    }
}

fn validate_starting_source_window(
    source: &SourceWindowContext,
    receiver: &OwnedUntitledDocumentObservation,
    registration: &OwnedUntitledDocumentRegistration,
    snapshot_boundary: Option<&SourceIdentityBoundary>,
) -> Result<(), String> {
    source.validate()?;
    if source.session_epoch != receiver.session_epoch()
        || source.process != registration.process_identity()
        || source.origin_window_id != receiver.window_id()
        || source.verified_source_sequence > receiver.source_sequence()
        || source.verified_observed_ms > receiver.snapshot_observed_ms()
        || snapshot_boundary != Some(&receiver.evidence().provenance.identity_boundary)
    {
        return Err(
            "initial first-save Source window differs from its typed receiver proof".into(),
        );
    }
    Ok(())
}

fn latest_stage_observation_ms(proof: &OwnedFirstSaveSourceProof) -> u64 {
    match &proof.fact {
        OwnedFirstSaveSourceFact::UntitledReceiver { receiver, .. } => proof
            .read
            .observed_ms
            .max(receiver.marked_range_after.observed_ms)
            .max(receiver.ax_document.after.observed_ms),
        OwnedFirstSaveSourceFact::EditedReceiver {
            receiver,
            value_readback,
            ..
        } => proof
            .read
            .observed_ms
            .max(receiver.marked_range_after.observed_ms)
            .max(receiver.ax_document.after.observed_ms)
            .max(value_readback.observed_ms),
        OwnedFirstSaveSourceFact::SavePanel { .. }
        | OwnedFirstSaveSourceFact::DirectorySelected { .. }
        | OwnedFirstSaveSourceFact::TargetSelected { .. } => proof.read.observed_ms,
    }
}

impl Engine {
    pub(super) fn owned_first_save_root_evidence_usable(&self) -> bool {
        let Some(active) = self.tasks.active() else {
            return false;
        };
        let Some(scope) = active.row.allowed_owned_document_scope.as_ref() else {
            return false;
        };
        let Some(profile) = active.row.frozen_profile.as_ref() else {
            return false;
        };
        let Some(bootstrap) = self.cfg.owned_first_save_bootstrap.as_deref() else {
            return false;
        };
        let Some(registration) = self.cfg.owned_untitled_document_registration.as_deref() else {
            return false;
        };
        if bootstrap.validate().is_err()
            || bootstrap.registration.as_ref() != registration
            || scope.task_id != registration.task_id
            || scope
                .validate_for_profile(profile, &registration.output_directory)
                .is_err()
            || active.row.goal.as_ref().is_none_or(|goal| {
                goal.allowed_owned_document_scope.as_ref() != Some(scope)
                    || goal.execution_domain
                        != interaction_contracts::desktop::domain::ExecutionDomain::ForegroundNative
                    || !matches!(
                        &goal.desired,
                        interaction_contracts::desktop::task::ExpectedValue::Text { value }
                            if value == &bootstrap.requested_contents
                    )
            })
        {
            return false;
        }
        let Some(receiver) = self
            .state
            .owned_untitled_document_binding(self.now_ms, self.cfg.evidence_max_age_ms)
        else {
            return false;
        };
        receiver.evidence().validate_at(self.now_ms).is_ok()
            && receiver
                .evidence()
                .validate_registration(registration)
                .is_ok()
            && self.device.session_epoch() == Some(receiver.session_epoch())
            && self
                .device
                .identity()
                .is_some_and(|identity| identity.surface == *receiver.surface())
    }

    pub(super) fn step_owned_first_save_root(&mut self) -> Step {
        if self
            .owned_first_save
            .as_ref()
            .is_some_and(|runtime| runtime.terminal)
        {
            self.fail_root("the private first-save flow was consumed or invalidated; create a new Main registration")?;
            return Ok(true);
        }
        if self
            .run
            .as_ref()
            .is_some_and(|run| run.done.contains("first-save"))
        {
            return Ok(false);
        }
        if self.run.as_ref().is_some_and(|run| run.attempt.is_some()) {
            if self
                .owned_first_save
                .as_ref()
                .is_some_and(|runtime| runtime.handoff_ready)
            {
                return self.finish_owned_first_save_after_handoff();
            }
            if self.mode != interaction_contracts::desktop::operator::RunMode::Execute {
                return Ok(false);
            }
            return self.drive_owned_first_save_attempt();
        }
        if self.mode != interaction_contracts::desktop::operator::RunMode::Execute {
            return Ok(false);
        }
        if self.owned_first_save.is_some() {
            self.fail_root("first-save lost its active Attempt before promotion finished")?;
            return Ok(true);
        }
        if !self.execution_profile_matches_goal() || !self.device.lease_established() {
            return Ok(false);
        }
        if !self.owned_first_save_root_evidence_usable() {
            if self.run.as_ref().is_some_and(|run| run.wait.is_some()) {
                return Ok(false);
            }
            return self.request_refresh(
                self.now_ms,
                "first-save needs a fresh typed untitled receiver read",
            );
        }
        let Some(subgoal) = self.next_subgoal() else {
            self.fail_root("the frozen first-save plan has no remaining transaction step")?;
            return Ok(true);
        };
        let Some(run) = self.run.as_ref() else {
            return Ok(false);
        };
        if subgoal.id != "first-save"
            || subgoal.skill != Skill::OwnedFirstSave.name()
            || subgoal.target.as_ref() != Some(&run.goal.target.semantic_target)
            || subgoal.scroll.is_some()
            || subgoal.select.is_some()
            || !subgoal.expects.is_empty() && subgoal.expects != ["owned_first_save"]
        {
            self.fail_root("the installed plan differs from the fixed first-save transaction")?;
            return Ok(true);
        }
        let candidate = interaction_contracts::desktop::decision::Candidate {
            candidate_id: interaction_contracts::desktop::ids::CandidateId::new("owned-first-save")
                .expect("fixed first-save candidate id"),
            skill: Skill::OwnedFirstSave.name().into(),
            semantic_target: Some(run.goal.target.semantic_target.clone()),
            binding: None,
            parameters: BTreeMap::new(),
            effect_class: EffectClass::ReversibleEdit,
            precondition: interaction_contracts::desktop::decision::Precondition::Executable,
            description: "Save the frozen TextEdit document through its private first-save flow"
                .into(),
        };
        self.run_direct(candidate)
    }

    pub(super) fn first_save_ack_matches(&self, generation: u64) -> bool {
        self.owned_first_save
            .as_ref()
            .is_some_and(|runtime| runtime.pending_source(generation))
    }

    pub(super) fn first_save_source_ack(
        &mut self,
        generation: u64,
        accepted: bool,
    ) -> Result<bool, EngineError> {
        if !self.first_save_ack_matches(generation) {
            return Ok(false);
        }
        if !accepted {
            self.fail_owned_first_save("Source rejected the typed first-save observation command")?;
            return Ok(true);
        }
        if let Some(runtime) = self.owned_first_save.as_mut() {
            runtime.source_acknowledged = true;
        }
        self.note("the typed first-save Source observation was acknowledged");
        Ok(true)
    }

    pub(super) fn on_owned_first_save_source_event(
        &mut self,
        event: OwnedFirstSaveSourceEvent,
    ) -> Result<(), EngineError> {
        let Some(runtime) = self.owned_first_save.as_ref() else {
            self.note("an unsolicited first-save Source event was ignored");
            return Ok(());
        };
        if runtime.terminal || runtime.pending_source.is_none() || !runtime.source_acknowledged {
            self.fail_owned_first_save(
                "first-save Source evidence arrived without its one-shot read command",
            )?;
            return Ok(());
        }
        if let Err(error) = event.validate_at(self.now_ms) {
            self.fail_owned_first_save(&format!("invalid first-save Source proof: {error}"))?;
            return Ok(());
        }
        match event {
            OwnedFirstSaveSourceEvent::Stage(proof) => {
                let Some(runtime) = self.owned_first_save.as_ref() else {
                    return Ok(());
                };
                let expected_stage = match runtime.pending_source {
                    Some(PendingSourceRead::Stage(stage)) => stage,
                    _ => {
                        self.fail_owned_first_save("stage proof answered a saved-document read")?;
                        return Ok(());
                    }
                };
                if proof.stage != expected_stage
                    || proof.scope != *runtime.state.scope()
                    || !runtime.source_identity_matches(
                        &proof.read.source_session_id,
                        proof.read.session_epoch,
                        &proof.read.identity_boundary,
                    )
                    || proof.read.source_sequence <= runtime.initial_source_sequence
                    || proof.read.observed_ms <= runtime.initial_source_observed_ms
                {
                    self.fail_owned_first_save(
                        "first-save stage proof changed its frozen Source identity or stage",
                    )?;
                    return Ok(());
                }
                let attempt_id = runtime.attempt_id.clone();
                let grant_id = format!("first-save-grant-{attempt_id}-{expected_stage:?}");
                let intent_id = format!("first-save-intent-{attempt_id}-{expected_stage:?}");
                let issued_ms = self.now_ms.max(latest_stage_observation_ms(&proof));
                let authorization = {
                    let runtime = self.owned_first_save.as_mut().expect("checked above");
                    runtime.state.accept_source_proof(
                        *proof,
                        grant_id,
                        intent_id,
                        issued_ms,
                        OWNED_FIRST_SAVE_GRANT_TTL_MS,
                    )
                };
                let authorization = match authorization {
                    Ok(authorization) => authorization,
                    Err(error) => {
                        self.fail_owned_first_save(&format!(
                            "first-save stage admission failed: {error}"
                        ))?;
                        return Ok(());
                    }
                };
                let grant = authorization.grant.clone();
                let observation = match self.owned_first_save_observation(&grant) {
                    Ok(observation) => observation,
                    Err(error) => {
                        self.fail_owned_first_save(&error)?;
                        return Ok(());
                    }
                };
                let observation_id = observation.observation_id().to_owned();
                let attempt_id = grant.scope.attempt_id.clone();
                let corr = self.send(
                    Expect::Observe {
                        attempt: attempt_id,
                        observation_id,
                    },
                    DeviceCommand::Observe(observation.clone()),
                );
                if let Some(runtime) = self.owned_first_save.as_mut() {
                    runtime.pending_source = None;
                    runtime.source_generation = None;
                    runtime.source_requested_ms = None;
                    runtime.source_acknowledged = false;
                    runtime.pending_observation = Some(observation);
                    runtime.observe_corr = Some(corr);
                    runtime.pending_grant = Some(grant);
                }
                self.note(format!(
                    "fresh typed Source evidence admitted for first-save stage {expected_stage:?}"
                ));
            }
            OwnedFirstSaveSourceEvent::SavedDocument(proof) => {
                let Some(runtime) = self.owned_first_save.as_ref() else {
                    return Ok(());
                };
                if runtime.pending_source != Some(PendingSourceRead::SavedDocument)
                    || proof.scope != *runtime.state.scope()
                    || !runtime.source_identity_matches(
                        &proof.source_session_id,
                        proof.session_epoch,
                        &proof.identity_boundary,
                    )
                    || proof.source_sequence <= runtime.initial_source_sequence
                    || proof.observed_ms <= runtime.initial_source_observed_ms
                {
                    self.fail_owned_first_save(
                        "saved-document proof changed its frozen Source identity",
                    )?;
                    return Ok(());
                }
                let challenge_id = format!("first-save-challenge-{}", runtime.attempt_id);
                let issued_ms = self.now_ms.max(proof.observed_ms);
                let expires_ms = issued_ms
                    .saturating_add(OWNED_FIRST_SAVE_SOURCE_TTL_MS)
                    .min(proof.valid_until_ms);
                let challenge = self
                    .owned_first_save
                    .as_mut()
                    .expect("checked above")
                    .state
                    .accept_saved_document_proof(
                        *proof,
                        challenge_id,
                        issued_ms,
                        expires_ms,
                        self.now_ms.max(issued_ms),
                    );
                let challenge = match challenge {
                    Ok(challenge) => challenge,
                    Err(error) => {
                        self.fail_owned_first_save(&format!(
                            "saved-document proof rejected: {error}"
                        ))?;
                        return Ok(());
                    }
                };
                if !self.record_owned_first_save_attempt_observation() {
                    self.fail_owned_first_save(
                        "the first-save Attempt observation quota is exhausted",
                    )?;
                    return Ok(());
                }
                if let Some(runtime) = self.owned_first_save.as_mut() {
                    runtime.pending_source = None;
                    runtime.source_generation = None;
                    runtime.source_requested_ms = None;
                    runtime.source_acknowledged = false;
                }
                self.emit(Output::OwnedFirstSavePromotionChallenge(Box::new(
                    challenge,
                )));
                self.note("the five-stage first-save chain is ready for Main filesystem promotion");
            }
        }
        Ok(())
    }

    fn owned_first_save_observation(
        &self,
        grant: &OwnedFirstSaveOneShotGrant,
    ) -> Result<ExecutionObservation, String> {
        grant.validate_at(self.now_ms.max(grant.issued_ms))?;
        let identity = self
            .device
            .identity()
            .ok_or_else(|| "first-save Device identity is unavailable".to_owned())?;
        if identity.session_epoch != grant.scope.session_epoch {
            return Err("first-save Source and Device sessions differ".into());
        }
        let dependencies = OWNED_FIRST_SAVE_DEPENDENCIES
            .iter()
            .map(|name| {
                self.device
                    .dependencies()
                    .get(*name)
                    .copied()
                    .filter(|revision| *revision > 0)
                    .map(|revision| ((*name).to_owned(), revision))
                    .ok_or_else(|| format!("first-save Device dependency {name} is unavailable"))
            })
            .collect::<Result<BTreeMap<_, _>, _>>()?;
        let observation = ExecutionObservation::OwnedFirstSave {
            grant: Box::new(grant.clone()),
            surface: identity.surface.clone(),
            dependencies,
        };
        observation.validate()?;
        Ok(observation)
    }

    pub(super) fn first_save_pending_observe(&self, corr: u64) -> bool {
        self.owned_first_save
            .as_ref()
            .is_some_and(|runtime| runtime.observe_corr == Some(corr))
    }

    pub(super) fn first_save_pending_grant(&self, corr: u64) -> bool {
        self.owned_first_save
            .as_ref()
            .is_some_and(|runtime| runtime.grant_corr == Some(corr))
    }

    pub(super) fn first_save_pending_submit(&self, intent_id: &str) -> bool {
        self.owned_first_save.as_ref().is_some_and(|runtime| {
            runtime.submit_corr.is_some()
                && runtime
                    .pending_intent
                    .as_ref()
                    .is_some_and(|intent| intent.intent_id == intent_id)
        })
    }

    pub(super) fn first_save_pending_corr(&self, corr: u64) -> bool {
        self.owned_first_save.as_ref().is_some_and(|runtime| {
            runtime.observe_corr == Some(corr)
                || runtime.grant_corr == Some(corr)
                || runtime.submit_corr == Some(corr)
        })
    }

    pub(super) fn audit_owned_first_save_receipt(
        &mut self,
        root_task_id: RootTaskId,
        receipt: Receipt,
    ) -> Result<(), EngineError> {
        if matches!(
            receipt.status,
            ReceiptStatus::Accepted | ReceiptStatus::Running
        ) {
            self.note("a nonterminal first-save receipt was not audited as a final result");
            return Ok(());
        }
        let receipt_attempt = receipt.attempt_id.as_deref();
        let (active_owner, active_pending) = self
            .owned_first_save
            .as_ref()
            .map(|runtime| {
                let same_attempt = runtime.root_task_id == root_task_id
                    && receipt_attempt == Some(runtime.attempt_id.as_str());
                let current_session = receipt.session_epoch == runtime.state.scope().session_epoch;
                let pending = same_attempt
                    && !runtime.terminal
                    && runtime.submit_corr.is_some()
                    && runtime
                        .pending_intent
                        .as_deref()
                        .is_some_and(|intent| intent.intent_id == receipt.intent_id);
                (
                    same_attempt && current_session && !runtime.terminal,
                    pending,
                )
            })
            .unwrap_or((false, false));
        let submitted_bytes = serde_json::to_vec(&receipt.submitted).map_err(|error| {
            EngineError::Task(TaskError::Invalid(format!(
                "cannot summarize first-save receipt: {error}"
            )))
        })?;
        let submitted_sha256 = format!("{:x}", Sha256::digest(&submitted_bytes));
        let summary_for_digest = serde_json::json!({
            "attempt_id": receipt.attempt_id,
            "command_end_ms": receipt.command_end_ms,
            "input_end_ms": receipt.input_end_ms,
            "intent_id": receipt.intent_id,
            "reason_code": receipt.reason_code.map(|code| format!("{code:?}")),
            "receipt_at_ms": receipt.at_ms,
            "release_status": format!("{:?}", receipt.release_status),
            "session_epoch": receipt.session_epoch,
            "status": format!("{:?}", receipt.status),
            "submitted_count": receipt.submitted.len(),
            "submitted_sha256": submitted_sha256,
        });
        let summary_digest_bytes = serde_json::to_vec(&summary_for_digest).map_err(|error| {
            EngineError::Task(TaskError::Invalid(format!(
                "cannot digest first-save receipt summary: {error}"
            )))
        })?;
        let audit_sha256 = format!("{:x}", Sha256::digest(&summary_digest_bytes));
        let summary = serde_json::json!({
            "attempt_id": receipt.attempt_id,
            "audit_sha256": audit_sha256,
            "command_end_ms": receipt.command_end_ms,
            "input_end_ms": receipt.input_end_ms,
            "intent_id": receipt.intent_id,
            "reason_code": receipt.reason_code.map(|code| format!("{code:?}")),
            "receipt_at_ms": receipt.at_ms,
            "release_status": format!("{:?}", receipt.release_status),
            "session_epoch": receipt.session_epoch,
            "status": format!("{:?}", receipt.status),
            "submitted_count": receipt.submitted.len(),
            "submitted_sha256": submitted_sha256,
        })
        .to_string();
        let authorized = self
            .storage
            .transaction::<_, crate::infrastructure::storage::StoreError>(|tx| {
                let mut statement =
                    tx.prepare("SELECT detail FROM event_log WHERE root_id = ?1 AND kind = ?2")?;
                let rows = statement.query_map(
                    rusqlite::params![root_task_id.as_str(), "owned_first_save_receipt_audit"],
                    |row| row.get::<_, String>(0),
                )?;
                for row in rows {
                    let detail = row?;
                    let prior: serde_json::Value = serde_json::from_str(&detail)?;
                    if prior.get("intent_id").and_then(serde_json::Value::as_str)
                        == Some(receipt.intent_id.as_str())
                    {
                        return if prior
                            .get("audit_sha256")
                            .and_then(serde_json::Value::as_str)
                            == Some(audit_sha256.as_str())
                        {
                            Ok(Some(false))
                        } else {
                            Err(crate::infrastructure::storage::StoreError::Conflict(
                                "conflicting first-save receipt audit for one intent".into(),
                            ))
                        };
                    }
                }

                // The Host can deliver a final receipt after Stop/timeout has
                // already torn down the in-memory reducer. Authenticate that
                // audit-only message against the durable Attempt and the exact
                // typed dispatch recorded before the Engine emitted Device work.
                let Some(attempt_id) = receipt_attempt else {
                    return Ok(None);
                };
                let Some(attempt) = TaskStore::load_attempt(tx, attempt_id)? else {
                    return Ok(None);
                };
                if attempt.root_id != root_task_id
                    || attempt.skill != "ui.owned_first_save"
                    || attempt.subgoal != "first-save"
                    || attempt.effect_class != EffectClass::ReversibleEdit
                    || attempt.source != DecisionSource::Plan
                    || attempt.quota.actions != OwnedFirstSaveStage::ORDERED.len() as u32
                    || attempt.quota.observations != 7
                {
                    return Ok(None);
                }
                let mut dispatches =
                    tx.prepare("SELECT detail FROM event_log WHERE root_id = ?1 AND kind = ?2")?;
                let rows = dispatches.query_map(
                    rusqlite::params![root_task_id.as_str(), "owned_first_save_dispatch"],
                    |row| row.get::<_, String>(0),
                )?;
                let mut dispatched = false;
                for row in rows {
                    let detail = row?;
                    let dispatch: serde_json::Value = serde_json::from_str(&detail)?;
                    if dispatch
                        .get("attempt_id")
                        .and_then(serde_json::Value::as_str)
                        == Some(attempt_id)
                        && dispatch
                            .get("intent_id")
                            .and_then(serde_json::Value::as_str)
                            == Some(receipt.intent_id.as_str())
                        && dispatch
                            .get("session_epoch")
                            .and_then(serde_json::Value::as_u64)
                            == Some(receipt.session_epoch)
                        && dispatch
                            .get("root_epoch")
                            .and_then(serde_json::Value::as_u64)
                            == Some(attempt.root_epoch)
                        && dispatch
                            .get("task_revision")
                            .and_then(serde_json::Value::as_u64)
                            == Some(attempt.task_revision)
                        && dispatch
                            .get("plan_revision")
                            .and_then(serde_json::Value::as_u64)
                            == Some(attempt.plan_revision)
                        && dispatch
                            .get("stage")
                            .and_then(serde_json::Value::as_str)
                            .is_some_and(|stage| {
                                OwnedFirstSaveStage::ORDERED
                                    .iter()
                                    .any(|expected| format!("{expected:?}") == stage)
                            })
                    {
                        dispatched = true;
                        break;
                    }
                }
                if !dispatched {
                    return Ok(None);
                }
                tx.execute(
                    "INSERT INTO event_log (at_ms, root_id, kind, detail) VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params![
                        receipt.at_ms as i64,
                        root_task_id.as_str(),
                        "owned_first_save_receipt_audit",
                        summary,
                    ],
                )?;
                Ok(Some(true))
            })?;
        let Some(was_inserted) = authorized else {
            if active_pending {
                self.fail_owned_first_save(
                    "Host supplied a final receipt audit without a matching durable first-save dispatch",
                )?;
            } else {
                self.note("an uncorrelated first-save receipt audit was ignored");
            }
            return Ok(());
        };
        if !was_inserted {
            return Ok(());
        }
        if active_owner && !active_pending {
            self.fail_owned_first_save(
                "Host supplied a first-save receipt for an earlier or unexpected Device dispatch",
            )?;
        }
        Ok(())
    }

    pub(super) fn owned_first_save_observed(
        &mut self,
        corr: u64,
        ack: interaction_contracts::desktop::device::CommandAck,
    ) -> Result<(), EngineError> {
        let Some(runtime) = self.owned_first_save.as_ref() else {
            return Ok(());
        };
        if runtime.observe_corr != Some(corr) {
            return Ok(());
        }
        if runtime.terminal {
            self.fail_owned_first_save("first-save observation expired before permit request")?;
            return Ok(());
        }
        if !ack.accepted {
            self.fail_owned_first_save(
                ack.reason
                    .as_deref()
                    .unwrap_or("Device refused the first-save observation"),
            )?;
            return Ok(());
        }
        let (root, attempt_id, observation) = {
            let runtime = self.owned_first_save.as_ref().expect("checked above");
            (
                runtime.root_task_id.clone(),
                runtime.attempt_id.clone(),
                runtime.pending_observation.clone().ok_or_else(|| {
                    EngineError::Task(TaskError::Invalid(
                        "first-save observation correlation lost its proof".into(),
                    ))
                })?,
            )
        };
        if observation.valid_until_ms() <= self.now_ms
            || observation.owned_first_save_grant() != runtime.pending_grant.as_deref()
        {
            self.fail_owned_first_save(
                "first-save observation no longer matches its Device acknowledgement",
            )?;
            return Ok(());
        }
        if !self.record_owned_first_save_attempt_observation() {
            self.fail_owned_first_save("the first-save Attempt observation quota is exhausted")?;
            return Ok(());
        }
        let permit = self
            .device
            .grant_execution(&root, &observation, observation.valid_until_ms());
        let grant_corr = self.send(
            Expect::Grant {
                attempt: attempt_id,
                observation_id: observation.observation_id().to_owned(),
            },
            DeviceCommand::GrantPermit(permit),
        );
        if let Some(runtime) = self.owned_first_save.as_mut() {
            runtime.observe_corr = None;
            runtime.grant_corr = Some(grant_corr);
        }
        Ok(())
    }

    pub(super) fn owned_first_save_granted(
        &mut self,
        corr: u64,
        outcome: GrantOutcome,
    ) -> Result<(), EngineError> {
        let Some((grant_corr, terminal)) = self
            .owned_first_save
            .as_ref()
            .map(|runtime| (runtime.grant_corr, runtime.terminal))
        else {
            return Ok(());
        };
        if grant_corr != Some(corr) {
            return Ok(());
        }
        if terminal {
            if let GrantOutcome::Granted { permit } = outcome
                && let Some(identity) = self.device.identity().cloned()
            {
                self.send(
                    Expect::Revoke,
                    DeviceCommand::Revoke(
                        interaction_contracts::desktop::device::RevokeExecution {
                            session_epoch: identity.session_epoch,
                            permit,
                            reason:
                                "late first-save permit arrived after the transaction was terminal"
                                    .into(),
                        },
                    ),
                );
            }
            return Ok(());
        }
        let permit = match outcome {
            GrantOutcome::Granted { permit } => permit,
            GrantOutcome::Denied { reason, .. } => {
                self.fail_owned_first_save(&format!(
                    "Device refused the first-save permit: {reason:?}"
                ))?;
                return Ok(());
            }
        };
        let (grant, observation, root, attempt_id) = {
            let runtime = self.owned_first_save.as_ref().expect("checked above");
            (
                runtime.pending_grant.as_deref().cloned().ok_or_else(|| {
                    EngineError::Task(TaskError::Invalid(
                        "first-save grant correlation lost its proof".into(),
                    ))
                })?,
                runtime.pending_observation.clone().ok_or_else(|| {
                    EngineError::Task(TaskError::Invalid(
                        "first-save observation correlation lost its proof".into(),
                    ))
                })?,
                runtime.root_task_id.clone(),
                runtime.attempt_id.clone(),
            )
        };
        let identity = self.device.identity().cloned().ok_or_else(|| {
            EngineError::Task(TaskError::Invalid(
                "first-save Device identity disappeared".into(),
            ))
        })?;
        if self.now_ms >= grant.expires_ms
            || grant.scope.root_task_id != root
            || grant.scope.attempt_id != attempt_id
            || observation.owned_first_save_grant() != Some(&grant)
            || permit.id.is_empty()
            || permit.generation == 0
        {
            self.send(
                Expect::Revoke,
                DeviceCommand::Revoke(interaction_contracts::desktop::device::RevokeExecution {
                    session_epoch: identity.session_epoch,
                    permit: permit.clone(),
                    reason: "first-save grant no longer matches its typed evidence".into(),
                }),
            );
            self.fail_owned_first_save("first-save permit differs from its one-shot grant")?;
            return Ok(());
        }
        let bootstrap = self
            .cfg
            .owned_first_save_bootstrap
            .as_deref()
            .ok_or_else(|| {
                EngineError::Task(TaskError::Invalid(
                    "Main first-save bootstrap disappeared".into(),
                ))
            })?;
        let registration = bootstrap.registration.as_ref();
        let action_value = match grant.stage {
            OwnedFirstSaveStage::EditReceiver => Some(bootstrap.requested_contents.clone()),
            OwnedFirstSaveStage::SetDirectory => Some(registration.output_directory.clone()),
            OwnedFirstSaveStage::SetFilename => Some(registration.document_name.clone()),
            OwnedFirstSaveStage::OpenSavePanel | OwnedFirstSaveStage::CommitSave => None,
        };
        let primitive = match grant.stage {
            OwnedFirstSaveStage::EditReceiver
            | OwnedFirstSaveStage::SetDirectory
            | OwnedFirstSaveStage::SetFilename => Primitive::AxAction {
                action: AxActionKind::SetValue {
                    value: action_value.ok_or_else(|| {
                        EngineError::Task(TaskError::Invalid(
                            "first-save stage value missing".into(),
                        ))
                    })?,
                },
            },
            OwnedFirstSaveStage::OpenSavePanel | OwnedFirstSaveStage::CommitSave => {
                Primitive::AxAction {
                    action: AxActionKind::Press,
                }
            }
        };
        let action_window_end_ms = grant.expires_ms.min(grant.source_proof.read.valid_until_ms);
        let duration_ms = self
            .cfg
            .action_duration_ms
            .min(action_window_end_ms.saturating_sub(grant.issued_ms));
        let latest_start_ms = grant
            .issued_ms
            .checked_add(self.cfg.start_slack_ms)
            .ok_or_else(|| {
                EngineError::Task(TaskError::Invalid(
                    "first-save intent deadline overflow".into(),
                ))
            })?
            .min(action_window_end_ms.saturating_sub(duration_ms));
        if duration_ms == 0 || latest_start_ms < grant.issued_ms {
            self.fail_owned_first_save(
                "the configured first-save input window does not fit its proof and grant lifetime",
            )?;
            return Ok(());
        }
        let intent = ActionIntent {
            intent_id: grant.intent_id.clone(),
            attempt_id: Some(attempt_id.as_str().to_owned()),
            task_id: root.as_str().to_owned(),
            task_revision: grant.scope.task_revision,
            root_epoch: grant.scope.root_epoch,
            session_epoch: grant.scope.session_epoch,
            execution_domain: ExecutionDomain::ForegroundNative,
            permit: permit.clone(),
            surface: identity.surface.clone(),
            target_ref: grant.source_proof.target_ref.clone(),
            binding_fingerprint: None,
            binding_proof: None,
            owned_document_proof: None,
            coordinate_space: CoordinateSpace::DisplayPoints,
            dependencies: observation.dependencies().clone(),
            evidence_id: grant.source_proof.read.snapshot_id.to_string(),
            latest_start_ms,
            duration_ms,
            steps: vec![ScheduledPrimitive {
                offset_ms: 0,
                primitive,
            }],
        };
        let request =
            interaction_contracts::desktop::owned_first_save::OwnedFirstSaveExecutionRequest {
                grant: Box::new(grant.clone()),
                intent: Box::new(intent.clone()),
                acked_stop_seq: self.device.acked_stop_seq(),
            };
        if let Err(error) = request.validate() {
            self.send(
                Expect::Revoke,
                DeviceCommand::Revoke(interaction_contracts::desktop::device::RevokeExecution {
                    session_epoch: identity.session_epoch,
                    permit,
                    reason: "first-save intent failed its typed request check".into(),
                }),
            );
            self.fail_owned_first_save(&format!("first-save intent rejected locally: {error}"))?;
            return Ok(());
        }
        if let Some(run) = self.run.as_mut()
            && let Some(attempt) = run.attempt.as_mut()
        {
            if attempt.id != attempt_id || run.goal.root_task_id != root {
                self.fail_owned_first_save("first-save Attempt changed before Device submission")?;
                return Ok(());
            }
            if !run.permits.iter().any(|existing| existing.id == permit.id) {
                run.permits.push(permit.clone());
            }
        } else {
            self.fail_owned_first_save("first-save Attempt ended before Device submission")?;
            return Ok(());
        }
        let dispatch_at_ms = self.now_ms;
        let persisted_dispatch = self
            .storage
            .transaction::<_, crate::infrastructure::storage::StoreError>(|tx| {
                TaskStore::set_attempt_state(tx, attempt_id.as_str(), AttemptState::Dispatched)?;
                TaskStore::set_attempt_intent(tx, attempt_id.as_str(), &intent.intent_id)?;
                let attempt =
                    TaskStore::load_attempt(tx, attempt_id.as_str())?.ok_or_else(|| {
                        crate::infrastructure::storage::StoreError::Conflict(
                            "first-save dispatch has no durable Attempt row".into(),
                        )
                    })?;
                if attempt.root_id != root
                    || attempt.skill != Skill::OwnedFirstSave.name()
                    || attempt.subgoal != "first-save"
                    || attempt.root_epoch != grant.scope.root_epoch
                    || attempt.task_revision != grant.scope.task_revision
                    || attempt.intent_id.as_deref() != Some(intent.intent_id.as_str())
                {
                    return Err(crate::infrastructure::storage::StoreError::Conflict(
                        "first-save dispatch differs from its durable Attempt".into(),
                    ));
                }
                let detail = serde_json::json!({
                    "attempt_id": attempt_id.as_str(),
                    "intent_id": intent.intent_id.as_str(),
                    "plan_revision": attempt.plan_revision,
                    "root_epoch": grant.scope.root_epoch,
                    "session_epoch": grant.scope.session_epoch,
                    "stage": format!("{:?}", grant.stage),
                    "task_revision": grant.scope.task_revision,
                })
                .to_string();
                tx.execute(
                    "INSERT INTO event_log (at_ms, root_id, kind, detail) VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params![
                        dispatch_at_ms as i64,
                        root.as_str(),
                        "owned_first_save_dispatch",
                        detail,
                    ],
                )?;
                Ok(())
            });
        if let Err(error) = persisted_dispatch {
            self.fail_owned_first_save(&format!(
                "first-save Attempt dispatch could not be recorded: {error}"
            ))?;
            return Ok(());
        }
        let corr = self.send(
            Expect::Submit {
                intent_id: intent.intent_id.clone(),
            },
            DeviceCommand::OwnedFirstSave(Box::new(request)),
        );
        if let Some(runtime) = self.owned_first_save.as_mut() {
            runtime.grant_corr = None;
            runtime.pending_observation = None;
            runtime.pending_grant = None;
            runtime.pending_intent = Some(Box::new(intent));
            runtime.submit_corr = Some(corr);
        }
        if let Some(attempt) = self.run.as_mut().and_then(|run| run.attempt.as_mut()) {
            attempt.sequence = attempt.sequence.saturating_add(1);
        }
        self.note(format!(
            "the exact first-save stage {:?} was submitted",
            grant.stage
        ));
        Ok(())
    }

    pub(super) fn on_owned_first_save_receipt(
        &mut self,
        receipt: Receipt,
    ) -> Result<(), EngineError> {
        let Some(runtime) = self.owned_first_save.as_ref() else {
            return Ok(());
        };
        let Some(intent) = runtime.pending_intent.as_deref().cloned() else {
            return Ok(());
        };
        if receipt.intent_id != intent.intent_id || runtime.submit_corr.is_none() {
            return Ok(());
        }
        if matches!(
            receipt.status,
            ReceiptStatus::Accepted | ReceiptStatus::Running
        ) {
            return Ok(());
        }
        if receipt.status != ReceiptStatus::Completed {
            if let Some(attempt) = self.run.as_mut().and_then(|run| run.attempt.as_mut()) {
                attempt.input_reached |= receipt.submitted.iter().any(|input| !input.cleanup());
                attempt.mechanical_unknown = matches!(
                    receipt.status,
                    ReceiptStatus::Unknown | ReceiptStatus::Partial | ReceiptStatus::Cancelled
                );
            }
            self.fail_owned_first_save(&format!(
                "first-save {:?} receipt was {:?}; this stage cannot be replayed",
                self.owned_first_save
                    .as_ref()
                    .and_then(|runtime| runtime.pending_grant.as_deref())
                    .map(|grant| grant.stage),
                receipt.status,
            ))?;
            return Ok(());
        }
        let result = self
            .owned_first_save
            .as_mut()
            .expect("checked above")
            .state
            .accept_device_receipt(&intent, &receipt);
        if let Err(error) = result {
            if let Some(attempt) = self.run.as_mut().and_then(|run| run.attempt.as_mut()) {
                attempt.input_reached = true;
                attempt.mechanical_unknown = true;
            }
            self.fail_owned_first_save(&format!(
                "Completed first-save receipt did not match its exact stage: {error}"
            ))?;
            return Ok(());
        }
        let stage = self
            .owned_first_save
            .as_ref()
            .and_then(|runtime| runtime.pending_grant.as_deref())
            .map(|grant| grant.stage);
        if let Some(attempt) = self.run.as_mut().and_then(|run| run.attempt.as_mut()) {
            attempt.input_reached = true;
            attempt.mechanical_unknown = false;
            attempt.skill.acted(ActionOutcome::Completed {
                end_ms: receipt.input_end_ms.unwrap_or(receipt.at_ms),
            });
        }
        if let Some(runtime) = self.owned_first_save.as_mut() {
            runtime.pending_intent = None;
            runtime.submit_corr = None;
            runtime.pending_grant = None;
            runtime.pending_observation = None;
        }
        self.note(format!(
            "the exact first-save stage {stage:?} completed with a correlated Device receipt"
        ));
        Ok(())
    }

    pub(super) fn drive_owned_first_save_attempt(&mut self) -> Step {
        let Some(runtime) = self.owned_first_save.as_ref() else {
            self.fail_root("the first-save Attempt lost its private reducer")?;
            return Ok(true);
        };
        if runtime.terminal {
            self.fail_root("the first-save Attempt is terminal and cannot be replayed")?;
            return Ok(true);
        }
        if runtime.pending_source.is_some()
            || runtime.observe_corr.is_some()
            || runtime.grant_corr.is_some()
            || runtime.submit_corr.is_some()
        {
            if runtime.source_requested_ms.is_some_and(|started| {
                self.now_ms.saturating_sub(started) >= self.cfg.refresh_timeout_ms
            }) {
                self.fail_owned_first_save(
                    "the typed first-save Source request timed out; it will not be replayed",
                )?;
                return Ok(true);
            }
            return Ok(false);
        }
        if let Some(run) = self.run.as_ref()
            && run
                .attempt
                .as_ref()
                .is_some_and(|attempt| self.now_ms >= attempt.deadline_ms)
        {
            self.fail_owned_first_save(
                "the first-save Attempt deadline expired; the transaction will not be replayed",
            )?;
            return Ok(true);
        }
        if runtime.awaiting_handoff {
            return Ok(false);
        }
        if runtime.handoff_ready {
            return self.finish_owned_first_save_after_handoff();
        }
        let (scope, pending) = match runtime.state.phase() {
            OwnedFirstSavePhase::AwaitingSource(stage) => (
                runtime.state.scope().clone(),
                PendingSourceRead::Stage(stage),
            ),
            OwnedFirstSavePhase::AwaitingSavedDocumentProof => (
                runtime.state.scope().clone(),
                PendingSourceRead::SavedDocument,
            ),
            OwnedFirstSavePhase::AwaitingDeviceReceipt(_) => {
                self.fail_owned_first_save(
                    "first-save reducer awaits a receipt but none is pending",
                )?;
                return Ok(true);
            }
            OwnedFirstSavePhase::AwaitingPromotionCompletion | OwnedFirstSavePhase::Promoted => {
                return Ok(false);
            }
            OwnedFirstSavePhase::Terminal => {
                self.fail_owned_first_save("first-save reducer is terminal")?;
                return Ok(true);
            }
        };
        let Some(generation) = self.state.next_refresh_generation() else {
            self.fail_owned_first_save("first-save Source generation is exhausted")?;
            return Ok(true);
        };
        let command = match pending {
            PendingSourceRead::Stage(stage) => {
                interaction_contracts::desktop::source::SourceCommand::ObserveOwnedFirstSaveStage {
                    scope: Box::new(scope),
                    stage,
                }
            }
            PendingSourceRead::SavedDocument => {
                interaction_contracts::desktop::source::SourceCommand::ObserveOwnedFirstSaveSavedDocument {
                    scope: Box::new(scope),
                }
            }
        };
        if command.validate().is_err() {
            self.fail_owned_first_save(
                "Engine produced an invalid typed first-save Source request",
            )?;
            return Ok(true);
        }
        if !self
            .tasks
            .spend(&mut self.storage, BudgetKind::Observation, 1)?
        {
            self.fail_owned_first_save("the Root observation budget is exhausted")?;
            return Ok(true);
        }
        if let Some(runtime) = self.owned_first_save.as_mut() {
            runtime.pending_source = Some(pending);
            runtime.source_generation = Some(generation);
            runtime.source_requested_ms = Some(self.now_ms);
            runtime.source_acknowledged = false;
        }
        self.emit(Output::Source {
            generation,
            command,
        });
        Ok(true)
    }

    fn record_owned_first_save_attempt_observation(&mut self) -> bool {
        let Some(attempt) = self.run.as_mut().and_then(|run| run.attempt.as_mut()) else {
            return false;
        };
        if attempt.skill.skill() != Skill::OwnedFirstSave
            || attempt.observations_used >= attempt.quota.observations
        {
            return false;
        }
        attempt.observations_used += 1;
        true
    }

    pub(super) fn on_owned_first_save_handoff_ready(
        &mut self,
        manifest: CapabilityManifest,
    ) -> Result<(), EngineError> {
        let Some((old_epoch, scope, awaiting_handoff, terminal, promotion_complete)) =
            self.owned_first_save.as_ref().map(|runtime| {
                (
                    runtime.state.scope().session_epoch,
                    runtime.state.scope().clone(),
                    runtime.awaiting_handoff,
                    runtime.terminal,
                    runtime.state.promotion_complete(),
                )
            })
        else {
            self.note("an unsolicited first-save handoff manifest was ignored");
            return Ok(());
        };
        let expected_epoch = old_epoch.checked_add(1).ok_or_else(|| {
            EngineError::Task(TaskError::Invalid(
                "first-save Device epoch overflow".into(),
            ))
        })?;
        let valid_manifest = manifest.validate().is_ok()
            && manifest.backend == BackendKind::Macos
            && manifest.execution_domain == ExecutionDomain::ForegroundNative
            && manifest.input == CapabilityState::Unavailable
            && manifest.human_input == CapabilityState::Unavailable
            && manifest.hit_test == CapabilityState::Unavailable
            && manifest.identity.session_epoch == expected_epoch
            && manifest.identity.surface.epoch == expected_epoch
            && manifest.max_uninterruptible_ms == 0;
        if terminal || !awaiting_handoff || !promotion_complete || !valid_manifest {
            self.fail_owned_first_save(
                "Main handoff did not provide the exact new observe-only Device session",
            )?;
            return Ok(());
        }
        let registration = self
            .owned_first_save
            .as_mut()
            .and_then(|runtime| runtime.state.take_promoted_registration())
            .ok_or_else(|| {
                EngineError::Task(TaskError::Invalid(
                    "promoted file registration is missing".into(),
                ))
            })?;
        if registration.validate_identity().is_err()
            || target_path_commitment(&registration.document_path)
                .map_or(true, |hash| hash != scope.target_path_sha256)
            || registration.document_sha256 != scope.requested_content_sha256
        {
            self.fail_owned_first_save(
                "Main's promoted registration differs from the first-save commitments",
            )?;
            return Ok(());
        }
        self.cfg.owned_document_registration = Some(registration.clone());
        self.cfg.owned_untitled_document_registration = None;
        self.cfg.owned_first_save_bootstrap = None;
        self.cfg.allow_owned_document_save = false;
        self.device.forget();
        self.device.install_manifest(manifest.clone());
        self.device.note_lease(false);
        self.state.set_identity(&manifest.identity, false);
        self.stop_status = super::StopStatus::NotStopped;
        self.state
            .install_owned_untitled_document_registration(None);
        self.state
            .install_owned_document_registration(Some(registration), self.cfg.evidence_max_age_ms);
        self.state.require_fresh_source_after(self.now_ms);
        self.state.clear_owned_document_binding();
        self.bindings
            .invalidate_all("first-save device/source handoff requires a new file-backed read");
        self.permit_bindings.clear();
        self.permit_owned_proofs.clear();
        self.source_gate_closed = true;
        self.window_context = None;
        self.last_lease_ms = None;
        self.last_structure_arrival_ms = None;
        self.mode = interaction_contracts::desktop::operator::RunMode::Observe;
        if let Some(run) = self.run.as_mut() {
            run.registered = false;
            run.registering = false;
            run.wait = None;
            run.permits.clear();
        }
        if let Some(runtime) = self.owned_first_save.as_mut() {
            runtime.awaiting_handoff = false;
            runtime.handoff_ready = true;
            runtime.handoff_floor_ms = Some(self.now_ms);
            runtime.handoff_session_epoch = Some(expected_epoch);
        }
        self.note("Main promoted the saved file; Engine is waiting for a fresh read-only file-backed Source proof");
        Ok(())
    }

    pub(super) fn finish_owned_first_save_after_handoff(&mut self) -> Step {
        let Some((handoff_ready, attempt_id)) = self
            .owned_first_save
            .as_ref()
            .map(|runtime| (runtime.handoff_ready, runtime.attempt_id.clone()))
        else {
            return Ok(false);
        };
        if !handoff_ready {
            return Ok(false);
        }
        let attempt_deadline = self
            .run
            .as_ref()
            .and_then(|run| run.attempt.as_ref())
            .filter(|attempt| attempt.id == attempt_id)
            .map(|attempt| attempt.deadline_ms);
        let Some(attempt_deadline) = attempt_deadline else {
            self.fail_owned_first_save(
                "the first-save Attempt is no longer active before settlement",
            )?;
            return Ok(true);
        };
        if self.now_ms >= attempt_deadline {
            self.fail_owned_first_save(
                "the first-save Attempt deadline expired; the transaction will not be replayed",
            )?;
            return Ok(true);
        }
        let Some(runtime) = self.owned_first_save.as_ref() else {
            return Ok(false);
        };
        let Some(registration) = self.cfg.owned_document_registration.as_deref() else {
            self.fail_owned_first_save("first-save handoff lost its file-backed registration")?;
            return Ok(true);
        };
        let binding = self
            .state
            .owned_document_binding(self.now_ms, self.cfg.evidence_max_age_ms);
        let promoted_source = binding.map(|binding| binding.evidence().clone());
        let current_matches = binding.is_some_and(|binding| {
            let evidence = binding.evidence();
            let scope = runtime.state.scope();
            evidence.registration_id == registration.registration_id
                && evidence.process == registration.process_identity()
                && evidence.provenance.observed_ms > runtime.handoff_floor_ms.unwrap_or(u64::MAX)
                && evidence.document_binding_verified
                && self.device.session_epoch() == runtime.handoff_session_epoch
                && evidence.value_readback.as_ref().is_some_and(|readback| {
                    readback.sha256 == scope.requested_content_sha256
                        && readback.utf8_byte_count == scope.requested_content_byte_count
                })
                && target_path_commitment(&registration.document_path)
                    .is_ok_and(|hash| hash == scope.target_path_sha256)
                && registration.document_sha256 == scope.requested_content_sha256
        });
        if !current_matches {
            if self.run.as_ref().is_some_and(|run| run.wait.is_some()) {
                return Ok(false);
            }
            return self.await_source(
                self.now_ms,
                "waiting for a fresh file-backed TextEdit Source proof after Main promotion",
                true,
            );
        }
        if !self.outputs.is_empty() || self.device.is_waiting(|_| true) {
            let message = "the promoted Source proof waits for prior Device acknowledgements before close/reopen";
            if self
                .timeline
                .back()
                .is_none_or(|entry| entry.text != message)
            {
                self.note(message);
            }
            return Ok(false);
        }
        let witness = match runtime.state.revisit_witness() {
            Ok(witness) => witness,
            Err(error) => {
                self.fail_owned_first_save(&format!(
                    "the typed first-save revisit origin is unavailable: {error}"
                ))?;
                return Ok(true);
            }
        };
        let Some(promoted_source) = promoted_source else {
            self.fail_owned_first_save("the promoted first-save Source witness is missing")?;
            return Ok(true);
        };
        let promoted_source =
            match super::owned_revisit::OwnedFirstSavePromotedSourceSummary::from_evidence(
                &promoted_source,
            ) {
                Ok(summary) => summary,
                Err(error) => {
                    self.fail_owned_first_save(&format!(
                        "the promoted first-save Source witness was invalid: {error}"
                    ))?;
                    return Ok(true);
                }
            };
        let Some(completed_ms) = witness
            .receipt_chain
            .receipts
            .last()
            .map(|receipt| receipt.receipt_at_ms)
        else {
            self.fail_owned_first_save("the first-save receipt chain is incomplete")?;
            return Ok(true);
        };
        let origin = super::owned_revisit::OwnedFirstSaveRevisitOrigin {
            witness,
            promoted_source,
            completed_ms,
        };
        let registration = registration.clone();
        if !self.record_owned_first_save_attempt_observation() {
            self.fail_owned_first_save("the first-save Attempt observation quota is exhausted")?;
            return Ok(true);
        }
        self.tasks
            .attempt_ended(&mut self.storage, &attempt_id, AttemptState::Settled, false)?;
        if let Some(run) = self.run.as_mut() {
            if run
                .attempt
                .as_ref()
                .is_some_and(|attempt| attempt.id == attempt_id)
            {
                run.attempt = None;
            }
            run.done.insert("first-save".into());
            run.wait = None;
        }
        let challenge = match self.begin_owned_first_save_revisit(origin, registration, self.now_ms)
        {
            Ok(challenge) => challenge,
            Err(error) => {
                self.fail_owned_first_save(&format!(
                    "the first-save close/reopen continuation could not start: {error}"
                ))?;
                return Ok(true);
            }
        };
        self.owned_first_save = None;
        self.emit(Output::OwnedFirstSaveRevisitChallenge(Box::new(challenge)));
        self.note("the first-save Attempt is settled from its fresh file-backed read; the frozen Root now requires close, reopen and a second fresh read");
        Ok(true)
    }

    pub(super) fn fail_owned_first_save(&mut self, reason: &str) -> Result<(), EngineError> {
        if let Some(runtime) = self.owned_first_save.as_mut() {
            runtime.state.terminate();
            runtime.terminal = true;
        }
        if let Some(attempt) = self.run.as_mut().and_then(|run| run.attempt.as_mut()) {
            self.device.forget_attempt_waits();
            if attempt.dispatch.as_ref().is_some_and(|dispatch| {
                matches!(
                    dispatch.stage,
                    crate::execution::Stage::Submitting | crate::execution::Stage::Running
                )
            }) {
                attempt.input_reached = true;
                attempt.mechanical_unknown = true;
            }
        }
        self.fail_root(&format!("private first-save flow ended: {reason}"))
    }

    pub(super) fn first_save_timeout_or_failed(
        &mut self,
        corr: u64,
        expect: &Expect,
    ) -> Result<bool, EngineError> {
        let handoff_dependency_timed_out = matches!(expect, Expect::Dependency)
            && self
                .owned_first_save
                .as_ref()
                .is_some_and(|runtime| runtime.handoff_ready && !runtime.terminal);
        if !self.first_save_pending_corr(corr) && !handoff_dependency_timed_out {
            return Ok(false);
        }
        if handoff_dependency_timed_out {
            self.fail_owned_first_save(
                "a promoted Source dependency acknowledgement timed out before first-save settlement",
            )?;
            return Ok(true);
        }
        let uncertain = matches!(expect, Expect::Submit { .. });
        if uncertain && let Some(attempt) = self.run.as_mut().and_then(|run| run.attempt.as_mut()) {
            attempt.input_reached = true;
            attempt.mechanical_unknown = true;
        }
        self.fail_owned_first_save(
            "a private first-save Device command timed out; it will not be replayed",
        )?;
        Ok(true)
    }
}
