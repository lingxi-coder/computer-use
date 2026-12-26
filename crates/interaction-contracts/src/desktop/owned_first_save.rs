//! Closed, attempt-bound contract for saving a new owned TextEdit document.
//!
//! This contract is intentionally separate from file-backed owned-document
//! input. It authorizes only the frozen TEXTEDIT-01..10 first-save route, binds
//! each action to a current Source read and one actual Device receipt, and
//! promotes the untitled registration only after a fresh AXDocument proof and
//! an independent Main filesystem check.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;

use super::device::{
    ActionIntent, CoordinateSpace, Receipt, ReceiptStatus, ReleaseStatus, SubmittedAction,
};
use super::ids::{AttemptId, ObjectRef, RequestId, RootTaskId};
use super::owned_document::OwnedScopeObserverState;
use super::owned_registration::OwnedDocumentRegistration;
use super::owned_untitled_document::{
    OwnedUntitledDocumentReceiverEvidence, OwnedUntitledDocumentRegistration,
};
use super::primitive::{AxActionKind, Primitive};
use super::require_nonempty;
use super::source::{KernelProcessIdentity, Rect, SourceIdentityBoundary};

const MAX_ID_BYTES: usize = 256;
const MAX_PATH_BYTES: usize = 4_096;
const MAX_CONTENT_BYTES: u32 = 2_048;
const MAX_CLOCK_DOMAIN_BYTES: usize = 128;
const MAX_GRANT_TTL_MS: u64 = 1_500;
const MAX_PROMOTION_TTL_MS: u64 = 5_000;
const MAX_SAVE_PANEL_LINKS: usize = 1;
const PATH_COMMITMENT_DOMAIN: &[u8] = b"computer-use-owned-first-save-target-v1\n";
const DIRECTORY_COMMITMENT_DOMAIN: &[u8] = b"computer-use-owned-first-save-directory-v1\n";
const RECEIPT_CHAIN_DOMAIN: &[u8] = b"computer-use-owned-first-save-receipt-chain-v1\n";

/// The fixed identity shared by every first-save proof and receipt.
///
/// Path and requested contents are represented only by commitments. Raw path
/// and requested text exist only in [`OwnedFirstSaveDeviceAuthorization`],
/// which Main sends over the private Device channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveScope {
    pub root_task_id: RootTaskId,
    pub task_revision: u64,
    pub root_epoch: u64,
    pub attempt_id: AttemptId,
    pub session_epoch: u64,
    pub task_id: String,
    pub untitled_registration_id: String,
    pub owner_process: KernelProcessIdentity,
    pub owner_window_id: String,
    #[schemars(length(min = 64, max = 64))]
    pub target_path_sha256: String,
    #[schemars(length(min = 64, max = 64))]
    pub target_directory_sha256: String,
    #[schemars(length(min = 64, max = 64))]
    pub requested_content_sha256: String,
    #[schemars(range(min = 1, max = 2048))]
    pub requested_content_byte_count: u32,
}

impl OwnedFirstSaveScope {
    pub fn validate(&self) -> Result<(), String> {
        self.owner_process.validate()?;
        validate_first_save_task_id(&self.task_id)?;
        validate_id("untitled registration id", &self.untitled_registration_id)?;
        validate_id("owned first-save owner window id", &self.owner_window_id)?;
        validate_sha256(
            "first-save target path commitment",
            &self.target_path_sha256,
        )?;
        validate_sha256(
            "first-save target directory commitment",
            &self.target_directory_sha256,
        )?;
        validate_sha256(
            "first-save requested content commitment",
            &self.requested_content_sha256,
        )?;
        if self.task_revision == 0
            || self.root_epoch == 0
            || self.session_epoch == 0
            || self.requested_content_byte_count == 0
            || self.requested_content_byte_count > MAX_CONTENT_BYTES
        {
            return Err("invalid owned first-save task or session scope".into());
        }
        Ok(())
    }

    /// Resolve the digest-only target scope against Main's private untitled
    /// registration. The registration path is never copied into Source proof.
    pub fn validate_for_untitled_registration(
        &self,
        registration: &OwnedUntitledDocumentRegistration,
    ) -> Result<(), String> {
        self.validate()?;
        registration.validate_identity()?;
        if self.task_id != registration.task_id
            || self.untitled_registration_id != registration.registration_id
            || self.owner_process != registration.process_identity()
            || self.target_path_sha256 != target_path_commitment_for_untitled(registration)?
            || self.target_directory_sha256 != directory_commitment(&registration.output_directory)?
        {
            return Err("first-save scope differs from its private untitled registration".into());
        }
        Ok(())
    }
}

/// The only Device operations in the first-save chain, in their fixed order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OwnedFirstSaveStage {
    EditReceiver,
    OpenSavePanel,
    SetDirectory,
    SetFilename,
    CommitSave,
}

impl OwnedFirstSaveStage {
    pub const ORDERED: [Self; 5] = [
        Self::EditReceiver,
        Self::OpenSavePanel,
        Self::SetDirectory,
        Self::SetFilename,
        Self::CommitSave,
    ];

    #[cfg(test)]
    fn index(self) -> usize {
        match self {
            Self::EditReceiver => 0,
            Self::OpenSavePanel => 1,
            Self::SetDirectory => 2,
            Self::SetFilename => 3,
            Self::CommitSave => 4,
        }
    }

    /// Stable action target names shared by Main, Engine, Source and Device.
    pub fn target_ref(self) -> &'static str {
        match self {
            Self::EditReceiver => "owned-first-save:text-receiver",
            Self::OpenSavePanel => "owned-first-save:save-as-menu-item",
            Self::SetDirectory => "owned-first-save:save-panel:directory",
            Self::SetFilename => "owned-first-save:save-panel:filename",
            Self::CommitSave => "owned-first-save:save-panel:save",
        }
    }
}

/// The only accepted document format for this five-stage route.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OwnedFirstSaveDocumentFormat {
    PlainText,
    RichText,
    Unknown,
}

/// Source evidence for the current TextEdit format-menu state. A bounded,
/// complete census showing exactly one enabled “Make Rich Text” command and
/// no “Make Plain Text” command proves the document is currently plain text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveDocumentFormatEvidence {
    pub document_format: OwnedFirstSaveDocumentFormat,
    pub format_menu_census_complete: bool,
    #[schemars(range(min = 0, max = 64))]
    pub enabled_make_rich_text_item_count: u8,
    #[schemars(range(min = 0, max = 64))]
    pub make_plain_text_item_count: u8,
}

impl OwnedFirstSaveDocumentFormatEvidence {
    fn validate_plain_text(&self) -> Result<(), String> {
        if self.document_format != OwnedFirstSaveDocumentFormat::PlainText
            || !self.format_menu_census_complete
            || self.enabled_make_rich_text_item_count != 1
            || self.make_plain_text_item_count != 0
        {
            return Err("first-save document format is not proven plain text".into());
        }
        Ok(())
    }
}

/// Semantic role for a first-save action target. The role is paired with a
/// complete direct-child census so Native can rebind the same target freshly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OwnedFirstSaveActionTargetRole {
    TextReceiver,
    SaveAsMenuItem,
    SavePanelDirectoryField,
    SavePanelFilenameField,
    SavePanelSaveButton,
}

/// Minimal, privacy-safe direct-child identity used to rebind an action target
/// in Device. Values and document text are never included in this census.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveTargetChild {
    pub object_ref: ObjectRef,
    #[schemars(length(min = 1, max = 128))]
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1, max = 256))]
    pub identifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1, max = 256))]
    pub label: Option<String>,
    pub frame: Rect,
}

/// One uniquely rebindable native target from a fresh complete parent-child
/// census. The Device repeats this lookup from its own AX connection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveActionTargetEvidence {
    pub object_ref: ObjectRef,
    pub parent_object_ref: ObjectRef,
    #[schemars(length(min = 1, max = 256))]
    pub containing_window_id: String,
    #[schemars(length(min = 1, max = 128))]
    pub parent_role: String,
    pub role: OwnedFirstSaveActionTargetRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1, max = 256))]
    pub identifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(min = 1, max = 256))]
    pub label: Option<String>,
    pub frame: Rect,
    #[schemars(length(min = 1, max = 128))]
    pub parent_children: Vec<OwnedFirstSaveTargetChild>,
    #[schemars(range(min = 0, max = 127))]
    pub target_child_index: u8,
    pub parent_census_complete: bool,
    pub enabled: bool,
    pub secure: bool,
    pub value_settable: bool,
    pub press_action: bool,
}

impl OwnedFirstSaveActionTargetEvidence {
    fn validate_for(
        &self,
        stage: OwnedFirstSaveStage,
        owner_window_id: &str,
        panel_window_id: Option<&str>,
    ) -> Result<(), String> {
        require_nonempty("first-save target parent role", &self.parent_role)?;
        validate_id("first-save target window id", &self.containing_window_id)?;
        if let Some(identifier) = &self.identifier {
            validate_target_attribute("first-save target identifier", identifier)?;
        }
        if let Some(label) = &self.label {
            validate_target_attribute("first-save target label", label)?;
        }
        if self.parent_children.is_empty()
            || self.parent_children.len() > 128
            || self.target_child_index as usize >= self.parent_children.len()
            || !self.parent_census_complete
            || !self.frame.valid_bounded()
        {
            return Err("first-save action target lacks a complete bounded parent census".into());
        }

        let target_child = &self.parent_children[self.target_child_index as usize];
        if target_child.object_ref != self.object_ref
            || target_child.role != expected_ax_role(stage)
            || target_child.identifier != self.identifier
            || target_child.label != self.label
            || target_child.frame != self.frame
        {
            return Err("first-save action target differs from its indexed parent child".into());
        }
        for child in &self.parent_children {
            require_nonempty("first-save target child role", &child.role)?;
            if child.role.len() > 128 || !child.frame.valid_bounded() {
                return Err("first-save target child census contains invalid facts".into());
            }
            if let Some(identifier) = &child.identifier {
                validate_target_attribute("first-save child identifier", identifier)?;
            }
            if let Some(label) = &child.label {
                validate_target_attribute("first-save child label", label)?;
            }
        }
        let matching_targets = self
            .parent_children
            .iter()
            .filter(|child| {
                child.role == expected_ax_role(stage)
                    && child.identifier == self.identifier
                    && child.label == self.label
                    && child.frame == self.frame
            })
            .count();
        if matching_targets != 1 {
            return Err(
                "first-save action target is ambiguous in its complete parent census".into(),
            );
        }
        if stage != OwnedFirstSaveStage::EditReceiver
            && self.identifier.is_none()
            && self.label.is_none()
        {
            return Err("first-save action target has no stable native selector".into());
        }

        let (expected_role, expected_window, expected_settable, expected_press) = match stage {
            OwnedFirstSaveStage::EditReceiver => (
                OwnedFirstSaveActionTargetRole::TextReceiver,
                owner_window_id,
                true,
                false,
            ),
            OwnedFirstSaveStage::OpenSavePanel => (
                OwnedFirstSaveActionTargetRole::SaveAsMenuItem,
                owner_window_id,
                false,
                true,
            ),
            OwnedFirstSaveStage::SetDirectory => (
                OwnedFirstSaveActionTargetRole::SavePanelDirectoryField,
                panel_window_id.ok_or("first-save directory target lacks a linked panel")?,
                true,
                false,
            ),
            OwnedFirstSaveStage::SetFilename => (
                OwnedFirstSaveActionTargetRole::SavePanelFilenameField,
                panel_window_id.ok_or("first-save filename target lacks a linked panel")?,
                true,
                false,
            ),
            OwnedFirstSaveStage::CommitSave => (
                OwnedFirstSaveActionTargetRole::SavePanelSaveButton,
                panel_window_id.ok_or("first-save Save target lacks a linked panel")?,
                false,
                true,
            ),
        };
        if self.role != expected_role
            || self.containing_window_id != expected_window
            || !self.enabled
            || self.secure
            || self.value_settable != expected_settable
            || self.press_action != expected_press
        {
            return Err("first-save action target does not match its stage capability".into());
        }
        Ok(())
    }
}

