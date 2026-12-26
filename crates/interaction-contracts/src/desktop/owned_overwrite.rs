//! Closed, attempt-bound contract for overwriting one frozen disposable
//! TextEdit file (TEXTEDIT-11..20).
//!
//! This route is deliberately separate from the absent-file first-save flow.
//! Main keeps raw paths, requested contents, filesystem identities and file
//! versions private. Source contributes only its existing typed owned-document
//! proof; every Device operation is bound to a one-shot stage grant.

use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::device::{
    ActionIntent, CoordinateSpace, Receipt, ReceiptStatus, ReleaseStatus, SubmittedAction,
};
use super::domain::ExecutionDomain;
use super::effect::EffectClass;
use super::ids::{AttemptId, DecisionId, RootTaskId};
use super::operator::{ConfirmationKind, ConfirmationRequest, ConfirmationResult};
use super::owned_file_scope::{
    AllowedOwnedDocumentScope, OwnedDocumentInitialState,
};
use super::owned_input::OwnedDocumentBindingProof;
use super::owned_registration::OwnedDocumentRegistration;
use super::primitive::{AxActionKind, Primitive};
use super::require_nonempty;
use super::source::KernelProcessIdentity;
use super::task::FrozenTaskProfile;

pub const MAX_OWNED_OVERWRITE_CONTENT_BYTES: usize = 2_048;
pub const MAX_OWNED_OVERWRITE_GRANT_TTL_MS: u64 = 1_500;
pub const MAX_OWNED_OVERWRITE_SOURCE_AGE_MS: u64 = 2_000;
pub const OWNED_OVERWRITE_EFFECT_SKILL: &str = "ui.owned_document_overwrite";
pub const TARGET_PATH_COMMITMENT_DOMAIN: &[u8] =
    b"computer-use-owned-overwrite-target-v1\n";
pub const TARGET_DIRECTORY_COMMITMENT_DOMAIN: &[u8] =
    b"computer-use-owned-overwrite-directory-v1\n";

const TEXTEDIT_SUITE: &str = "textedit";
const TEXTEDIT_PREFIX: &str = "TEXTEDIT-";
const DOCUMENT_PREFIX: &str = "cu-mvp-textedit-";
const DOCUMENT_SUFFIX: &str = ".txt";
const MAX_ID_BYTES: usize = 256;
const MAX_PATH_BYTES: usize = 4_096;
const MAX_CLOCK_DOMAIN_BYTES: usize = 128;

/// The only operations in an existing-file overwrite transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OwnedDocumentOverwriteStage {
    EditReceiver,
    SaveDocument,
}

impl OwnedDocumentOverwriteStage {
    pub fn effect_class(self) -> EffectClass {
        match self {
            Self::EditReceiver => EffectClass::Destructive,
            Self::SaveDocument => EffectClass::Commit,
        }
    }
}

/// The actual Root-bound Effect confirmation and approved answer. The stable
/// profile correlation key is derived from `task_id`; it is not carried here
/// and cannot be supplied by a caller as permission.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteConfirmation {
    pub root_task_id: RootTaskId,
    pub task_revision: u64,
    pub root_epoch: u64,
    pub decision_id: DecisionId,
    pub request: Box<ConfirmationRequest>,
    pub result: Box<ConfirmationResult>,
    pub observed_ms: u64,
}

impl OwnedDocumentOverwriteConfirmation {
    pub fn validate_for(
        &self,
        root_task_id: &RootTaskId,
        task_revision: u64,
        root_epoch: u64,
        target_file_name: &str,
    ) -> Result<(), String> {
        self.request.validate()?;
        let ConfirmationKind::Effect { action } = &self.request.kind else {
            return Err("owned overwrite requires an actual Effect confirmation".into());
        };
        let expected_confirmation_id = format!(
            "conf-{}-{}",
            self.root_task_id.as_str(),
            self.decision_id.as_str()
        );
        if self.root_task_id != *root_task_id
            || self.request.root_task_id != *root_task_id
            || self.task_revision != task_revision
            || self.request.task_revision != task_revision
            || self.root_epoch != root_epoch
            || self.observed_ms == 0
            || self.request.confirmation_id != self.result.confirmation_id
            || self.request.confirmation_id.as_str() != expected_confirmation_id
            || !self.result.approved
            || self.decision_id.as_str().trim().is_empty()
            || action.skill != OWNED_OVERWRITE_EFFECT_SKILL
            || action.target_label != target_file_name
            || action.effect_class != EffectClass::Destructive
            || action.description.trim().is_empty()
            || action.description.len() > 1_024
            || action.description.chars().any(char::is_control)
        {
            return Err("overwrite approval does not match the exact destructive Effect confirmation".into());
        }
        Ok(())
    }
}

