//! Private registration and Source evidence for a frozen, not-yet-saved
//! TextEdit document.
//!
//! This contract deliberately has no file identity, file digest, input grant,
//! Save authority, or promotion operation. The registration is a Main-issued
//! claim carried over a private startup channel; receivers must still verify
//! the process and directory against the operating system.

use std::collections::BTreeSet;
use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::ids::ObjectRef;
use super::owned_document::{
    AxPropertyObservation, MarkedRangeRead, OwnedDocumentAncestor, OwnedDocumentSourceProvenance,
    OwnedScopeObserverState,
};
use super::require_nonempty;
use super::source::{KernelProcessIdentity, Rect};

const UNTITLED_KIND: &str = "untitled_textedit_v1";
const TEXTEDIT_EXECUTABLE: &str = "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit";
const TEXTEDIT_BUNDLE_ID: &str = "com.apple.TextEdit";
const TEXTEDIT_TASK_PREFIX: &str = "TEXTEDIT-";
const DOCUMENT_PREFIX: &str = "cu-mvp-textedit-";
const DOCUMENT_SUFFIX: &str = ".txt";
const MAX_PATH_BYTES: usize = 4_096;
const MAX_REGISTRATION_ID_BYTES: usize = 256;
const MAX_CLOCK_DOMAIN_BYTES: usize = 128;
const MAX_ANCESTORS: usize = 8;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const AX_ERROR_ATTRIBUTE_UNSUPPORTED: i32 = -25205;
const AX_ERROR_NO_VALUE: i32 = -25212;

/// Main-issued, startup-only identity for one frozen TextEdit first-save task.
///
/// This has the same exact 15-field wire shape as Main's
/// `OwnedDocumentUntitledSourceBootstrap`. It is not a filesystem proof: the
/// receiving Native/Source process must independently check the process,
/// private directory identity, and target absence.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedUntitledDocumentRegistration {
    pub kind: String,
    pub version: u16,
    pub registration_id: String,
    pub task_id: String,
    pub pid: u32,
    pub start_seconds: u64,
    pub start_micros: u64,
    pub executable_path: String,
    pub bundle_id: String,
    pub output_directory: String,
    pub document_name: String,
    pub directory_dev: u64,
    pub directory_ino: u64,
    pub target_file_absent: bool,
    pub issued_unix_ms: u64,
}

impl fmt::Debug for OwnedUntitledDocumentRegistration {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("OwnedUntitledDocumentRegistration([redacted])")
    }
}

impl OwnedUntitledDocumentRegistration {
    pub fn process_identity(&self) -> KernelProcessIdentity {
        KernelProcessIdentity {
            pid: self.pid,
            start_seconds: self.start_seconds,
            start_micros: self.start_micros,
        }
    }

    /// Validate the exact Main-issued pre-save identity claim.
    pub fn validate_identity(&self) -> Result<(), String> {
        let expected_name = first_save_document_name(&self.task_id);
        if self.kind != UNTITLED_KIND
            || self.version != 1
            || !canonical_uuid(&self.registration_id)
            || expected_name.as_deref() != Some(self.document_name.as_str())
            || self.pid == 0
            || self.pid > i32::MAX as u32
            || self.start_seconds == 0
            || self.start_micros >= 1_000_000
            || self.executable_path != TEXTEDIT_EXECUTABLE
            || self.bundle_id != TEXTEDIT_BUNDLE_ID
            || !canonical_lexical_directory(&self.output_directory)
            || self.directory_ino == 0
            || !self.target_file_absent
            || self.issued_unix_ms == 0
            || [self.directory_dev, self.directory_ino, self.issued_unix_ms]
                .iter()
                .any(|value| *value > MAX_SAFE_INTEGER)
        {
            return Err("invalid private untitled TextEdit registration".into());
        }
        Ok(())
    }

    /// Check startup freshness using Main's bounded clock-skew window.
    pub fn validate_at(&self, now_unix_ms: u64) -> Result<(), String> {
        self.validate_identity()?;
        let fresh = if now_unix_ms < self.issued_unix_ms {
            self.issued_unix_ms - now_unix_ms <= 1_000
        } else {
            now_unix_ms - self.issued_unix_ms <= 5_000
        };
        if !fresh {
            return Err("invalid private untitled TextEdit registration".into());
        }
        Ok(())
    }
}

/// Observation-only profile. It is distinct from the file-backed setter
/// profile and does not imply permission to edit or save.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OwnedUntitledDocumentProfile {
    OwnedUntitledTextEditReceiverV1,
}