/// The identity and freshness boundary of one Source read used by a stage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveReadIdentity {
    pub source_session_id: String,
    pub session_epoch: u64,
    pub snapshot_id: RequestId,
    pub clock_domain: String,
    pub identity_boundary: SourceIdentityBoundary,
    pub source_sequence: u64,
    pub observed_ms: u64,
    pub valid_until_ms: u64,
}

impl OwnedFirstSaveReadIdentity {
    fn validate(&self, scope: &OwnedFirstSaveScope) -> Result<(), String> {
        self.identity_boundary.validate()?;
        validate_id("first-save Source session id", &self.source_session_id)?;
        require_nonempty("first-save Source clock domain", &self.clock_domain)?;
        if self.clock_domain.len() > MAX_CLOCK_DOMAIN_BYTES
            || self.session_epoch != scope.session_epoch
            || self.source_sequence == 0
            || self.observed_ms == 0
            || self.valid_until_ms <= self.observed_ms
        {
            return Err("invalid first-save Source read identity or freshness".into());
        }
        Ok(())
    }

    fn validate_at(&self, now_ms: u64) -> Result<(), String> {
        if now_ms < self.observed_ms || now_ms >= self.valid_until_ms {
            return Err("first-save Source read is stale or from the future".into());
        }
        Ok(())
    }
}

/// A verified current SavePanel-to-TextEdit parent relationship.
///
/// NSSavePanel may have its own process birth. The owner process remains the
/// TextEdit process pinned in the scope; the panel is accepted only when both
/// sides of the unique parent-sheet link and both focus reads agree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveLinkedPanelEvidence {
    pub owner_process: KernelProcessIdentity,
    pub owner_window_id: String,
    pub panel_process: KernelProcessIdentity,
    pub panel_window_id: String,
    pub panel_parent_window_id: String,
    #[schemars(length(min = 1, max = 1))]
    pub owner_sheet_window_ids: Vec<String>,
    pub application_focused_window_id: String,
    pub system_focused_window_id: String,
    pub census_complete: bool,
    /// Source verified the owner's Format-menu census while the panel was open.
    pub plain_text: bool,
}

impl OwnedFirstSaveLinkedPanelEvidence {
    pub fn validate_for(&self, scope: &OwnedFirstSaveScope) -> Result<(), String> {
        self.owner_process.validate()?;
        self.panel_process.validate()?;
        validate_id("first-save TextEdit owner window id", &self.owner_window_id)?;
        validate_id("first-save panel window id", &self.panel_window_id)?;
        validate_id(
            "first-save panel parent window id",
            &self.panel_parent_window_id,
        )?;
        validate_id(
            "first-save application-focused window id",
            &self.application_focused_window_id,
        )?;
        validate_id(
            "first-save system-focused window id",
            &self.system_focused_window_id,
        )?;
        if !self.census_complete
            || !self.plain_text
            || self.owner_process != scope.owner_process
            || self.owner_window_id != scope.owner_window_id
            || self.panel_window_id == self.owner_window_id
            || self.panel_parent_window_id != self.owner_window_id
            || self.owner_sheet_window_ids.len() != MAX_SAVE_PANEL_LINKS
            || self.owner_sheet_window_ids.first() != Some(&self.panel_window_id)
            || self.application_focused_window_id != self.panel_window_id
            || self.system_focused_window_id != self.panel_window_id
        {
            return Err(
                "first-save panel lacks a complete unique focused parent-sheet relationship".into(),
            );
        }
        Ok(())
    }
}

/// A privacy-preserving readback of the one requested value on the receiver.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveValueReadback {
    pub receiver_object_ref: super::ids::ObjectRef,
    pub receiver_same_cf_as_actual_object_ref: bool,
    #[schemars(length(min = 64, max = 64))]
    pub value_sha256: String,
    #[schemars(range(min = 1, max = 2048))]
    pub value_byte_count: u32,
    pub observed_ms: u64,
}

impl OwnedFirstSaveValueReadback {
    fn validate_for(
        &self,
        scope: &OwnedFirstSaveScope,
        receiver: &OwnedUntitledDocumentReceiverEvidence,
    ) -> Result<(), String> {
        validate_sha256("first-save value readback", &self.value_sha256)?;
        if self.receiver_object_ref != receiver.actual_object_ref
            || !self.receiver_same_cf_as_actual_object_ref
            || self.value_sha256 != scope.requested_content_sha256
            || self.value_byte_count != scope.requested_content_byte_count
            || self.observed_ms < receiver.provenance.observed_ms
            || self.observed_ms >= receiver.provenance.valid_until_ms
        {
            return Err("first-save receiver value does not match its frozen content".into());
        }
        Ok(())
    }
}

/// Source facts required before one corresponding first-save action.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum OwnedFirstSaveSourceFact {
    /// Current unsaved document receiver. AXDocument must remain explicitly
    /// absent/unsupported under the existing untitled receiver contract.
    UntitledReceiver {
        receiver: Box<OwnedUntitledDocumentReceiverEvidence>,
        plain_text: bool,
    },
    /// The requested value is visible before opening Save As.
    EditedReceiver {
        receiver: Box<OwnedUntitledDocumentReceiverEvidence>,
        value_readback: OwnedFirstSaveValueReadback,
        plain_text: bool,
    },
    /// A current, unique, focused SavePanel linked to the pinned owner window.
    SavePanel {
        panel: Box<OwnedFirstSaveLinkedPanelEvidence>,
    },
    /// The selected directory is represented by a source-computed digest of
    /// the observed directory plus the task's fixed filename.
    DirectorySelected {
        panel: Box<OwnedFirstSaveLinkedPanelEvidence>,
        observed_directory_sha256: String,
        plain_text: bool,
    },
    /// Both SavePanel fields resolve to the exact Main-issued target digest.
    TargetSelected {
        panel: Box<OwnedFirstSaveLinkedPanelEvidence>,
        observed_target_path_sha256: String,
        plain_text: bool,
    },
}

/// Same-read Source evidence consumed by one exact first-save stage.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveSourceProof {
    pub scope: OwnedFirstSaveScope,
    pub stage: OwnedFirstSaveStage,
    pub read: OwnedFirstSaveReadIdentity,
    /// The semantic target carried by the dedicated Device intent.
    pub target_ref: String,
    pub document_format: OwnedFirstSaveDocumentFormatEvidence,
    pub action_target: OwnedFirstSaveActionTargetEvidence,
    pub fact: OwnedFirstSaveSourceFact,
}

impl OwnedFirstSaveSourceProof {
    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        self.read.validate(&self.scope)?;
        if self.target_ref != self.stage.target_ref() {
            return Err("first-save target reference is not the fixed stage target".into());
        }
        self.document_format.validate_plain_text()?;