/// Exact Main-owned target and its initial state, bound to one confirmed Root
/// and one Attempt. It contains commitments and identity numbers, never raw
/// requested text or raw filesystem paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteScope {
    pub root_task_id: RootTaskId,
    pub task_revision: u64,
    pub root_epoch: u64,
    pub attempt_id: AttemptId,
    pub session_epoch: u64,
    pub task_id: String,
    pub registration_id: String,
    pub owner_process: KernelProcessIdentity,
    pub clock_domain: String,
    pub target_file_name: String,
    #[schemars(length(min = 64, max = 64))]
    pub target_path_sha256: String,
    #[schemars(length(min = 64, max = 64))]
    pub target_directory_sha256: String,
    #[schemars(length(min = 64, max = 64))]
    pub initial_file_sha256: String,
    #[schemars(range(min = 1, max = 2048))]
    pub initial_file_byte_count: u32,
    #[schemars(range(min = 1))]
    pub initial_file_dev: u64,
    #[schemars(range(min = 1))]
    pub initial_file_ino: u64,
    #[schemars(range(min = 1))]
    pub directory_dev: u64,
    #[schemars(range(min = 1))]
    pub directory_ino: u64,
    #[schemars(range(min = 1, max = 2048))]
    pub requested_content_byte_count: u32,
    #[schemars(length(min = 64, max = 64))]
    pub requested_content_sha256: String,
    pub initial_file_observed_ms: u64,
    pub confirmation: Box<OwnedDocumentOverwriteConfirmation>,
}

impl OwnedDocumentOverwriteScope {
    /// Construct from a fresh Source read, Main's real initial-file stat/hash,
    /// the frozen public scope and an actual approved Effect request/result.
    #[allow(clippy::too_many_arguments)]
    pub fn new_for_confirmed_profile(
        root_task_id: RootTaskId,
        task_revision: u64,
        root_epoch: u64,
        attempt_id: AttemptId,
        profile: &FrozenTaskProfile,
        allowed_scope: &AllowedOwnedDocumentScope,
        registration: &OwnedDocumentRegistration,
        requested_contents: &str,
        source_proof: &OwnedDocumentBindingProof,
        initial_file_version: &OwnedDocumentOverwriteFileVersion,
        confirmation: OwnedDocumentOverwriteConfirmation,
    ) -> Result<Self, String> {
        profile.validate()?;
        registration.validate_identity()?;
        source_proof.validate()?;
        initial_file_version.validate_observed()?;
        validate_overwrite_profile(profile)?;
        allowed_scope.validate_for_profile(profile, &allowed_scope.output_directory)?;
        validate_overwrite_confirmation(
            &confirmation,
            &root_task_id,
            task_revision,
            root_epoch,
            &allowed_scope.file_name,
        )?;
        validate_requested_contents(requested_contents)?;

        let expected_path = format!("{}/{}", allowed_scope.output_directory, allowed_scope.file_name);
        let expected_directory = allowed_scope.output_directory.as_str();
        let (requested_content_sha256, requested_content_byte_count) =
            content_commitment(requested_contents)?;
        let scope = Self {
            root_task_id,
            task_revision,
            root_epoch,
            attempt_id,
            session_epoch: source_proof.session_epoch,
            task_id: profile.task_id.clone(),
            registration_id: registration.registration_id.clone(),
            owner_process: registration.process_identity(),
            clock_domain: source_proof.receiver.provenance.clock_domain.clone(),
            target_file_name: allowed_scope.file_name.clone(),
            target_path_sha256: path_commitment(&expected_path),
            target_directory_sha256: directory_commitment(expected_directory),
            initial_file_sha256: registration.document_sha256.clone(),
            initial_file_byte_count: initial_file_version.content_byte_count,
            initial_file_dev: registration.document_dev,
            initial_file_ino: registration.document_ino,
            directory_dev: registration.directory_dev,
            directory_ino: registration.directory_ino,
            requested_content_byte_count,
            requested_content_sha256,
            initial_file_observed_ms: initial_file_version.observed_ms,
            confirmation: Box::new(confirmation),
        };
        scope.validate()?;
        scope.validate_for_profile(profile, allowed_scope, registration)?;
        scope.validate_source_proof(source_proof)?;
        scope.validate_file_version(initial_file_version, false)?;
        if source_proof.snapshot_observed_ms < scope.confirmation.observed_ms {
            return Err("initial overwrite Source proof predates the approved Effect confirmation".into());
        }
        if registration.document_path != expected_path
            || registration.document_sha256 != scope.initial_file_sha256
            || registration.document_dev != scope.initial_file_dev
            || registration.document_ino != scope.initial_file_ino
            || registration.directory_dev != scope.directory_dev
            || registration.directory_ino != scope.directory_ino
        {
            return Err("initial file proof differs from Main's exact frozen registration".into());
        }
        let readback = source_proof
            .receiver
            .value_readback
            .as_ref()
            .ok_or("initial Source proof lacks a complete text value readback")?;
        if readback.sha256 != scope.initial_file_sha256
            || readback.utf8_byte_count != scope.initial_file_byte_count
        {
            return Err("initial Source value differs from the registered disposable file".into());
        }
        Ok(scope)
    }

