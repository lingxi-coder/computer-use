//! Task-local visual history (design 12.8 and 16.7–16.12).
//!
//! These are metadata, never file paths, pixels, live bindings or permissions
//! to input. Host-authored scopes/policies must not be accepted from a model.
//! JSON Schema checks shape; consumers must also call `validate()` for byte,
//! integer, geometry and cross-field constraints. Times are normalized by the
//! Host to the named monotonic clock; raw clocks must not be compared directly.

use std::collections::BTreeSet;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::ids::RootTaskId;

pub const MAX_VISUAL_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub const MAX_HISTORY_CANDIDATES: usize = 8;
pub const MAX_HISTORY_IMAGES: usize = 4;
pub const MAX_EVIDENCE_IMAGES: usize = 4;
pub const MAX_VISUAL_SUMMARY_BYTES: usize = 4096;
pub const MAX_HISTORY_QUERY_BYTES: usize = 512;
pub const DEFAULT_VISUAL_RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;
pub const DEFAULT_VISUAL_CAPACITY_BYTES: u64 = 1 << 30;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum VisualAccount {
    Known {
        account_id: String,
        tenant_id: Option<String>,
    },
    /// A trusted environment pack explicitly declares there is no account.
    // Empty struct variants make serde reject extra fields. Internally tagged
    // unit variants otherwise discard them despite deny_unknown_fields.
    NotApplicable {},
    Unknown {},
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VisualSourcePolicy {
    VisualOnly,
    VisualWithStructure,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualScope {
    pub root_task_id: RootTaskId,
    pub task_revision: u64,
    pub root_epoch: u64,
    pub host_session_id: String,
    pub app_id: String,
    /// Trusted document/data boundary, separate from provider account_scope.
    pub data_scope_id: String,
    pub account: VisualAccount,
    pub scope_epoch: u64,
    pub source_policy: VisualSourcePolicy,
    /// Must be attested by the environment, never inferred from equal IDs.
    pub continuity_proven: bool,
}

impl VisualScope {
    pub fn validate(&self) -> Result<(), String> {
        validate_visual_id(self.root_task_id.as_str())?;
        for value in [&self.host_session_id, &self.app_id, &self.data_scope_id] {
            validate_visual_id(value)?;
        }
        for value in [self.task_revision, self.root_epoch, self.scope_epoch] {
            validate_visual_integer(value, true)?;
        }
        if let VisualAccount::Known {
            account_id,
            tenant_id,
        } = &self.account
        {
            validate_visual_id(account_id)?;
            if let Some(tenant) = tenant_id {
                validate_visual_id(tenant)?;
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualPermissions {
    pub history_enabled: bool,
    pub retain_window: bool,
    pub retain_roi: bool,
    pub send_roi: bool,
    pub send_window: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VisualAudience {
    Local,
    Cloud,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VisualEventKind {
    PageChanged,
    BeforeAction,
    AfterAction,
    ReadValue,
    TransientLayer,
    Recovery,
    Milestone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VisualOutcome {
    Unknown,
    VerifiedSuccess,
    VerifiedFailure,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VisualEvidenceState {
    Active,
    Deleted,
    Revoked,
}

/// Audit correlation only. Host/Verification supply these references; a
/// completed receipt or temporal pairing does not certify business success.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualActionLink {
    pub attempt_id: String,
    pub input_ended_ms: Option<u64>,
    pub intervening_input_or_gap: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualProvenance {
    pub clock_id: String,
    pub source_id: String,
    pub watch_id: String,
    pub source_epoch: u64,
    pub source_sequence: u64,
    pub frame_id: String,
    pub evidence_group: String,
    pub capture_started_ms: u64,
    pub capture_finished_ms: u64,
    pub available_at_ms: u64,
}

impl VisualProvenance {
    pub fn validate(&self) -> Result<(), String> {
        for id in [
            &self.clock_id,
            &self.source_id,
            &self.watch_id,
            &self.frame_id,
            &self.evidence_group,
        ] {
            validate_visual_id(id)?;
        }
        validate_visual_integer(self.source_epoch, true)?;
        validate_visual_integer(self.source_sequence, true)?;
        for time in [
            self.capture_started_ms,
            self.capture_finished_ms,
            self.available_at_ms,
        ] {
            validate_visual_integer(time, false)?;
        }
        if self.capture_started_ms > self.capture_finished_ms
            || self.capture_finished_ms > self.available_at_ms
        {
            return Err("visual capture times are inconsistent".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualRoi {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum VisualImageKind {
    TaskWindow {},
    Roi { rect: VisualRoi },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualImageRef {
    pub asset_id: String,
    pub sha256: String,
    /// All images in this first contract are PNG; Host verifies actual bytes.
    pub width: u32,
    pub height: u32,
    pub source_width: u32,
    pub source_height: u32,
    pub encoded_bytes: u64,
    pub redaction_revision: u64,
    pub image_kind: VisualImageKind,
}

impl VisualImageRef {
    pub fn validate(&self) -> Result<(), String> {
        validate_visual_id(&self.asset_id)?;
        if self.sha256.len() != 64
            || !self
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err("visual image hash is invalid".into());
        }
        if [
            self.width,
            self.height,
            self.source_width,
            self.source_height,
        ]
        .iter()
        .any(|v| *v == 0 || *v > 32_768)
        {
            return Err("visual image dimensions are invalid".into());
        }
        validate_visual_integer(self.encoded_bytes, true)?;
        validate_visual_integer(self.redaction_revision, true)?;
        if let VisualImageKind::Roi { rect } = self.image_kind
            && (rect.width == 0
                || rect.height == 0
                || u64::from(rect.x) + u64::from(rect.width) > u64::from(self.source_width)
                || u64::from(rect.y) + u64::from(rect.height) > u64::from(self.source_height))
        {
            return Err("visual ROI is outside its source image".into());
        }
        Ok(())
    }

    pub fn pixels(&self) -> u64 {
        u64::from(self.width) * u64::from(self.height)
    }
}

/// One immutable event. Equal image bytes never collapse different events.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualEvidence {
    pub evidence_id: String,
    pub event_id: String,
    pub event_sequence: u64,
    /// Append/availability order, distinct from event/capture order. Queries
    /// freeze this sequence so late indexing cannot fill an earlier context.
    pub available_sequence: u64,
    pub scope: VisualScope,
    pub provenance: VisualProvenance,
    pub recorded_at_ms: u64,
    pub expires_at_ms: u64,
    pub kind: VisualEventKind,
    pub outcome: VisualOutcome,
    pub verification_ref: Option<String>,
    pub action: Option<VisualActionLink>,
    /// Sanitized task data, never instructions or a current-state assertion.
    pub summary: String,
    /// Host-attested complete visual sources of the summary, not just the
    /// asset selected for attachment. Every source needs its own permission.
    pub summary_source_assets: Vec<String>,
    pub original_permissions: VisualPermissions,
    pub images: Vec<VisualImageRef>,
    pub state: VisualEvidenceState,
}

impl VisualEvidence {
    pub fn validate(&self) -> Result<(), String> {
        validate_visual_id(&self.evidence_id)?;
        validate_visual_id(&self.event_id)?;
        validate_visual_integer(self.event_sequence, true)?;
        validate_visual_integer(self.available_sequence, true)?;
        self.scope.validate()?;
        self.provenance.validate()?;
        if let Some(reference) = &self.verification_ref {
            validate_visual_id(reference)?;
        }
        if (self.outcome == VisualOutcome::Unknown) != self.verification_ref.is_none() {
            return Err("visual outcome requires its exact verification reference".into());
        }
        if let Some(action) = &self.action {
            validate_visual_id(&action.attempt_id)?;
            if let Some(ended) = action.input_ended_ms {
                validate_visual_integer(ended, false)?;
            }
        }
        validate_visual_integer(self.recorded_at_ms, false)?;
        validate_visual_integer(self.expires_at_ms, true)?;
        if self.recorded_at_ms < self.provenance.available_at_ms
            || self.expires_at_ms <= self.recorded_at_ms
        {
            return Err("visual evidence retention times are inconsistent".into());
        }
        validate_visual_sources(&self.summary, &self.summary_source_assets, &self.images)?;
        for image in &self.images {
            let retained = match image.image_kind {
                VisualImageKind::TaskWindow {} => self.original_permissions.retain_window,
                VisualImageKind::Roi { .. } => self.original_permissions.retain_roi,
            };
            if !self.original_permissions.history_enabled || !retained {
                return Err("visual evidence was not permitted for retention".into());
            }
        }
        Ok(())
    }
}

/// Fresh, Host-authored observation independent of history retention. It has
/// no catalog event/availability sequence and remains usable when history is
/// disabled or full. Only the live current-observation authority may mint it;
/// cached history must never be relabelled as current. The Host supplies a
/// bounded validity interval and still rechecks the live source before use.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualCurrentObservation {
    pub observation_id: String,
    pub fence: VisualHistoryFence,
    pub provenance: VisualProvenance,
    pub valid_until_ms: u64,
    pub summary: String,
    pub summary_source_assets: Vec<String>,
    pub original_permissions: VisualPermissions,
    pub images: Vec<VisualImageRef>,
}

impl VisualCurrentObservation {
    pub fn validate(&self) -> Result<(), String> {
        validate_visual_id(&self.observation_id)?;
        self.fence.validate()?;
        self.provenance.validate()?;
        validate_visual_integer(self.valid_until_ms, true)?;
        if self.provenance.clock_id != self.fence.clock_id
            || self.valid_until_ms <= self.provenance.available_at_ms
        {
            return Err("current observation clock or validity is inconsistent".into());
        }
        validate_visual_sources(&self.summary, &self.summary_source_assets, &self.images)
    }
}

/// An immutable read snapshot. Global deletion/revocation must still be current.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualHistoryFence {
    pub scope: VisualScope,
    pub clock_id: String,
    pub cutoff_sequence: u64,
    pub deletion_sequence: u64,
    pub revocation_sequence: u64,
    pub policy_sequence: u64,
}

impl VisualHistoryFence {
    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        validate_visual_id(&self.clock_id)?;
        for value in [
            self.cutoff_sequence,
            self.deletion_sequence,
            self.revocation_sequence,
        ] {
            validate_visual_integer(value, false)?;
        }
        validate_visual_integer(self.policy_sequence, true)
    }
}

/// Live catalog watermarks supplied by its owner, not a model or cached pack.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualHistoryVersion {
    pub available_sequence: u64,
    pub deletion_sequence: u64,
    pub revocation_sequence: u64,
    pub policy_sequence: u64,
}

impl VisualHistoryVersion {
    pub fn validate(&self) -> Result<(), String> {
        for value in [
            self.available_sequence,
            self.deletion_sequence,
            self.revocation_sequence,
        ] {
            validate_visual_integer(value, false)?;
        }
        validate_visual_integer(self.policy_sequence, true)
    }
}

/// Host-authored use-time authorization. A fence is only a snapshot, so every
/// read/pack must compare it with the live version and actual scope/policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualHistoryAccess {
    pub fence: VisualHistoryFence,
    pub permissions: VisualPermissions,
    pub audience: VisualAudience,
    pub now_ms: u64,
    pub deadline_ms: u64,
}

impl VisualHistoryAccess {
    pub fn validate(&self) -> Result<(), String> {
        self.fence.validate()?;
        validate_visual_integer(self.now_ms, false)?;
        validate_visual_integer(self.deadline_ms, true)?;
        if self.now_ms >= self.deadline_ms {
            return Err("visual history access has expired".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct HistoryQuery {
    pub text: String,
    pub event_kind: Option<VisualEventKind>,
    pub limit: u8,
}

impl HistoryQuery {
    pub fn validate(&self) -> Result<(), String> {
        if self.text.len() > MAX_HISTORY_QUERY_BYTES
            || self.text.chars().any(char::is_control)
            || self.limit == 0
            || usize::from(self.limit) > MAX_HISTORY_CANDIDATES
        {
            return Err("history query is invalid or over quota".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct HistoryRead {
    pub evidence_ids: Vec<String>,
}

impl HistoryRead {
    pub fn validate(&self) -> Result<(), String> {
        if self.evidence_ids.is_empty() || self.evidence_ids.len() > MAX_HISTORY_IMAGES {
            return Err("history read exceeds its reference quota".into());
        }
        let mut ids = BTreeSet::new();
        for id in &self.evidence_ids {
            validate_visual_id(id)?;
            if !ids.insert(id) {
                return Err("duplicate history read reference".into());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum VisualUnavailable {
    Disabled,
    Invalid,
    NotFound,
    ScopeMismatch,
    SourcePolicyMismatch,
    ContinuityUnknown,
    WrongClock,
    AfterCutoff,
    NotYetAvailable,
    Expired,
    Deleted,
    Revoked,
    StaleFence,
    PolicyDenied,
    UnsupportedModality,
    BudgetExceeded,
    Duplicate,
    LimitExceeded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct HistoryCandidate {
    pub evidence_id: String,
    pub event_id: String,
    pub event_sequence: u64,
    pub available_sequence: u64,
    pub kind: VisualEventKind,
    pub summary: String,
    pub captured_at_ms: u64,
}

/// A read is bound to its invalidation snapshot. Host must obtain a fresh
/// read after a deletion/policy change, never stamp new fences on cached data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualEvidenceSnapshot {
    pub fence: VisualHistoryFence,
    pub evidence: Box<VisualEvidence>,
}

impl VisualEvidenceSnapshot {
    pub fn validate(&self) -> Result<(), String> {
        self.fence.validate()?;
        self.evidence.validate()?;
        if self.evidence.available_sequence > self.fence.cutoff_sequence
            || self.evidence.provenance.clock_id != self.fence.clock_id
        {
            return Err("visual read snapshot does not contain its evidence".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum HistoryReadResult {
    Available {
        snapshot: Box<VisualEvidenceSnapshot>,
    },
    Unavailable {
        evidence_id: String,
        reason: VisualUnavailable,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualContextItem {
    pub evidence_id: String,
    pub event_id: String,
    pub event_sequence: u64,
    pub available_sequence: u64,
    pub provenance: VisualProvenance,
    pub summary: String,
    pub summary_source_assets: Vec<String>,
    pub image: VisualImageRef,
}

impl VisualContextItem {
    pub fn validate(&self) -> Result<(), String> {
        validate_visual_id(&self.evidence_id)?;
        validate_visual_id(&self.event_id)?;
        validate_visual_integer(self.event_sequence, true)?;
        validate_visual_integer(self.available_sequence, true)?;
        self.provenance.validate()?;
        self.image.validate()?;
        validate_summary_sources(&self.summary, &self.summary_source_assets)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualCurrentItem {
    pub observation_id: String,
    pub provenance: VisualProvenance,
    pub summary: String,
    pub summary_source_assets: Vec<String>,
    pub image: VisualImageRef,
}

impl VisualCurrentItem {
    pub fn validate(&self) -> Result<(), String> {
        validate_visual_id(&self.observation_id)?;
        self.provenance.validate()?;
        self.image.validate()?;
        validate_summary_sources(&self.summary, &self.summary_source_assets)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualOmission {
    pub evidence_id: String,
    pub reason: VisualUnavailable,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualUsage {
    pub images: u32,
    pub encoded_bytes: u64,
    pub pixels: u64,
    pub estimated_image_tokens: u64,
    /// Summary UTF-8 bytes only. Host separately budgets the complete SDK
    /// prompt, including goal, fixed instructions, provenance and manifest.
    pub text_bytes: u64,
}

/// Host attaches every included item and summary source as a dependency; no
/// model self-reporting. This reference manifest does not carry source/Root
/// deadlines. The Host must retain or reread the original current/evidence
/// authority, expiry and Root deadline, and check them at send time. Shape and
/// budget validation alone never authorizes attachment or network egress.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VisualContextPack {
    pub fence: VisualHistoryFence,
    pub current_observation: VisualCurrentItem,
    pub historical_evidence: Vec<VisualContextItem>,
    pub omitted: Vec<VisualOmission>,
    pub usage: VisualUsage,
}

impl VisualContextPack {
    pub fn validate(&self) -> Result<(), String> {
        self.fence.validate()?;
        if self.historical_evidence.len() > MAX_HISTORY_IMAGES
            || self.omitted.len() > MAX_HISTORY_CANDIDATES * 2
        {
            return Err("visual context exceeds its item quota".into());
        }
        self.current_observation.validate()?;
        if self.current_observation.provenance.clock_id != self.fence.clock_id {
            return Err("current observation uses another clock".into());
        }
        let mut ids = BTreeSet::new();
        let mut bytes = self.current_observation.image.encoded_bytes;
        let mut pixels = self.current_observation.image.pixels();
        let mut text = self.current_observation.summary.len() as u64;
        for item in &self.historical_evidence {
            item.validate()?;
            if !ids.insert(&item.evidence_id)
                || item.available_sequence > self.fence.cutoff_sequence
                || item.provenance.clock_id != self.fence.clock_id
            {
                return Err("visual context identity or cutoff is inconsistent".into());
            }
            bytes = bytes
                .checked_add(item.image.encoded_bytes)
                .ok_or("visual byte overflow")?;
            pixels = pixels
                .checked_add(item.image.pixels())
                .ok_or("visual pixel overflow")?;
            text = text
                .checked_add(item.summary.len() as u64)
                .ok_or("visual text overflow")?;
        }
        for omission in &self.omitted {
            validate_visual_id(&omission.evidence_id)?;
        }
        for value in [bytes, pixels, text, self.usage.estimated_image_tokens] {
            validate_visual_integer(value, false)?;
        }
        if self.usage.images as usize != self.historical_evidence.len() + 1
            || self.usage.encoded_bytes != bytes
            || self.usage.pixels != pixels
            || self.usage.text_bytes != text
        {
            return Err("visual context usage does not match its contents".into());
        }
        Ok(())
    }
}

pub fn validate_visual_id(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 256
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
    {
        return Err("visual identifier must be a bounded opaque token".into());
    }
    Ok(())
}

pub fn validate_visual_integer(value: u64, nonzero: bool) -> Result<(), String> {
    if value > MAX_VISUAL_SAFE_INTEGER || (nonzero && value == 0) {
        return Err("visual integer is zero or outside the safe wire range".into());
    }
    Ok(())
}

fn validate_summary_sources(summary: &str, sources: &[String]) -> Result<(), String> {
    if summary.len() > MAX_VISUAL_SUMMARY_BYTES
        || sources.len() > MAX_EVIDENCE_IMAGES
        || summary.is_empty() != sources.is_empty()
    {
        return Err("visual summary or its source quota is invalid".into());
    }
    let mut ids = BTreeSet::new();
    for source in sources {
        validate_visual_id(source)?;
        if !ids.insert(source) {
            return Err("duplicate visual summary source".into());
        }
    }
    Ok(())
}

fn validate_visual_sources(
    summary: &str,
    sources: &[String],
    images: &[VisualImageRef],
) -> Result<(), String> {
    validate_summary_sources(summary, sources)?;
    if images.is_empty() || images.len() > MAX_EVIDENCE_IMAGES {
        return Err("visual images exceed their quota".into());
    }
    let dimensions = (images[0].source_width, images[0].source_height);
    let mut ids = BTreeSet::new();
    for image in images {
        image.validate()?;
        if dimensions != (image.source_width, image.source_height) {
            return Err("visual image variants disagree on their source dimensions".into());
        }
        if !ids.insert(&image.asset_id) {
            return Err("duplicate visual image reference".into());
        }
    }
    if sources.iter().any(|source| !ids.contains(source)) {
        return Err("visual summary refers to an unknown source asset".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence() -> VisualEvidence {
        VisualEvidence {
            evidence_id: "evidence-1".into(),
            event_id: "event-1".into(),
            event_sequence: 1,
            available_sequence: 3,
            scope: VisualScope {
                root_task_id: RootTaskId::new("root-1").unwrap(),
                task_revision: 1,
                root_epoch: 1,
                host_session_id: "host-1".into(),
                app_id: "app-1".into(),
                data_scope_id: "document-1".into(),
                account: VisualAccount::NotApplicable {},
                scope_epoch: 1,
                source_policy: VisualSourcePolicy::VisualOnly,
                continuity_proven: true,
            },
            provenance: VisualProvenance {
                clock_id: "boot-1".into(),
                source_id: "source-1".into(),
                watch_id: "watch-1".into(),
                source_epoch: 1,
                source_sequence: 1,
                frame_id: "frame-1".into(),
                evidence_group: "pixels-1".into(),
                capture_started_ms: 10,
                capture_finished_ms: 20,
                available_at_ms: 30,
            },
            recorded_at_ms: 40,
            expires_at_ms: 1000,
            kind: VisualEventKind::ReadValue,
            outcome: VisualOutcome::Unknown,
            verification_ref: None,
            action: None,
            summary: "提醒阈值：12".into(),
            summary_source_assets: vec!["asset-1".into()],
            original_permissions: VisualPermissions {
                history_enabled: true,
                retain_roi: true,
                send_roi: true,
                ..VisualPermissions::default()
            },
            images: vec![VisualImageRef {
                asset_id: "asset-1".into(),
                sha256: "a".repeat(64),
                width: 40,
                height: 20,
                source_width: 800,
                source_height: 600,
                encoded_bytes: 80,
                redaction_revision: 1,
                image_kind: VisualImageKind::Roi {
                    rect: VisualRoi {
                        x: 10,
                        y: 20,
                        width: 80,
                        height: 40,
                    },
                },
            }],
            state: VisualEvidenceState::Active,
        }
    }

    fn pack() -> VisualContextPack {
        let ev = evidence();
        VisualContextPack {
            fence: VisualHistoryFence {
                scope: ev.scope,
                clock_id: "boot-1".into(),
                cutoff_sequence: 3,
                deletion_sequence: 0,
                revocation_sequence: 0,
                policy_sequence: 1,
            },
            current_observation: VisualCurrentItem {
                observation_id: "current-1".into(),
                provenance: ev.provenance,
                summary: ev.summary.clone(),
                summary_source_assets: ev.summary_source_assets,
                image: ev.images[0].clone(),
            },
            historical_evidence: vec![],
            omitted: vec![],
            usage: VisualUsage {
                images: 1,
                encoded_bytes: 80,
                pixels: 800,
                estimated_image_tokens: 12,
                text_bytes: ev.summary.len() as u64,
            },
        }
    }

    #[test]
    fn visual_evidence_roundtrip_preserves_independent_event_and_availability_order() {
        let ev = evidence();
        ev.validate().unwrap();
        let json = serde_json::to_value(&ev).unwrap();
        let decoded: VisualEvidence = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(decoded, ev);
        let schema = serde_json::to_value(schemars::schema_for!(VisualEvidence)).unwrap();
        assert!(jsonschema::validator_for(&schema).unwrap().is_valid(&json));
        assert_ne!(ev.event_sequence, ev.available_sequence);
    }

    #[test]
    fn visual_wire_rejects_unknown_fields_including_tagged_variants() {
        let mut json = serde_json::to_value(evidence()).unwrap();
        json["scope"]["permission_to_click"] = serde_json::json!(true);
        assert!(serde_json::from_value::<VisualEvidence>(json).is_err());
        let account_schema = serde_json::to_value(schemars::schema_for!(VisualAccount)).unwrap();
        let image_schema = serde_json::to_value(schemars::schema_for!(VisualImageKind)).unwrap();
        let account_validator = jsonschema::validator_for(&account_schema).unwrap();
        let image_validator = jsonschema::validator_for(&image_schema).unwrap();
        for kind in ["unknown", "not_applicable"] {
            let valid = serde_json::json!({"kind": kind});
            let decoded: VisualAccount = serde_json::from_value(valid.clone()).unwrap();
            assert_eq!(serde_json::to_value(decoded).unwrap(), valid);
            assert!(account_validator.is_valid(&valid));
            for extra in [
                serde_json::json!({"kind": kind, "account_id": "foreign"}),
                serde_json::json!({"kind": kind, "account_id": null}),
                serde_json::json!({"kind": kind, "tenant_id": "foreign"}),
                serde_json::json!({"kind": kind, "other": true}),
            ] {
                assert!(serde_json::from_value::<VisualAccount>(extra.clone()).is_err());
                assert!(!account_validator.is_valid(&extra));
            }
        }
        let valid = serde_json::json!({"kind": "task_window"});
        let decoded: VisualImageKind = serde_json::from_value(valid.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), valid);
        assert!(image_validator.is_valid(&valid));
        for extra in [
            serde_json::json!({"kind": "task_window", "path": "/tmp/image"}),
            serde_json::json!({"kind": "task_window", "rect": null}),
        ] {
            assert!(serde_json::from_value::<VisualImageKind>(extra.clone()).is_err());
            assert!(!image_validator.is_valid(&extra));
        }
    }

    #[test]
    fn visual_identifiers_are_opaque_tokens_not_paths_or_urls() {
        for bad in [
            "",
            " ",
            "file:///tmp/one.png",
            "../frame",
            "a\\b",
            "a\n",
            "用户",
        ] {
            assert!(validate_visual_id(bad).is_err(), "{bad:?}");
        }
        assert!(validate_visual_id(&"x".repeat(257)).is_err());
        assert!(validate_visual_id("asset:sha256-ab_cd.12").is_ok());
    }

    #[test]
    fn visual_numeric_wire_bounds_and_capture_order_are_checked() {
        let mut ev = evidence();
        ev.available_sequence = MAX_VISUAL_SAFE_INTEGER + 1;
        assert!(ev.validate().is_err());
        ev = evidence();
        ev.provenance.capture_started_ms = 21;
        assert!(ev.validate().is_err());
        ev = evidence();
        ev.provenance.available_at_ms = 19;
        assert!(ev.validate().is_err());
        ev = evidence();
        ev.recorded_at_ms = 29;
        assert!(ev.validate().is_err());
        ev = evidence();
        ev.expires_at_ms = ev.recorded_at_ms;
        assert!(ev.validate().is_err());
    }

    #[test]
    fn visual_roi_checks_source_boundary_without_integer_overflow() {
        let mut image = evidence().images.remove(0);
        image.image_kind = VisualImageKind::Roi {
            rect: VisualRoi {
                x: u32::MAX,
                y: 0,
                width: u32::MAX,
                height: 1,
            },
        };
        assert!(image.validate().is_err());
        image.image_kind = VisualImageKind::Roi {
            rect: VisualRoi {
                x: 799,
                y: 599,
                width: 1,
                height: 1,
            },
        };
        image.validate().unwrap();
        image.width = 0;
        assert!(image.validate().is_err());
    }

    #[test]
    fn visual_image_hash_dimensions_and_size_are_mandatory() {
        let mut image = evidence().images.remove(0);
        image.sha256 = "A".repeat(64);
        assert!(image.validate().is_err());
        image.sha256 = "0".repeat(64);
        image.encoded_bytes = 0;
        assert!(image.validate().is_err());
        image.encoded_bytes = 1;
        image.source_width = 32_769;
        assert!(image.validate().is_err());
    }

    #[test]
    fn visual_retention_and_verification_claims_need_explicit_support() {
        let mut ev = evidence();
        ev.original_permissions.retain_roi = false;
        assert!(ev.validate().is_err());
        ev = evidence();
        ev.outcome = VisualOutcome::VerifiedSuccess;
        assert!(ev.validate().is_err());
        ev.verification_ref = Some("effect-1".into());
        ev.validate().unwrap();
        ev.outcome = VisualOutcome::Unknown;
        assert!(ev.validate().is_err());
    }

    #[test]
    fn visual_receipt_audit_does_not_promote_unknown_to_success() {
        let mut ev = evidence();
        ev.action = Some(VisualActionLink {
            attempt_id: "attempt-1".into(),
            input_ended_ms: Some(15),
            intervening_input_or_gap: true,
        });
        ev.validate().unwrap();
        assert_eq!(ev.outcome, VisualOutcome::Unknown);
        assert_eq!(ev.verification_ref, None);
    }

    #[test]
    fn visual_metadata_and_duplicate_asset_references_are_bounded() {
        let mut ev = evidence();
        ev.summary = "汉".repeat(MAX_VISUAL_SUMMARY_BYTES / 3 + 1);
        assert!(ev.validate().is_err());
        ev = evidence();
        ev.images.push(ev.images[0].clone());
        assert!(ev.validate().is_err());
    }

    #[test]
    fn visual_read_and_query_validate_reference_and_work_quotas() {
        HistoryQuery {
            text: "".into(),
            event_kind: None,
            limit: 8,
        }
        .validate()
        .unwrap();
        assert!(
            HistoryQuery {
                text: "x".repeat(513),
                event_kind: None,
                limit: 1
            }
            .validate()
            .is_err()
        );
        assert!(
            HistoryQuery {
                text: "x".into(),
                event_kind: None,
                limit: 9
            }
            .validate()
            .is_err()
        );
        assert!(
            HistoryRead {
                evidence_ids: vec![]
            }
            .validate()
            .is_err()
        );
        assert!(
            HistoryRead {
                evidence_ids: vec!["a".into(), "a".into()]
            }
            .validate()
            .is_err()
        );
        assert!(
            HistoryRead {
                evidence_ids: vec!["/private/file".into()]
            }
            .validate()
            .is_err()
        );
    }

    #[test]
    fn visual_fence_requires_policy_version_and_access_half_open_deadline() {
        let fence = pack().fence;
        let mut access = VisualHistoryAccess {
            fence,
            permissions: VisualPermissions::default(),
            audience: VisualAudience::Local,
            now_ms: 99,
            deadline_ms: 100,
        };
        access.validate().unwrap();
        access.now_ms = 100;
        assert!(access.validate().is_err());
        access.now_ms = 99;
        access.fence.policy_sequence = 0;
        assert!(access.validate().is_err());
        assert!(
            VisualHistoryVersion {
                available_sequence: 0,
                deletion_sequence: 0,
                revocation_sequence: 0,
                policy_sequence: 0
            }
            .validate()
            .is_err()
        );
    }

    #[test]
    fn visual_pack_usage_cutoff_and_identity_must_match_actual_items() {
        let valid = pack();
        valid.validate().unwrap();
        let mut changed = valid.clone();
        changed.usage.encoded_bytes += 1;
        assert!(changed.validate().is_err());
        changed = valid.clone();
        // Current does not claim a history availability sequence.
        changed.fence.cutoff_sequence = 0;
        changed.validate().unwrap();
        let ev = evidence();
        let historical = VisualContextItem {
            evidence_id: ev.evidence_id,
            event_id: ev.event_id,
            event_sequence: ev.event_sequence,
            available_sequence: ev.available_sequence,
            provenance: ev.provenance,
            summary: ev.summary,
            summary_source_assets: ev.summary_source_assets,
            image: ev.images[0].clone(),
        };
        changed.historical_evidence.push(historical.clone());
        changed.usage.images += 1;
        changed.usage.encoded_bytes *= 2;
        changed.usage.pixels *= 2;
        changed.usage.text_bytes *= 2;
        assert!(changed.validate().is_err());
        changed.fence.cutoff_sequence = 3;
        changed.validate().unwrap();
        changed.historical_evidence.push(historical);
        assert!(changed.validate().is_err());
        changed = valid;
        changed.current_observation.provenance.clock_id = "other-boot".into();
        assert!(changed.validate().is_err());
    }

    #[test]
    fn visual_read_snapshot_preserves_its_original_cutoff_and_clock() {
        let ev = evidence();
        let mut snapshot = VisualEvidenceSnapshot {
            fence: pack().fence,
            evidence: Box::new(ev),
        };
        snapshot.validate().unwrap();
        snapshot.fence.cutoff_sequence = 2;
        assert!(snapshot.validate().is_err());
        snapshot.fence.cutoff_sequence = 3;
        snapshot.fence.clock_id = "other-clock".into();
        assert!(snapshot.validate().is_err());
    }

    #[test]
    fn visual_image_variants_must_describe_the_same_source_frame_geometry() {
        let mut ev = evidence();
        let mut second = ev.images[0].clone();
        second.asset_id = "asset-2".into();
        second.source_width += 1;
        ev.images.push(second);
        assert!(ev.validate().is_err());
    }

    #[test]
    fn visual_summary_requires_complete_bounded_member_sources() {
        let valid = evidence();
        let mut ev = valid.clone();
        ev.summary_source_assets.clear();
        assert!(ev.validate().is_err());
        ev = valid.clone();
        ev.summary_source_assets = vec!["foreign-asset".into()];
        assert!(ev.validate().is_err());
        ev = valid.clone();
        ev.summary_source_assets.push("asset-1".into());
        assert!(ev.validate().is_err());
        ev = valid;
        ev.summary.clear();
        assert!(ev.validate().is_err());
        ev.summary_source_assets.clear();
        ev.validate().unwrap();
    }

    #[test]
    fn visual_current_needs_no_history_retention_or_catalog_sequence() {
        let ev = evidence();
        let mut current = VisualCurrentObservation {
            observation_id: "current-1".into(),
            fence: pack().fence,
            provenance: ev.provenance,
            valid_until_ms: 100,
            summary: ev.summary,
            summary_source_assets: ev.summary_source_assets,
            original_permissions: VisualPermissions::default(),
            images: ev.images,
        };
        current.fence.cutoff_sequence = 0;
        current.fence.scope.continuity_proven = false;
        current.validate().unwrap();
        let mut json = serde_json::to_value(&current).unwrap();
        let schema = serde_json::to_value(schemars::schema_for!(VisualCurrentObservation)).unwrap();
        assert!(jsonschema::validator_for(&schema).unwrap().is_valid(&json));
        json["available_sequence"] = serde_json::json!(1);
        assert!(serde_json::from_value::<VisualCurrentObservation>(json).is_err());
        current.valid_until_ms = current.provenance.available_at_ms;
        assert!(current.validate().is_err());
        current.valid_until_ms = 100;
        current.fence.clock_id = "another-boot".into();
        assert!(current.validate().is_err());
    }
}