        let panel_window_id = match (self.stage, &self.fact) {
            (
                OwnedFirstSaveStage::EditReceiver,
                OwnedFirstSaveSourceFact::UntitledReceiver {
                    receiver,
                    plain_text,
                },
            ) => {
                if !plain_text {
                    return Err("first-save untitled receiver is not proven plain text".into());
                }
                self.validate_untitled_receiver(receiver)?;
                if self.action_target.object_ref != receiver.actual_object_ref
                    || self.action_target.parent_object_ref != receiver.ancestry[0].object_ref
                    || self.action_target.frame != receiver.receiver_frame
                {
                    return Err(
                        "first-save receiver action target differs from the receiver proof".into(),
                    );
                }
                None
            }
            (
                OwnedFirstSaveStage::OpenSavePanel,
                OwnedFirstSaveSourceFact::EditedReceiver {
                    receiver,
                    value_readback,
                    plain_text,
                },
            ) => {
                if !plain_text {
                    return Err("first-save edited receiver is not proven plain text".into());
                }
                self.validate_untitled_receiver(receiver)?;
                value_readback.validate_for(&self.scope, receiver)?;
                Some(self.scope.owner_window_id.as_str())
            }
            (OwnedFirstSaveStage::SetDirectory, OwnedFirstSaveSourceFact::SavePanel { panel }) => {
                panel.validate_for(&self.scope)?;
                Some(panel.panel_window_id.as_str())
            }
            (
                OwnedFirstSaveStage::SetFilename,
                OwnedFirstSaveSourceFact::DirectorySelected {
                    panel,
                    observed_directory_sha256,
                    plain_text,
                },
            ) => {
                if !plain_text {
                    return Err("first-save selected directory is not proven plain text".into());
                }
                panel.validate_for(&self.scope)?;
                validate_sha256(
                    "first-save selected directory commitment",
                    observed_directory_sha256,
                )?;
                if observed_directory_sha256 != &self.scope.target_directory_sha256 {
                    return Err("SavePanel directory differs from the frozen target".into());
                }
                Some(panel.panel_window_id.as_str())
            }
            (
                OwnedFirstSaveStage::CommitSave,
                OwnedFirstSaveSourceFact::TargetSelected {
                    panel,
                    observed_target_path_sha256,
                    plain_text,
                },
            ) => {
                if !plain_text {
                    return Err("first-save selected target is not proven plain text".into());
                }
                panel.validate_for(&self.scope)?;
                validate_sha256(
                    "first-save selected path commitment",
                    observed_target_path_sha256,
                )?;
                if observed_target_path_sha256 != &self.scope.target_path_sha256 {
                    return Err("SavePanel target differs from the frozen path".into());
                }
                Some(panel.panel_window_id.as_str())
            }
            _ => return Err("first-save Source fact is not valid for this stage".into()),
        };
        self.action_target
            .validate_for(self.stage, &self.scope.owner_window_id, panel_window_id)
    }

    fn validate_untitled_receiver(
        &self,
        receiver: &OwnedUntitledDocumentReceiverEvidence,
    ) -> Result<(), String> {
        receiver.validate()?;
        if receiver.registration_id != self.scope.untitled_registration_id
            || receiver.task_id != self.scope.task_id
            || receiver.process != self.scope.owner_process
            || receiver.window_id != self.scope.owner_window_id
            || receiver.provenance.snapshot_id != self.read.snapshot_id
            || receiver.provenance.source_sequence != self.read.source_sequence
            || receiver.provenance.clock_domain != self.read.clock_domain
            || receiver.provenance.identity_boundary != self.read.identity_boundary
            || receiver.provenance.observed_ms != self.read.observed_ms
            || receiver.provenance.valid_until_ms != self.read.valid_until_ms
        {
            return Err("first-save receiver proof differs from its scoped Source read".into());
        }
        Ok(())
    }

    pub fn validate_at(&self, now_ms: u64) -> Result<(), String> {
        self.validate()?;
        self.read.validate_at(now_ms)?;
        match &self.fact {
            OwnedFirstSaveSourceFact::UntitledReceiver { receiver, .. } => {
                receiver.validate_at(now_ms)?;
            }
            OwnedFirstSaveSourceFact::EditedReceiver {
                receiver,
                value_readback,
                ..
            } => {
                receiver.validate_at(now_ms)?;
                if now_ms < value_readback.observed_ms {
                    return Err("first-save receiver value readback is from the future".into());
                }
            }
            OwnedFirstSaveSourceFact::SavePanel { .. }
            | OwnedFirstSaveSourceFact::DirectorySelected { .. }
            | OwnedFirstSaveSourceFact::TargetSelected { .. } => {}
        }
        Ok(())
    }

    fn latest_observed_ms(&self) -> u64 {
        let nested = match &self.fact {
            OwnedFirstSaveSourceFact::UntitledReceiver { receiver, .. } => receiver
                .marked_range_after
                .observed_ms
                .max(receiver.ax_document.after.observed_ms),
            OwnedFirstSaveSourceFact::EditedReceiver {
                receiver,
                value_readback,
                ..
            } => receiver
                .marked_range_after
                .observed_ms
                .max(receiver.ax_document.after.observed_ms)
                .max(value_readback.observed_ms),
            OwnedFirstSaveSourceFact::SavePanel { .. }
            | OwnedFirstSaveSourceFact::DirectorySelected { .. }
            | OwnedFirstSaveSourceFact::TargetSelected { .. } => self.read.observed_ms,
        };
        nested.max(self.read.observed_ms)
    }
}

/// Post-commit Source proof that AXDocument and AXValue still name the exact
/// requested file and content. It contains hashes, never raw path or text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveSavedDocumentProof {
    pub scope: OwnedFirstSaveScope,
    pub source_session_id: String,
    pub session_epoch: u64,
    pub snapshot_id: RequestId,
    pub clock_domain: String,
    pub identity_boundary: SourceIdentityBoundary,
    pub source_sequence: u64,
    pub observed_ms: u64,
    pub valid_until_ms: u64,
    pub owner_process: KernelProcessIdentity,
    pub owner_window_id: String,
    pub document_format: OwnedFirstSaveDocumentFormatEvidence,
    pub no_active_save_panel: bool,
    pub receiver_object_ref: super::ids::ObjectRef,
    #[schemars(length(min = 64, max = 64))]
    pub ax_document_path_sha256_before: String,
    #[schemars(length(min = 64, max = 64))]
    pub ax_document_path_sha256_after: String,
    pub ax_document_read_before_ms: u64,
    pub ax_document_read_after_ms: u64,
    #[schemars(length(min = 64, max = 64))]
    pub value_sha256: String,
    #[schemars(range(min = 1, max = 2048))]
    pub value_byte_count: u32,
    pub value_observed_ms: u64,
    pub application_focused_object_ref: super::ids::ObjectRef,
    pub system_focused_object_ref: super::ids::ObjectRef,
    pub scope_complete: bool,
    pub observer_state: OwnedScopeObserverState,
    pub secure: bool,
}

impl OwnedFirstSaveSavedDocumentProof {
    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        self.document_format.validate_plain_text()?;
        self.identity_boundary.validate()?;
        self.owner_process.validate()?;
        validate_id("first-save Source session id", &self.source_session_id)?;
        require_nonempty("first-save Source clock domain", &self.clock_domain)?;
        validate_sha256(
            "first-save AXDocument path read before commit",
            &self.ax_document_path_sha256_before,
        )?;
        validate_sha256(
            "first-save AXDocument path read after commit",
            &self.ax_document_path_sha256_after,
        )?;
        validate_sha256("first-save AXValue readback", &self.value_sha256)?;
        validate_id("first-save owner window id", &self.owner_window_id)?;
        if self.session_epoch != self.scope.session_epoch
            || self.owner_process != self.scope.owner_process
            || self.owner_window_id != self.scope.owner_window_id
            || self.ax_document_path_sha256_before != self.scope.target_path_sha256
            || self.ax_document_path_sha256_after != self.scope.target_path_sha256
            || self.value_sha256 != self.scope.requested_content_sha256
            || self.value_byte_count != self.scope.requested_content_byte_count
            || self.source_sequence == 0
            || self.observed_ms == 0
            || self.valid_until_ms <= self.observed_ms
            || self.clock_domain.len() > MAX_CLOCK_DOMAIN_BYTES
            || self.ax_document_read_before_ms < self.observed_ms
            || self.ax_document_read_after_ms < self.ax_document_read_before_ms
            || self.value_observed_ms < self.ax_document_read_before_ms
            || self.value_observed_ms > self.ax_document_read_after_ms
            || self.ax_document_read_after_ms >= self.valid_until_ms
            || self.value_observed_ms >= self.valid_until_ms
            || self.application_focused_object_ref != self.receiver_object_ref
            || self.system_focused_object_ref != self.receiver_object_ref
            || !self.no_active_save_panel
            || !self.scope_complete
            || self.observer_state != OwnedScopeObserverState::Continuous
            || self.secure
        {
            return Err(
                "saved TextEdit document proof differs from its frozen first-save scope".into(),
            );
        }
        Ok(())
    }

    pub fn validate_at(&self, now_ms: u64) -> Result<(), String> {
        self.validate()?;
        if now_ms < self.observed_ms
            || now_ms >= self.valid_until_ms
            || now_ms < self.ax_document_read_after_ms
            || now_ms < self.value_observed_ms
        {
            return Err("saved TextEdit document proof is stale or from the future".into());
        }
        Ok(())
    }
}

/// Dedicated Source-to-Host transport for first-save lifecycle evidence.
/// These events are not `StructureSnapshot`s and never imply generic or
/// file-backed interaction authority by themselves.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "kind",
    content = "proof",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum OwnedFirstSaveSourceEvent {
    Stage(Box<OwnedFirstSaveSourceProof>),
    SavedDocument(Box<OwnedFirstSaveSavedDocumentProof>),
}

impl OwnedFirstSaveSourceEvent {
    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Stage(proof) => proof.validate(),
            Self::SavedDocument(proof) => proof.validate(),
        }
    }

    pub fn validate_at(&self, now_ms: u64) -> Result<(), String> {
        match self {
            Self::Stage(proof) => proof.validate_at(now_ms),
            Self::SavedDocument(proof) => proof.validate_at(now_ms),
        }
    }
}

/// One fresh Source proof and one Device operation authorization.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveOneShotGrant {
    pub scope: OwnedFirstSaveScope,
    pub stage: OwnedFirstSaveStage,
    pub grant_id: String,
    pub intent_id: String,
    pub source_proof: Box<OwnedFirstSaveSourceProof>,
    pub issued_ms: u64,
    pub expires_ms: u64,
}

impl OwnedFirstSaveOneShotGrant {
    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        self.source_proof.validate()?;
        validate_id("first-save grant id", &self.grant_id)?;
        validate_id("first-save intent id", &self.intent_id)?;
        if self.source_proof.scope != self.scope
            || self.source_proof.stage != self.stage
            || self.issued_ms < self.source_proof.latest_observed_ms()
            || self.expires_ms <= self.issued_ms
            || self.expires_ms - self.issued_ms > MAX_GRANT_TTL_MS
            || self.expires_ms > self.source_proof.read.valid_until_ms
        {
            return Err("first-save grant is not bound to its fresh stage proof".into());
        }
        Ok(())
    }

    pub fn validate_at(&self, now_ms: u64) -> Result<(), String> {
        self.validate()?;
        self.source_proof.validate_at(now_ms)?;
        if now_ms < self.issued_ms || now_ms >= self.expires_ms {
            return Err("first-save grant is expired or from the future".into());
        }
        Ok(())
    }
}

/// Public stage submission. Private registration and destination are recovered
/// only from the dedicated Main-issued Device bootstrap.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveExecutionRequest {
    pub grant: Box<OwnedFirstSaveOneShotGrant>,
    pub intent: Box<ActionIntent>,
    pub acked_stop_seq: u64,
}