    pub fn validate(&self) -> Result<(), String> {
        self.owner_process.validate()?;
        validate_overwrite_task_id(&self.task_id)?;
        validate_id("overwrite registration id", &self.registration_id)?;
        validate_id("overwrite target filename", &self.target_file_name)?;
        validate_clock_domain(&self.clock_domain)?;
        validate_sha256("overwrite target path commitment", &self.target_path_sha256)?;
        validate_sha256("overwrite directory commitment", &self.target_directory_sha256)?;
        validate_sha256("overwrite initial file digest", &self.initial_file_sha256)?;
        validate_sha256("overwrite requested content digest", &self.requested_content_sha256)?;
        let expected_leaf = overwrite_document_name(&self.task_id)?;
        if self.target_file_name != expected_leaf
            || self.task_revision == 0
            || self.root_epoch == 0
            || self.session_epoch == 0
            || self.requested_content_byte_count == 0
            || self.requested_content_byte_count as usize > MAX_OWNED_OVERWRITE_CONTENT_BYTES
            || self.initial_file_byte_count == 0
            || self.initial_file_byte_count as usize > MAX_OWNED_OVERWRITE_CONTENT_BYTES
            || self.initial_file_dev == 0
            || self.initial_file_ino == 0
            || self.directory_ino == 0
            || self.initial_file_observed_ms == 0
        {
            return Err("invalid frozen TextEdit overwrite scope".into());
        }
        self.confirmation.validate_for(
            &self.root_task_id,
            self.task_revision,
            self.root_epoch,
            &self.target_file_name,
        )?;
        Ok(())
    }

    pub fn validate_for_profile(
        &self,
        profile: &FrozenTaskProfile,
        allowed_scope: &AllowedOwnedDocumentScope,
        registration: &OwnedDocumentRegistration,
    ) -> Result<(), String> {
        profile.validate()?;
        validate_overwrite_profile(profile)?;
        allowed_scope.validate_for_profile(profile, &allowed_scope.output_directory)?;
        registration.validate_identity()?;
        let expected_path = format!("{}/{}", allowed_scope.output_directory, allowed_scope.file_name);
        if self.task_id != profile.task_id
            || self.target_file_name != allowed_scope.file_name
            || allowed_scope.initial_state != OwnedDocumentInitialState::ExistingDisposableOverwriteConfirmation
            || registration.document_path != expected_path
            || registration.registration_id != self.registration_id
            || registration.process_identity() != self.owner_process
            || registration.document_sha256 != self.initial_file_sha256
            || registration.document_dev != self.initial_file_dev
            || registration.document_ino != self.initial_file_ino
            || registration.directory_dev != self.directory_dev
            || registration.directory_ino != self.directory_ino
            || self.target_path_sha256 != path_commitment(&expected_path)
            || self.target_directory_sha256 != directory_commitment(&allowed_scope.output_directory)
        {
            return Err("overwrite scope differs from its frozen profile or Main registration".into());
        }
        Ok(())
    }

    pub fn validate_source_proof(
        &self,
        proof: &OwnedDocumentBindingProof,
    ) -> Result<(), String> {
        proof.validate()?;
        if proof.session_epoch != self.session_epoch
            || proof.receiver.registration_id != self.registration_id
            || proof.receiver.process != self.owner_process
            || proof.receiver.provenance.clock_domain != self.clock_domain
        {
            return Err("overwrite Source proof differs from its frozen session or registration".into());
        }
        Ok(())
    }

    pub fn validate_registration(
        &self,
        registration: &OwnedDocumentRegistration,
    ) -> Result<(), String> {
        registration.validate_identity()?;
        self.validate()?;
        let parent = registration
            .document_path
            .rsplit_once('/')
            .map(|(parent, _)| parent)
            .ok_or("overwrite registration has no parent directory")?;
        let leaf = registration
            .document_path
            .rsplit('/')
            .next()
            .ok_or("overwrite registration has no target leaf")?;
        if registration.registration_id != self.registration_id
            || registration.process_identity() != self.owner_process
            || registration.document_sha256 != self.initial_file_sha256
            || registration.document_dev != self.initial_file_dev
            || registration.document_ino != self.initial_file_ino
            || registration.directory_dev != self.directory_dev
            || registration.directory_ino != self.directory_ino
            || leaf != self.target_file_name
            || path_commitment(&registration.document_path) != self.target_path_sha256
            || directory_commitment(parent) != self.target_directory_sha256
        {
            return Err("overwrite scope differs from its private Main registration".into());
        }
        Ok(())
    }

    pub fn initial_file_version(&self) -> OwnedDocumentOverwriteFileVersion {
        OwnedDocumentOverwriteFileVersion {
            target_path_sha256: self.target_path_sha256.clone(),
            directory_dev: self.directory_dev,
            directory_ino: self.directory_ino,
            file_dev: self.initial_file_dev,
            file_ino: self.initial_file_ino,
            content_sha256: self.initial_file_sha256.clone(),
            content_byte_count: self.initial_file_byte_count,
            observed_ms: self.initial_file_observed_ms,
        }
    }

    pub fn scenario_confirmation_id(&self) -> String {
        overwrite_scenario_confirmation_id(&self.task_id)
            .expect("validated overwrite scope has a supported task id")
    }

    pub fn validate_file_version(
        &self,
        file_version: &OwnedDocumentOverwriteFileVersion,
        final_saved: bool,
    ) -> Result<(), String> {
        file_version.validate_observed()?;
        if file_version.target_path_sha256 != self.target_path_sha256
            || file_version.directory_dev != self.directory_dev
            || file_version.directory_ino != self.directory_ino
        {
            return Err("overwrite file version escaped its frozen path or directory".into());
        }
        if final_saved {
            if file_version.content_sha256 != self.requested_content_sha256
                || file_version.content_byte_count != self.requested_content_byte_count
            {
                return Err("final overwrite file version differs from requested content".into());
            }
        } else if file_version.content_sha256 == self.initial_file_sha256 {
            if file_version.file_dev != self.initial_file_dev
                || file_version.file_ino != self.initial_file_ino
                || file_version.content_byte_count != self.initial_file_byte_count
            {
                return Err("initial overwrite file identity changed without requested content".into());
            }
        } else if file_version.content_sha256 != self.requested_content_sha256
            || file_version.content_byte_count != self.requested_content_byte_count
        {
            return Err("overwrite file version contains an unapproved content state".into());
        }
        Ok(())
    }
}