/// A privacy-preserving result for one AXDocument read on an unsaved window.
/// There is intentionally no `Value` variant that could bind a path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum UntitledDocumentAttributeStatus {
    NoValue { code: i32 },
    Unsupported { code: i32 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct UntitledDocumentAttributeRead {
    pub status: UntitledDocumentAttributeStatus,
    pub observed_ms: u64,
    pub timely: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct UntitledDocumentAttributeEvidence {
    pub before: UntitledDocumentAttributeRead,
    pub after: UntitledDocumentAttributeRead,
}

impl UntitledDocumentAttributeRead {
    fn validate(&self, provenance: &OwnedDocumentSourceProvenance) -> Result<(), String> {
        let status_valid = match self.status {
            UntitledDocumentAttributeStatus::NoValue { code } => code == AX_ERROR_NO_VALUE,
            UntitledDocumentAttributeStatus::Unsupported { code } => {
                code == AX_ERROR_ATTRIBUTE_UNSUPPORTED
            }
        };
        if !status_valid
            || !self.timely
            || self.observed_ms < provenance.observed_ms
            || self.observed_ms >= provenance.valid_until_ms
        {
            return Err("untitled AXDocument read is not a timely explicit absence".into());
        }
        Ok(())
    }
}

impl UntitledDocumentAttributeEvidence {
    fn validate(&self, provenance: &OwnedDocumentSourceProvenance) -> Result<(), String> {
        self.before.validate(provenance)?;
        self.after.validate(provenance)?;
        if self.after.observed_ms < self.before.observed_ms {
            return Err("untitled AXDocument reads are out of order".into());
        }
        Ok(())
    }
}

/// One complete Source-produced receiver proof for a registered unsaved
/// TextEdit document. It carries no document bytes, file digest, or inode.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedUntitledDocumentReceiverEvidence {
    #[schemars(length(min = 1, max = 256))]
    pub registration_id: String,
    #[schemars(length(min = 1, max = 32))]
    pub task_id: String,
    pub profile: OwnedUntitledDocumentProfile,
    pub provenance: OwnedDocumentSourceProvenance,
    pub process: KernelProcessIdentity,
    #[schemars(length(min = 1, max = 256))]
    pub window_id: String,
    pub window_object_ref: ObjectRef,
    pub window_frame: Rect,
    pub actual_object_ref: ObjectRef,
    pub receiver_frame: Rect,
    pub application_focused_object_ref: ObjectRef,
    pub system_focused_object_ref: ObjectRef,
    #[schemars(length(min = 1, max = 8))]
    pub ancestry: Vec<OwnedDocumentAncestor>,
    /// Counts come from the complete process-scoped census, not a label match.
    #[schemars(range(min = 1, max = 512))]
    pub owned_window_count: u32,
    #[schemars(range(min = 1, max = 512))]
    pub eligible_receiver_count: u32,
    pub scope_complete: bool,
    pub profile_eligible: bool,
    pub marked_range_stable_unmarked: bool,
    pub observer_state: OwnedScopeObserverState,
    pub secure: bool,
    pub ax_document: UntitledDocumentAttributeEvidence,
    pub role: AxPropertyObservation<String>,
    pub subrole: AxPropertyObservation<String>,
    pub enabled: AxPropertyObservation<bool>,
    pub focused: AxPropertyObservation<bool>,
    pub value_settable: AxPropertyObservation<bool>,
    pub marked_range_before: MarkedRangeRead,
    pub marked_range_after: MarkedRangeRead,
}

impl OwnedUntitledDocumentReceiverEvidence {
    /// Validate structural and profile facts without deciding freshness.
    pub fn validate(&self) -> Result<(), String> {
        require_nonempty("untitled document registration id", &self.registration_id)?;
        if self.registration_id.len() > MAX_REGISTRATION_ID_BYTES
            || !canonical_uuid(&self.registration_id)
        {
            return Err("untitled document registration id is invalid".into());
        }
        validate_task_id(&self.task_id)?;
        self.validate_provenance()?;
        self.process.validate()?;
        require_nonempty("untitled document window id", &self.window_id)?;
        if self.window_id.len() > 256
            || self.owned_window_count != 1
            || self.eligible_receiver_count != 1
            || !self.window_frame.valid_bounded()
            || !self.receiver_frame.valid_bounded()
            || !self.window_frame.contains_rect(&self.receiver_frame)
        {
            return Err(
                "untitled document window or receiver scope is not unique and bounded".into(),
            );
        }
        if !self.scope_complete || self.observer_state != OwnedScopeObserverState::Continuous {
            return Err("untitled document receiver scope or observer is incomplete".into());
        }
        if self.secure {
            return Err("secure untitled TextEdit receivers are not eligible".into());
        }
        if self.actual_object_ref == self.window_object_ref
            || self.application_focused_object_ref != self.actual_object_ref
            || self.system_focused_object_ref != self.actual_object_ref
        {
            return Err(
                "untitled document receiver does not match both current focus references".into(),
            );
        }
        self.validate_ancestry()?;
        self.role.validate()?;
        self.subrole.validate()?;
        self.enabled.validate()?;
        self.focused.validate()?;
        self.value_settable.validate()?;
        self.validate_receiver_attributes()?;
        self.ax_document.validate(&self.provenance)?;
        self.validate_marked_ranges()?;
        Ok(())
    }

    /// Validate structural facts, expiry, and that none of the observations is
    /// from the future relative to the caller's Source clock.
    pub fn validate_at(&self, now_ms: u64) -> Result<(), String> {
        self.validate()?;
        if now_ms < self.provenance.observed_ms || now_ms >= self.provenance.valid_until_ms {
            return Err("untitled document evidence is stale or from the future".into());
        }
        if now_ms < self.ax_document.after.observed_ms
            || now_ms < self.marked_range_after.observed_ms
        {
            return Err("untitled document evidence contains a future observation".into());
        }
        Ok(())
    }

    /// Bind this observation to the exact private startup registration.
    pub fn validate_registration(
        &self,
        registration: &OwnedUntitledDocumentRegistration,
    ) -> Result<(), String> {
        registration.validate_identity()?;
        self.validate()?;
        if self.registration_id != registration.registration_id
            || self.task_id != registration.task_id
            || self.process != registration.process_identity()
        {
            return Err("untitled receiver evidence has no matching private registration".into());
        }
        Ok(())
    }

    fn validate_provenance(&self) -> Result<(), String> {
        let provenance = &self.provenance;
        provenance.identity_boundary.validate()?;
        require_nonempty("untitled document clock domain", &provenance.clock_domain)?;
        if provenance.source_sequence == 0
            || provenance.observed_ms == 0
            || provenance.valid_until_ms <= provenance.observed_ms
            || provenance.clock_domain.len() > MAX_CLOCK_DOMAIN_BYTES
        {
            return Err("untitled document source provenance is invalid".into());
        }
        Ok(())
    }

    fn validate_ancestry(&self) -> Result<(), String> {
        if self.ancestry.is_empty() || self.ancestry.len() > MAX_ANCESTORS {
            return Err("untitled document receiver ancestry is incomplete or over budget".into());
        }
        let mut seen = BTreeSet::new();
        seen.insert(self.actual_object_ref.clone());
        for ancestor in &self.ancestry {
            require_nonempty("untitled document ancestor role", &ancestor.role)?;
            if ancestor.role.len() > 128
                || ancestor.role == "AXSecureTextField"
                || !seen.insert(ancestor.object_ref.clone())
            {
                return Err("untitled document ancestry is invalid or repeated".into());
            }
        }
        let window_ancestor = self.ancestry.last().expect("nonempty ancestry was checked");
        if window_ancestor.object_ref != self.window_object_ref
            || window_ancestor.role != "AXWindow"
        {
            return Err("untitled document ancestry must terminate at its actual AX window".into());
        }
        Ok(())
    }

    fn validate_receiver_attributes(&self) -> Result<(), String> {
        match &self.role {
            AxPropertyObservation::Value { value } if value == "AXTextArea" => {}
            _ => return Err("untitled plain-text profile requires an observed AXTextArea".into()),
        }
        match &self.subrole {
            AxPropertyObservation::Value { value } if value.is_empty() => {}
            AxPropertyObservation::Unsupported { code }
                if *code == AX_ERROR_ATTRIBUTE_UNSUPPORTED => {}
            _ => {
                return Err(
                    "untitled receiver requires an empty or explicitly unsupported subrole".into(),
                );
            }
        }
        match &self.enabled {
            AxPropertyObservation::Value { value: true } => {}
            AxPropertyObservation::Unsupported { code }
                if *code == AX_ERROR_ATTRIBUTE_UNSUPPORTED => {}
            _ => {
                return Err(
                    "untitled receiver requires enabled=true or explicit Unsupported".into(),
                )
            }
        }
        if !matches!(&self.focused, AxPropertyObservation::Value { value: true }) {
            return Err("untitled receiver requires focused=true".into());
        }
        if !matches!(
            &self.value_settable,
            AxPropertyObservation::Value { value: true }
        ) {
            return Err("untitled receiver requires AXValue settable=true".into());
        }
        if !self.profile_eligible {
            return Err("untitled receiver does not satisfy its observation profile".into());
        }
        Ok(())
    }

    fn validate_marked_ranges(&self) -> Result<(), String> {
        let before = validate_unmarked_range(&self.marked_range_before, &self.actual_object_ref)?;
        let after = validate_unmarked_range(&self.marked_range_after, &self.actual_object_ref)?;
        if !self.marked_range_stable_unmarked
            || before != after
            || self.marked_range_before.observed_ms < self.provenance.observed_ms
            || self.marked_range_after.observed_ms < self.marked_range_before.observed_ms
            || self.marked_range_after.observed_ms >= self.provenance.valid_until_ms
        {
            return Err(
                "untitled receiver marked-range evidence is unstable or outside source time bounds"
                    .into(),
            );
        }
        Ok(())
    }
}

fn validate_unmarked_range(
    read: &MarkedRangeRead,
    receiver: &ObjectRef,
) -> Result<super::owned_document::MarkedTextRange, String> {
    if read.receiver_object_ref != *receiver || !read.receiver_same_cf_as_actual_object_ref {
        return Err("untitled marked-range read is not tied to the actual receiver".into());
    }
    if read.observed_ms == 0 {
        return Err("untitled marked-range read has no observation time".into());
    }
    read.observation.validate()?;
    match &read.observation {
        AxPropertyObservation::Value { value } if value.location >= 0 && value.length == 0 => {
            Ok(*value)
        }
        _ => Err("untitled receiver must have an actual empty marked range".into()),
    }
}

fn first_save_document_name(task_id: &str) -> Option<String> {
    let task_number = task_id
        .strip_prefix(TEXTEDIT_TASK_PREFIX)?
        .parse::<u32>()
        .ok()?;
    if !(1..=10).contains(&task_number)
        || task_id != format!("{TEXTEDIT_TASK_PREFIX}{task_number:02}")
    {
        return None;
    }
    Some(format!(
        "{DOCUMENT_PREFIX}{task_number:02}{DOCUMENT_SUFFIX}"
    ))
}

fn validate_task_id(task_id: &str) -> Result<(), String> {
    if first_save_document_name(task_id).is_none() {
        return Err("untitled registration requires a frozen TEXTEDIT-01..10 task".into());
    }
    Ok(())
}

fn canonical_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            14 => (b'1'..=b'8').contains(byte),
            19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(byte),
        })
}