impl OwnedFirstSaveExecutionRequest {
    pub fn validate(&self) -> Result<(), String> {
        self.grant.validate()?;
        self.intent.validate()?;
        let grant = &self.grant;
        let intent = &self.intent;
        let scope = &grant.scope;
        let end = intent
            .latest_start_ms
            .checked_add(intent.duration_ms)
            .ok_or("first-save intent deadline overflow")?;
        if intent.intent_id != grant.intent_id
            || intent.task_id != scope.root_task_id.as_str()
            || intent.task_revision != scope.task_revision
            || intent.root_epoch != scope.root_epoch
            || intent.attempt_id.as_deref() != Some(scope.attempt_id.as_str())
            || intent.session_epoch != scope.session_epoch
            || intent.execution_domain != super::domain::ExecutionDomain::ForegroundNative
            || intent.target_ref != grant.source_proof.target_ref
            || intent.evidence_id != grant.source_proof.read.snapshot_id.to_string()
            || intent.binding_proof.is_some()
            || intent.owned_document_proof.is_some()
            || intent.binding_fingerprint.is_some()
            || intent.coordinate_space != CoordinateSpace::DisplayPoints
            || intent.latest_start_ms < grant.issued_ms
            || end > grant.expires_ms
            || end > grant.source_proof.read.valid_until_ms
            || intent.steps.len() != 1
            || intent.steps[0].offset_ms != 0
        {
            return Err("first-save execution differs from its exact stage grant".into());
        }
        let primitive = &intent.steps[0].primitive;
        let value = match primitive {
            Primitive::AxAction {
                action: AxActionKind::SetValue { value },
            } => Some(value.as_str()),
            _ => None,
        };
        validate_stage_primitive(grant.stage, primitive, value, scope)?;
        if grant.stage == OwnedFirstSaveStage::SetFilename
            && value != Some(first_save_document_name(&scope.task_id)?.as_str())
        {
            return Err("first-save execution has the wrong fixed filename".into());
        }
        Ok(())
    }

    pub fn validate_for_authorization(
        &self,
        authorization: &OwnedFirstSaveDeviceAuthorization,
    ) -> Result<(), String> {
        self.validate()?;
        authorization.validate()?;
        if self.grant != authorization.grant {
            return Err("first-save execution authorization differs from its grant".into());
        }
        validate_stage_primitive(
            self.grant.stage,
            &self.intent.steps[0].primitive,
            authorization.expected_value_for_stage(),
            &self.grant.scope,
        )
    }
}

/// Read only from the length-framed private Main startup channel. Never part
/// of Configure settings, model requests or UI projection.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveBootstrap {
    pub registration: Box<OwnedUntitledDocumentRegistration>,
    pub requested_contents: String,
}

impl fmt::Debug for OwnedFirstSaveBootstrap {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("OwnedFirstSaveBootstrap([redacted])")
    }
}

impl OwnedFirstSaveBootstrap {
    pub fn validate(&self) -> Result<(), String> {
        self.registration.validate_identity()?;
        requested_content_commitment(&self.requested_contents)?;
        validate_first_save_task_id(&self.registration.task_id)
    }
    pub fn authorization(
        &self,
        grant: &OwnedFirstSaveOneShotGrant,
    ) -> Result<OwnedFirstSaveDeviceAuthorization, String> {
        self.validate()?;
        let (hash, count) = requested_content_commitment(&self.requested_contents)?;
        if hash != grant.scope.requested_content_sha256
            || count != grant.scope.requested_content_byte_count
        {
            return Err("stage contents differ from the Main bootstrap".into());
        }
        let authorization = OwnedFirstSaveDeviceAuthorization {
            grant: Box::new(grant.clone()),
            target_path: format!(
                "{}/{}",
                self.registration.output_directory, self.registration.document_name
            ),
            requested_contents: (grant.stage == OwnedFirstSaveStage::EditReceiver)
                .then(|| self.requested_contents.clone()),
            registration: self.registration.clone(),
        };
        authorization.validate()?;
        Ok(authorization)
    }
}

/// Private Main-to-Device payload. Raw destination and requested text must not
/// be copied into Source proof, public projection, or model messages.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveDeviceAuthorization {
    pub grant: Box<OwnedFirstSaveOneShotGrant>,
    pub target_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_contents: Option<String>,
    /// Private Main registration, retained so Native can recheck the exact
    /// output-directory identity before each SavePanel stage and commit.
    pub registration: Box<OwnedUntitledDocumentRegistration>,
}

impl fmt::Debug for OwnedFirstSaveDeviceAuthorization {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("OwnedFirstSaveDeviceAuthorization([redacted])")
    }
}

impl OwnedFirstSaveDeviceAuthorization {
    pub fn validate(&self) -> Result<(), String> {
        self.grant.validate()?;
        self.registration.validate_identity()?;
        self.grant
            .scope
            .validate_for_untitled_registration(&self.registration)?;
        if target_path_commitment(&self.target_path)? != self.grant.scope.target_path_sha256
            || directory_commitment(parent_directory(&self.target_path)?)?
                != self.grant.scope.target_directory_sha256
            || self.target_path
                != format!(
                    "{}/{}",
                    self.registration.output_directory, self.registration.document_name
                )
        {
            return Err("private first-save target differs from the Main-issued commitment".into());
        }
        let expected_name = first_save_document_name(&self.grant.scope.task_id)?;
        if leaf_name(&self.target_path)? != expected_name {
            return Err("private first-save target has the wrong frozen leaf name".into());
        }
        match (&self.requested_contents, self.grant.stage) {
            (Some(contents), OwnedFirstSaveStage::EditReceiver) => {
                validate_requested_contents(contents, &self.grant.scope)?;
            }
            (None, OwnedFirstSaveStage::OpenSavePanel)
            | (None, OwnedFirstSaveStage::SetDirectory)
            | (None, OwnedFirstSaveStage::SetFilename)
            | (None, OwnedFirstSaveStage::CommitSave) => {}
            _ => return Err("first-save private payload does not match its one-shot stage".into()),
        }
        Ok(())
    }

    pub fn validate_at(&self, now_ms: u64) -> Result<(), String> {
        self.validate()?;
        self.grant.validate_at(now_ms)
    }

    fn expected_value_for_stage(&self) -> Option<&str> {
        match self.grant.stage {
            OwnedFirstSaveStage::EditReceiver => self.requested_contents.as_deref(),
            OwnedFirstSaveStage::SetDirectory => parent_directory(&self.target_path).ok(),
            OwnedFirstSaveStage::SetFilename => leaf_name(&self.target_path).ok(),
            OwnedFirstSaveStage::OpenSavePanel | OwnedFirstSaveStage::CommitSave => None,
        }
    }
}

/// Redacted proof that an actual Device Receipt completed the exact granted
/// primitive. Construct this with [`Self::from_device_receipt`], not from a
/// completion timestamp alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveCompletedReceipt {
    pub scope: OwnedFirstSaveScope,
    pub stage: OwnedFirstSaveStage,
    pub grant_id: String,
    pub intent_id: String,
    pub predecessor_receipt_id: Option<String>,
    pub status: ReceiptStatus,
    pub release_status: ReleaseStatus,
    pub target_ref: String,
    #[schemars(length(min = 64, max = 64))]
    pub action_sha256: String,
    pub submitted_count: u8,
    pub submitted_at_ms: u64,
    pub input_end_ms: u64,
    pub command_end_ms: u64,
    pub receipt_at_ms: u64,
}

impl OwnedFirstSaveCompletedReceipt {
    pub fn from_device_receipt(
        authorization: &OwnedFirstSaveDeviceAuthorization,
        intent: &ActionIntent,
        receipt: &Receipt,
        predecessor_receipt_id: Option<String>,
    ) -> Result<Self, String> {
        authorization.validate()?;
        intent.validate()?;
        receipt.validate()?;
        let grant = &authorization.grant;
        let scope = &grant.scope;
        let intent_end_ms = intent
            .latest_start_ms
            .checked_add(intent.duration_ms)
            .ok_or("first-save intent window overflows its time range")?;
        validate_id(
            "first-save intent receipt predecessor",
            predecessor_receipt_id.as_deref().unwrap_or("stage-0"),
        )?;
        if intent.intent_id != grant.intent_id
            || intent.execution_domain != super::domain::ExecutionDomain::ForegroundNative
            || intent.attempt_id.as_deref() != Some(scope.attempt_id.as_str())
            || intent.task_id != scope.root_task_id.as_str()
            || intent.task_revision != scope.task_revision
            || intent.root_epoch != scope.root_epoch
            || intent.session_epoch != scope.session_epoch
            || intent.target_ref != grant.source_proof.target_ref
            || intent.evidence_id != grant.source_proof.read.snapshot_id.to_string()
            || intent.latest_start_ms < grant.issued_ms
            || intent_end_ms > grant.expires_ms
            || intent_end_ms > grant.source_proof.read.valid_until_ms
            || intent.binding_proof.is_some()
            || intent.owned_document_proof.is_some()
            || intent.coordinate_space != CoordinateSpace::DisplayPoints
            || intent.steps.len() != 1
            || intent.steps[0].offset_ms != 0
        {
            return Err("first-save Device intent differs from its one-shot proof".into());
        }
        let primitive = &intent.steps[0].primitive;
        validate_stage_primitive(
            grant.stage,
            primitive,
            authorization.expected_value_for_stage(),
            scope,
        )?;

        if receipt.intent_id != intent.intent_id
            || receipt.attempt_id.as_deref() != Some(scope.attempt_id.as_str())
            || receipt.session_epoch != scope.session_epoch
            || receipt.status != ReceiptStatus::Completed
            || receipt.reason_code.is_some()
            || receipt
                .reason
                .as_deref()
                .is_some_and(|reason| reason != "atomic input returned; effect not verified")
            || !matches!(
                receipt.release_status,
                ReleaseStatus::NotNeeded | ReleaseStatus::Released
            )
            || receipt.submitted.len() != 1
        {
            return Err("first-save Device Receipt is not a known single-action completion".into());
        }
        let submitted_at_ms = match &receipt.submitted[0] {
            SubmittedAction::Native {
                at_ms,
                primitive: submitted,
                cleanup: false,
            } if submitted == primitive => *at_ms,
            _ => {
                return Err(
                    "first-save Device Receipt did not submit the exact native primitive".into(),
                );
            }
        };
        let input_end_ms = receipt
            .input_end_ms
            .ok_or("first-save Device Receipt lacks input end time")?;
        let command_end_ms = receipt
            .command_end_ms
            .ok_or("first-save Device Receipt lacks command end time")?;
        if submitted_at_ms == 0
            || submitted_at_ms > intent.latest_start_ms
            || input_end_ms < submitted_at_ms
            || command_end_ms < input_end_ms
            || command_end_ms > intent_end_ms
            || receipt.at_ms < input_end_ms
            || submitted_at_ms < grant.issued_ms
            || receipt.at_ms >= grant.expires_ms
        {
            return Err(
                "first-save Device Receipt timestamps are invalid or outside the grant".into(),
            );
        }
        let action_sha256 = digest_with_domain(
            b"computer-use-owned-first-save-action-v1\n",
            &serde_json::to_vec(primitive).map_err(|_| "first-save primitive cannot be encoded")?,
        );
        let value = Self {
            scope: scope.clone(),
            stage: grant.stage,
            grant_id: grant.grant_id.clone(),
            intent_id: intent.intent_id.clone(),
            predecessor_receipt_id,
            status: receipt.status,
            release_status: receipt.release_status,
            target_ref: intent.target_ref.clone(),
            action_sha256,
            submitted_count: 1,
            submitted_at_ms,
            input_end_ms,
            command_end_ms,
            receipt_at_ms: receipt.at_ms,
        };
        value.validate()?;
        Ok(value)
    }

    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        validate_id("first-save grant id", &self.grant_id)?;
        validate_id("first-save intent id", &self.intent_id)?;
        validate_id("first-save receipt target", &self.target_ref)?;
        if let Some(predecessor) = &self.predecessor_receipt_id {
            validate_id("first-save predecessor receipt", predecessor)?;
        }
        validate_sha256("first-save action commitment", &self.action_sha256)?;
        if self.status != ReceiptStatus::Completed
            || !matches!(
                self.release_status,
                ReleaseStatus::NotNeeded | ReleaseStatus::Released
            )
            || self.submitted_count != 1
            || self.submitted_at_ms == 0
            || self.input_end_ms < self.submitted_at_ms
            || self.command_end_ms < self.input_end_ms
            || self.receipt_at_ms < self.input_end_ms
        {
            return Err("first-save receipt summary is not a valid Completed receipt".into());
        }
        Ok(())
    }
}

