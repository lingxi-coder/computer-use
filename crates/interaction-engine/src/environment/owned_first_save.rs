//! Attempt-local reducer for the frozen TextEdit first-save workflow.
//!
//! Integration must create this state only after active-root admission. It never
//! admits a Source proof as a new root, never uses generic bindings, and does
//! not expose a file-backed registration until Main completes promotion.

use std::collections::BTreeSet;
use std::fmt;

use interaction_contracts::desktop::device::{ActionIntent, Receipt};
use serde::{Deserialize, Serialize};

use interaction_contracts::desktop::ids::ObjectRef;
use interaction_contracts::desktop::owned_first_save::{
    OwnedFirstSaveCompletedReceipt, OwnedFirstSaveDeviceAuthorization, OwnedFirstSaveOneShotGrant,
    OwnedFirstSavePromotionChallenge, OwnedFirstSavePromotionCompletion,
    OwnedFirstSaveReceiptChain, OwnedFirstSaveSavedDocumentProof, OwnedFirstSaveScope,
    OwnedFirstSaveSourceProof, OwnedFirstSaveStage, directory_commitment,
    requested_content_commitment, target_path_commitment,
};
use interaction_contracts::desktop::owned_registration::OwnedDocumentRegistration;
use interaction_contracts::desktop::owned_untitled_document::OwnedUntitledDocumentRegistration;
use sha2::{Digest, Sha256};

const MAX_GRANT_TTL_MS: u64 = 1_500;

/// Externally useful state for Engine dispatch and result reporting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnedFirstSavePhase {
    AwaitingSource(OwnedFirstSaveStage),
    AwaitingDeviceReceipt(OwnedFirstSaveStage),
    AwaitingSavedDocumentProof,
    AwaitingPromotionCompletion,
    Promoted,
    Terminal,
}

/// Typed, privacy-preserving origin evidence retained for the frozen Root's
/// later close/reopen verification. This is separate from generic Save or
/// CurrentUi history: the edit witness, exact five-stage receipt chain and
/// post-commit proof are all from the dedicated first-save protocol.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveRevisitWitness {
    pub scope: OwnedFirstSaveScope,
    pub receipt_chain: OwnedFirstSaveReceiptChain,
    pub source_reads: Vec<OwnedFirstSaveRevisitSourceRead>,
    pub saved_document: OwnedFirstSaveSavedDocumentProof,
}

/// Redacted source proof summary retained with the first-save receipt chain.
/// It keeps read identity, proof commitment and only the receiver fields
/// needed to tie the edit readback to the original TextEdit object.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveRevisitSourceRead {
    pub stage: OwnedFirstSaveStage,
    pub read: interaction_contracts::desktop::owned_first_save::OwnedFirstSaveReadIdentity,
    pub target_ref: String,
    pub proof_sha256: String,
    pub receiver: Option<OwnedFirstSaveRevisitReceiver>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveRevisitReceiver {
    pub registration_id: String,
    pub process: interaction_contracts::desktop::source::KernelProcessIdentity,
    pub window_id: String,
    pub object_ref: ObjectRef,
    pub plain_text: bool,
    pub value_sha256: Option<String>,
    pub value_byte_count: Option<u32>,
    pub value_observed_ms: Option<u64>,
}

/// Attempt-local first-save authority and receipts.
///
/// Raw destination path and requested text are deliberately excluded from
/// Debug and all public accessors. They are copied only into the private
/// Main-to-Device authorization for the current one-shot grant.
pub struct OwnedFirstSaveState {
    scope: OwnedFirstSaveScope,
    untitled_registration: Box<OwnedUntitledDocumentRegistration>,
    target_path: String,
    requested_contents: String,
    receipts: Vec<OwnedFirstSaveCompletedReceipt>,
    source_proofs: Vec<OwnedFirstSaveSourceProof>,
    pending_authorization: Option<OwnedFirstSaveDeviceAuthorization>,
    last_source_read:
        Option<interaction_contracts::desktop::owned_first_save::OwnedFirstSaveReadIdentity>,
    source_snapshot_ids: BTreeSet<interaction_contracts::desktop::ids::RequestId>,
    grant_ids: BTreeSet<String>,
    intent_ids: BTreeSet<String>,
    promotion_challenge: Option<OwnedFirstSavePromotionChallenge>,
    promoted_registration: Option<Box<OwnedDocumentRegistration>>,
    promoted: bool,
    terminal: bool,
}

impl fmt::Debug for OwnedFirstSaveState {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("OwnedFirstSaveState")
            .field("scope", &self.scope)
            .field("receipt_count", &self.receipts.len())
            .field(
                "has_pending_authorization",
                &self.pending_authorization.is_some(),
            )
            .field(
                "has_promotion_challenge",
                &self.promotion_challenge.is_some(),
            )
            .field("promoted", &self.promoted)
            .field("terminal", &self.terminal)
            .finish_non_exhaustive()
    }
}

impl OwnedFirstSaveState {
    /// Create state only after Engine has admitted the exact active root and
    /// attempt. This constructor checks the immutable first-save scope against
    /// Main's private untitled registration and exact requested bytes.
    pub fn new(
        scope: OwnedFirstSaveScope,
        untitled_registration: OwnedUntitledDocumentRegistration,
        target_path: String,
        requested_contents: String,
    ) -> Result<Self, String> {
        scope.validate_for_untitled_registration(&untitled_registration)?;
        let canonical_path = format!(
            "{}/{}",
            untitled_registration.output_directory, untitled_registration.document_name
        );
        if target_path != canonical_path
            || target_path_commitment(&target_path)? != scope.target_path_sha256
            || directory_commitment(&untitled_registration.output_directory)?
                != scope.target_directory_sha256
        {
            return Err("first-save target differs from its private registration".into());
        }
        let (content_sha256, content_byte_count) =
            requested_content_commitment(&requested_contents)?;
        if content_sha256 != scope.requested_content_sha256
            || content_byte_count != scope.requested_content_byte_count
        {
            return Err("first-save contents differ from the frozen root objective".into());
        }

        Ok(Self {
            scope,
            untitled_registration: Box::new(untitled_registration),
            target_path,
            requested_contents,
            receipts: Vec::with_capacity(OwnedFirstSaveStage::ORDERED.len()),
            source_proofs: Vec::with_capacity(OwnedFirstSaveStage::ORDERED.len()),
            pending_authorization: None,
            last_source_read: None,
            source_snapshot_ids: BTreeSet::new(),
            grant_ids: BTreeSet::new(),
            intent_ids: BTreeSet::new(),
            promotion_challenge: None,
            promoted_registration: None,
            promoted: false,
            terminal: false,
        })
    }