/// Main's real filesystem observation, captured after the exact known receipt
/// named by its stage receipt. This is what allows an authorized TextEdit atomic
/// replacement to be tracked without accepting any third file identity/content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteFileVersion {
    #[schemars(length(min = 64, max = 64))]
    pub target_path_sha256: String,
    #[schemars(range(min = 1))]
    pub directory_dev: u64,
    #[schemars(range(min = 1))]
    pub directory_ino: u64,
    #[schemars(range(min = 1))]
    pub file_dev: u64,
    #[schemars(range(min = 1))]
    pub file_ino: u64,
    #[schemars(length(min = 64, max = 64))]
    pub content_sha256: String,
    #[schemars(range(min = 1, max = 2048))]
    pub content_byte_count: u32,
    pub observed_ms: u64,
}

impl OwnedDocumentOverwriteFileVersion {
    pub fn validate_observed(&self) -> Result<(), String> {
        validate_sha256("overwrite file target commitment", &self.target_path_sha256)?;
        validate_sha256("overwrite file content digest", &self.content_sha256)?;
        if self.directory_ino == 0
            || self.file_ino == 0
            || self.observed_ms == 0
            || self.content_byte_count == 0
            || self.content_byte_count as usize > MAX_OWNED_OVERWRITE_CONTENT_BYTES
        {
            return Err("invalid Main-owned overwrite file version observation".into());
        }
        Ok(())
    }
}

/// One Source proof and one stage-specific Device operation authorization.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteOneShotGrant {
    pub scope: Box<OwnedDocumentOverwriteScope>,
    pub stage: OwnedDocumentOverwriteStage,
    pub effect_class: EffectClass,
    pub grant_id: String,
    pub intent_id: String,
    pub source_proof: Box<OwnedDocumentBindingProof>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_stage: Option<Box<OwnedDocumentOverwriteStageReceipt>>,
    pub issued_ms: u64,
    pub expires_ms: u64,
}

impl OwnedDocumentOverwriteOneShotGrant {
    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        self.scope.validate_source_proof(&self.source_proof)?;
        self.source_proof
            .receiver
            .value_readback
            .as_ref()
            .ok_or("overwrite Source proof lacks a complete value readback")?;
        validate_id("overwrite grant id", &self.grant_id)?;
        validate_id("overwrite intent id", &self.intent_id)?;
        if self.effect_class != self.stage.effect_class()
            || self.issued_ms == 0
            || self.expires_ms <= self.issued_ms
            || self.expires_ms - self.issued_ms > MAX_OWNED_OVERWRITE_GRANT_TTL_MS
            || self.expires_ms > self.source_proof.receiver.provenance.valid_until_ms
            || self.issued_ms < self.scope.confirmation.observed_ms
            || self.issued_ms < self.scope.initial_file_observed_ms
            || self.source_proof.snapshot_observed_ms < self.scope.confirmation.observed_ms
        {
            return Err("overwrite grant is stale, overlong or not bound to the actual approval".into());
        }
        let readback = self
            .source_proof
            .receiver
            .value_readback
            .as_ref()
            .expect("value readback checked above");
        match self.stage {
            OwnedDocumentOverwriteStage::EditReceiver => {
                if self.previous_stage.is_some()
                    || readback.sha256 != self.scope.initial_file_sha256
                {
                    return Err("overwrite edit grant lacks the original registered file state".into());
                }
            }
            OwnedDocumentOverwriteStage::SaveDocument => {
                let previous = self
                    .previous_stage
                    .as_deref()
                    .ok_or("overwrite Save grant lacks its completed EditReceiver stage")?;
                previous.validate()?;
                if previous.stage != OwnedDocumentOverwriteStage::EditReceiver
                    || previous.effect_class != EffectClass::Destructive
                    || previous.scope.as_ref() != self.scope.as_ref()
                    || readback.sha256 != self.scope.requested_content_sha256
                    || readback.utf8_byte_count != self.scope.requested_content_byte_count
                    || !previous.source_proof.same_instance(&self.source_proof)
                    || self.source_proof.snapshot_observed_ms
                        <= previous.receipt.input_end_ms.unwrap_or(previous.receipt.at_ms)
                {
                    return Err("overwrite Save grant lacks a fresh completed edit and requested-value proof".into());
                }
            }
        }
        self.source_proof
            .validate_at(self.issued_ms, MAX_OWNED_OVERWRITE_SOURCE_AGE_MS)?;
        if self.stage == OwnedDocumentOverwriteStage::SaveDocument {
            let previous = self.previous_stage.as_deref().expect("checked above");
            self.scope.validate_file_version(&previous.file_version, false)?;
        }
        Ok(())
    }

    pub fn validate_at(&self, now_ms: u64) -> Result<(), String> {
        self.validate()?;
        self.source_proof
            .validate_at(now_ms, MAX_OWNED_OVERWRITE_SOURCE_AGE_MS)?;
        if now_ms < self.issued_ms || now_ms >= self.expires_ms {
            return Err("overwrite grant is expired or from the future".into());
        }
        Ok(())
    }
}