/// The complete, closed five-action receipt chain for a new-file TextEdit
/// task. Unknown or partial receipts cannot be inserted into this chain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSaveReceiptChain {
    pub scope: OwnedFirstSaveScope,
    #[schemars(length(min = 5, max = 5))]
    pub receipts: Vec<OwnedFirstSaveCompletedReceipt>,
}

impl OwnedFirstSaveReceiptChain {
    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        if self.receipts.len() != OwnedFirstSaveStage::ORDERED.len() {
            return Err("first-save receipt chain is incomplete".into());
        }
        let mut prior_id: Option<&str> = None;
        for (index, (receipt, expected_stage)) in self
            .receipts
            .iter()
            .zip(OwnedFirstSaveStage::ORDERED)
            .enumerate()
        {
            receipt.validate()?;
            let expected_predecessor = if index == 0 { None } else { prior_id };
            if receipt.scope != self.scope
                || receipt.stage != expected_stage
                || receipt.predecessor_receipt_id.as_deref() != expected_predecessor
                || (index > 0 && receipt.submitted_at_ms <= self.receipts[index - 1].receipt_at_ms)
            {
                return Err("first-save receipt chain is reordered or crosses its attempt".into());
            }
            prior_id = Some(&receipt.intent_id);
        }
        let mut grants = std::collections::BTreeSet::new();
        let mut intents = std::collections::BTreeSet::new();
        if self.receipts.iter().any(|receipt| {
            !grants.insert(receipt.grant_id.as_str()) || !intents.insert(receipt.intent_id.as_str())
        }) {
            return Err("first-save receipt chain reuses a one-shot grant or intent".into());
        }
        Ok(())
    }

    pub fn sha256(&self) -> Result<String, String> {
        self.validate()?;
        let bytes =
            serde_json::to_vec(self).map_err(|_| "first-save receipt chain cannot be encoded")?;
        Ok(digest_with_domain(RECEIPT_CHAIN_DOMAIN, &bytes))
    }
}

/// Main filesystem promotion request. It carries the complete receipt chain
/// and post-save Source proof so Main can pin the exact event sequence before
/// independently checking the output directory and file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSavePromotionChallenge {
    pub scope: OwnedFirstSaveScope,
    pub challenge_id: String,
    #[schemars(length(min = 64, max = 64))]
    pub receipt_chain_sha256: String,
    pub receipt_chain: Box<OwnedFirstSaveReceiptChain>,
    pub saved_document_proof: Box<OwnedFirstSaveSavedDocumentProof>,
    pub issued_ms: u64,
    pub expires_ms: u64,
}

impl OwnedFirstSavePromotionChallenge {
    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        validate_id("first-save promotion challenge id", &self.challenge_id)?;
        validate_sha256(
            "first-save receipt chain digest",
            &self.receipt_chain_sha256,
        )?;
        self.receipt_chain.validate()?;
        self.saved_document_proof.validate()?;
        if self.receipt_chain.scope != self.scope
            || self.saved_document_proof.scope != self.scope
            || self.receipt_chain.sha256()? != self.receipt_chain_sha256
            || self.saved_document_proof.observed_ms <= self.receipt_chain.receipts[4].receipt_at_ms
            || self.issued_ms < self.saved_document_proof.observed_ms
            || self.expires_ms <= self.issued_ms
            || self.expires_ms - self.issued_ms > MAX_PROMOTION_TTL_MS
        {
            return Err("first-save promotion challenge differs from its completed chain".into());
        }
        Ok(())
    }

    pub fn validate_at(&self, now_ms: u64) -> Result<(), String> {
        self.validate()?;
        self.saved_document_proof.validate_at(now_ms)?;
        if now_ms < self.issued_ms || now_ms >= self.expires_ms {
            return Err("first-save promotion challenge is expired or from the future".into());
        }
        Ok(())
    }
}

/// Main's independent file identity check, returned only for the matching
/// challenge. The registration remains on private process channels.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedFirstSavePromotionCompletion {
    pub scope: OwnedFirstSaveScope,
    pub challenge_id: String,
    pub receipt_chain_sha256: String,
    pub registration: Box<OwnedDocumentRegistration>,
    pub file_byte_count: u32,
}

impl OwnedFirstSavePromotionCompletion {
    pub fn validate_for_challenge(
        &self,
        challenge: &OwnedFirstSavePromotionChallenge,
        untitled_registration: &OwnedUntitledDocumentRegistration,
        now_ms: u64,
        now_unix_ms: u64,
    ) -> Result<(), String> {
        challenge.validate_at(now_ms)?;
        self.scope
            .validate_for_untitled_registration(untitled_registration)?;
        self.registration.validate_at(now_unix_ms)?;
        if self.scope != challenge.scope
            || self.challenge_id != challenge.challenge_id
            || self.receipt_chain_sha256 != challenge.receipt_chain_sha256
            || self.registration.registration_id == untitled_registration.registration_id
            || self.registration.process_identity() != self.scope.owner_process
            || self.registration.bundle_id != "com.apple.TextEdit"
            || self.registration.document_path
                != format!(
                    "{}/{}",
                    untitled_registration.output_directory, untitled_registration.document_name
                )
            || self.registration.document_sha256 != self.scope.requested_content_sha256
            || self.file_byte_count != self.scope.requested_content_byte_count
            || self.registration.document_ino == 0
            || self.registration.directory_dev != untitled_registration.directory_dev
            || self.registration.directory_ino != untitled_registration.directory_ino
            || target_path_commitment(&self.registration.document_path)?
                != self.scope.target_path_sha256
        {
            return Err(
                "Main promotion completion differs from the challenged first-save target".into(),
            );
        }
        Ok(())
    }
}

/// Commit to the exact canonical target path without putting that path in a
/// Source proof or public scope.
pub fn target_path_commitment(path: &str) -> Result<String, String> {
    validate_canonical_absolute_path(path)?;
    Ok(digest_with_domain(PATH_COMMITMENT_DOMAIN, path.as_bytes()))
}

/// Commit to Main's canonical target directory without disclosing it in Source
/// evidence. Source computes the same value from the current SavePanel field.
pub fn directory_commitment(path: &str) -> Result<String, String> {
    validate_canonical_absolute_path(path)?;
    Ok(digest_with_domain(
        DIRECTORY_COMMITMENT_DOMAIN,
        path.as_bytes(),
    ))
}

/// Commit to exact requested UTF-8 bytes. No normalization is performed.
pub fn requested_content_commitment(contents: &str) -> Result<(String, u32), String> {
    let bytes = contents.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_CONTENT_BYTES as usize
        || bytes.contains(&0)
        || contents
            .chars()
            .any(|character| character.is_control() && !matches!(character, '\n' | '\r' | '\t'))
    {
        return Err("first-save requested content is not bounded plain text".into());
    }
    Ok((hex_digest(&Sha256::digest(bytes)), bytes.len() as u32))
}

pub fn target_path_commitment_for_untitled(
    registration: &OwnedUntitledDocumentRegistration,
) -> Result<String, String> {
    registration.validate_identity()?;
    target_path_commitment(&format!(
        "{}/{}",
        registration.output_directory, registration.document_name
    ))
}

fn validate_stage_primitive(
    stage: OwnedFirstSaveStage,
    primitive: &Primitive,
    expected_value: Option<&str>,
    scope: &OwnedFirstSaveScope,
) -> Result<(), String> {
    let matches = match (stage, primitive) {
        (
            OwnedFirstSaveStage::EditReceiver,
            Primitive::AxAction {
                action: AxActionKind::SetValue { value },
            },
        )
        | (
            OwnedFirstSaveStage::SetDirectory,
            Primitive::AxAction {
                action: AxActionKind::SetValue { value },
            },
        )
        | (
            OwnedFirstSaveStage::SetFilename,
            Primitive::AxAction {
                action: AxActionKind::SetValue { value },
            },
        ) => expected_value == Some(value.as_str()),
        (
            OwnedFirstSaveStage::OpenSavePanel | OwnedFirstSaveStage::CommitSave,
            Primitive::AxAction {
                action: AxActionKind::Press,
            },
        ) => expected_value.is_none(),
        _ => false,
    };
    if !matches {
        return Err("first-save stage does not authorize this exact AX primitive".into());
    }
    if let Some(value) = expected_value {
        let (sha256, byte_count) = if stage == OwnedFirstSaveStage::EditReceiver {
            requested_content_commitment(value)?
        } else {
            (String::new(), 0)
        };
        if stage == OwnedFirstSaveStage::EditReceiver
            && (sha256 != scope.requested_content_sha256
                || byte_count != scope.requested_content_byte_count)
        {
            return Err("first-save edit primitive differs from the requested content".into());
        }
    }
    Ok(())
}