    pub fn scope(&self) -> &OwnedFirstSaveScope {
        &self.scope
    }

    pub fn phase(&self) -> OwnedFirstSavePhase {
        if self.promoted {
            return OwnedFirstSavePhase::Promoted;
        }
        if self.terminal {
            return OwnedFirstSavePhase::Terminal;
        }
        if self.promotion_challenge.is_some() {
            return OwnedFirstSavePhase::AwaitingPromotionCompletion;
        }
        if self.receipts.len() == OwnedFirstSaveStage::ORDERED.len() {
            return OwnedFirstSavePhase::AwaitingSavedDocumentProof;
        }
        if let Some(authorization) = &self.pending_authorization {
            return OwnedFirstSavePhase::AwaitingDeviceReceipt(authorization.grant.stage);
        }
        OwnedFirstSavePhase::AwaitingSource(OwnedFirstSaveStage::ORDERED[self.receipts.len()])
    }

    pub fn promotion_complete(&self) -> bool {
        self.promoted
    }

    pub fn is_terminal(&self) -> bool {
        self.terminal
    }

    pub fn completed_receipts(&self) -> &[OwnedFirstSaveCompletedReceipt] {
        &self.receipts
    }

    /// Consume one fresh typed Source proof and create exactly one grant for
    /// its expected stage. Calling again before a matching receipt cannot
    /// return or replay the pending authorization.
    pub fn accept_source_proof(
        &mut self,
        proof: OwnedFirstSaveSourceProof,
        grant_id: String,
        intent_id: String,
        issued_ms: u64,
        grant_ttl_ms: u64,
    ) -> Result<OwnedFirstSaveDeviceAuthorization, String> {
        let expected_stage = match self.phase() {
            OwnedFirstSavePhase::AwaitingSource(stage) => stage,
            _ => return Err("first-save is not awaiting a new Source proof".into()),
        };
        proof.validate_at(issued_ms)?;
        if proof.scope != self.scope || proof.stage != expected_stage {
            return Err("first-save Source proof differs from the active root stage".into());
        }
        self.scope
            .validate_for_untitled_registration(&self.untitled_registration)?;
        self.validate_next_source_read(&proof, issued_ms)?;
        if self.source_snapshot_ids.contains(&proof.read.snapshot_id)
            || self.grant_ids.contains(&grant_id)
            || self.intent_ids.contains(&intent_id)
        {
            return Err("first-save Source proof or one-shot identifier was replayed".into());
        }
        if grant_ttl_ms == 0 || grant_ttl_ms > MAX_GRANT_TTL_MS {
            return Err("first-save grant lifetime is outside its fixed bound".into());
        }

        let grant = OwnedFirstSaveOneShotGrant {
            scope: self.scope.clone(),
            stage: expected_stage,
            grant_id: grant_id.clone(),
            intent_id: intent_id.clone(),
            source_proof: Box::new(proof.clone()),
            issued_ms,
            expires_ms: issued_ms
                .saturating_add(grant_ttl_ms)
                .min(proof.read.valid_until_ms),
        };
        let authorization = OwnedFirstSaveDeviceAuthorization {
            grant: Box::new(grant),
            target_path: self.target_path.clone(),
            requested_contents: (expected_stage == OwnedFirstSaveStage::EditReceiver)
                .then(|| self.requested_contents.clone()),
            registration: self.untitled_registration.clone(),
        };
        authorization.validate_at(issued_ms)?;

        self.source_snapshot_ids
            .insert(proof.read.snapshot_id.clone());
        self.grant_ids.insert(grant_id);
        self.intent_ids.insert(intent_id);
        self.last_source_read = Some(proof.read.clone());
        self.source_proofs.push(proof);
        self.pending_authorization = Some(authorization.clone());
        Ok(authorization)
    }

    /// Consume the actual Device receipt for the pending grant. A matching
    /// Unknown, rejected, partial or malformed receipt ends the workflow and
    /// can never be replayed into a later stage.
    pub fn accept_device_receipt(
        &mut self,
        intent: &ActionIntent,
        receipt: &Receipt,
    ) -> Result<(), String> {
        if self.terminal || self.promoted {
            return Err("first-save workflow is no longer active".into());
        }
        let Some(authorization) = self.pending_authorization.as_ref().cloned() else {
            return Err("first-save has no pending one-shot Device grant".into());
        };
        if receipt.intent_id != authorization.grant.intent_id {
            return Err("Device receipt does not belong to the pending first-save grant".into());
        }

        let predecessor = self.receipts.last().map(|prior| prior.intent_id.clone());
        let completed = match OwnedFirstSaveCompletedReceipt::from_device_receipt(
            &authorization,
            intent,
            receipt,
            predecessor,
        ) {
            Ok(completed) => completed,
            Err(error) => {
                self.terminal = true;
                self.pending_authorization = None;
                return Err(error);
            }
        };
        if completed.scope != self.scope
            || completed.stage != authorization.grant.stage
            || self
                .receipts
                .last()
                .is_some_and(|prior| completed.submitted_at_ms <= prior.receipt_at_ms)
            || self.receipts.iter().any(|prior| {
                prior.grant_id == completed.grant_id || prior.intent_id == completed.intent_id
            })
        {
            self.terminal = true;
            self.pending_authorization = None;
            return Err("first-save receipt is duplicated or crosses its attempt".into());
        }

        self.receipts.push(completed);
        self.pending_authorization = None;
        Ok(())
    }