fn canonical_lexical_directory(path: &str) -> bool {
    path.len() <= MAX_PATH_BYTES
        && !path.chars().any(char::is_control)
        && path.strip_prefix('/').is_some_and(|suffix| {
            !suffix.is_empty()
                && suffix
                    .split('/')
                    .all(|component| !component.is_empty() && component != "." && component != "..")
        })
}

#[cfg(test)]
mod tests {
    use super::super::owned_document::{
        DocumentBindingEvidence, DocumentBindingRead, DocumentReadStatus, OwnedDocumentProfile,
        OwnedDocumentReceiverEvidence,
    };
    use super::super::source::{ObservationFact, StructureSnapshot};
    use super::*;
    use serde_json::{json, Value};

    const NOW: u64 = 1_800_000_000_000;

    fn registration() -> OwnedUntitledDocumentRegistration {
        OwnedUntitledDocumentRegistration {
            kind: UNTITLED_KIND.into(),
            version: 1,
            registration_id: "11111111-1111-4111-8111-111111111111".into(),
            task_id: "TEXTEDIT-01".into(),
            pid: 42,
            start_seconds: 1_700_000_000,
            start_micros: 123_456,
            executable_path: TEXTEDIT_EXECUTABLE.into(),
            bundle_id: TEXTEDIT_BUNDLE_ID.into(),
            output_directory: "/private/tmp/lingxi-owned-run-01".into(),
            document_name: "cu-mvp-textedit-01.txt".into(),
            directory_dev: 1,
            directory_ino: 2,
            target_file_absent: true,
            issued_unix_ms: NOW,
        }
    }