/// One completed Device stage, the Source proof used to issue it, and Main's
/// observed file version after that known receipt.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteStageReceipt {
    pub scope: Box<OwnedDocumentOverwriteScope>,
    pub stage: OwnedDocumentOverwriteStage,
    pub effect_class: EffectClass,
    pub grant_id: String,
    pub intent_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_intent_id: Option<String>,
    pub grant_issued_ms: u64,
    pub grant_expires_ms: u64,
    pub input_begin_ms: u64,
    pub input_end_ms: u64,
    pub source_proof: Box<OwnedDocumentBindingProof>,
    pub receipt: Box<Receipt>,
    pub file_version: OwnedDocumentOverwriteFileVersion,
}

impl OwnedDocumentOverwriteStageReceipt {
    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        self.scope.validate_source_proof(&self.source_proof)?;
        self.file_version.validate_observed()?;
        let receipt = &self.receipt;
        validate_id("overwrite stage grant id", &self.grant_id)?;
        validate_id("overwrite stage intent id", &self.intent_id)?;
        let input_end_ms = receipt
            .input_end_ms
            .ok_or("overwrite completed receipt lacks actual input_end_ms")?;
        let command_end_ms = receipt
            .command_end_ms
            .ok_or("overwrite completed receipt lacks actual command_end_ms")?;
        let submitted = receipt.submitted.as_slice();
        let primitive = match submitted {
            [SubmittedAction::Native { primitive, cleanup: false, at_ms }] => {
                if *at_ms != self.input_begin_ms
                    || *at_ms < self.scope.confirmation.observed_ms
                    || *at_ms < self.grant_issued_ms
                    || *at_ms >= self.grant_expires_ms
                    || *at_ms > input_end_ms
                    || input_end_ms > command_end_ms
                    || command_end_ms > receipt.at_ms
                    || command_end_ms > self.grant_expires_ms
                    || command_end_ms > self.source_proof.receiver.provenance.valid_until_ms
                    || receipt.at_ms > self.file_version.observed_ms
                    || self.input_end_ms != input_end_ms
                    || self.grant_expires_ms <= self.grant_issued_ms
                    || self.grant_expires_ms - self.grant_issued_ms
                        > MAX_OWNED_OVERWRITE_GRANT_TTL_MS
                    || self.source_proof.snapshot_observed_ms > *at_ms
                    || self.source_proof.snapshot_observed_ms
                        < self.scope.confirmation.observed_ms
                {
                    return Err("overwrite input preceded its actual Effect approval".into());
                }
                primitive
            }
            _ => return Err("overwrite stage receipt must contain one exact native action".into()),
        };
        let expected_content = match (self.stage, primitive) {
            (
                OwnedDocumentOverwriteStage::EditReceiver,
                Primitive::AxAction {
                    action: AxActionKind::SetValue { value },
                },
            ) => value.as_str(),
            (
                OwnedDocumentOverwriteStage::SaveDocument,
                Primitive::AxAction {
                    action: AxActionKind::SaveOwnedDocument { expected_value },
                },
            ) => expected_value.as_str(),
            _ => return Err("overwrite stage receipt used the wrong primitive".into()),
        };
        let (expected_hash, expected_bytes) = content_commitment(expected_content)?;
        if self.effect_class != self.stage.effect_class()
            || receipt.intent_id != self.intent_id
            || expected_hash != self.scope.requested_content_sha256
            || expected_bytes != self.scope.requested_content_byte_count
            || receipt.status != ReceiptStatus::Completed
            || !matches!(
                receipt.release_status,
                ReleaseStatus::NotNeeded | ReleaseStatus::Released
            )
            || receipt.attempt_id.as_deref() != Some(self.scope.attempt_id.as_str())
            || receipt.session_epoch != self.scope.session_epoch
            || receipt.intent_id.trim().is_empty()
        {
            return Err("overwrite stage receipt is not a matching completed action".into());
        }
        match self.stage {
            OwnedDocumentOverwriteStage::EditReceiver => {
                let readback = self
                    .source_proof
                    .receiver
                    .value_readback
                    .as_ref()
                    .ok_or("overwrite edit receipt lacks initial Source readback")?;
                if readback.sha256 != self.scope.initial_file_sha256
                    || readback.utf8_byte_count != self.scope.initial_file_byte_count
                    || self.previous_intent_id.is_some()
                {
                    return Err("overwrite edit receipt lacks the original pre-input proof or a later file version".into());
                }
                self.scope.validate_file_version(&self.file_version, false)?;
            }
            OwnedDocumentOverwriteStage::SaveDocument => {
                let readback = self
                    .source_proof
                    .receiver
                    .value_readback
                    .as_ref()
                    .ok_or("overwrite Save receipt lacks requested Source readback")?;
                if readback.sha256 != self.scope.requested_content_sha256
                    || readback.utf8_byte_count != self.scope.requested_content_byte_count
                    || self.previous_intent_id.is_none()
                {
                    return Err("overwrite Save receipt lacks requested-value readback or a later file version".into());
                }
                self.scope.validate_file_version(&self.file_version, true)?;
            }
        }
        Ok(())
    }
}