    /// Complete the five Device stages only after a later Source proof confirms
    /// the target path and requested value on the original receiver.
    pub fn accept_saved_document_proof(
        &mut self,
        proof: OwnedFirstSaveSavedDocumentProof,
        challenge_id: String,
        issued_ms: u64,
        expires_ms: u64,
        now_ms: u64,
    ) -> Result<OwnedFirstSavePromotionChallenge, String> {
        if self.phase() != OwnedFirstSavePhase::AwaitingSavedDocumentProof {
            return Err("first-save is not ready for saved-document verification".into());
        }
        proof.validate_at(now_ms)?;
        if proof.scope != self.scope
            || self
                .last_source_read
                .as_ref()
                .is_none_or(|previous| !saved_proof_follows(previous, &proof))
            || proof.observed_ms <= self.receipts[4].receipt_at_ms
        {
            return Err(
                "saved-document Source proof is stale or crosses its first-save chain".into(),
            );
        }

        let chain = OwnedFirstSaveReceiptChain {
            scope: self.scope.clone(),
            receipts: self.receipts.clone(),
        };
        let receipt_chain_sha256 = chain.sha256()?;
        let challenge = OwnedFirstSavePromotionChallenge {
            scope: self.scope.clone(),
            challenge_id,
            receipt_chain_sha256,
            receipt_chain: Box::new(chain),
            saved_document_proof: Box::new(proof),
            issued_ms,
            expires_ms,
        };
        challenge.validate_at(now_ms)?;
        self.promotion_challenge = Some(challenge.clone());
        Ok(challenge)
    }