fn validate_requested_contents(contents: &str, scope: &OwnedFirstSaveScope) -> Result<(), String> {
    let (sha256, byte_count) = requested_content_commitment(contents)?;
    if sha256 != scope.requested_content_sha256 || byte_count != scope.requested_content_byte_count
    {
        return Err("private first-save contents differ from the Main-issued commitment".into());
    }
    Ok(())
}

fn validate_first_save_task_id(task_id: &str) -> Result<(), String> {
    if task_id.len() != 11
        || !task_id.starts_with("TEXTEDIT-")
        || !matches!(
            task_id,
            "TEXTEDIT-01"
                | "TEXTEDIT-02"
                | "TEXTEDIT-03"
                | "TEXTEDIT-04"
                | "TEXTEDIT-05"
                | "TEXTEDIT-06"
                | "TEXTEDIT-07"
                | "TEXTEDIT-08"
                | "TEXTEDIT-09"
                | "TEXTEDIT-10"
        )
    {
        return Err("first-save scope requires frozen TEXTEDIT-01..10".into());
    }
    Ok(())
}

fn first_save_document_name(task_id: &str) -> Result<String, String> {
    validate_first_save_task_id(task_id)?;
    Ok(format!("cu-mvp-{}.txt", task_id.to_lowercase()))
}

fn expected_ax_role(stage: OwnedFirstSaveStage) -> &'static str {
    match stage {
        OwnedFirstSaveStage::EditReceiver => "AXTextArea",
        OwnedFirstSaveStage::OpenSavePanel => "AXMenuItem",
        OwnedFirstSaveStage::SetDirectory | OwnedFirstSaveStage::SetFilename => "AXTextField",
        OwnedFirstSaveStage::CommitSave => "AXButton",
    }
}

fn validate_target_attribute(field: &str, value: &str) -> Result<(), String> {
    require_nonempty(field, value)?;
    if value.len() > 256 {
        return Err(format!("{field} exceeds its bound"));
    }
    Ok(())
}

fn validate_id(field: &str, value: &str) -> Result<(), String> {
    require_nonempty(field, value)?;
    if value.len() > MAX_ID_BYTES {
        return Err(format!("{field} exceeds its bound"));
    }
    Ok(())
}

fn validate_sha256(field: &str, value: &str) -> Result<(), String> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(format!("{field} must be a lowercase SHA-256 digest"));
    }
    Ok(())
}

fn validate_canonical_absolute_path(path: &str) -> Result<(), String> {
    let canonical = path.starts_with('/')
        && path.len() <= MAX_PATH_BYTES
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .skip(1)
            .all(|component| !component.is_empty() && component != "." && component != "..");
    if !canonical {
        return Err("first-save path must be canonical absolute lexical form".into());
    }
    Ok(())
}

fn parent_directory(path: &str) -> Result<&str, String> {
    validate_canonical_absolute_path(path)?;
    path.rsplit_once('/')
        .map(|(parent, _)| parent)
        .filter(|parent| !parent.is_empty())
        .ok_or_else(|| "first-save target path has no parent directory".into())
}

fn leaf_name(path: &str) -> Result<&str, String> {
    validate_canonical_absolute_path(path)?;
    path.rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .ok_or_else(|| "first-save target path has no filename".into())
}

fn digest_with_domain(domain: &[u8], bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(domain);
    hasher.update(bytes);
    hex_digest(&hasher.finalize())
}