/// Ordered business proof for the two-stage overwrite transaction.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteReceiptChain {
    pub scope: Box<OwnedDocumentOverwriteScope>,
    pub edit_receiver: Box<OwnedDocumentOverwriteStageReceipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_document: Option<Box<OwnedDocumentOverwriteStageReceipt>>,
}

impl OwnedDocumentOverwriteReceiptChain {
    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        self.edit_receiver.validate()?;
        if self.edit_receiver.scope.as_ref() != self.scope.as_ref()
            || self.edit_receiver.stage != OwnedDocumentOverwriteStage::EditReceiver
            || self.edit_receiver.effect_class != EffectClass::Destructive
        {
            return Err("overwrite receipt chain lacks its exact destructive edit stage".into());
        }
        if let Some(save) = self.save_document.as_deref() {
            save.validate()?;
            if save.scope.as_ref() != self.scope.as_ref()
                || save.stage != OwnedDocumentOverwriteStage::SaveDocument
                || save.effect_class != EffectClass::Commit
                || save.previous_intent_id.as_deref()
                    != Some(self.edit_receiver.intent_id.as_str())
                || !self.edit_receiver.source_proof.same_instance(&save.source_proof)
                || save.source_proof.snapshot_observed_ms
                    <= self.edit_receiver.receipt.input_end_ms.unwrap_or(self.edit_receiver.receipt.at_ms)
            {
                return Err("overwrite receipt chain has a mismatched or stale Save stage".into());
            }
        }
        Ok(())
    }
}

/// Typed Host-to-Device request for one exact overwrite stage.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteExecutionRequest {
    pub grant: Box<OwnedDocumentOverwriteOneShotGrant>,
    pub intent: Box<ActionIntent>,
    pub acked_stop_seq: u64,
}

impl OwnedDocumentOverwriteExecutionRequest {
    pub fn validate(&self) -> Result<(), String> {
        self.grant.validate()?;
        self.intent.validate()?;
        let grant = &self.grant;
        let scope = &grant.scope;
        let intent = &self.intent;
        let end = intent
            .latest_start_ms
            .checked_add(intent.duration_ms)
            .ok_or("overwrite intent deadline overflow")?;
        if intent.intent_id != grant.intent_id
            || intent.task_id != scope.root_task_id.as_str()
            || intent.task_revision != scope.task_revision
            || intent.root_epoch != scope.root_epoch
            || intent.attempt_id.as_deref() != Some(scope.attempt_id.as_str())
            || intent.session_epoch != scope.session_epoch
            || intent.execution_domain != ExecutionDomain::ForegroundNative
            || intent.target_ref != grant.source_proof.binding.as_str()
            || intent.evidence_id != grant.source_proof.receiver.provenance.snapshot_id.as_str()
            || intent.binding_proof.is_some()
            || intent.owned_document_proof.as_deref() != Some(grant.source_proof.as_ref())
            || intent.binding_fingerprint.is_some()
            || intent.coordinate_space != CoordinateSpace::DisplayPoints
            || intent.latest_start_ms < grant.issued_ms
            || end > grant.expires_ms
            || end > grant.source_proof.receiver.provenance.valid_until_ms
            || intent.steps.len() != 1
            || intent.steps[0].offset_ms != 0
        {
            return Err("overwrite intent differs from its exact stage grant".into());
        }
        let expected = match (&grant.stage, &intent.steps[0].primitive) {
            (
                OwnedDocumentOverwriteStage::EditReceiver,
                Primitive::AxAction {
                    action: AxActionKind::SetValue { value },
                },
            ) => value,
            (
                OwnedDocumentOverwriteStage::SaveDocument,
                Primitive::AxAction {
                    action: AxActionKind::SaveOwnedDocument { expected_value },
                },
            ) => expected_value,
            _ => return Err("overwrite intent uses the wrong primitive for its stage".into()),
        };
        let (hash, bytes) = content_commitment(expected)?;
        if hash != scope.requested_content_sha256
            || bytes != scope.requested_content_byte_count
        {
            return Err("overwrite intent differs from the requested content or Stop fence".into());
        }
        if grant.stage == OwnedDocumentOverwriteStage::EditReceiver {
            OwnedDocumentBindingProof::validate_setter_value(expected)?;
        }
        Ok(())
    }

    pub fn validate_for_authorization(
        &self,
        authorization: &OwnedDocumentOverwriteDeviceAuthorization,
    ) -> Result<(), String> {
        self.validate()?;
        authorization.validate()?;
        if self.grant.as_ref() != authorization.grant.as_ref() {
            return Err("overwrite execution differs from its Main-issued authorization".into());
        }
        let expected = match &self.intent.steps[0].primitive {
            Primitive::AxAction {
                action: AxActionKind::SetValue { value },
            } => value,
            Primitive::AxAction {
                action: AxActionKind::SaveOwnedDocument { expected_value },
            } => expected_value,
            _ => return Err("overwrite execution has no authorized document action".into()),
        };
        if expected != &authorization.requested_contents {
            return Err("overwrite action text differs from the private Main bootstrap".into());
        }
        Ok(())
    }
}

/// Main's sanitized acknowledgement that it installed the private one-shot
/// Device authorization for this exact Host grant and intent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteAuthorizationResult {
    pub grant_id: String,
    pub intent_id: String,
    pub authorized_ms: u64,
}