    /// Return the exact first-save origin only after Main promotion has been
    /// accepted. The second stage proves the requested value was present on
    /// the receiver after the edit and before opening Save As.
    pub fn revisit_witness(&self) -> Result<OwnedFirstSaveRevisitWitness, String> {
        if !self.promoted || self.terminal {
            return Err("first-save origin is unavailable before successful promotion".into());
        }
        let chain = OwnedFirstSaveReceiptChain {
            scope: self.scope.clone(),
            receipts: self.receipts.clone(),
        };
        chain.validate()?;
        if self.source_proofs.len() != OwnedFirstSaveStage::ORDERED.len() {
            return Err("first-save source proof chain is incomplete".into());
        }
        let source_reads = self
            .source_proofs
            .iter()
            .zip(OwnedFirstSaveStage::ORDERED)
            .map(|(proof, stage)| {
                if proof.stage != stage || proof.scope != self.scope {
                    return Err("first-save source proofs are out of stage order".into());
                }
                summarize_revisit_source_read(proof)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let saved_document = self
            .promotion_challenge
            .as_ref()
            .map(|challenge| challenge.saved_document_proof.as_ref().clone())
            .ok_or_else(|| "first-save saved-document witness is missing".to_owned())?;
        let receiver_identity_matches = source_reads[0]
            .receiver
            .as_ref()
            .zip(source_reads[1].receiver.as_ref())
            .is_some_and(|(before, after)| {
                before.object_ref == after.object_ref
                    && before.registration_id == after.registration_id
                    && before.process == after.process
                    && before.window_id == after.window_id
            });
        if !receiver_identity_matches
            || saved_document.scope != self.scope
            || saved_document.validate().is_err()
        {
            return Err("first-save revisit origin does not match its frozen scope".into());
        }
        Ok(OwnedFirstSaveRevisitWitness {
            scope: self.scope.clone(),
            receipt_chain: chain,
            source_reads,
            saved_document,
        })
    }

    /// Accept Main's independent filesystem result. Only this transition
    /// exposes a new file-backed registration to the parent Engine.
    pub fn accept_promotion_completion(
        &mut self,
        completion: OwnedFirstSavePromotionCompletion,
        now_ms: u64,
        now_unix_ms: u64,
    ) -> Result<Box<OwnedDocumentRegistration>, String> {
        if self.terminal || self.promoted {
            return Err("first-save promotion is no longer active".into());
        }
        let Some(challenge) = self.promotion_challenge.clone() else {
            return Err("first-save has no emitted promotion challenge".into());
        };
        if completion.scope != self.scope || completion.challenge_id != challenge.challenge_id {
            return Err(
                "Main completion does not belong to the active first-save challenge".into(),
            );
        }
        if let Err(error) = completion.validate_for_challenge(
            &challenge,
            &self.untitled_registration,
            now_ms,
            now_unix_ms,
        ) {
            self.terminal = true;
            self.promotion_challenge = None;
            return Err(error);
        }

        let registration = completion.registration;
        self.promoted_registration = Some(registration.clone());
        self.promoted = true;
        Ok(registration)
    }

    /// Stop, cancel, identity loss or an Unknown receipt fences the unfinished
    /// workflow. An already promoted file-backed registration remains durable.
    pub fn terminate(&mut self) {
        if !self.promoted {
            self.terminal = true;
            self.pending_authorization = None;
            self.promotion_challenge = None;
        }
    }

    /// Take the registration once after successful Main promotion. The caller
    /// can install it into the existing file-backed tracker; no current
    /// document binding is synthesized here.
    pub fn take_promoted_registration(&mut self) -> Option<Box<OwnedDocumentRegistration>> {
        self.promoted_registration.take()
    }

    fn validate_next_source_read(
        &mut self,
        proof: &OwnedFirstSaveSourceProof,
        issued_ms: u64,
    ) -> Result<(), String> {
        let Some(previous) = self.last_source_read.clone() else {
            return Ok(());
        };
        if previous.source_session_id != proof.read.source_session_id
            || previous.session_epoch != proof.read.session_epoch
            || previous.clock_domain != proof.read.clock_domain
            || previous.identity_boundary != proof.read.identity_boundary
        {
            self.terminate();
            return Err("first-save Source identity changed during the active attempt".into());
        }
        if proof.read.source_sequence <= previous.source_sequence
            || proof.read.observed_ms <= previous.observed_ms
            || self.receipts.last().is_some_and(|receipt| {
                proof.read.observed_ms <= receipt.input_end_ms || issued_ms <= receipt.receipt_at_ms
            })
        {
            return Err("first-save Source proof is not later than its prior stage".into());
        }
        Ok(())
    }
}

fn summarize_revisit_source_read(
    proof: &OwnedFirstSaveSourceProof,
) -> Result<OwnedFirstSaveRevisitSourceRead, String> {
    proof.validate()?;
    let receiver = match &proof.fact {
        interaction_contracts::desktop::owned_first_save::OwnedFirstSaveSourceFact::UntitledReceiver {
            receiver,
            plain_text,
        } => Some(OwnedFirstSaveRevisitReceiver {
            registration_id: receiver.registration_id.clone(),
            process: receiver.process.clone(),
            window_id: receiver.window_id.clone(),
            object_ref: receiver.actual_object_ref.clone(),
            plain_text: *plain_text,
            value_sha256: None,
            value_byte_count: None,
            value_observed_ms: None,
        }),
        interaction_contracts::desktop::owned_first_save::OwnedFirstSaveSourceFact::EditedReceiver {
            receiver,
            value_readback,
            plain_text,
        } => Some(OwnedFirstSaveRevisitReceiver {
            registration_id: receiver.registration_id.clone(),
            process: receiver.process.clone(),
            window_id: receiver.window_id.clone(),
            object_ref: receiver.actual_object_ref.clone(),
            plain_text: *plain_text,
            value_sha256: Some(value_readback.value_sha256.clone()),
            value_byte_count: Some(value_readback.value_byte_count),
            value_observed_ms: Some(value_readback.observed_ms),
        }),
        _ => None,
    };
    let serialized = serde_json::to_vec(proof)
        .map_err(|_| "first-save Source proof could not be committed".to_owned())?;
    let digest = Sha256::digest(
        [
            b"computer-use-first-save-source-proof-v1\n".as_slice(),
            serialized.as_slice(),
        ]
        .concat(),
    );
    Ok(OwnedFirstSaveRevisitSourceRead {
        stage: proof.stage,
        read: proof.read.clone(),
        target_ref: proof.target_ref.clone(),
        proof_sha256: format!("{digest:x}"),
        receiver,
    })
}

fn saved_proof_follows(
    previous: &interaction_contracts::desktop::owned_first_save::OwnedFirstSaveReadIdentity,
    proof: &OwnedFirstSaveSavedDocumentProof,
) -> bool {
    proof.source_session_id == previous.source_session_id
        && proof.session_epoch == previous.session_epoch
        && proof.clock_domain == previous.clock_domain
        && proof.identity_boundary == previous.identity_boundary
        && proof.source_sequence > previous.source_sequence
        && proof.observed_ms > previous.observed_ms
}

#[cfg(test)]
mod tests {
    use super::*;
    use interaction_contracts::desktop::device::{
        CoordinateSpace, PermitRef, ReceiptStatus, ReleaseStatus, ScheduledPrimitive,
        SubmittedAction,
    };
    use interaction_contracts::desktop::domain::ExecutionDomain;
    use interaction_contracts::desktop::ids::{AttemptId, ObjectRef, RequestId, RootTaskId};
    use interaction_contracts::desktop::owned_document::OwnedScopeObserverState;
    use interaction_contracts::desktop::owned_first_save::{
        OwnedFirstSaveActionTargetEvidence, OwnedFirstSaveActionTargetRole,
        OwnedFirstSaveDocumentFormat, OwnedFirstSaveDocumentFormatEvidence,
        OwnedFirstSaveLinkedPanelEvidence, OwnedFirstSaveReadIdentity,
        OwnedFirstSaveSavedDocumentProof, OwnedFirstSaveSourceFact, OwnedFirstSaveTargetChild,
        OwnedFirstSaveValueReadback, requested_content_commitment,
        target_path_commitment_for_untitled,
    };
    use interaction_contracts::desktop::owned_registration::OwnedDocumentRegistration;
    use interaction_contracts::desktop::owned_untitled_document::OwnedUntitledDocumentReceiverEvidence;
    use interaction_contracts::desktop::primitive::{AxActionKind, Primitive};
    use interaction_contracts::desktop::source::{
        KernelProcessIdentity, Rect, SourceIdentityBoundary,
    };

    const CONTENT: &str = "Lingxi first-save lifecycle TEXTEDIT-01.\n";

    fn untitled_registration() -> OwnedUntitledDocumentRegistration {
        OwnedUntitledDocumentRegistration {
            kind: "untitled_textedit_v1".into(),
            version: 1,
            registration_id: "11111111-1111-4111-8111-111111111111".into(),
            task_id: "TEXTEDIT-01".into(),
            pid: 42,
            start_seconds: 1_700_000_000,
            start_micros: 123_456,
            executable_path: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit".into(),
            bundle_id: "com.apple.TextEdit".into(),
            output_directory: "/private/tmp/owned-first-save-01".into(),
            document_name: "cu-mvp-textedit-01.txt".into(),
            directory_dev: 1,
            directory_ino: 2,
            target_file_absent: true,
            issued_unix_ms: 1_800_000_000_000,
        }
    }

    fn scope() -> OwnedFirstSaveScope {
        let registration = untitled_registration();
        let (requested_content_sha256, requested_content_byte_count) =
            requested_content_commitment(CONTENT).unwrap();
        OwnedFirstSaveScope {
            root_task_id: RootTaskId::new("root-first-save-engine-1").unwrap(),
            task_revision: 1,
            root_epoch: 1,
            attempt_id: AttemptId::new("attempt-first-save-engine-1").unwrap(),
            session_epoch: 7,
            task_id: registration.task_id.clone(),
            untitled_registration_id: registration.registration_id.clone(),
            owner_process: registration.process_identity(),
            owner_window_id: "window-textedit-42".into(),
            target_path_sha256: target_path_commitment_for_untitled(&registration).unwrap(),
            target_directory_sha256:
                interaction_contracts::desktop::owned_first_save::directory_commitment(
                    &registration.output_directory,
                )
                .unwrap(),
            requested_content_sha256,
            requested_content_byte_count,
        }
    }

    fn receiver(
        scope: &OwnedFirstSaveScope,
        sequence: u64,
        observed_ms: u64,
    ) -> OwnedUntitledDocumentReceiverEvidence {
        let snapshot_id = format!("first-save-source-{sequence}");
        serde_json::from_value(serde_json::json!({
            "registration_id": scope.untitled_registration_id,
            "task_id": scope.task_id,
            "profile": "owned_untitled_text_edit_receiver_v1",
            "provenance": {
                "identity_boundary": {"namespace":"22222222-2222-4222-8222-222222222222","generation":1},
                "snapshot_id": snapshot_id,
                "source_sequence": sequence,
                "observed_ms": observed_ms,
                "valid_until_ms": observed_ms + 2_000,
                "clock_domain": "mach_absolute"
            },
            "process": {
                "pid": scope.owner_process.pid,
                "start_seconds": scope.owner_process.start_seconds,
                "start_micros": scope.owner_process.start_micros
            },
            "window_id": scope.owner_window_id,
            "window_object_ref": "window-object-42",
            "window_frame": {"x":0.0,"y":0.0,"width":800.0,"height":600.0},
            "actual_object_ref": "receiver-42",
            "receiver_frame": {"x":10.0,"y":10.0,"width":780.0,"height":500.0},
            "application_focused_object_ref": "receiver-42",
            "system_focused_object_ref": "receiver-42",
            "ancestry": [
                {"object_ref":"scroll-42","role":"AXScrollArea"},
                {"object_ref":"window-object-42","role":"AXWindow"}
            ],
            "owned_window_count":1,"eligible_receiver_count":1,"scope_complete":true,
            "profile_eligible":true,"marked_range_stable_unmarked":true,
            "observer_state":"continuous","secure":false,
            "ax_document":{
                "before":{"status":{"status":"no_value","code":-25212},"observed_ms":observed_ms+5,"timely":true},
                "after":{"status":{"status":"unsupported","code":-25205},"observed_ms":observed_ms+10,"timely":true}
            },
            "role":{"status":"value","value":"AXTextArea"},
            "subrole":{"status":"value","value":""},
            "enabled":{"status":"value","value":true},
            "focused":{"status":"value","value":true},
            "value_settable":{"status":"value","value":true},
            "marked_range_before":{
                "receiver_object_ref":"receiver-42","receiver_same_cf_as_actual_object_ref":true,
                "observed_ms":observed_ms+15,"observation":{"status":"value","value":{"location":0,"length":0}}
            },
            "marked_range_after":{
                "receiver_object_ref":"receiver-42","receiver_same_cf_as_actual_object_ref":true,
                "observed_ms":observed_ms+20,"observation":{"status":"value","value":{"location":0,"length":0}}
            }
        }))
        .unwrap()
    }

    fn read(
        scope: &OwnedFirstSaveScope,
        sequence: u64,
        observed_ms: u64,
    ) -> OwnedFirstSaveReadIdentity {
        OwnedFirstSaveReadIdentity {
            source_session_id: "source-session-first-save".into(),
            session_epoch: scope.session_epoch,
            snapshot_id: RequestId::new(format!("first-save-source-{sequence}")).unwrap(),
            clock_domain: "mach_absolute".into(),
            identity_boundary: SourceIdentityBoundary {
                namespace: "22222222-2222-4222-8222-222222222222".into(),
                generation: 1,
            },
            source_sequence: sequence,
            observed_ms,
            valid_until_ms: observed_ms + 2_000,
        }
    }

    fn panel(scope: &OwnedFirstSaveScope) -> OwnedFirstSaveLinkedPanelEvidence {
        OwnedFirstSaveLinkedPanelEvidence {
            owner_process: scope.owner_process.clone(),
            owner_window_id: scope.owner_window_id.clone(),
            panel_process: KernelProcessIdentity {
                pid: 99,
                start_seconds: 1_700_000_001,
                start_micros: 123_456,
            },
            panel_window_id: "save-panel-99".into(),
            panel_parent_window_id: scope.owner_window_id.clone(),
            owner_sheet_window_ids: vec!["save-panel-99".into()],
            application_focused_window_id: "save-panel-99".into(),
            system_focused_window_id: "save-panel-99".into(),
            census_complete: true,
            plain_text: true,
        }
    }

    fn source_proof(
        scope: &OwnedFirstSaveScope,
        stage: OwnedFirstSaveStage,
        sequence: u64,
        observed_ms: u64,
    ) -> OwnedFirstSaveSourceProof {
        let read = read(scope, sequence, observed_ms);
        let fact = match stage {
            OwnedFirstSaveStage::EditReceiver => OwnedFirstSaveSourceFact::UntitledReceiver {
                receiver: Box::new(receiver(scope, sequence, observed_ms)),
                plain_text: true,
            },
            OwnedFirstSaveStage::OpenSavePanel => {
                let receiver = receiver(scope, sequence, observed_ms);
                OwnedFirstSaveSourceFact::EditedReceiver {
                    value_readback: OwnedFirstSaveValueReadback {
                        receiver_object_ref: receiver.actual_object_ref.clone(),
                        receiver_same_cf_as_actual_object_ref: true,
                        value_sha256: scope.requested_content_sha256.clone(),
                        value_byte_count: scope.requested_content_byte_count,
                        observed_ms,
                    },
                    receiver: Box::new(receiver),
                    plain_text: true,
                }
            }
            OwnedFirstSaveStage::SetDirectory => OwnedFirstSaveSourceFact::SavePanel {
                panel: Box::new(panel(scope)),
            },
            OwnedFirstSaveStage::SetFilename => OwnedFirstSaveSourceFact::DirectorySelected {
                panel: Box::new(panel(scope)),
                observed_directory_sha256: scope.target_directory_sha256.clone(),
                plain_text: true,
            },
            OwnedFirstSaveStage::CommitSave => OwnedFirstSaveSourceFact::TargetSelected {
                panel: Box::new(panel(scope)),
                observed_target_path_sha256: scope.target_path_sha256.clone(),
                plain_text: true,
            },
        };
        let (target_role, ax_role, value_settable, press_action, identifier) = match stage {
            OwnedFirstSaveStage::EditReceiver => (
                OwnedFirstSaveActionTargetRole::TextReceiver,
                "AXTextArea",
                true,
                false,
                None,
            ),
            OwnedFirstSaveStage::OpenSavePanel => (
                OwnedFirstSaveActionTargetRole::SaveAsMenuItem,
                "AXMenuItem",
                false,
                true,
                Some("save-as-menu-item".to_string()),
            ),
            OwnedFirstSaveStage::SetDirectory => (
                OwnedFirstSaveActionTargetRole::SavePanelDirectoryField,
                "AXTextField",
                true,
                false,
                Some("directory-field".to_string()),
            ),
            OwnedFirstSaveStage::SetFilename => (
                OwnedFirstSaveActionTargetRole::SavePanelFilenameField,
                "AXTextField",
                true,
                false,
                Some("filename-field".to_string()),
            ),
            OwnedFirstSaveStage::CommitSave => (
                OwnedFirstSaveActionTargetRole::SavePanelSaveButton,
                "AXButton",
                false,
                true,
                Some("save-button".to_string()),
            ),
        };
        let action_ref = if stage == OwnedFirstSaveStage::EditReceiver {
            ObjectRef::new("receiver-42").unwrap()
        } else {
            ObjectRef::new(format!("action-target-{sequence}")).unwrap()
        };
        let action_frame = if stage == OwnedFirstSaveStage::EditReceiver {
            Rect {
                x: 10.0,
                y: 10.0,
                width: 780.0,
                height: 500.0,
            }
        } else {
            Rect {
                x: 10.0,
                y: 10.0,
                width: 100.0,
                height: 24.0,
            }
        };
        let action_target = OwnedFirstSaveActionTargetEvidence {
            object_ref: action_ref.clone(),
            parent_object_ref: if stage == OwnedFirstSaveStage::EditReceiver {
                ObjectRef::new("scroll-42").unwrap()
            } else {
                ObjectRef::new(format!("action-parent-{sequence}")).unwrap()
            },
            containing_window_id: if matches!(
                stage,
                OwnedFirstSaveStage::SetDirectory
                    | OwnedFirstSaveStage::SetFilename
                    | OwnedFirstSaveStage::CommitSave
            ) {
                "save-panel-99".into()
            } else {
                scope.owner_window_id.clone()
            },
            parent_role: match stage {
                OwnedFirstSaveStage::EditReceiver => "AXScrollArea",
                OwnedFirstSaveStage::OpenSavePanel => "AXMenu",
                OwnedFirstSaveStage::SetDirectory
                | OwnedFirstSaveStage::SetFilename
                | OwnedFirstSaveStage::CommitSave => "AXSheet",
            }
            .into(),
            role: target_role,
            identifier: identifier.clone(),
            label: None,
            frame: action_frame,
            parent_children: vec![OwnedFirstSaveTargetChild {
                object_ref: action_ref,
                role: ax_role.into(),
                identifier,
                label: None,
                frame: action_frame,
            }],
            target_child_index: 0,
            parent_census_complete: true,
            enabled: true,
            secure: false,
            value_settable,
            press_action,
        };
        OwnedFirstSaveSourceProof {
            scope: scope.clone(),
            stage,
            read,
            target_ref: stage.target_ref().into(),
            document_format: OwnedFirstSaveDocumentFormatEvidence {
                document_format: OwnedFirstSaveDocumentFormat::PlainText,
                format_menu_census_complete: true,
                enabled_make_rich_text_item_count: 1,
                make_plain_text_item_count: 0,
            },
            action_target,
            fact,
        }
    }

    fn saved_document_proof(
        scope: &OwnedFirstSaveScope,
        sequence: u64,
        observed_ms: u64,
    ) -> OwnedFirstSaveSavedDocumentProof {
        let receiver = ObjectRef::new("receiver-42").unwrap();
        OwnedFirstSaveSavedDocumentProof {
            scope: scope.clone(),
            source_session_id: "source-session-first-save".into(),
            session_epoch: scope.session_epoch,
            snapshot_id: RequestId::new(format!("saved-document-source-{sequence}")).unwrap(),
            clock_domain: "mach_absolute".into(),
            identity_boundary: SourceIdentityBoundary {
                namespace: "22222222-2222-4222-8222-222222222222".into(),
                generation: 1,
            },
            source_sequence: sequence,
            observed_ms,
            valid_until_ms: observed_ms + 2_000,
            owner_process: scope.owner_process.clone(),
            owner_window_id: scope.owner_window_id.clone(),
            document_format: OwnedFirstSaveDocumentFormatEvidence {
                document_format: OwnedFirstSaveDocumentFormat::PlainText,
                format_menu_census_complete: true,
                enabled_make_rich_text_item_count: 1,
                make_plain_text_item_count: 0,
            },
            no_active_save_panel: true,
            receiver_object_ref: receiver.clone(),
            ax_document_path_sha256_before: scope.target_path_sha256.clone(),
            ax_document_path_sha256_after: scope.target_path_sha256.clone(),
            ax_document_read_before_ms: observed_ms + 1,
            ax_document_read_after_ms: observed_ms + 4,
            value_sha256: scope.requested_content_sha256.clone(),
            value_byte_count: scope.requested_content_byte_count,
            value_observed_ms: observed_ms + 3,
            application_focused_object_ref: receiver.clone(),
            system_focused_object_ref: receiver,
            scope_complete: true,
            observer_state: OwnedScopeObserverState::Continuous,
            secure: false,
        }
    }

    fn device_intent(authorization: &OwnedFirstSaveDeviceAuthorization) -> ActionIntent {
        let stage = authorization.grant.stage;
        let primitive = match stage {
            OwnedFirstSaveStage::EditReceiver => Primitive::AxAction {
                action: AxActionKind::SetValue {
                    value: authorization.requested_contents.clone().unwrap(),
                },
            },
            OwnedFirstSaveStage::OpenSavePanel | OwnedFirstSaveStage::CommitSave => {
                Primitive::AxAction {
                    action: AxActionKind::Press,
                }
            }
            OwnedFirstSaveStage::SetDirectory => Primitive::AxAction {
                action: AxActionKind::SetValue {
                    value: authorization
                        .target_path
                        .rsplit_once('/')
                        .unwrap()
                        .0
                        .to_owned(),
                },
            },
            OwnedFirstSaveStage::SetFilename => Primitive::AxAction {
                action: AxActionKind::SetValue {
                    value: authorization
                        .target_path
                        .rsplit('/')
                        .next()
                        .unwrap()
                        .to_owned(),
                },
            },
        };
        let grant = &authorization.grant;
        ActionIntent {
            intent_id: grant.intent_id.clone(),
            attempt_id: Some(grant.scope.attempt_id.to_string()),
            task_id: grant.scope.root_task_id.to_string(),
            task_revision: grant.scope.task_revision,
            root_epoch: grant.scope.root_epoch,
            session_epoch: grant.scope.session_epoch,
            execution_domain: ExecutionDomain::ForegroundNative,
            permit: PermitRef {
                id: "first-save-permit".into(),
                generation: 1,
            },
            surface: interaction_contracts::desktop::device::SurfaceRef {
                id: "main".into(),
                epoch: grant.scope.session_epoch,
            },
            target_ref: grant.source_proof.target_ref.clone(),
            binding_fingerprint: None,
            binding_proof: None,
            owned_document_proof: None,
            coordinate_space: CoordinateSpace::DisplayPoints,
            dependencies: std::collections::BTreeMap::from([("binding".into(), 1)]),
            evidence_id: grant.source_proof.read.snapshot_id.to_string(),
            latest_start_ms: grant.issued_ms + 50,
            duration_ms: 100,
            steps: vec![ScheduledPrimitive {
                offset_ms: 0,
                primitive,
            }],
        }
    }

    fn device_receipt(intent: &ActionIntent, status: ReceiptStatus, at_ms: u64) -> Receipt {
        let submitted_at_ms = at_ms + 10;
        let input_end_ms = at_ms + 20;
        let command_end_ms = at_ms + 30;
        Receipt {
            intent_id: intent.intent_id.clone(),
            attempt_id: intent.attempt_id.clone(),
            session_epoch: intent.session_epoch,
            status,
            reason_code: None,
            reason: None,
            submitted: vec![SubmittedAction::Native {
                at_ms: submitted_at_ms,
                primitive: intent.steps[0].primitive.clone(),
                cleanup: false,
            }],
            release_status: ReleaseStatus::NotNeeded,
            command_end_ms: Some(command_end_ms),
            input_end_ms: Some(input_end_ms),
            at_ms: at_ms + 40,
        }
    }

    #[test]
    fn known_edit_completion_advances_once_and_unknown_save_panel_is_terminal() {
        let scope = scope();
        let target_path = format!(
            "{}/{}",
            untitled_registration().output_directory,
            untitled_registration().document_name
        );
        let mut state = OwnedFirstSaveState::new(
            scope.clone(),
            untitled_registration(),
            target_path,
            CONTENT.into(),
        )
        .unwrap();

        assert_eq!(
            state.phase(),
            OwnedFirstSavePhase::AwaitingSource(OwnedFirstSaveStage::EditReceiver)
        );
        assert!(!state.promotion_complete());
        let first_authorization = state
            .accept_source_proof(
                source_proof(&scope, OwnedFirstSaveStage::EditReceiver, 1, 100),
                "grant-first-save-1".into(),
                "intent-first-save-1".into(),
                121,
                1_000,
            )
            .unwrap();
        assert_eq!(
            state.phase(),
            OwnedFirstSavePhase::AwaitingDeviceReceipt(OwnedFirstSaveStage::EditReceiver)
        );
        let first_intent = device_intent(&first_authorization);
        let first_receipt = device_receipt(&first_intent, ReceiptStatus::Completed, 121);
        state
            .accept_device_receipt(&first_intent, &first_receipt)
            .unwrap();
        assert_eq!(state.completed_receipts().len(), 1);
        assert_eq!(
            state.phase(),
            OwnedFirstSavePhase::AwaitingSource(OwnedFirstSaveStage::OpenSavePanel)
        );

        let second_proof = source_proof(&scope, OwnedFirstSaveStage::OpenSavePanel, 2, 180);
        let second_authorization = state
            .accept_source_proof(
                second_proof,
                "grant-first-save-2".into(),
                "intent-first-save-2".into(),
                201,
                1_000,
            )
            .unwrap();
        assert_eq!(
            second_authorization.grant.scope.attempt_id,
            first_authorization.grant.scope.attempt_id
        );
        assert_eq!(
            state.phase(),
            OwnedFirstSavePhase::AwaitingDeviceReceipt(OwnedFirstSaveStage::OpenSavePanel)
        );
        let second_intent = device_intent(&second_authorization);
        let second_receipt = device_receipt(&second_intent, ReceiptStatus::Completed, 201);
        state
            .accept_device_receipt(&second_intent, &second_receipt)
            .unwrap();
        assert_eq!(state.completed_receipts().len(), 2);
        let third_proof = source_proof(&scope, OwnedFirstSaveStage::SetDirectory, 3, 230);
        assert!(
            state
                .accept_source_proof(
                    third_proof.clone(),
                    "grant-at-prior-receipt-time".into(),
                    "intent-at-prior-receipt-time".into(),
                    241,
                    1_000,
                )
                .is_err()
        );
        let third_authorization = state
            .accept_source_proof(
                third_proof,
                "grant-first-save-3".into(),
                "intent-first-save-3".into(),
                242,
                1_000,
            )
            .unwrap();
        let third_intent = device_intent(&third_authorization);
        let unknown_receipt = device_receipt(&third_intent, ReceiptStatus::Unknown, 242);
        assert!(
            state
                .accept_device_receipt(&third_intent, &unknown_receipt)
                .is_err()
        );
        assert_eq!(state.phase(), OwnedFirstSavePhase::Terminal);
        assert!(state.is_terminal());
        assert!(!state.promotion_complete());
        assert_eq!(state.completed_receipts().len(), 2);
        assert!(
            state
                .accept_source_proof(
                    source_proof(&scope, OwnedFirstSaveStage::SetDirectory, 4, 300),
                    "grant-first-save-4".into(),
                    "intent-first-save-4".into(),
                    301,
                    1_000,
                )
                .is_err()
        );
    }

    #[test]
    fn promotion_is_not_file_backed_until_later_source_and_main_completion() {
        let scope = scope();
        let untitled = untitled_registration();
        let target_path = format!("{}/{}", untitled.output_directory, untitled.document_name);
        let mut state =
            OwnedFirstSaveState::new(scope.clone(), untitled.clone(), target_path, CONTENT.into())
                .unwrap();
        let observed_ms = [100, 180, 260, 340, 420];
        let issued_ms = [121, 201, 281, 361, 441];

        for (index, stage) in OwnedFirstSaveStage::ORDERED.into_iter().enumerate() {
            let authorization = state
                .accept_source_proof(
                    source_proof(&scope, stage, index as u64 + 1, observed_ms[index]),
                    format!("grant-promotion-{index}"),
                    format!("intent-promotion-{index}"),
                    issued_ms[index],
                    1_000,
                )
                .unwrap();
            let intent = device_intent(&authorization);
            let receipt = device_receipt(&intent, ReceiptStatus::Completed, issued_ms[index]);
            state.accept_device_receipt(&intent, &receipt).unwrap();
        }
        assert_eq!(state.completed_receipts().len(), 5);
        assert_eq!(
            state.phase(),
            OwnedFirstSavePhase::AwaitingSavedDocumentProof
        );
        assert!(!state.promotion_complete());
        assert!(state.take_promoted_registration().is_none());

        let challenge = state
            .accept_saved_document_proof(
                saved_document_proof(&scope, 6, 500),
                "challenge-first-save-engine-1".into(),
                520,
                1_520,
                520,
            )
            .unwrap();
        assert_eq!(
            state.phase(),
            OwnedFirstSavePhase::AwaitingPromotionCompletion
        );
        assert!(!state.promotion_complete());
        assert!(state.take_promoted_registration().is_none());

        let file_registration = OwnedDocumentRegistration {
            version: 1,
            registration_id: "33333333-3333-4333-8333-333333333333".into(),
            pid: scope.owner_process.pid,
            start_seconds: scope.owner_process.start_seconds,
            start_micros: scope.owner_process.start_micros,
            executable_path: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit".into(),
            bundle_id: "com.apple.TextEdit".into(),
            document_path: target_path_commitment_path(&untitled),
            document_sha256: scope.requested_content_sha256.clone(),
            document_dev: 1,
            document_ino: 3,
            directory_dev: untitled.directory_dev,
            directory_ino: untitled.directory_ino,
            issued_unix_ms: untitled.issued_unix_ms + 200,
        };
        let completion = OwnedFirstSavePromotionCompletion {
            scope: scope.clone(),
            challenge_id: challenge.challenge_id.clone(),
            receipt_chain_sha256: challenge.receipt_chain_sha256.clone(),
            registration: Box::new(file_registration),
            file_byte_count: scope.requested_content_byte_count,
        };
        let promoted = state
            .accept_promotion_completion(completion, 600, untitled.issued_unix_ms + 400)
            .unwrap();
        assert!(state.promotion_complete());
        assert_eq!(state.phase(), OwnedFirstSavePhase::Promoted);
        assert_eq!(
            promoted.document_path,
            target_path_commitment_path(&untitled)
        );
        assert!(state.take_promoted_registration().is_some());
        assert!(state.take_promoted_registration().is_none());
        state.terminate();
        assert_eq!(state.phase(), OwnedFirstSavePhase::Promoted);
    }

    fn target_path_commitment_path(registration: &OwnedUntitledDocumentRegistration) -> String {
        format!(
            "{}/{}",
            registration.output_directory, registration.document_name
        )
    }

    #[test]
    fn constructor_rejects_content_outside_the_frozen_root_commitment() {
        let registration = untitled_registration();
        let state = OwnedFirstSaveState::new(
            scope(),
            registration.clone(),
            format!(
                "{}/{}",
                registration.output_directory, registration.document_name
            ),
            "different root content".into(),
        );
        assert!(state.is_err());
    }
}