fn hex_digest(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop::device::{PermitRef, ScheduledPrimitive, SurfaceRef};
    use crate::desktop::domain::ExecutionDomain;

    const NOW: u64 = 1_800_000_000_100;
    const CONTENT: &str = "Lingxi TextEdit verification TEXTEDIT-01.\n";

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
            issued_unix_ms: NOW,
        }
    }

    fn scope() -> OwnedFirstSaveScope {
        let registration = untitled_registration();
        let (requested_content_sha256, requested_content_byte_count) =
            requested_content_commitment(CONTENT).unwrap();
        OwnedFirstSaveScope {
            root_task_id: RootTaskId::new("root-first-save-1").unwrap(),
            task_revision: 1,
            root_epoch: 1,
            attempt_id: AttemptId::new("attempt-first-save-1").unwrap(),
            session_epoch: 7,
            task_id: registration.task_id.clone(),
            untitled_registration_id: registration.registration_id.clone(),
            owner_process: registration.process_identity(),
            owner_window_id: "window-textedit-42".into(),
            target_path_sha256: target_path_commitment_for_untitled(&registration).unwrap(),
            target_directory_sha256: directory_commitment(&registration.output_directory).unwrap(),
            requested_content_sha256,
            requested_content_byte_count,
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

    fn receiver_proof() -> OwnedUntitledDocumentReceiverEvidence {
        let registration = untitled_registration();
        let mut proof: OwnedUntitledDocumentReceiverEvidence = serde_json::from_value(
            serde_json::json!({
                "registration_id": registration.registration_id,
                "task_id": registration.task_id,
                "profile": "owned_untitled_text_edit_receiver_v1",
                "provenance": {
                    "identity_boundary": {"namespace":"22222222-2222-4222-8222-222222222222","generation":1},
                    "snapshot_id":"snapshot-first-save-1","source_sequence":1,
                    "observed_ms":NOW,"valid_until_ms":NOW + 5000,"clock_domain":"mach_absolute"
                },
                "process": {"pid":42,"start_seconds":1700000000,"start_micros":123456},
                "window_id":"window-textedit-42",
                "window_object_ref":"window-object-42","window_frame":{"x":0.0,"y":0.0,"width":800.0,"height":600.0},
                "actual_object_ref":"receiver-42","receiver_frame":{"x":10.0,"y":10.0,"width":780.0,"height":500.0},
                "application_focused_object_ref":"receiver-42","system_focused_object_ref":"receiver-42",
                "ancestry":[
                    {"object_ref":"scroll-42","role":"AXScrollArea"},
                    {"object_ref":"window-object-42","role":"AXWindow"}
                ],
                "owned_window_count":1,"eligible_receiver_count":1,"scope_complete":true,
                "profile_eligible":true,"marked_range_stable_unmarked":true,"observer_state":"continuous","secure":false,
                "ax_document":{"before":{"status":{"status":"no_value","code":-25212},"observed_ms":NOW + 5,"timely":true},"after":{"status":{"status":"unsupported","code":-25205},"observed_ms":NOW + 10,"timely":true}},
                "role":{"status":"value","value":"AXTextArea"},"subrole":{"status":"value","value":""},
                "enabled":{"status":"value","value":true},"focused":{"status":"value","value":true},"value_settable":{"status":"value","value":true},
                "marked_range_before":{"receiver_object_ref":"receiver-42","receiver_same_cf_as_actual_object_ref":true,"observed_ms":NOW + 12,"observation":{"status":"value","value":{"location":0,"length":0}}},
                "marked_range_after":{"receiver_object_ref":"receiver-42","receiver_same_cf_as_actual_object_ref":true,"observed_ms":NOW + 15,"observation":{"status":"value","value":{"location":0,"length":0}}}
            }),
        )
        .unwrap();
        proof.provenance.snapshot_id = RequestId::new("snapshot-first-save-1").unwrap();
        proof
    }

    fn read_identity(
        scope: &OwnedFirstSaveScope,
        sequence: u64,
        observed_ms: u64,
    ) -> OwnedFirstSaveReadIdentity {
        OwnedFirstSaveReadIdentity {
            source_session_id: "source-session-first-save".into(),
            session_epoch: scope.session_epoch,
            snapshot_id: RequestId::new(format!("snapshot-first-save-{sequence}")).unwrap(),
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

    fn receiver_proof_for(
        read: &OwnedFirstSaveReadIdentity,
    ) -> OwnedUntitledDocumentReceiverEvidence {
        let mut proof = receiver_proof();
        proof.provenance.snapshot_id = read.snapshot_id.clone();
        proof.provenance.source_sequence = read.source_sequence;
        proof.provenance.observed_ms = read.observed_ms;
        proof.provenance.valid_until_ms = read.valid_until_ms;
        proof.provenance.clock_domain = read.clock_domain.clone();
        proof.provenance.identity_boundary = read.identity_boundary.clone();
        proof.ax_document.before.observed_ms = read.observed_ms + 5;
        proof.ax_document.after.observed_ms = read.observed_ms + 10;
        proof.marked_range_before.observed_ms = read.observed_ms + 12;
        proof.marked_range_after.observed_ms = read.observed_ms + 15;
        proof
    }

    fn format_evidence() -> OwnedFirstSaveDocumentFormatEvidence {
        OwnedFirstSaveDocumentFormatEvidence {
            document_format: OwnedFirstSaveDocumentFormat::PlainText,
            format_menu_census_complete: true,
            enabled_make_rich_text_item_count: 1,
            make_plain_text_item_count: 0,
        }
    }

    fn action_target(
        scope: &OwnedFirstSaveScope,
        stage: OwnedFirstSaveStage,
        object_ref: Option<ObjectRef>,
    ) -> OwnedFirstSaveActionTargetEvidence {
        let object_ref = object_ref.unwrap_or_else(|| {
            ObjectRef::new(format!("first-save-target-{}", stage.index())).unwrap()
        });
        let frame = if stage == OwnedFirstSaveStage::EditReceiver {
            Rect {
                x: 10.0,
                y: 10.0,
                width: 780.0,
                height: 500.0,
            }
        } else {
            Rect {
                x: 20.0,
                y: 20.0,
                width: 120.0,
                height: 24.0,
            }
        };
        let identifier = match stage {
            OwnedFirstSaveStage::EditReceiver => None,
            OwnedFirstSaveStage::OpenSavePanel => Some("com.apple.TextEdit.saveAs".into()),
            OwnedFirstSaveStage::SetDirectory => Some("savePanel.directory".into()),
            OwnedFirstSaveStage::SetFilename => Some("savePanel.filename".into()),
            OwnedFirstSaveStage::CommitSave => Some("savePanel.save".into()),
        };
        let label = match stage {
            OwnedFirstSaveStage::EditReceiver => None,
            OwnedFirstSaveStage::OpenSavePanel => Some("Save As…".into()),
            OwnedFirstSaveStage::SetDirectory => Some("Where".into()),
            OwnedFirstSaveStage::SetFilename => Some("Save As".into()),
            OwnedFirstSaveStage::CommitSave => Some("Save".into()),
        };
        let containing_window_id = match stage {
            OwnedFirstSaveStage::SetDirectory
            | OwnedFirstSaveStage::SetFilename
            | OwnedFirstSaveStage::CommitSave => "save-panel-99".into(),
            _ => scope.owner_window_id.clone(),
        };
        let role = match stage {
            OwnedFirstSaveStage::EditReceiver => OwnedFirstSaveActionTargetRole::TextReceiver,
            OwnedFirstSaveStage::OpenSavePanel => OwnedFirstSaveActionTargetRole::SaveAsMenuItem,
            OwnedFirstSaveStage::SetDirectory => {
                OwnedFirstSaveActionTargetRole::SavePanelDirectoryField
            }
            OwnedFirstSaveStage::SetFilename => {
                OwnedFirstSaveActionTargetRole::SavePanelFilenameField
            }
            OwnedFirstSaveStage::CommitSave => OwnedFirstSaveActionTargetRole::SavePanelSaveButton,
        };
        let child = OwnedFirstSaveTargetChild {
            object_ref: object_ref.clone(),
            role: expected_ax_role(stage).into(),
            identifier: identifier.clone(),
            label: label.clone(),
            frame,
        };
        OwnedFirstSaveActionTargetEvidence {
            object_ref,
            parent_object_ref: ObjectRef::new(if stage == OwnedFirstSaveStage::EditReceiver {
                "scroll-42".into()
            } else {
                format!("first-save-parent-{}", stage.index())
            })
            .unwrap(),
            containing_window_id,
            parent_role: match stage {
                OwnedFirstSaveStage::EditReceiver => "AXScrollArea",
                OwnedFirstSaveStage::OpenSavePanel => "AXMenu",
                _ => "AXSheet",
            }
            .into(),
            role,
            identifier,
            label,
            frame,
            parent_children: vec![child],
            target_child_index: 0,
            parent_census_complete: true,
            enabled: true,
            secure: false,
            value_settable: matches!(
                stage,
                OwnedFirstSaveStage::EditReceiver
                    | OwnedFirstSaveStage::SetDirectory
                    | OwnedFirstSaveStage::SetFilename
            ),
            press_action: matches!(
                stage,
                OwnedFirstSaveStage::OpenSavePanel | OwnedFirstSaveStage::CommitSave
            ),
        }
    }

    fn source_proof(
        scope: &OwnedFirstSaveScope,
        stage: OwnedFirstSaveStage,
        read: OwnedFirstSaveReadIdentity,
        fact: OwnedFirstSaveSourceFact,
    ) -> OwnedFirstSaveSourceProof {
        let receiver_ref = match &fact {
            OwnedFirstSaveSourceFact::UntitledReceiver { receiver, .. }
            | OwnedFirstSaveSourceFact::EditedReceiver { receiver, .. }
                if stage == OwnedFirstSaveStage::EditReceiver =>
            {
                Some(receiver.actual_object_ref.clone())
            }
            _ => None,
        };
        OwnedFirstSaveSourceProof {
            scope: scope.clone(),
            stage,
            read,
            target_ref: stage.target_ref().into(),
            document_format: format_evidence(),
            action_target: action_target(scope, stage, receiver_ref),
            fact,
        }
    }

    #[test]
    fn scope_is_frozen_to_untitled_registration_and_exact_hashes() {
        let scope = scope();
        let registration = untitled_registration();
        scope
            .validate_for_untitled_registration(&registration)
            .unwrap();
        let mut wrong = registration.clone();
        wrong.task_id = "TEXTEDIT-02".into();
        assert!(scope.validate_for_untitled_registration(&wrong).is_err());
        let mut bad_scope = scope;
        bad_scope.task_id = "TEXTEDIT-11".into();
        assert!(bad_scope.validate().is_err());
    }

    #[test]
    fn source_proofs_require_stage_specific_evidence_and_linked_panel() {
        let scope = scope();
        let initial_read = read_identity(&scope, 1, NOW);
        let receiver = receiver_proof_for(&initial_read);
        let initial = source_proof(
            &scope,
            OwnedFirstSaveStage::EditReceiver,
            initial_read,
            OwnedFirstSaveSourceFact::UntitledReceiver {
                receiver: Box::new(receiver.clone()),
                plain_text: true,
            },
        );
        initial.validate().unwrap();

        let open_read = read_identity(&scope, 2, NOW + 20);
        let open_receiver = receiver_proof_for(&open_read);
        let value = OwnedFirstSaveValueReadback {
            receiver_object_ref: receiver.actual_object_ref.clone(),
            receiver_same_cf_as_actual_object_ref: true,
            value_sha256: scope.requested_content_sha256.clone(),
            value_byte_count: scope.requested_content_byte_count,
            observed_ms: NOW + 25,
        };
        let open_panel = source_proof(
            &scope,
            OwnedFirstSaveStage::OpenSavePanel,
            open_read,
            OwnedFirstSaveSourceFact::EditedReceiver {
                receiver: Box::new(open_receiver),
                value_readback: value,
                plain_text: true,
            },
        );
        open_panel.validate().unwrap();

        let mut broken_panel = panel(&scope);
        broken_panel.owner_sheet_window_ids.clear();
        assert!(broken_panel.validate_for(&scope).is_err());
        let mut foreign_focus = panel(&scope);
        foreign_focus.system_focused_window_id = "other-window".into();
        assert!(foreign_focus.validate_for(&scope).is_err());

        let mut rich_text = initial;
        rich_text.document_format.document_format = OwnedFirstSaveDocumentFormat::RichText;
        assert!(rich_text.validate().is_err());
    }

    fn grant(
        stage: OwnedFirstSaveStage,
        proof: OwnedFirstSaveSourceProof,
    ) -> OwnedFirstSaveDeviceAuthorization {
        let scope = proof.scope.clone();
        let issued_ms = proof.latest_observed_ms() + 1;
        let contents = if stage == OwnedFirstSaveStage::EditReceiver {
            Some(CONTENT.to_string())
        } else {
            None
        };
        OwnedFirstSaveDeviceAuthorization {
            grant: Box::new(OwnedFirstSaveOneShotGrant {
                scope: scope.clone(),
                stage,
                grant_id: format!("grant-{}", stage.index()),
                intent_id: format!("intent-{}", stage.index()),
                source_proof: Box::new(proof),
                issued_ms,
                expires_ms: issued_ms + 1_000,
            }),
            target_path: format!(
                "/private/tmp/owned-first-save-01/{}",
                first_save_document_name(&scope.task_id).unwrap()
            ),
            requested_contents: contents,
            registration: Box::new(untitled_registration()),
        }
    }

    fn device_intent(authorization: &OwnedFirstSaveDeviceAuthorization) -> ActionIntent {
        let grant = &authorization.grant;
        let expected = authorization.expected_value_for_stage();
        let primitive = match grant.stage {
            OwnedFirstSaveStage::EditReceiver
            | OwnedFirstSaveStage::SetDirectory
            | OwnedFirstSaveStage::SetFilename => Primitive::AxAction {
                action: AxActionKind::SetValue {
                    value: expected.unwrap().to_string(),
                },
            },
            OwnedFirstSaveStage::OpenSavePanel | OwnedFirstSaveStage::CommitSave => {
                Primitive::AxAction {
                    action: AxActionKind::Press,
                }
            }
        };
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
            surface: SurfaceRef {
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

    fn completed_device_receipt(intent: &ActionIntent) -> Receipt {
        let submitted_at_ms = intent.latest_start_ms - 40;
        Receipt {
            intent_id: intent.intent_id.clone(),
            attempt_id: intent.attempt_id.clone(),
            session_epoch: intent.session_epoch,
            status: ReceiptStatus::Completed,
            reason_code: None,
            reason: None,
            submitted: vec![SubmittedAction::Native {
                at_ms: submitted_at_ms,
                primitive: intent.steps[0].primitive.clone(),
                cleanup: false,
            }],
            release_status: ReleaseStatus::NotNeeded,
            command_end_ms: Some(submitted_at_ms + 30),
            input_end_ms: Some(submitted_at_ms + 20),
            at_ms: submitted_at_ms + 40,
        }
    }

    fn completed_chain(scope: &OwnedFirstSaveScope) -> OwnedFirstSaveReceiptChain {
        let mut receipts = Vec::new();
        let mut predecessor: Option<String> = None;
        for (index, stage) in OwnedFirstSaveStage::ORDERED.into_iter().enumerate() {
            let read = read_identity(scope, index as u64 + 1, NOW + index as u64 * 100);
            let fact = match stage {
                OwnedFirstSaveStage::EditReceiver => OwnedFirstSaveSourceFact::UntitledReceiver {
                    receiver: Box::new(receiver_proof_for(&read)),
                    plain_text: true,
                },
                OwnedFirstSaveStage::OpenSavePanel => OwnedFirstSaveSourceFact::EditedReceiver {
                    receiver: Box::new(receiver_proof_for(&read)),
                    value_readback: OwnedFirstSaveValueReadback {
                        receiver_object_ref: receiver_proof().actual_object_ref,
                        receiver_same_cf_as_actual_object_ref: true,
                        value_sha256: scope.requested_content_sha256.clone(),
                        value_byte_count: scope.requested_content_byte_count,
                        observed_ms: read.observed_ms + 20,
                    },
                    plain_text: true,
                },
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
            let source = source_proof(scope, stage, read, fact);
            let authorization = grant(stage, source);
            let intent = device_intent(&authorization);
            let receipt = completed_device_receipt(&intent);
            let completed = OwnedFirstSaveCompletedReceipt::from_device_receipt(
                &authorization,
                &intent,
                &receipt,
                predecessor.clone(),
            )
            .unwrap();
            predecessor = Some(completed.intent_id.clone());
            receipts.push(completed);
        }
        OwnedFirstSaveReceiptChain {
            scope: scope.clone(),
            receipts,
        }
    }

    #[test]
    fn completed_receipt_requires_actual_exact_device_receipt_and_fixed_chain() {
        let scope = scope();
        let read = read_identity(&scope, 1, NOW);
        let source = source_proof(
            &scope,
            OwnedFirstSaveStage::EditReceiver,
            read.clone(),
            OwnedFirstSaveSourceFact::UntitledReceiver {
                receiver: Box::new(receiver_proof_for(&read)),
                plain_text: true,
            },
        );
        let authorization = grant(OwnedFirstSaveStage::EditReceiver, source);
        authorization.validate_at(NOW + 100).unwrap();
        let intent = device_intent(&authorization);
        let receipt = completed_device_receipt(&intent);
        intent.validate().unwrap();
        receipt.validate().unwrap();
        let completed = OwnedFirstSaveCompletedReceipt::from_device_receipt(
            &authorization,
            &intent,
            &receipt,
            None,
        )
        .unwrap();
        assert_eq!(completed.status, ReceiptStatus::Completed);

        // Core can finish an atomic call before its authority window ends.
        // Preserve the actual receipt; do not wait until or substitute the
        // command deadline for the physical input-return timestamp.
        let mut atomic = receipt.clone();
        atomic.reason = Some("atomic input returned; effect not verified".into());
        atomic.at_ms = atomic.input_end_ms.unwrap();
        atomic.command_end_ms = Some(intent.latest_start_ms + intent.duration_ms);
        assert!(atomic.at_ms < atomic.command_end_ms.unwrap());
        OwnedFirstSaveCompletedReceipt::from_device_receipt(&authorization, &intent, &atomic, None)
            .unwrap()
            .validate()
            .unwrap();
        for invalid in 0..3 {
            let mut changed = atomic.clone();
            match invalid {
                0 => changed.reason = Some("unrecognized completion".into()),
                1 => changed.at_ms = changed.input_end_ms.unwrap() - 1,
                _ => changed.command_end_ms = Some(intent.latest_start_ms + intent.duration_ms + 1),
            }
            assert!(
                OwnedFirstSaveCompletedReceipt::from_device_receipt(
                    &authorization,
                    &intent,
                    &changed,
                    None,
                )
                .is_err()
            );
        }

        let mut background_coordinate = intent.clone();
        background_coordinate.coordinate_space = CoordinateSpace::TargetObject;
        assert!(
            OwnedFirstSaveCompletedReceipt::from_device_receipt(
                &authorization,
                &background_coordinate,
                &completed_device_receipt(&background_coordinate),
                None,
            )
            .is_err()
        );

        let mut late_start = intent.clone();
        late_start.latest_start_ms = authorization.grant.issued_ms + 9;
        assert!(late_start.validate().is_ok());
        assert!(
            OwnedFirstSaveCompletedReceipt::from_device_receipt(
                &authorization,
                &late_start,
                &receipt,
                None,
            )
            .is_err()
        );

        let mut command_overrun = intent.clone();
        command_overrun.latest_start_ms = authorization.grant.issued_ms + 10;
        command_overrun.duration_ms = 20;
        assert!(command_overrun.validate().is_ok());
        assert!(
            OwnedFirstSaveCompletedReceipt::from_device_receipt(
                &authorization,
                &command_overrun,
                &receipt,
                None,
            )
            .is_err()
        );

        let mut grant_overrun = intent.clone();
        grant_overrun.latest_start_ms = authorization.grant.expires_ms - 50;
        assert!(
            OwnedFirstSaveCompletedReceipt::from_device_receipt(
                &authorization,
                &grant_overrun,
                &receipt,
                None,
            )
            .is_err()
        );

        let mut overflow = intent.clone();
        overflow.latest_start_ms = u64::MAX - 10;
        overflow.duration_ms = 100;
        assert!(
            OwnedFirstSaveCompletedReceipt::from_device_receipt(
                &authorization,
                &overflow,
                &receipt,
                None,
            )
            .is_err()
        );

        let mut unknown = receipt;
        unknown.status = ReceiptStatus::Unknown;
        assert!(
            OwnedFirstSaveCompletedReceipt::from_device_receipt(
                &authorization,
                &intent,
                &unknown,
                None,
            )
            .is_err()
        );

        let mut generic_text = intent.clone();
        generic_text.steps[0].primitive = Primitive::TypeText {
            text: CONTENT.into(),
        };
        assert!(
            OwnedFirstSaveCompletedReceipt::from_device_receipt(
                &authorization,
                &generic_text,
                &completed_device_receipt(&generic_text),
                None,
            )
            .is_err()
        );
    }

    #[test]
    fn public_stage_request_is_exact_and_recovers_only_the_private_bootstrap() {
        let scope = scope();
        let read = read_identity(&scope, 1, NOW);
        let fact = OwnedFirstSaveSourceFact::UntitledReceiver {
            receiver: Box::new(receiver_proof_for(&read)),
            plain_text: true,
        };
        let auth = grant(
            OwnedFirstSaveStage::EditReceiver,
            source_proof(&scope, OwnedFirstSaveStage::EditReceiver, read, fact),
        );
        let bootstrap = OwnedFirstSaveBootstrap {
            registration: Box::new(untitled_registration()),
            requested_contents: CONTENT.into(),
        };
        let recovered = bootstrap.authorization(&auth.grant).unwrap();
        assert_eq!(recovered, auth);
        let request = OwnedFirstSaveExecutionRequest {
            grant: auth.grant.clone(),
            intent: Box::new(device_intent(&auth)),
            acked_stop_seq: 0,
        };
        request.validate_for_authorization(&recovered).unwrap();
        let wire = serde_json::to_value(&request).unwrap();
        assert!(wire.get("registration").is_none() && wire.get("target_path").is_none());
        let mut wrong = request.clone();
        wrong.intent.task_id = scope.task_id.clone();
        assert!(wrong.validate().is_err());
        let mut wrong = request.clone();
        wrong.intent.evidence_id = "other-read".into();
        assert!(wrong.validate().is_err());
        let mut wrong = request.clone();
        wrong.intent.steps[0].primitive = Primitive::AxAction {
            action: AxActionKind::SetValue {
                value: "different authorized bytes".into(),
            },
        };
        assert!(wrong.validate_for_authorization(&recovered).is_err());
        let mut wrong = bootstrap;
        wrong.requested_contents.push('!');
        assert!(wrong.authorization(&auth.grant).is_err());
    }

    #[test]
    fn first_save_receipt_chain_interop_golden_matches_fixture() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../contracts/desktop-v1/owned-first-save-chain.json"
        )))
        .unwrap();
        let fixture_chain: OwnedFirstSaveReceiptChain =
            serde_json::from_value(fixture["chain"].clone()).unwrap();
        fixture_chain.validate().unwrap();
        assert_eq!(
            fixture_chain.sha256().unwrap(),
            fixture["sha256"].as_str().unwrap()
        );
        assert_eq!(fixture_chain, completed_chain(&scope()));
    }

    #[test]
    fn promotion_requires_completed_chain_saved_source_proof_and_exact_main_file() {
        let scope = scope();
        let chain = completed_chain(&scope);
        chain.validate().unwrap();
        let hash = chain.sha256().unwrap();
        let saved = OwnedFirstSaveSavedDocumentProof {
            scope: scope.clone(),
            source_session_id: "source-session-first-save".into(),
            session_epoch: scope.session_epoch,
            snapshot_id: RequestId::new("snapshot-saved-first-save").unwrap(),
            clock_domain: "mach_absolute".into(),
            identity_boundary: SourceIdentityBoundary {
                namespace: "22222222-2222-4222-8222-222222222222".into(),
                generation: 1,
            },
            source_sequence: 9,
            observed_ms: chain.receipts[4].receipt_at_ms + 2,
            valid_until_ms: chain.receipts[4].receipt_at_ms + 2_000,
            owner_process: scope.owner_process.clone(),
            owner_window_id: scope.owner_window_id.clone(),
            document_format: format_evidence(),
            no_active_save_panel: true,
            receiver_object_ref: receiver_proof().actual_object_ref.clone(),
            ax_document_path_sha256_before: scope.target_path_sha256.clone(),
            ax_document_path_sha256_after: scope.target_path_sha256.clone(),
            ax_document_read_before_ms: chain.receipts[4].receipt_at_ms + 3,
            ax_document_read_after_ms: chain.receipts[4].receipt_at_ms + 6,
            value_sha256: scope.requested_content_sha256.clone(),
            value_byte_count: scope.requested_content_byte_count,
            value_observed_ms: chain.receipts[4].receipt_at_ms + 5,
            application_focused_object_ref: receiver_proof().actual_object_ref.clone(),
            system_focused_object_ref: receiver_proof().actual_object_ref,
            scope_complete: true,
            observer_state: OwnedScopeObserverState::Continuous,
            secure: false,
        };
        let mut out_of_bracket = saved.clone();
        out_of_bracket.value_observed_ms = saved.ax_document_read_before_ms - 1;
        assert!(out_of_bracket.validate().is_err());
        out_of_bracket.value_observed_ms = saved.ax_document_read_after_ms + 1;
        assert!(out_of_bracket.validate().is_err());
        let challenge = OwnedFirstSavePromotionChallenge {
            scope: scope.clone(),
            challenge_id: "challenge-first-save-01".into(),
            receipt_chain_sha256: hash.clone(),
            receipt_chain: Box::new(chain),
            saved_document_proof: Box::new(saved),
            issued_ms: NOW + 1_000,
            expires_ms: NOW + 5_000,
        };
        challenge.validate().unwrap();

        let registration = OwnedDocumentRegistration {
            version: 1,
            registration_id: "33333333-3333-4333-8333-333333333333".into(),
            pid: scope.owner_process.pid,
            start_seconds: scope.owner_process.start_seconds,
            start_micros: scope.owner_process.start_micros,
            executable_path: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit".into(),
            bundle_id: "com.apple.TextEdit".into(),
            document_path: "/private/tmp/owned-first-save-01/cu-mvp-textedit-01.txt".into(),
            document_sha256: scope.requested_content_sha256.clone(),
            document_dev: 1,
            document_ino: 3,
            directory_dev: 1,
            directory_ino: 2,
            issued_unix_ms: NOW + 1_100,
        };
        let completion = OwnedFirstSavePromotionCompletion {
            scope,
            challenge_id: challenge.challenge_id.clone(),
            receipt_chain_sha256: hash,
            registration: Box::new(registration),
            file_byte_count: requested_content_commitment(CONTENT).unwrap().1,
        };
        completion
            .validate_for_challenge(
                &challenge,
                &untitled_registration(),
                NOW + 1_200,
                NOW + 1_200,
            )
            .unwrap();
    }
}