impl OwnedDocumentOverwriteAuthorizationResult {
    pub fn validate(&self) -> Result<(), String> {
        validate_id("overwrite authorized grant id", &self.grant_id)?;
        validate_id("overwrite authorized intent id", &self.intent_id)?;
        if self.authorized_ms == 0 {
            return Err("overwrite authorization time must be positive".into());
        }
        Ok(())
    }

    pub fn validate_for(&self, request: &OwnedDocumentOverwriteExecutionRequest) -> Result<(), String> {
        request.validate()?;
        self.validate()?;
        if self.grant_id != request.grant.grant_id
            || self.intent_id != request.intent.intent_id
            || self.authorized_ms < request.grant.issued_ms
            || self.authorized_ms >= request.grant.expires_ms
        {
            return Err("Main authorization acknowledgement differs from its exact overwrite request".into());
        }
        Ok(())
    }
}

/// Host forwards the actual Device receipt to Main after the authorization
/// round trip. Main consumes the cached one-shot authorization and performs
/// its real post-receipt filesystem check before returning a stage receipt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteReceiptRequest {
    pub grant_id: String,
    pub intent_id: String,
    pub receipt: Box<Receipt>,
}

impl OwnedDocumentOverwriteReceiptRequest {
    pub fn validate(&self) -> Result<(), String> {
        validate_id("overwrite receipt grant id", &self.grant_id)?;
        validate_id("overwrite receipt intent id", &self.intent_id)?;
        self.receipt.validate()
    }

    pub fn validate_for(
        &self,
        request: &OwnedDocumentOverwriteExecutionRequest,
        authorization: &OwnedDocumentOverwriteAuthorizationResult,
    ) -> Result<(), String> {
        authorization.validate_for(request)?;
        self.validate()?;
        if self.grant_id != request.grant.grant_id
            || self.intent_id != request.intent.intent_id
            || self.receipt.intent_id != self.intent_id
            || self.receipt.attempt_id.as_deref()
                != request.intent.attempt_id.as_deref()
            || self.receipt.session_epoch != request.intent.session_epoch
        {
            return Err("Device receipt differs from its authorized overwrite intent".into());
        }
        Ok(())
    }
}

/// Main-private startup facts; never part of a model request or UI projection.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteBootstrap {
    pub registration: Box<OwnedDocumentRegistration>,
    pub requested_contents: String,
}

impl fmt::Debug for OwnedDocumentOverwriteBootstrap {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("OwnedDocumentOverwriteBootstrap([redacted])")
    }
}

impl OwnedDocumentOverwriteBootstrap {
    pub fn validate(&self) -> Result<(), String> {
        self.registration.validate_identity()?;
        validate_requested_contents(&self.requested_contents)?;
        Ok(())
    }

    pub fn authorization(
        &self,
        grant: &OwnedDocumentOverwriteOneShotGrant,
    ) -> Result<OwnedDocumentOverwriteDeviceAuthorization, String> {
        self.validate()?;
        grant.validate()?;
        grant.scope.validate_registration(&self.registration)?;
        let (hash, byte_count) = content_commitment(&self.requested_contents)?;
        if hash != grant.scope.requested_content_sha256
            || byte_count != grant.scope.requested_content_byte_count
        {
            return Err("overwrite contents differ from the frozen Main bootstrap".into());
        }
        let file_version = match grant.stage {
            OwnedDocumentOverwriteStage::EditReceiver => grant.scope.initial_file_version(),
            OwnedDocumentOverwriteStage::SaveDocument => grant
                .previous_stage
                .as_deref()
                .ok_or("overwrite Save authorization lacks its previous edit receipt")?
                .file_version
                .clone(),
        };
        grant.scope.validate_file_version(&file_version, false)?;
        let authorization = OwnedDocumentOverwriteDeviceAuthorization {
            grant: Box::new(grant.clone()),
            target_path: self.registration.document_path.clone(),
            requested_contents: self.requested_contents.clone(),
            registration: self.registration.clone(),
            file_version,
        };
        authorization.validate()?;
        Ok(authorization)
    }
}

/// Private Main-to-Device proof for one stage. Raw path and contents never
/// appear in Source evidence, public Root scope, or model messages.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentOverwriteDeviceAuthorization {
    pub grant: Box<OwnedDocumentOverwriteOneShotGrant>,
    pub target_path: String,
    pub requested_contents: String,
    pub registration: Box<OwnedDocumentRegistration>,
    pub file_version: OwnedDocumentOverwriteFileVersion,
}

impl fmt::Debug for OwnedDocumentOverwriteDeviceAuthorization {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("OwnedDocumentOverwriteDeviceAuthorization([redacted])")
    }
}

impl OwnedDocumentOverwriteDeviceAuthorization {
    pub fn validate(&self) -> Result<(), String> {
        self.grant.validate()?;
        self.registration.validate_identity()?;
        self.grant.scope.validate_registration(&self.registration)?;
        self.grant
            .scope
            .validate_file_version(&self.file_version, false)?;
        let (hash, byte_count) = content_commitment(&self.requested_contents)?;
        if self.target_path != self.registration.document_path
            || path_commitment(&self.target_path) != self.grant.scope.target_path_sha256
            || hash != self.grant.scope.requested_content_sha256
            || byte_count != self.grant.scope.requested_content_byte_count
        {
            return Err("private overwrite authorization differs from its frozen target or contents".into());
        }
        Ok(())
    }
}