    fn ref_id(value: &str) -> ObjectRef {
        ObjectRef::new(value).unwrap()
    }

    fn evidence() -> OwnedUntitledDocumentReceiverEvidence {
        let receiver = ref_id("receiver-text-area");
        let window = ref_id("owned-document-window");
        let before = MarkedRangeRead {
            receiver_object_ref: receiver.clone(),
            receiver_same_cf_as_actual_object_ref: true,
            observed_ms: 110,
            observation: AxPropertyObservation::Value {
                value: super::super::owned_document::MarkedTextRange {
                    location: 4,
                    length: 0,
                },
            },
        };
        let after = MarkedRangeRead {
            receiver_object_ref: receiver.clone(),
            receiver_same_cf_as_actual_object_ref: true,
            observed_ms: 120,
            observation: AxPropertyObservation::Value {
                value: super::super::owned_document::MarkedTextRange {
                    location: 4,
                    length: 0,
                },
            },
        };
        OwnedUntitledDocumentReceiverEvidence {
            registration_id: "11111111-1111-4111-8111-111111111111".into(),
            task_id: "TEXTEDIT-01".into(),
            profile: OwnedUntitledDocumentProfile::OwnedUntitledTextEditReceiverV1,
            provenance: OwnedDocumentSourceProvenance {
                identity_boundary: super::super::source::SourceIdentityBoundary {
                    namespace: "22222222-2222-4222-8222-222222222222".into(),
                    generation: 1,
                },
                snapshot_id: super::super::ids::RequestId::new("snapshot-untitled-1").unwrap(),
                source_sequence: 1,
                observed_ms: 100,
                valid_until_ms: 200,
                clock_domain: "mach_absolute".into(),
            },
            process: KernelProcessIdentity {
                pid: 42,
                start_seconds: 1_700_000_000,
                start_micros: 123_456,
            },
            window_id: "window-42".into(),
            window_object_ref: window.clone(),
            window_frame: Rect {
                x: 0.0,
                y: 0.0,
                width: 800.0,
                height: 600.0,
            },
            actual_object_ref: receiver.clone(),
            receiver_frame: Rect {
                x: 10.0,
                y: 10.0,
                width: 780.0,
                height: 500.0,
            },
            application_focused_object_ref: receiver.clone(),
            system_focused_object_ref: receiver.clone(),
            ancestry: vec![
                OwnedDocumentAncestor {
                    object_ref: ref_id("document-scroll-area"),
                    role: "AXScrollArea".into(),
                },
                OwnedDocumentAncestor {
                    object_ref: window,
                    role: "AXWindow".into(),
                },
            ],
            owned_window_count: 1,
            eligible_receiver_count: 1,
            scope_complete: true,
            profile_eligible: true,
            marked_range_stable_unmarked: true,
            observer_state: OwnedScopeObserverState::Continuous,
            secure: false,
            ax_document: UntitledDocumentAttributeEvidence {
                before: UntitledDocumentAttributeRead {
                    status: UntitledDocumentAttributeStatus::NoValue {
                        code: AX_ERROR_NO_VALUE,
                    },
                    observed_ms: 105,
                    timely: true,
                },
                after: UntitledDocumentAttributeRead {
                    status: UntitledDocumentAttributeStatus::Unsupported {
                        code: AX_ERROR_ATTRIBUTE_UNSUPPORTED,
                    },
                    observed_ms: 125,
                    timely: true,
                },
            },
            role: AxPropertyObservation::Value {
                value: "AXTextArea".into(),
            },
            subrole: AxPropertyObservation::Value {
                value: String::new(),
            },
            enabled: AxPropertyObservation::Value { value: true },
            focused: AxPropertyObservation::Value { value: true },
            value_settable: AxPropertyObservation::Value { value: true },
            marked_range_before: before,
            marked_range_after: after,
        }
    }

    fn as_value(registration: &OwnedUntitledDocumentRegistration) -> Value {
        serde_json::to_value(registration).unwrap()
    }

    fn textedit_snapshot_with_untitled() -> (StructureSnapshot, OwnedUntitledDocumentRegistration) {
        let mut snapshot: StructureSnapshot = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
        )))
        .expect("synthetic scoped window snapshot parses");
        snapshot.app.bundle_id = TEXTEDIT_BUNDLE_ID.into();
        snapshot.app.name = "TextEdit".into();
        for window in &mut snapshot.windows {
            window.owner_bundle_id = TEXTEDIT_BUNDLE_ID.into();
        }
        snapshot.global_focus.app = ObservationFact::Known {
            value: snapshot.app.clone(),
        };

        let context = snapshot
            .window_context
            .as_ref()
            .expect("synthetic fixture has a current process/window context")
            .clone();
        let process = context.process.clone();
        let boundary = snapshot
            .identity_boundary
            .clone()
            .expect("synthetic fixture has a persistent private identity boundary");
        let mut registration = registration();
        registration.pid = process.pid;
        registration.start_seconds = process.start_seconds;
        registration.start_micros = process.start_micros;

        let mut proof = evidence();
        proof.process = process;
        proof.window_id = context.origin_window_id;
        proof.window_frame = context.origin_window_frame;
        proof.receiver_frame = Rect {
            x: context.origin_window_frame.x + 20.0,
            y: context.origin_window_frame.y + 20.0,
            width: 700.0,
            height: 500.0,
        };
        proof.provenance.identity_boundary = boundary;
        proof.provenance.snapshot_id = snapshot.snapshot_id.clone();
        proof.provenance.source_sequence = snapshot.source_sequence;
        proof.provenance.clock_domain = snapshot.clock_domain.clone();
        proof.provenance.observed_ms = snapshot.observed_ms - 25;
        proof.provenance.valid_until_ms = snapshot.observed_ms + 500;
        proof.ax_document.before.observed_ms = proof.provenance.observed_ms + 5;
        proof.ax_document.after.observed_ms = proof.provenance.observed_ms + 10;
        proof.marked_range_before.observed_ms = proof.provenance.observed_ms + 15;
        proof.marked_range_after.observed_ms = proof.provenance.observed_ms + 20;
        proof.validate_registration(&registration).unwrap();
        snapshot.owned_untitled_document_evidence = Some(Box::new(proof));
        (snapshot, registration)
    }

    fn file_backed_evidence_from_untitled(
        evidence: &OwnedUntitledDocumentReceiverEvidence,
    ) -> OwnedDocumentReceiverEvidence {
        let read = |observed_ms| DocumentBindingRead {
            status: DocumentReadStatus::Value,
            api_code: Some(0),
            cf_type_id: Some(7),
            observed_ms,
            timely: true,
            registered_path_matches: true,
        };
        OwnedDocumentReceiverEvidence {
            registration_id: evidence.registration_id.clone(),
            profile: OwnedDocumentProfile::OwnedPlainTextValueSetterV1,
            provenance: evidence.provenance.clone(),
            process: evidence.process.clone(),
            window_id: evidence.window_id.clone(),
            window_object_ref: evidence.window_object_ref.clone(),
            window_frame: evidence.window_frame,
            actual_object_ref: evidence.actual_object_ref.clone(),
            receiver_frame: evidence.receiver_frame,
            application_focused_object_ref: evidence.application_focused_object_ref.clone(),
            system_focused_object_ref: evidence.system_focused_object_ref.clone(),
            ancestry: evidence.ancestry.clone(),
            scope_complete: evidence.scope_complete,
            profile_eligible: evidence.profile_eligible,
            marked_range_stable_unmarked: evidence.marked_range_stable_unmarked,
            observer_state: evidence.observer_state,
            secure: evidence.secure,
            document_binding_verified: true,
            document_binding: DocumentBindingEvidence {
                before: read(evidence.provenance.observed_ms + 5),
                after: read(evidence.provenance.observed_ms + 10),
            },
            title: AxPropertyObservation::NotAttempted {
                reason: "not needed by this synthetic contract test".into(),
            },
            role: evidence.role.clone(),
            subrole: evidence.subrole.clone(),
            enabled: evidence.enabled.clone(),
            focused: evidence.focused.clone(),
            value_settable: evidence.value_settable.clone(),
            description: AxPropertyObservation::NotAttempted {
                reason: "not needed by this synthetic contract test".into(),
            },
            marked_range_before: evidence.marked_range_before.clone(),
            marked_range_after: evidence.marked_range_after.clone(),
            value_readback: None,
        }
    }

    #[test]
    fn registration_has_exact_main_bootstrap_shape_and_redacted_debug() {
        let value = registration();
        value.validate_identity().unwrap();
        value.validate_at(NOW + 500).unwrap();
        assert_eq!(
            value.process_identity(),
            KernelProcessIdentity {
                pid: 42,
                start_seconds: 1_700_000_000,
                start_micros: 123_456,
            }
        );
        let json = as_value(&value);
        let keys: BTreeSet<_> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            keys,
            [
                "kind",
                "version",
                "registration_id",
                "task_id",
                "pid",
                "start_seconds",
                "start_micros",
                "executable_path",
                "bundle_id",
                "output_directory",
                "document_name",
                "directory_dev",
                "directory_ino",
                "target_file_absent",
                "issued_unix_ms",
            ]
            .into_iter()
            .collect()
        );
        assert_eq!(value.document_name, "cu-mvp-textedit-01.txt");
        let debug = format!("{value:?}");
        assert_eq!(debug, "OwnedUntitledDocumentRegistration([redacted])");
        assert!(!debug.contains(&value.output_directory));
    }

    #[test]
    fn registration_rejects_forged_file_identity_and_unknown_or_missing_fields() {
        let mut value = as_value(&registration());
        value["document_ino"] = json!(55);
        assert!(serde_json::from_value::<OwnedUntitledDocumentRegistration>(value).is_err());

        let mut value = as_value(&registration());
        value["document_sha256"] = json!("a".repeat(64));
        assert!(serde_json::from_value::<OwnedUntitledDocumentRegistration>(value).is_err());

        let mut value = as_value(&registration());
        value.as_object_mut().unwrap().remove("directory_ino");
        assert!(serde_json::from_value::<OwnedUntitledDocumentRegistration>(value).is_err());
    }

    #[test]
    fn registration_rejects_wrong_task_leaf_directory_and_expiry() {
        let mut value = registration();
        value.task_id = "TEXTEDIT-11".into();
        assert!(value.validate_identity().is_err());

        let mut value = registration();
        value.document_name = "cu-mvp-textedit-02.txt".into();
        assert!(value.validate_identity().is_err());

        for path in [
            "relative/run",
            "/",
            "/private/tmp/../outside",
            "/private//tmp/run",
        ] {
            let mut value = registration();
            value.output_directory = path.into();
            assert!(value.validate_identity().is_err(), "accepted {path}");
        }

        let mut value = registration();
        value.directory_ino = 0;
        assert!(value.validate_identity().is_err());

        let mut value = registration();
        value.target_file_absent = false;
        assert!(value.validate_identity().is_err());

        assert!(registration().validate_at(NOW + 5_001).is_err());
        let mut future = registration();
        future.issued_unix_ms = NOW + 1_001;
        assert!(future.validate_at(NOW).is_err());
    }

    #[test]
    fn untitled_evidence_validates_without_file_binding() {
        let registration = registration();
        let evidence = evidence();
        evidence.validate().unwrap();
        evidence.validate_at(150).unwrap();
        evidence.validate_registration(&registration).unwrap();
        assert!(evidence.validate_at(200).is_err());

        let json = serde_json::to_value(&evidence).unwrap();
        let serialized = serde_json::to_string(&json).unwrap();
        assert!(!serialized.contains("document_sha256"));
        assert!(!serialized.contains("document_ino"));
        assert!(!serialized.contains("document_dev"));
        assert!(!serialized.contains("value_readback"));
    }

    #[test]
    fn untitled_ax_document_status_has_no_value_variant_and_rejects_extras() {
        let value = json!({
            "status": "no_value",
            "code": AX_ERROR_NO_VALUE,
            "path": "/private/tmp/document.txt"
        });
        assert!(serde_json::from_value::<UntitledDocumentAttributeStatus>(value).is_err());

        let value = json!({ "status": "value", "value": "/private/tmp/document.txt" });
        assert!(serde_json::from_value::<UntitledDocumentAttributeStatus>(value).is_err());

        assert!(
            serde_json::from_value::<UntitledDocumentAttributeStatus>(json!({
                "status": "no_value", "code": AX_ERROR_NO_VALUE
            }))
            .is_ok()
        );
        assert!(
            serde_json::from_value::<UntitledDocumentAttributeStatus>(json!({
                "status": "unsupported", "code": AX_ERROR_ATTRIBUTE_UNSUPPORTED
            }))
            .is_ok()
        );
    }

    #[test]
    fn untitled_evidence_rejects_ambiguous_window_focus_and_observer_state() {
        let mut value = evidence();
        value.owned_window_count = 2;
        assert!(value.validate().is_err());

        let mut value = evidence();
        value.eligible_receiver_count = 2;
        assert!(value.validate().is_err());

        let mut value = evidence();
        value.application_focused_object_ref = ref_id("other-receiver");
        assert!(value.validate().is_err());

        let mut value = evidence();
        value.observer_state = OwnedScopeObserverState::CoverageIncomplete;
        assert!(value.validate().is_err());

        let mut value = evidence();
        value.secure = true;
        assert!(value.validate().is_err());

        let mut value = evidence();
        value.ancestry.last_mut().unwrap().object_ref = ref_id("different-window");
        assert!(value.validate().is_err());
    }

    #[test]
    fn untitled_evidence_rejects_unstable_or_non_absent_document_reads() {
        let mut value = evidence();
        value.ax_document.after.status = UntitledDocumentAttributeStatus::NoValue { code: 0 };
        assert!(value.validate().is_err());

        let mut value = evidence();
        value.ax_document.after.observed_ms = value.ax_document.before.observed_ms - 1;
        assert!(value.validate().is_err());

        let mut value = evidence();
        value.ax_document.after.timely = false;
        assert!(value.validate().is_err());

        let mut value = evidence();
        value.task_id = "TEXTEDIT-11".into();
        assert!(value.validate().is_err());
        assert!(value.validate_registration(&registration()).is_err());
    }

    #[test]
    fn untitled_receiver_rejects_ineligible_text_role_and_marked_range() {
        let mut value = evidence();
        value.role = AxPropertyObservation::Value {
            value: "AXTextField".into(),
        };
        assert!(value.validate().is_err());

        let mut value = evidence();
        value.value_settable = AxPropertyObservation::Value { value: false };
        assert!(value.validate().is_err());

        let mut value = evidence();
        value.marked_range_after.observation = AxPropertyObservation::Value {
            value: super::super::owned_document::MarkedTextRange {
                location: 4,
                length: 1,
            },
        };
        assert!(value.validate().is_err());
    }

    #[test]
    fn source_snapshot_requires_matching_app_process_snapshot_sequence_clock_and_boundary() {
        let (snapshot, registration) = textedit_snapshot_with_untitled();
        snapshot.validate().unwrap();
        let proof = snapshot
            .owned_untitled_document_evidence
            .as_deref()
            .unwrap();
        proof.validate_registration(&registration).unwrap();

        let mut wrong_process = snapshot.clone();
        wrong_process
            .owned_untitled_document_evidence
            .as_deref_mut()
            .unwrap()
            .process
            .pid += 1;
        assert!(wrong_process.validate().is_err());

        let mut wrong_process_start = snapshot.clone();
        wrong_process_start
            .owned_untitled_document_evidence
            .as_deref_mut()
            .unwrap()
            .process
            .start_seconds += 1;
        assert!(wrong_process_start.validate().is_err());

        let mut wrong_window_id = snapshot.clone();
        wrong_window_id
            .owned_untitled_document_evidence
            .as_deref_mut()
            .unwrap()
            .window_id = "different-window".into();
        assert!(wrong_window_id.validate().is_err());

        let mut wrong_snapshot_id = snapshot.clone();
        wrong_snapshot_id
            .owned_untitled_document_evidence
            .as_deref_mut()
            .unwrap()
            .provenance
            .snapshot_id = super::super::ids::RequestId::new("different-snapshot").unwrap();
        assert!(wrong_snapshot_id.validate().is_err());

        let mut wrong_sequence = snapshot.clone();
        wrong_sequence
            .owned_untitled_document_evidence
            .as_deref_mut()
            .unwrap()
            .provenance
            .source_sequence += 1;
        assert!(wrong_sequence.validate().is_err());

        let mut wrong_clock = snapshot.clone();
        wrong_clock
            .owned_untitled_document_evidence
            .as_deref_mut()
            .unwrap()
            .provenance
            .clock_domain = "different-clock".into();
        assert!(wrong_clock.validate().is_err());

        let mut wrong_boundary = snapshot.clone();
        wrong_boundary
            .owned_untitled_document_evidence
            .as_deref_mut()
            .unwrap()
            .provenance
            .identity_boundary
            .generation += 1;
        assert!(wrong_boundary.validate().is_err());

        let mut missing_private_boundary = snapshot.clone();
        missing_private_boundary.identity_boundary = None;
        assert!(missing_private_boundary.validate().is_err());

        let mut wrong_app = snapshot.clone();
        wrong_app.app.bundle_id = "com.example.OtherApp".into();
        wrong_app.app.name = "Other App".into();
        wrong_app.global_focus.app = ObservationFact::Known {
            value: wrong_app.app.clone(),
        };
        for window in &mut wrong_app.windows {
            window.owner_bundle_id = "com.example.OtherApp".into();
        }
        assert!(wrong_app.validate().is_err());

        let mut private_incomplete = snapshot;
        private_incomplete.window_context = None;
        private_incomplete.validate().unwrap();
    }

    #[test]
    fn source_snapshot_requires_evidence_to_match_private_registration_and_excludes_file_scope() {
        let (mut snapshot, registration) = textedit_snapshot_with_untitled();
        let evidence = snapshot
            .owned_untitled_document_evidence
            .as_deref()
            .unwrap()
            .clone();
        evidence.validate_registration(&registration).unwrap();

        let mut wrong_registration = registration.clone();
        wrong_registration.registration_id = "33333333-3333-4333-8333-333333333333".into();
        assert!(evidence.validate_registration(&wrong_registration).is_err());

        let mut wrong_process_start = registration.clone();
        wrong_process_start.start_seconds += 1;
        assert!(evidence
            .validate_registration(&wrong_process_start)
            .is_err());

        snapshot.owned_document_evidence =
            Some(Box::new(file_backed_evidence_from_untitled(&evidence)));
        assert!(snapshot.validate().is_err());
    }
}