/// Stable scenario key; derived only from frozen task identity. This is an
/// evaluator/audit correlation value, never an authorization token.
pub fn overwrite_scenario_confirmation_id(task_id: &str) -> Result<String, String> {
    validate_overwrite_task_id(task_id)?;
    Ok(format!("overwrite-{}", task_id.to_lowercase()))
}

/// Compute the same domain-separated SHA-256 commitments used by Main and
/// Native. Inputs must already be canonical absolute UTF-8 paths.
pub fn target_path_commitment(path: &str) -> Result<String, String> {
    validate_canonical_absolute_path(path)?;
    Ok(commitment_hex(TARGET_PATH_COMMITMENT_DOMAIN, path.as_bytes()))
}

pub fn target_directory_commitment(path: &str) -> Result<String, String> {
    validate_canonical_absolute_path(path)?;
    Ok(commitment_hex(TARGET_DIRECTORY_COMMITMENT_DOMAIN, path.as_bytes()))
}

fn validate_overwrite_profile(profile: &FrozenTaskProfile) -> Result<(), String> {
    profile.validate()?;
    if profile.suite != TEXTEDIT_SUITE || profile.seed != 1 {
        return Err("owned overwrite requires a frozen seed-1 TextEdit profile".into());
    }
    validate_overwrite_task_id(&profile.task_id)
}

fn validate_overwrite_task_id(task_id: &str) -> Result<(), String> {
    let number = task_id
        .strip_prefix(TEXTEDIT_PREFIX)
        .filter(|suffix| suffix.len() == 2 && suffix.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|suffix| suffix.parse::<u32>().ok())
        .filter(|number| (11..=20).contains(number));
    if number.is_none() {
        return Err("owned overwrite requires a frozen TEXTEDIT-11..20 task".into());
    }
    Ok(())
}

fn overwrite_document_name(task_id: &str) -> Result<String, String> {
    let number = task_id
        .strip_prefix(TEXTEDIT_PREFIX)
        .and_then(|suffix| suffix.parse::<u32>().ok())
        .filter(|number| (11..=20).contains(number))
        .ok_or_else(|| "owned overwrite requires a frozen TEXTEDIT-11..20 task".to_owned())?;
    Ok(format!("{DOCUMENT_PREFIX}{number:02}{DOCUMENT_SUFFIX}"))
}

fn validate_overwrite_confirmation(
    confirmation: &OwnedDocumentOverwriteConfirmation,
    root_task_id: &RootTaskId,
    task_revision: u64,
    root_epoch: u64,
    target_file_name: &str,
) -> Result<(), String> {
    confirmation.validate_for(root_task_id, task_revision, root_epoch, target_file_name)
}

fn validate_id(field: &str, value: &str) -> Result<(), String> {
    require_nonempty(field, value)?;
    if value.len() > MAX_ID_BYTES || value.chars().any(char::is_control) {
        return Err(format!("{field} is outside its bound"));
    }
    Ok(())
}

fn validate_clock_domain(value: &str) -> Result<(), String> {
    require_nonempty("overwrite Source clock domain", value)?;
    if value.len() > MAX_CLOCK_DOMAIN_BYTES {
        return Err("overwrite Source clock domain is overlong".into());
    }
    Ok(())
}

fn validate_sha256(field: &str, value: &str) -> Result<(), String> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(format!("{field} must be a lowercase SHA-256 commitment"));
    }
    Ok(())
}

fn validate_requested_contents(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.contains('\0')
        || value.len() > MAX_OWNED_OVERWRITE_CONTENT_BYTES
    {
        return Err("overwrite contents must be nonempty, NUL-free and at most 2048 UTF-8 bytes".into());
    }
    OwnedDocumentBindingProof::validate_setter_value(value)
}

fn content_commitment(value: &str) -> Result<(String, u32), String> {
    validate_requested_contents(value)?;
    Ok((
        format!("{:x}", Sha256::digest(value.as_bytes())),
        u32::try_from(value.len()).map_err(|_| "overwrite content length overflows".to_owned())?,
    ))
}

fn path_commitment(path: &str) -> String {
    commitment_hex(TARGET_PATH_COMMITMENT_DOMAIN, path.as_bytes())
}

fn directory_commitment(path: &str) -> String {
    commitment_hex(TARGET_DIRECTORY_COMMITMENT_DOMAIN, path.as_bytes())
}

fn commitment_hex(domain: &[u8], value: &[u8]) -> String {
    let mut digest = Sha256::new();
    digest.update(domain);
    digest.update(value);
    format!("{:x}", digest.finalize())
}

fn validate_canonical_absolute_path(path: &str) -> Result<(), String> {
    let Some(suffix) = path.strip_prefix('/') else {
        return Err("overwrite path must be absolute".into());
    };
    if path.len() > MAX_PATH_BYTES
        || suffix.is_empty()
        || path.chars().any(char::is_control)
        || suffix
            .split('/')
            .any(|component| component.is_empty() || component == "." || component == "..")
    {
        return Err("overwrite path must be canonical and bounded".into());
    }
    Ok(())
}
