//! The supervisor selects the source explicitly; native failures never select a fixture.

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::ops::{Deref, DerefMut};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use desktop_ipc::SharedClock;
use interaction_contracts::desktop::binding::BindingProofScope;
use interaction_contracts::desktop::handshake::Configure;
use interaction_contracts::desktop::owned_registration::{
    MAX_OWNED_REGISTRATION_BYTES, OwnedDocumentRegistration,
};
use interaction_contracts::desktop::owned_first_save::OwnedFirstSaveScope;
use interaction_contracts::desktop::owned_untitled_document::OwnedUntitledDocumentRegistration;
use interaction_contracts::desktop::row_revisit::RowRevisitScope;
use interaction_contracts::desktop::task::{
    AllowedModalScope, ModalBackgroundPolicy, RowTableScope,
};
use serde::{Deserialize, Serialize};

pub(crate) const REGISTERED_EDITOR_BUNDLES: &[&str] = &[
    "com.lingxi.computer-user.guard-fixture",
    "com.lingxi.computer-user.mvp-fixture",
    "com.apple.TextEdit",
];

#[derive(Debug, Clone)]
pub enum SourceBackend {
    Fixture { world_log: PathBuf },
    Native(Box<NativeConfig>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeCaptureMode {
    Watch,
    Probe,
}

#[derive(Debug, Clone)]
pub struct NativeConfig {
    pub helper_path: PathBuf,
    pub bundle_id: String,
    pub pid: Option<u32>,
    pub assets_dir: PathBuf,
    pub timeout_ms: u64,
    pub mode: NativeCaptureMode,
    pub text_policy: Option<TextReadPolicy>,
    /// Read-only exact public table scope; it grants no input authority.
    pub table_scope: Option<RowTableScope>,
    /// Optional fixed LIST-04 Source proof request. Only a validated
    /// `BindingProofScope::RowPopupEdit` is accepted and forwarded to watch.
    pub row_popup_scope: Option<BindingProofScope>,
    /// Optional fixed LIST-01 page-radio census request. It is Source evidence
    /// only and does not grant native input authority.
    pub row_revisit_scope: Option<RowRevisitScope>,
    /// Optional fixed MODAL task scope. It is valid only with the exact
    /// configured parent window below and a persistent watch.
    pub modal_scope: Option<AllowedModalScope>,
    /// Trusted parent window ID pinned by Main for the MODAL watch.
    pub modal_parent_window_id: Option<String>,
    /// Fixed logical target for a persistent AX-only watch. This carries no
    /// permission to focus, capture pixels, or submit input.
    pub background_target: Option<BackgroundNativeTarget>,
    /// Only read from the private length-prefixed stdin bootstrap, never Configure.
    pub owned_document_bootstrap: Option<Box<NativeOwnedDocumentBootstrap>>,
    /// Separate observation-only bootstrap for an unsaved TextEdit document.
    /// It never supplies file-backed identity or input/save authority.
    pub owned_untitled_document_bootstrap: Option<Box<OwnedUntitledDocumentRegistration>>,
    /// Digest-only Main scope for the separate first-save Source proof lane.
    /// It is valid only alongside the original untitled registration.
    pub owned_first_save_scope: Option<Box<OwnedFirstSaveScope>>,
}

/// Closed dispatch for the existing private startup frame. Untitled, generic
/// file-backed, and explicitly catalog-backed modes stay separate after
/// parsing so directory policy cannot be inferred from a filename.
#[derive(Debug, Clone)]
pub enum PrivateOwnedDocumentBootstrap {
    FileBacked(OwnedDocumentRegistration),
    FrozenCatalogOutput(OwnedDocumentRegistration),
    FrozenExistingTextEditOutput(OwnedDocumentRegistration),
    UntitledReceiver(OwnedUntitledDocumentRegistration),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnedDocumentDirectoryPolicy {
    PrivateTemporary,
    FrozenCatalogOutput,
    FrozenExistingTextEditOutput,
}

/// Source-private wrapper that carries the startup policy with the existing
/// file-backed registration without extending its wire shape.
#[derive(Debug, Clone)]
pub struct NativeOwnedDocumentBootstrap {
    registration: OwnedDocumentRegistration,
    directory_policy: OwnedDocumentDirectoryPolicy,
}

impl NativeOwnedDocumentBootstrap {
    pub(crate) fn new(
        registration: OwnedDocumentRegistration,
        directory_policy: OwnedDocumentDirectoryPolicy,
    ) -> Self {
        Self {
            registration,
            directory_policy,
        }
    }

    pub fn registration(&self) -> &OwnedDocumentRegistration {
        &self.registration
    }

    pub fn directory_policy(&self) -> OwnedDocumentDirectoryPolicy {
        self.directory_policy
    }
}

impl Deref for NativeOwnedDocumentBootstrap {
    type Target = OwnedDocumentRegistration;

    fn deref(&self) -> &Self::Target {
        &self.registration
    }
}

impl DerefMut for NativeOwnedDocumentBootstrap {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.registration
    }
}

impl NativeConfig {
    pub(crate) fn has_private_owned_document_bootstrap(&self) -> bool {
        self.owned_document_bootstrap.is_some() || self.owned_untitled_document_bootstrap.is_some()
    }
}

pub(crate) fn native_owned_document_bootstrap_argument(
    config: &NativeConfig,
) -> Option<&'static str> {
    if let Some(bootstrap) = config.owned_document_bootstrap.as_deref() {
        return Some(match bootstrap.directory_policy() {
            OwnedDocumentDirectoryPolicy::PrivateTemporary => "--owned-document-bootstrap",
            OwnedDocumentDirectoryPolicy::FrozenCatalogOutput => {
                "--owned-catalog-document-bootstrap"
            }
            OwnedDocumentDirectoryPolicy::FrozenExistingTextEditOutput => {
                "--owned-overwrite-document-bootstrap"
            }
        });
    }
    config
        .owned_untitled_document_bootstrap
        .as_ref()
        .map(|_| "--owned-document-bootstrap")
}

/// Read-only borrowing view of all scopes that can conflict with a specialized
/// Native Source request. Callers build it from the untrusted Configure fields
/// only after those fields have been parsed into closed contract types.
#[derive(Debug, Clone, Copy)]
pub(crate) struct NativeScopeValidationContext<'a> {
    pub bundle_id: &'a str,
    pub pid: Option<u32>,
    pub mode: NativeCaptureMode,
    pub text_policy: Option<&'a TextReadPolicy>,
    pub table_scope: Option<&'a RowTableScope>,
    pub row_popup_scope: Option<&'a BindingProofScope>,
    pub row_revisit_scope: Option<&'a RowRevisitScope>,
    pub modal_scope: Option<&'a AllowedModalScope>,
    pub background_target: Option<&'a BackgroundNativeTarget>,
    pub owned_document_bootstrap: Option<&'a OwnedDocumentRegistration>,
    pub owned_untitled_document_bootstrap: Option<&'a OwnedUntitledDocumentRegistration>,
    pub owned_first_save_scope: Option<&'a OwnedFirstSaveScope>,
}

impl<'a> NativeScopeValidationContext<'a> {
    pub(crate) fn from_config(config: &'a NativeConfig) -> Self {
        Self {
            bundle_id: &config.bundle_id,
            pid: config.pid,
            mode: config.mode,
            text_policy: config.text_policy.as_ref(),
            table_scope: config.table_scope.as_ref(),
            row_popup_scope: config.row_popup_scope.as_ref(),
            row_revisit_scope: config.row_revisit_scope.as_ref(),
            modal_scope: config.modal_scope.as_ref(),
            background_target: config.background_target.as_ref(),
            owned_document_bootstrap: config
                .owned_document_bootstrap
                .as_deref()
                .map(NativeOwnedDocumentBootstrap::registration),
            owned_untitled_document_bootstrap: config
                .owned_untitled_document_bootstrap
                .as_deref(),
            owned_first_save_scope: config.owned_first_save_scope.as_deref(),
        }
    }
}

const LIST04_FIXTURE_BUNDLE_ID: &str = "com.lingxi.computer-user.mvp-fixture";
const LIST01_FIXTURE_BUNDLE_ID: &str = "com.lingxi.computer-user.mvp-fixture";
const MODAL_FIXTURE_BUNDLE_ID: &str = "com.lingxi.computer-user.mvp-fixture";

fn valid_fixed_window_id(value: &str) -> bool {
    value
        .strip_prefix("window-")
        .and_then(|suffix| suffix.parse::<u32>().ok())
        .is_some_and(|id| id > 0 && id.to_string() == value[7..])
}

pub(crate) fn validate_modal_scope_config(
    scope: &AllowedModalScope,
    parent_window_id: &str,
    context: &NativeScopeValidationContext<'_>,
) -> Result<(), String> {
    scope.validate()?;
    let exact_profile = match scope {
        AllowedModalScope::DismissNotice {
            modal,
            control,
            background: ModalBackgroundPolicy::Unchanged,
            no_unrelated_controls: true,
            ..
        } => matches!(
            (modal.as_str(), control.as_str()),
            ("Session notice", "Continue") | ("会话提示", "继续")
        ),
        AllowedModalScope::SetReminderCategory {
            modal,
            control,
            desired,
            no_unrelated_controls: true,
            ..
        } => {
            matches!(
                (modal.as_str(), control.as_str()),
                ("Create reminder", "Reminder category") | ("创建提醒", "提醒类别")
            ) && matches!(desired.as_str(), "Personal" | "Work" | "个人" | "工作")
                && ((modal == "Create reminder" && matches!(desired.as_str(), "Personal" | "Work"))
                    || (modal == "创建提醒" && matches!(desired.as_str(), "个人" | "工作")))
        }
        AllowedModalScope::KeepPreferences {
            modal,
            control,
            background: ModalBackgroundPolicy::ReadOnly,
            no_unrelated_controls: true,
            ..
        } => matches!(
            (modal.as_str(), control.as_str()),
            ("Confirm preferences", "Keep current selection") | ("确认偏好设置", "保留当前选择")
        ),
        _ => false,
    };
    if !exact_profile
        || context.bundle_id != MODAL_FIXTURE_BUNDLE_ID
        || context
            .pid
            .is_none_or(|value| value == 0 || value > i32::MAX as u32)
        || context.mode != NativeCaptureMode::Watch
        || context.text_policy.is_some()
        || context.table_scope.is_some()
        || context.row_popup_scope.is_some()
        || context.row_revisit_scope.is_some()
        || context.background_target.is_some()
        || context.owned_document_bootstrap.is_some()
        || context.owned_untitled_document_bootstrap.is_some()
        || context.owned_first_save_scope.is_some()
        || !valid_fixed_window_id(parent_window_id)
    {
        return Err("native modal scope changed its fixed app/PID/parent-window watch".into());
    }
    Ok(())
}

pub(crate) fn native_modal_scope_request(
    scope: &AllowedModalScope,
) -> Result<serde_json::Value, String> {
    scope.validate()?;
    serde_json::to_value(scope).map_err(|error| format!("native modal scope: {error}"))
}

pub(crate) fn validate_row_popup_scope_config(
    scope: &BindingProofScope,
    context: &NativeScopeValidationContext<'_>,
) -> Result<(), String> {
    let BindingProofScope::RowPopupEdit { target, .. } = scope else {
        return Err("native row popup scope requires the fixed LIST-04 profile".into());
    };
    scope.validate()?;
    let Some(TextReadPolicy::RegisteredEditor { window_id }) = context.text_policy else {
        return Err("native row popup scope requires a fixed registered window".into());
    };
    if context.bundle_id != LIST04_FIXTURE_BUNDLE_ID
        || context
            .pid
            .is_none_or(|value| value == 0 || value > i32::MAX as u32)
        || context.mode != NativeCaptureMode::Watch
        || context.table_scope != Some(&target.table_scope)
        || context.row_revisit_scope.is_some()
        || context.modal_scope.is_some()
        || context.background_target.is_some()
        || context.owned_document_bootstrap.is_some()
        || context.owned_untitled_document_bootstrap.is_some()
        || context.owned_first_save_scope.is_some()
        || window_id
            .strip_prefix("window-")
            .and_then(|value| value.parse::<u32>().ok())
            .is_none_or(|value| value == 0 || value.to_string() != window_id[7..])
    {
        return Err("native row popup scope changed its fixed app/PID/window/table watch".into());
    }
    Ok(())
}

pub(crate) fn validate_row_revisit_scope_config(
    scope: &RowRevisitScope,
    context: &NativeScopeValidationContext<'_>,
) -> Result<(), String> {
    scope.validate()?;
    let Some(TextReadPolicy::RegisteredEditor { window_id }) = context.text_policy else {
        return Err("row revisit requires its fixed registered window policy".into());
    };
    if context.bundle_id != LIST01_FIXTURE_BUNDLE_ID
        || context
            .pid
            .is_none_or(|value| value == 0 || value > i32::MAX as u32)
        || context.mode != NativeCaptureMode::Watch
        || context.table_scope != Some(&scope.target.table_scope)
        || context.row_popup_scope.is_some()
        || context.modal_scope.is_some()
        || context.background_target.is_some()
        || context.owned_document_bootstrap.is_some()
        || context.owned_untitled_document_bootstrap.is_some()
        || context.owned_first_save_scope.is_some()
        || !valid_fixed_window_id(window_id)
    {
        return Err("native row revisit scope changed its fixed app/PID/window/table watch".into());
    }
    Ok(())
}

/// Convert the fixed LIST-01 request to its helper DTO; the Rust type name or
/// any enum discriminator is not part of the wire schema.
pub(crate) fn native_row_revisit_scope_request(
    scope: &RowRevisitScope,
) -> Result<serde_json::Value, String> {
    scope.validate()?;
    serde_json::to_value(scope).map_err(|error| format!("native row revisit scope: {error}"))
}

/// Convert the closed Rust binding scope to the Swift helper's exact request
/// DTO. The Rust enum tag is an input discriminator only and is not part of
/// the helper's request schema.
pub(crate) fn native_row_popup_scope_request(
    scope: &BindingProofScope,
) -> Result<serde_json::Value, String> {
    let BindingProofScope::RowPopupEdit {
        application,
        profile_id,
        target,
        value_column,
        editor_semantic,
        editor_label,
        allowed_choices,
        desired_choice,
        no_unrelated_rows,
        no_unrelated_controls,
    } = scope
    else {
        return Err("native row popup request requires the fixed LIST-04 profile".into());
    };
    scope.validate()?;
    Ok(serde_json::json!({
        "application": application,
        "profile_id": profile_id,
        "target": target,
        "value_column": value_column,
        "editor_semantic": editor_semantic.as_str(),
        "editor_label": editor_label,
        "allowed_choices": allowed_choices,
        "desired_choice": desired_choice,
        "no_unrelated_rows": no_unrelated_rows,
        "no_unrelated_controls": no_unrelated_controls,
    }))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackgroundNativeTarget {
    pub window_id: String,
    /// Optional caller-pinned birth identity. When omitted, the Native helper
    /// reads and latches the actual process birth for this watch lifetime.
    pub process: Option<interaction_contracts::desktop::source::KernelProcessIdentity>,
}

impl BackgroundNativeTarget {
    pub fn validate(&self, bundle_id: &str, pid: Option<u32>) -> Result<(), String> {
        let valid_window_id = self
            .window_id
            .strip_prefix("window-")
            .and_then(|value| value.parse::<u32>().ok())
            .is_some_and(|value| value > 0 && value.to_string() == self.window_id[7..]);
        if !valid_window_id
            || pid.is_none_or(|value| value == 0 || value > i32::MAX as u32)
            || bundle_id.trim().is_empty()
            || bundle_id.len() > 256
            || bundle_id.chars().any(char::is_control)
        {
            return Err("invalid fixed background AX target identity".into());
        }
        if self.process.as_ref().is_some_and(|process| {
            Some(process.pid) != pid
                || process.start_seconds > 9_007_199_254_740_991
                || process.validate().is_err()
        }) {
            return Err("invalid fixed background AX process birth identity".into());
        }
        Ok(())
    }
}

/// Re-issue a fresh bootstrap only when forwarding the Source process's
/// already-accepted, read-only TextEdit scope to its native helper child.
/// Identity stays unchanged; the native helper still independently verifies
/// the live process and private file on each observation.
pub(crate) fn write_owned_document_child_prefix(
    config: &NativeConfig,
    writer: &mut impl Write,
    now_unix_ms: u64,
) -> Result<(), String> {
    let invalid = || "invalid private owned document registration".to_string();
    let Some(registration) = config.owned_document_bootstrap.as_deref() else {
        return Err(invalid());
    };
    match registration.directory_policy() {
        OwnedDocumentDirectoryPolicy::PrivateTemporary => {}
        OwnedDocumentDirectoryPolicy::FrozenCatalogOutput
            if !is_frozen_catalog_document_path(&registration.document_path) =>
        {
            return Err(invalid());
        }
        OwnedDocumentDirectoryPolicy::FrozenExistingTextEditOutput
            if !is_frozen_existing_textedit_document_path(&registration.document_path) =>
        {
            return Err(invalid());
        }
        _ => {}
    }
    if config.mode != NativeCaptureMode::Watch
        || config.bundle_id != "com.apple.TextEdit"
        || config.pid != Some(registration.pid)
        || config.text_policy.is_some()
        || config.table_scope.is_some()
        || config.background_target.is_some()
        || config.owned_untitled_document_bootstrap.is_some()
        || registration.bundle_id != config.bundle_id
        || registration.validate_identity().is_err()
    {
        return Err(invalid());
    }
    let mut child_registration = registration.registration().clone();
    child_registration.issued_unix_ms = now_unix_ms;
    write_owned_document_prefix(&child_registration, writer, now_unix_ms)
}

/// Re-issue only the bounded, observation-only startup record. The native
/// helper independently rechecks process birth and the absent first-save
/// target for each read.
pub(crate) fn write_owned_untitled_document_child_prefix(
    config: &NativeConfig,
    writer: &mut impl Write,
    now_unix_ms: u64,
) -> Result<(), String> {
    let invalid = || "invalid private untitled TextEdit registration".to_string();
    let Some(registration) = config.owned_untitled_document_bootstrap.as_deref() else {
        return Err(invalid());
    };
    if config.mode != NativeCaptureMode::Watch
        || config.bundle_id != "com.apple.TextEdit"
        || config.pid != Some(registration.pid)
        || config.text_policy.is_some()
        || config.table_scope.is_some()
        || config.row_popup_scope.is_some()
        || config.row_revisit_scope.is_some()
        || config.modal_scope.is_some()
        || config.modal_parent_window_id.is_some()
        || config.background_target.is_some()
        || config.owned_document_bootstrap.is_some()
        || registration.bundle_id != config.bundle_id
        || registration.validate_identity().is_err()
        || validate_untitled_document_directory(registration).is_err()
    {
        return Err(invalid());
    }
    let mut child_registration = (*registration).clone();
    child_registration.issued_unix_ms = now_unix_ms;
    write_owned_untitled_document_prefix(&child_registration, writer, now_unix_ms)
}

/// Check the private directory identity and that Main's frozen first-save
/// target is still absent. This is repeated on bootstrap forwarding; the
/// native producer also checks it around every receiver read.
pub(crate) fn validate_untitled_document_directory(
    registration: &OwnedUntitledDocumentRegistration,
) -> Result<(), String> {
    let invalid = || "invalid private untitled TextEdit directory".to_string();
    validate_owned_first_save_directory(registration).map_err(|_| invalid())?;
    let directory = Path::new(&registration.output_directory);
    match fs::symlink_metadata(directory.join(&registration.document_name)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err(invalid()),
    }
}

/// Revalidate only the owner-controlled directory identity for post-save
/// proof reads. This deliberately does not impose the untitled ENOENT rule.
pub(crate) fn validate_owned_first_save_directory(
    registration: &OwnedUntitledDocumentRegistration,
) -> Result<(), String> {
    let invalid = || "invalid private owned first-save directory".to_string();
    registration.validate_identity().map_err(|_| invalid())?;
    let directory = Path::new(&registration.output_directory);
    let metadata = fs::symlink_metadata(directory).map_err(|_| invalid())?;
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || metadata.dev() != registration.directory_dev
        || metadata.ino() != registration.directory_ino
        || metadata.mode() & 0o777 != 0o700
    {
        return Err(invalid());
    }
    Ok(())
}

pub fn read_owned_document_prefix(
    reader: &mut impl Read,
) -> Result<OwnedDocumentRegistration, String> {
    let bytes = read_private_bootstrap_bytes(reader)?;
    let registration: OwnedDocumentRegistration = serde_json::from_slice(&bytes)
        .map_err(|_| "invalid private owned document registration".to_string())?;
    registration.validate_at(unix_ms())?;
    Ok(registration)
}

/// Decode the generic private startup frame. The `kind` field is only valid
/// for the untitled 15-key shape; file-backed registrations remain the same
/// strict 14-key payload and no policy is inferred from their path.
pub fn read_private_owned_document_prefix(
    reader: &mut impl Read,
) -> Result<PrivateOwnedDocumentBootstrap, String> {
    let bytes = read_private_bootstrap_bytes(reader)?;
    let now = unix_ms();
    if let Ok(registration) = serde_json::from_slice::<OwnedUntitledDocumentRegistration>(&bytes) {
        registration
            .validate_at(now)
            .map_err(|_| "invalid private owned document bootstrap".to_string())?;
        validate_untitled_document_directory(&registration)
            .map_err(|_| "invalid private owned document bootstrap".to_string())?;
        Ok(PrivateOwnedDocumentBootstrap::UntitledReceiver(registration))
    } else {
        let registration: OwnedDocumentRegistration = serde_json::from_slice(&bytes)
            .map_err(|_| "invalid private owned document registration".to_string())?;
        registration.validate_at(now)?;
        Ok(PrivateOwnedDocumentBootstrap::FileBacked(registration))
    }
}

/// Decode the same private registration frame for Main's explicitly selected
/// frozen catalog output directory. This mode never accepts an untitled
/// registration or a generic document filename.
pub fn read_private_catalog_owned_document_prefix(
    reader: &mut impl Read,
) -> Result<PrivateOwnedDocumentBootstrap, String> {
    let bytes = read_private_bootstrap_bytes(reader)?;
    let registration: OwnedDocumentRegistration = serde_json::from_slice(&bytes)
        .map_err(|_| "invalid private catalog document registration".to_string())?;
    registration
        .validate_at(unix_ms())
        .map_err(|_| "invalid private catalog document registration".to_string())?;
    if !is_frozen_catalog_document_path(&registration.document_path) {
        return Err("invalid private catalog document registration".into());
    }
    Ok(PrivateOwnedDocumentBootstrap::FrozenCatalogOutput(
        registration,
    ))
}

/// Decode the same private file-backed registration for the frozen existing
/// TextEdit output targets. This policy accepts only TEXTEDIT-11..20 leaves;
/// it does not infer the relaxed output-directory policy from the filename.
pub fn read_private_existing_textedit_document_prefix(
    reader: &mut impl Read,
) -> Result<PrivateOwnedDocumentBootstrap, String> {
    let bytes = read_private_bootstrap_bytes(reader)?;
    let registration: OwnedDocumentRegistration = serde_json::from_slice(&bytes)
        .map_err(|_| "invalid private existing TextEdit document registration".to_string())?;
    registration
        .validate_at(unix_ms())
        .map_err(|_| "invalid private existing TextEdit document registration".to_string())?;
    if !is_frozen_existing_textedit_document_path(&registration.document_path) {
        return Err("invalid private existing TextEdit document registration".into());
    }
    Ok(PrivateOwnedDocumentBootstrap::FrozenExistingTextEditOutput(
        registration,
    ))
}

fn is_frozen_catalog_document_path(document_path: &str) -> bool {
    let Some(file_name) = Path::new(document_path)
        .file_name()
        .and_then(|name| name.to_str())
    else {
        return false;
    };
    (1..=10).any(|task_number| file_name == format!("cu-mvp-textedit-{task_number:02}.txt"))
}

fn is_frozen_existing_textedit_document_path(document_path: &str) -> bool {
    let Some(file_name) = Path::new(document_path)
        .file_name()
        .and_then(|name| name.to_str())
    else {
        return false;
    };
    (11..=20).any(|task_number| file_name == format!("cu-mvp-textedit-{task_number:02}.txt"))
}

fn read_private_bootstrap_bytes(reader: &mut impl Read) -> Result<Vec<u8>, String> {
    let invalid = || "invalid private owned document bootstrap".to_string();
    let mut header = [0u8; 4];
    reader.read_exact(&mut header).map_err(|_| invalid())?;
    let length = u32::from_be_bytes(header) as usize;
    if length == 0 || length > MAX_OWNED_REGISTRATION_BYTES {
        return Err(invalid());
    }
    let mut bytes = vec![0u8; length];
    reader.read_exact(&mut bytes).map_err(|_| invalid())?;
    Ok(bytes)
}

pub fn write_owned_document_prefix(
    registration: &OwnedDocumentRegistration,
    writer: &mut impl Write,
    now_unix_ms: u64,
) -> Result<(), String> {
    registration.validate_at(now_unix_ms)?;
    write_private_bootstrap_json(registration, writer, "invalid private owned document registration")
}

pub fn write_owned_untitled_document_prefix(
    registration: &OwnedUntitledDocumentRegistration,
    writer: &mut impl Write,
    now_unix_ms: u64,
) -> Result<(), String> {
    registration.validate_at(now_unix_ms)?;
    validate_untitled_document_directory(registration)?;
    write_private_bootstrap_json(registration, writer, "invalid private untitled TextEdit registration")
}

fn write_private_bootstrap_json(
    value: &impl Serialize,
    writer: &mut impl Write,
    invalid_message: &str,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(value)
        .map_err(|_| invalid_message.to_string())?;
    if bytes.is_empty() || bytes.len() > MAX_OWNED_REGISTRATION_BYTES {
        return Err(invalid_message.into());
    }
    let length = u32::try_from(bytes.len()).map_err(|_| invalid_message.to_string())?;
    writer
        .write_all(&length.to_be_bytes())
        .and_then(|()| writer.write_all(&bytes))
        .map_err(|_| "writing private owned document bootstrap failed".to_string())
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis() as u64)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TextReadPolicy {
    RegisteredEditor { window_id: String },
}

#[derive(Debug, Clone)]
pub struct SourceConfig {
    pub socket_dir: PathBuf,
    pub host_token: String,
    pub image_token: Option<String>,
    pub session_epoch: u64,
    pub clock: SharedClock,
    pub clock_domain: String,
    pub backend: SourceBackend,
    pub interval_ms: u64,
}

fn setting<'a>(settings: &'a BTreeMap<String, String>, key: &str) -> Result<&'a str, String> {
    settings
        .get(key)
        .map(String::as_str)
        .ok_or_else(|| format!("the supervisor did not give {key}"))
}

fn absolute_path(settings: &BTreeMap<String, String>, key: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(setting(settings, key)?);
    if !path.is_absolute() {
        return Err(format!("{key} must be an absolute path"));
    }
    Ok(path)
}

impl SourceConfig {
    pub fn from_configure(configure: &Configure) -> Result<Self, String> {
        Self::from_configure_with_owned_document(configure, None)
    }

    pub fn from_configure_with_owned_document(
        configure: &Configure,
        owned_document_bootstrap: Option<OwnedDocumentRegistration>,
    ) -> Result<Self, String> {
        let bootstrap = owned_document_bootstrap.map(PrivateOwnedDocumentBootstrap::FileBacked);
        Self::from_configure_with_private_owned_bootstrap(configure, bootstrap)
    }

    pub fn from_configure_with_private_owned_bootstrap(
        configure: &Configure,
        private_bootstrap: Option<PrivateOwnedDocumentBootstrap>,
    ) -> Result<Self, String> {
        let settings = &configure.settings;
        let (owned_document_bootstrap, owned_untitled_document_bootstrap) = match private_bootstrap {
            None => (None, None),
            Some(PrivateOwnedDocumentBootstrap::FileBacked(registration)) => {
                (
                    Some(NativeOwnedDocumentBootstrap::new(
                        registration,
                        OwnedDocumentDirectoryPolicy::PrivateTemporary,
                    )),
                    None,
                )
            }
            Some(PrivateOwnedDocumentBootstrap::FrozenCatalogOutput(registration)) => {
                (
                    Some(NativeOwnedDocumentBootstrap::new(
                        registration,
                        OwnedDocumentDirectoryPolicy::FrozenCatalogOutput,
                    )),
                    None,
                )
            }
            Some(PrivateOwnedDocumentBootstrap::FrozenExistingTextEditOutput(registration)) => {
                (
                    Some(NativeOwnedDocumentBootstrap::new(
                        registration,
                        OwnedDocumentDirectoryPolicy::FrozenExistingTextEditOutput,
                    )),
                    None,
                )
            }
            Some(PrivateOwnedDocumentBootstrap::UntitledReceiver(registration)) => {
                (None, Some(registration))
            }
        };
        match (
            owned_document_bootstrap.as_ref(),
            settings
                .get("owned_document_directory_policy")
                .map(String::as_str),
        ) {
            (None, None) => {}
            (Some(bootstrap), None)
                if bootstrap.directory_policy() == OwnedDocumentDirectoryPolicy::PrivateTemporary =>
            {
            }
            (Some(bootstrap), Some("frozen_catalog_output"))
                if bootstrap.directory_policy()
                    == OwnedDocumentDirectoryPolicy::FrozenCatalogOutput
                    && is_frozen_catalog_document_path(&bootstrap.document_path) =>
            {
            }
            (Some(bootstrap), Some("frozen_catalog_output"))
                if bootstrap.directory_policy()
                    == OwnedDocumentDirectoryPolicy::FrozenCatalogOutput =>
            {
                return Err(
                    "frozen catalog output requires a TEXTEDIT-01..10 document path".into(),
                );
            }
            (_, Some("frozen_catalog_output")) => {
                return Err(
                    "frozen catalog output requires its private catalog document bootstrap".into(),
                );
            }
            (Some(bootstrap), Some("frozen_existing_textedit_output"))
                if bootstrap.directory_policy()
                    == OwnedDocumentDirectoryPolicy::FrozenExistingTextEditOutput
                    && is_frozen_existing_textedit_document_path(&bootstrap.document_path) =>
            {
            }
            (Some(bootstrap), Some("frozen_existing_textedit_output"))
                if bootstrap.directory_policy()
                    == OwnedDocumentDirectoryPolicy::FrozenExistingTextEditOutput =>
            {
                return Err(
                    "frozen existing TextEdit output requires a TEXTEDIT-11..20 document path"
                        .into(),
                );
            }
            (_, Some("frozen_existing_textedit_output")) => {
                return Err(
                    "frozen existing TextEdit output requires its private document bootstrap"
                        .into(),
                );
            }
            (_, Some(_)) => {
                return Err("unknown owned document directory policy".into());
            }
            (Some(_), None) => {
                return Err("private catalog document bootstrap requires its explicit policy".into());
            }
        }
        if settings.contains_key("native_row_popup_scope")
            && settings.get("source_backend").map(String::as_str) != Some("native")
        {
            return Err("native row popup scope requires the native Source backend".into());
        }
        if settings.contains_key("native_row_revisit_scope")
            && settings.get("source_backend").map(String::as_str) != Some("native")
        {
            return Err("native row revisit scope requires the native Source backend".into());
        }
        if (settings.contains_key("native_modal_scope")
            || settings.contains_key("native_modal_parent_window_id"))
            && settings.get("source_backend").map(String::as_str) != Some("native")
        {
            return Err("native modal scope requires the native Source backend".into());
        }
        if settings.contains_key("native_owned_first_save_scope")
            && settings.get("source_backend").map(String::as_str) != Some("native")
        {
            return Err("owned first-save scope requires the native Source backend".into());
        }
        let number = |key: &str| -> Result<u64, String> {
            setting(settings, key)?
                .parse()
                .map_err(|_| format!("{key} is not a number"))
        };
        let backend = match settings.get("source_backend").map(String::as_str) {
            None | Some("fixture") => SourceBackend::Fixture {
                world_log: PathBuf::from(setting(settings, "world_log")?),
            },
            Some("native") => {
                let mode = match settings.get("native_capture_mode").map(String::as_str) {
                    None | Some("watch") => NativeCaptureMode::Watch,
                    Some("probe") => NativeCaptureMode::Probe,
                    Some(other) => return Err(format!("unknown native_capture_mode {other}")),
                };
                let bundle_id = setting(settings, "target_bundle_id")?.to_string();
                if bundle_id.trim().is_empty()
                    || bundle_id.len() > 256
                    || bundle_id.chars().any(char::is_control)
                {
                    return Err("target_bundle_id must be a nonempty bounded identifier".into());
                }
                let timeout_ms = settings.get("native_timeout_ms").map_or(Ok(1_500), |v| {
                    v.parse().map_err(|_| "native_timeout_ms is not a number")
                })?;
                if !(100..=10_000).contains(&timeout_ms) {
                    return Err("native_timeout_ms must be between 100 and 10000".into());
                }
                let pid = settings
                    .get("target_pid")
                    .map(|value| {
                        value
                            .parse::<u32>()
                            .ok()
                            .filter(|pid| *pid > 0)
                            .ok_or("target_pid must be a positive process id")
                    })
                    .transpose()?;
                let text_policy = match settings.get("native_text_policy").map(String::as_str) {
                    None => None,
                    Some("registered_editor") => {
                        let window = setting(settings, "native_text_window_id")?;
                        if pid.is_none()
                            || !REGISTERED_EDITOR_BUNDLES.contains(&bundle_id.as_str())
                            || window
                                .strip_prefix("window-")
                                .and_then(|s| s.parse::<u32>().ok())
                                .is_none_or(|n| n == 0)
                        {
                            return Err(
                                "registered text policy needs a registered app/PID/window".into()
                            );
                        }
                        Some(TextReadPolicy::RegisteredEditor {
                            window_id: window.into(),
                        })
                    }
                    Some(_) => return Err("unknown native text policy".into()),
                };
                let table_scope = settings
                    .get("native_table_scope")
                    .map(|raw| {
                        if raw.len() > 4096 {
                            return Err(
                                "native table scope exceeds its request byte budget".to_string()
                            );
                        }
                        let scope: RowTableScope = serde_json::from_str(raw)
                            .map_err(|_| "invalid native table scope".to_string())?;
                        scope.validate()?;
                        if pid.is_none_or(|pid| pid > i32::MAX as u32) || text_policy.is_none() {
                            return Err(
                                "native table scope needs a fixed registered app/PID/window"
                                    .to_string(),
                            );
                        }
                        Ok(scope)
                    })
                    .transpose()?;
                let row_revisit_scope = settings
                    .get("native_row_revisit_scope")
                    .map(|raw| {
                        if raw.len() > 4_096 {
                            return Err("native row revisit scope exceeds its request byte budget"
                                .to_string());
                        }
                        let scope: RowRevisitScope = serde_json::from_str(raw)
                            .map_err(|_| "invalid native row revisit scope".to_string())?;
                        scope.validate()?;
                        Ok(scope)
                    })
                    .transpose()?;
                let row_popup_scope = settings
                    .get("native_row_popup_scope")
                    .map(|raw| {
                        if raw.len() > 4_096 {
                            return Err("native row popup scope exceeds its request byte budget"
                                .to_string());
                        }
                        let scope: BindingProofScope = serde_json::from_str(raw)
                            .map_err(|_| "invalid native row popup scope".to_string())?;
                        if !matches!(&scope, BindingProofScope::RowPopupEdit { .. }) {
                            return Err(
                                "native row popup scope requires the fixed LIST-04 profile".into(),
                            );
                        }
                        scope.validate()?;
                        Ok(scope)
                    })
                    .transpose()?;
                let modal_scope = settings
                    .get("native_modal_scope")
                    .map(|raw| {
                        if raw.len() > 4_096 {
                            return Err(
                                "native modal scope exceeds its request byte budget".to_string()
                            );
                        }
                        let scope: AllowedModalScope = serde_json::from_str(raw)
                            .map_err(|_| "invalid native modal scope".to_string())?;
                        scope.validate()?;
                        Ok(scope)
                    })
                    .transpose()?;
                let modal_parent_window_id = settings.get("native_modal_parent_window_id").cloned();
                if modal_scope.is_some() != modal_parent_window_id.is_some() {
                    return Err(
                        "native modal scope and fixed parent window must be configured together"
                            .into(),
                    );
                }
                let owned_first_save_scope = settings
                    .get("native_owned_first_save_scope")
                    .map(|raw| {
                        if raw.len() > 4_096 {
                            return Err(
                                "owned first-save scope exceeds its request byte budget".to_string(),
                            );
                        }
                        let scope: OwnedFirstSaveScope = serde_json::from_str(raw)
                            .map_err(|_| "invalid owned first-save scope".to_string())?;
                        scope.validate()?;
                        Ok(scope)
                    })
                    .transpose()?;
                let background_window = settings.get("native_background_window_id");
                let process_seconds = settings.get("native_target_process_start_seconds");
                let process_micros = settings.get("native_target_process_start_micros");
                let pinned_process =
                    match (process_seconds, process_micros) {
                        (None, None) => None,
                        (Some(seconds), Some(micros)) => Some(
                            interaction_contracts::desktop::source::KernelProcessIdentity {
                                pid: pid.ok_or("background AX target requires target_pid")?,
                                start_seconds: seconds.parse().map_err(
                                    |_| "native_target_process_start_seconds is not a number",
                                )?,
                                start_micros: micros.parse().map_err(
                                    |_| "native_target_process_start_micros is not a number",
                                )?,
                            },
                        ),
                        _ => return Err(
                            "background AX process birth must include seconds and micros together"
                                .into(),
                        ),
                    };
                let background_target = match background_window {
                    None if pinned_process.is_none() => None,
                    None => {
                        return Err("background AX process birth requires a fixed window id".into());
                    }
                    Some(window_id) => {
                        let target = BackgroundNativeTarget {
                            window_id: window_id.clone(),
                            process: pinned_process,
                        };
                        target.validate(&bundle_id, pid)?;
                        if mode != NativeCaptureMode::Watch
                            || table_scope.is_some()
                            || row_popup_scope.is_some()
                            || row_revisit_scope.is_some()
                            || text_policy.is_some()
                            || owned_document_bootstrap.is_some()
                            || owned_untitled_document_bootstrap.is_some()
                        {
                            return Err(
                                "background AX target requires an unscoped native watch".into()
                            );
                        }
                        Some(target)
                    }
                };
                if let Some(bootstrap) = &owned_document_bootstrap {
                    bootstrap.validate_at(unix_ms())?;
                    if mode != NativeCaptureMode::Watch
                        || text_policy.is_some()
                        || table_scope.is_some()
                        || row_popup_scope.is_some()
                        || row_revisit_scope.is_some()
                        || pid != Some(bootstrap.pid)
                        || bundle_id != bootstrap.bundle_id
                    {
                        return Err(
                            "private owned document bootstrap does not match native watch".into(),
                        );
                    }
                }
                if let Some(bootstrap) = &owned_untitled_document_bootstrap {
                    bootstrap.validate_at(unix_ms())?;
                    validate_untitled_document_directory(bootstrap)?;
                    if mode != NativeCaptureMode::Watch
                        || text_policy.is_some()
                        || table_scope.is_some()
                        || row_popup_scope.is_some()
                        || row_revisit_scope.is_some()
                        || modal_scope.is_some()
                        || modal_parent_window_id.is_some()
                        || background_target.is_some()
                        || owned_document_bootstrap.is_some()
                        || pid != Some(bootstrap.pid)
                        || bundle_id != bootstrap.bundle_id
                    {
                        return Err(
                            "private untitled TextEdit bootstrap requires its exact read-only watch"
                                .into(),
                        );
                    }
                }
                if let Some(scope) = &owned_first_save_scope {
                    let Some(bootstrap) = owned_untitled_document_bootstrap.as_ref() else {
                        return Err(
                            "owned first-save scope requires the original private untitled registration"
                                .into(),
                        );
                    };
                    scope.validate_for_untitled_registration(bootstrap)?;
                    if mode != NativeCaptureMode::Watch
                        || scope.session_epoch != configure.session_epoch
                        || text_policy.is_some()
                        || table_scope.is_some()
                        || row_popup_scope.is_some()
                        || row_revisit_scope.is_some()
                        || modal_scope.is_some()
                        || modal_parent_window_id.is_some()
                        || background_target.is_some()
                        || owned_document_bootstrap.is_some()
                        || pid != Some(bootstrap.pid)
                        || bundle_id != bootstrap.bundle_id
                    {
                        return Err(
                            "owned first-save scope changed its fixed untitled TextEdit watch"
                                .into(),
                        );
                    }
                }
                let scope_context = NativeScopeValidationContext {
                    bundle_id: &bundle_id,
                    pid,
                    mode,
                    text_policy: text_policy.as_ref(),
                    table_scope: table_scope.as_ref(),
                    row_popup_scope: row_popup_scope.as_ref(),
                    row_revisit_scope: row_revisit_scope.as_ref(),
                    modal_scope: modal_scope.as_ref(),
                    background_target: background_target.as_ref(),
                    owned_document_bootstrap: owned_document_bootstrap
                        .as_ref()
                        .map(NativeOwnedDocumentBootstrap::registration),
                    owned_untitled_document_bootstrap:
                        owned_untitled_document_bootstrap.as_ref(),
                    owned_first_save_scope: owned_first_save_scope.as_ref(),
                };
                if let Some(scope) = &row_popup_scope {
                    validate_row_popup_scope_config(scope, &scope_context)?;
                }
                if let Some(scope) = &row_revisit_scope {
                    validate_row_revisit_scope_config(scope, &scope_context)?;
                }
                if let Some(scope) = &modal_scope {
                    validate_modal_scope_config(
                        scope,
                        modal_parent_window_id
                            .as_deref()
                            .ok_or("native modal scope has no fixed parent window")?,
                        &scope_context,
                    )?;
                }
                SourceBackend::Native(Box::new(NativeConfig {
                    helper_path: absolute_path(settings, "native_helper_path")?,
                    bundle_id,
                    pid,
                    assets_dir: absolute_path(settings, "native_assets_dir")?,
                    timeout_ms,
                    mode,
                    text_policy,
                    table_scope,
                    row_popup_scope,
                    row_revisit_scope,
                    modal_scope,
                    modal_parent_window_id,
                    background_target,
                    owned_document_bootstrap: owned_document_bootstrap.clone().map(Box::new),
                    owned_untitled_document_bootstrap: owned_untitled_document_bootstrap
                        .clone()
                        .map(Box::new),
                    owned_first_save_scope: owned_first_save_scope.clone().map(Box::new),
                }))
            }
            Some(other) => return Err(format!("unknown source_backend {other}")),
        };
        let native = matches!(backend, SourceBackend::Native(_));
        if (owned_document_bootstrap.is_some() || owned_untitled_document_bootstrap.is_some())
            && !native
        {
            return Err("private owned document bootstrap requires native watch".into());
        }
        let image_token = settings.get("image_token").cloned();
        if image_token.as_ref().is_some_and(|token| {
            !native
                || token.len() != 32
                || !token
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        }) {
            return Err(
                "image_token requires native source and 32 lowercase hexadecimal bytes".into(),
            );
        }
        if (owned_untitled_document_bootstrap.is_some()
            || owned_document_bootstrap.as_ref().is_some_and(|bootstrap| {
                bootstrap.directory_policy()
                    == OwnedDocumentDirectoryPolicy::FrozenExistingTextEditOutput
            }))
            && image_token.is_some()
        {
            return Err("private TextEdit document watch does not support image capture".into());
        }
        let interval_ms = settings
            .get("interval_ms")
            .map_or(Ok(if native { 1_000 } else { 50 }), |value| {
                value.parse().map_err(|_| "interval_ms is not a number")
            })?;
        if !(5..=60_000).contains(&interval_ms) {
            return Err("interval_ms must be between 5 and 60000".into());
        }
        let clock_domain = settings.get("clock_domain").cloned().unwrap_or_else(|| {
            if native {
                // SharedClock uses wall time. This entry slice does not mislabel it.
                format!("macos/{}/wall", configure.session_epoch)
            } else {
                format!("sim/{}/monotonic", configure.session_epoch)
            }
        });
        if clock_domain.trim().is_empty() || clock_domain.chars().any(char::is_control) {
            return Err("clock_domain must be a nonempty identifier".into());
        }
        Ok(Self {
            socket_dir: PathBuf::from(setting(settings, "socket_dir")?),
            host_token: setting(settings, "host_token")?.to_string(),
            image_token,
            session_epoch: configure.session_epoch,
            clock: SharedClock::from_origin(number("clock_origin_ms")?),
            clock_domain,
            backend,
            interval_ms,
        })
    }

    pub fn socket_path(&self) -> PathBuf {
        self.socket_dir.join("source.sock")
    }
}

/// Dynamic scoped reads are available only on the fixed, registered Native
/// watch lane. Probe workers have immutable request configuration, fixture
/// snapshots are not native scoped certificates, and private owned-document
/// sessions have a separate source contract.
pub(crate) fn validate_refresh_table_scope(
    config: &SourceConfig,
    table_scope: Option<&RowTableScope>,
) -> Result<(), &'static str> {
    let Some(scope) = table_scope else {
        return Ok(());
    };
    if scope.validate().is_err() {
        return Err("invalid_table_scope");
    }
    let SourceBackend::Native(native) = &config.backend else {
        return Err("table_scope_requires_native_watch");
    };
    let registered_window = matches!(
        &native.text_policy,
        Some(TextReadPolicy::RegisteredEditor { window_id })
            if window_id.len() <= 256
                && window_id.strip_prefix("window-")
                    .and_then(|value| value.parse::<u32>().ok())
                    .is_some_and(|number| number > 0)
    );
    if native.mode != NativeCaptureMode::Watch
        || native.has_private_owned_document_bootstrap()
        || native.background_target.is_some()
        || !REGISTERED_EDITOR_BUNDLES.contains(&native.bundle_id.as_str())
        || native
            .pid
            .is_none_or(|pid| pid == 0 || pid > i32::MAX as u32)
        || !registered_window
    {
        return Err("table_scope_requires_registered_watch_target");
    }
    if native
        .table_scope
        .as_ref()
        .is_some_and(|read_policy| read_policy != scope)
    {
        return Err("table_scope_exceeds_initial_read_policy");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use interaction_contracts::desktop::handshake::PeerRole;
    use interaction_contracts::desktop::ids::{AttemptId, RootTaskId, SemanticTargetRef};
    use interaction_contracts::desktop::owned_first_save::{
        directory_commitment, requested_content_commitment, target_path_commitment_for_untitled,
    };
    use interaction_contracts::desktop::owned_untitled_document::OwnedUntitledDocumentRegistration;
    use interaction_contracts::desktop::task::{
        ExpectedValue, RowColumnConditionSpec, RowContainerRole, RowContainerScope, RowTargetSpec,
    };
    use std::io::Cursor;
    use std::os::unix::fs::PermissionsExt;

    fn owned_registration(issued_unix_ms: u64) -> OwnedDocumentRegistration {
        OwnedDocumentRegistration {
            version: 1,
            registration_id: "11111111-1111-4111-8111-111111111111".into(),
            pid: 42,
            start_seconds: 1_700_000_000,
            start_micros: 123_456,
            executable_path: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit".into(),
            bundle_id: "com.apple.TextEdit".into(),
            document_path: "/private/tmp/owned-test/document.txt".into(),
            document_sha256: "a".repeat(64),
            document_dev: 1,
            document_ino: 2,
            directory_dev: 1,
            directory_ino: 3,
            issued_unix_ms,
        }
    }

    fn untitled_registration(
        directory: &Path,
        issued_unix_ms: u64,
    ) -> OwnedUntitledDocumentRegistration {
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700)).unwrap();
        let metadata = fs::symlink_metadata(directory).unwrap();
        OwnedUntitledDocumentRegistration {
            kind: "untitled_textedit_v1".into(),
            version: 1,
            registration_id: "22222222-2222-4222-8222-222222222222".into(),
            task_id: "TEXTEDIT-01".into(),
            pid: 42,
            start_seconds: 1_700_000_000,
            start_micros: 123_456,
            executable_path: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit".into(),
            bundle_id: "com.apple.TextEdit".into(),
            output_directory: directory.to_string_lossy().into_owned(),
            document_name: "cu-mvp-textedit-01.txt".into(),
            directory_dev: metadata.dev(),
            directory_ino: metadata.ino(),
            target_file_absent: true,
            issued_unix_ms,
        }
    }

    fn untitled_configure() -> Configure {
        let mut configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.apple.TextEdit"),
            ("target_pid", "42"),
        ] {
            configure.settings.insert(key.into(), value.into());
        }
        configure
    }

    fn first_save_scope(registration: &OwnedUntitledDocumentRegistration) -> OwnedFirstSaveScope {
        let (requested_content_sha256, requested_content_byte_count) =
            requested_content_commitment("TextEdit first-save fixture").unwrap();
        OwnedFirstSaveScope {
            root_task_id: RootTaskId::new("root-textedit-first-save").unwrap(),
            task_revision: 1,
            root_epoch: 1,
            attempt_id: AttemptId::new("attempt-textedit-first-save").unwrap(),
            session_epoch: 2,
            task_id: registration.task_id.clone(),
            untitled_registration_id: registration.registration_id.clone(),
            owner_process: registration.process_identity(),
            owner_window_id: "window-1".into(),
            target_path_sha256: target_path_commitment_for_untitled(registration).unwrap(),
            target_directory_sha256: directory_commitment(&registration.output_directory).unwrap(),
            requested_content_sha256,
            requested_content_byte_count,
        }
    }

    fn configure() -> Configure {
        Configure {
            role: PeerRole::Source,
            session_epoch: 2,
            browser_page_profile: None,
            settings: [
                ("socket_dir", "/tmp/cu"),
                ("host_token", "token"),
                ("clock_origin_ms", "1"),
                ("world_log", "/tmp/cu/world.log"),
            ]
            .map(|(key, value)| (key.into(), value.into()))
            .into(),
        }
    }

    fn list04_row_popup_scope() -> BindingProofScope {
        BindingProofScope::RowPopupEdit {
            application: "Interaction Fixture".into(),
            profile_id: "list04-record-status-en-v1".into(),
            target: RowTargetSpec {
                table_scope: RowTableScope {
                    scroll_path: vec![
                        RowContainerScope {
                            role: RowContainerRole::AxScrollArea,
                            label: "Preferences content".into(),
                        },
                        RowContainerScope {
                            role: RowContainerRole::AxScrollArea,
                            label: "Records".into(),
                        },
                    ],
                    column_headers: vec!["Record".into(), "Status".into(), "Updated".into()],
                },
                conditions: vec![RowColumnConditionSpec {
                    column_name: "Record".into(),
                    value: ExpectedValue::Text {
                        value: "North team record 01".into(),
                    },
                }],
            },
            value_column: "Status".into(),
            editor_semantic: SemanticTargetRef::new("record-status-en").unwrap(),
            editor_label: "Status".into(),
            allowed_choices: vec!["Open".into(), "Reviewed".into()],
            desired_choice: "Reviewed".into(),
            no_unrelated_rows: true,
            no_unrelated_controls: true,
        }
    }

    fn list04_source_configure() -> Configure {
        let scope = list04_row_popup_scope();
        let BindingProofScope::RowPopupEdit { target, .. } = &scope else {
            unreachable!();
        };
        let mut configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", LIST04_FIXTURE_BUNDLE_ID),
            ("target_pid", "42"),
            ("native_text_policy", "registered_editor"),
            ("native_text_window_id", "window-7"),
        ] {
            configure.settings.insert(key.into(), value.into());
        }
        configure.settings.insert(
            "native_table_scope".into(),
            serde_json::to_string(&target.table_scope).unwrap(),
        );
        configure.settings.insert(
            "native_row_popup_scope".into(),
            serde_json::to_string(&scope).unwrap(),
        );
        configure
    }

    fn list01_row_revisit_scope() -> RowRevisitScope {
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
                    value: "Quarterly review 01".into(),
                },
            }],
        })
        .unwrap()
    }

    fn list01_source_configure() -> Configure {
        let scope = list01_row_revisit_scope();
        let mut configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", LIST01_FIXTURE_BUNDLE_ID),
            ("target_pid", "42"),
            ("native_text_policy", "registered_editor"),
            ("native_text_window_id", "window-7"),
        ] {
            configure.settings.insert(key.into(), value.into());
        }
        configure.settings.insert(
            "native_table_scope".into(),
            serde_json::to_string(&scope.target.table_scope).unwrap(),
        );
        configure.settings.insert(
            "native_row_revisit_scope".into(),
            serde_json::to_string(&scope).unwrap(),
        );
        configure
    }

    fn modal_scope() -> AllowedModalScope {
        AllowedModalScope::DismissNotice {
            application: "Interaction Fixture".into(),
            modal: "Session notice".into(),
            control: "Continue".into(),
            background: ModalBackgroundPolicy::Unchanged,
            no_unrelated_controls: true,
        }
    }

    fn modal_source_configure() -> Configure {
        let mut configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", MODAL_FIXTURE_BUNDLE_ID),
            ("target_pid", "42"),
            ("native_modal_parent_window_id", "window-7"),
        ] {
            configure.settings.insert(key.into(), value.into());
        }
        configure.settings.insert(
            "native_modal_scope".into(),
            serde_json::to_string(&modal_scope()).unwrap(),
        );
        configure
    }

    #[test]
    fn fixture_is_the_default_and_native_requires_an_explicit_configuration() {
        let mut config = configure();
        let source = SourceConfig::from_configure(&config).unwrap();
        assert!(matches!(source.backend, SourceBackend::Fixture { .. }));
        config
            .settings
            .insert("source_backend".into(), "native".into());
        config.settings.remove("world_log");
        assert!(SourceConfig::from_configure(&config).is_err());
        for (key, value) in [
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.apple.TextEdit"),
        ] {
            config.settings.insert(key.into(), value.into());
        }
        let source = SourceConfig::from_configure(&config).unwrap();
        assert!(matches!(source.backend, SourceBackend::Native(_)));
        assert_eq!(source.clock_domain, "macos/2/wall");
        assert_eq!(source.interval_ms, 1_000);
        config
            .settings
            .insert("native_helper_path".into(), "relative".into());
        assert!(SourceConfig::from_configure(&config).is_err());
        config
            .settings
            .insert("source_backend".into(), "typo".into());
        assert!(SourceConfig::from_configure(&config).is_err());
    }
    #[test]
    fn registered_text_policy_requires_a_fixed_registered_process_and_window() {
        let mut configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.apple.TextEdit"),
            ("target_pid", "42"),
            ("native_text_policy", "registered_editor"),
            ("native_text_window_id", "window-1"),
        ] {
            configure.settings.insert(key.into(), value.into());
        }
        let source = SourceConfig::from_configure(&configure).unwrap();
        let SourceBackend::Native(native) = source.backend else {
            panic!("expected native source");
        };
        assert!(native.table_scope.is_none());
        assert!(matches!(
            native.text_policy,
            Some(TextReadPolicy::RegisteredEditor { .. })
        ));
        for (key, value) in [
            ("target_pid", "0"),
            ("native_text_window_id", "window-0"),
            ("target_bundle_id", "unregistered.app"),
            ("native_text_policy", "anything"),
        ] {
            let mut bad = configure.clone();
            bad.settings.insert(key.into(), value.into());
            assert!(SourceConfig::from_configure(&bad).is_err(), "{key}");
        }
        configure.settings.remove("target_pid");
        assert!(SourceConfig::from_configure(&configure).is_err());
    }

    #[test]
    fn background_target_is_a_fixed_ax_only_watch_profile() {
        let mut config = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.apple.TextEdit"),
            ("target_pid", "42"),
            ("native_background_window_id", "window-7"),
            ("native_target_process_start_seconds", "1700000000"),
            ("native_target_process_start_micros", "123456"),
        ] {
            config.settings.insert(key.into(), value.into());
        }
        let background_source = SourceConfig::from_configure(&config).unwrap();
        let SourceBackend::Native(native) = background_source.backend.clone() else {
            panic!("expected native source");
        };
        assert_eq!(
            native.background_target,
            Some(BackgroundNativeTarget {
                window_id: "window-7".into(),
                process: Some(
                    interaction_contracts::desktop::source::KernelProcessIdentity {
                        pid: 42,
                        start_seconds: 1_700_000_000,
                        start_micros: 123_456,
                    }
                ),
            })
        );
        assert!(native.table_scope.is_none());
        assert!(native.text_policy.is_none());
        let scope = RowTableScope {
            scroll_path: vec![interaction_contracts::desktop::task::RowContainerScope {
                role: interaction_contracts::desktop::task::RowContainerRole::AxScrollArea,
                label: "Archive".into(),
            }],
            column_headers: vec!["Name".into()],
        };
        assert_eq!(
            validate_refresh_table_scope(&background_source, Some(&scope)),
            Err("table_scope_requires_registered_watch_target")
        );
        assert!(validate_refresh_table_scope(&background_source, None).is_ok());

        let mut source_latches_birth = config.clone();
        source_latches_birth
            .settings
            .remove("native_target_process_start_seconds");
        source_latches_birth
            .settings
            .remove("native_target_process_start_micros");
        let SourceBackend::Native(native) = SourceConfig::from_configure(&source_latches_birth)
            .unwrap()
            .backend
        else {
            panic!("expected native source");
        };
        assert!(matches!(
            native.background_target,
            Some(BackgroundNativeTarget { process: None, .. })
        ));

        for key in [
            "native_background_window_id",
            "native_target_process_start_seconds",
            "native_target_process_start_micros",
        ] {
            let mut partial = config.clone();
            partial.settings.remove(key);
            assert!(
                SourceConfig::from_configure(&partial).is_err(),
                "partial {key}"
            );
        }
        for (key, value) in [
            ("native_background_window_id", "window-07"),
            ("native_background_window_id", "window-0"),
            ("native_target_process_start_seconds", "0"),
            ("native_target_process_start_seconds", "9007199254740992"),
            ("native_target_process_start_micros", "1000000"),
            ("target_pid", "2147483648"),
        ] {
            let mut invalid = config.clone();
            invalid.settings.insert(key.into(), value.into());
            assert!(
                SourceConfig::from_configure(&invalid).is_err(),
                "{key}={value}"
            );
        }

        let mut probe = config.clone();
        probe
            .settings
            .insert("native_capture_mode".into(), "probe".into());
        assert!(SourceConfig::from_configure(&probe).is_err());
        let mut table = config.clone();
        table
            .settings
            .insert("native_text_policy".into(), "registered_editor".into());
        table
            .settings
            .insert("native_text_window_id".into(), "window-7".into());
        table.settings.insert("native_table_scope".into(),
            r#"{"scroll_path":[{"role":"ax_scroll_area","label":"Archive"}],"column_headers":["Name"]}"#.into());
        assert!(SourceConfig::from_configure(&table).is_err());
    }

    #[test]
    fn interaction_fixture_text_policy_is_registered_only_for_native_watch() {
        let mut configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.lingxi.computer-user.mvp-fixture"),
            ("target_pid", "42"),
            ("native_text_policy", "registered_editor"),
            ("native_text_window_id", "window-7"),
        ] {
            configure.settings.insert(key.into(), value.into());
        }
        let SourceBackend::Native(native) =
            SourceConfig::from_configure(&configure).unwrap().backend
        else {
            panic!("expected native source");
        };
        assert!(native.table_scope.is_none());
        assert!(matches!(
            native.text_policy,
            Some(TextReadPolicy::RegisteredEditor { window_id }) if window_id == "window-7"
        ));

        configure
            .settings
            .insert("target_bundle_id".into(), "unregistered.app".into());
        assert!(SourceConfig::from_configure(&configure).is_err());
    }

    #[test]
    fn table_scope_requires_a_fixed_window_and_only_accepts_bounded_public_scope() {
        let mut config = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.lingxi.computer-user.mvp-fixture"),
            ("target_pid", "42"),
            ("native_text_policy", "registered_editor"),
            ("native_text_window_id", "window-7"),
        ] {
            config.settings.insert(key.into(), value.into());
        }
        let scope = serde_json::json!({
            "scroll_path": [{"role": "ax_scroll_area", "label": "Archive"}],
            "column_headers": ["Name"]
        });
        config
            .settings
            .insert("native_table_scope".into(), scope.to_string());
        let SourceBackend::Native(native) = SourceConfig::from_configure(&config).unwrap().backend
        else {
            panic!("expected native source");
        };
        assert_eq!(
            serde_json::to_value(native.table_scope.unwrap()).unwrap(),
            scope
        );

        for key in ["target_pid", "native_text_policy", "native_text_window_id"] {
            let mut bad = config.clone();
            bad.settings.remove(key);
            assert!(SourceConfig::from_configure(&bad).is_err(), "missing {key}");
        }
        let mut invalid_pid = config.clone();
        invalid_pid
            .settings
            .insert("target_pid".into(), "2147483648".into());
        assert!(SourceConfig::from_configure(&invalid_pid).is_err());
        for malformed in [
            serde_json::json!({"scroll_path": [], "column_headers": ["Name"]}),
            serde_json::json!({"scroll_path": [{"role":"ax_scroll_area", "label":"Archive", "instance_ref":"old"}], "column_headers":["Name"]}),
            serde_json::json!({"scroll_path": [{"role":"ax_scroll_area", "label":"Archive"}], "column_headers":["Name"], "row_index": 101}),
            serde_json::json!({"scroll_path": [{"role":"ax_scroll_area", "label":"Archive"}], "column_headers":["Name", " name "]}),
        ] {
            let mut bad = config.clone();
            bad.settings
                .insert("native_table_scope".into(), malformed.to_string());
            assert!(SourceConfig::from_configure(&bad).is_err(), "{malformed}");
        }
        config
            .settings
            .insert("native_table_scope".into(), " ".repeat(4097));
        assert!(SourceConfig::from_configure(&config).is_err());
    }

    #[test]
    fn row_popup_scope_is_a_strict_fixed_watch_request_and_strips_the_rust_tag() {
        let scope = list04_row_popup_scope();
        let source = SourceConfig::from_configure(&list04_source_configure()).unwrap();
        let SourceBackend::Native(native) = source.backend else {
            panic!("expected native source");
        };
        assert_eq!(native.row_popup_scope, Some(scope.clone()));
        let request = native_row_popup_scope_request(&scope).unwrap();
        let mut keys = request
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        keys.sort();
        assert_eq!(
            keys,
            vec![
                "allowed_choices",
                "application",
                "desired_choice",
                "editor_label",
                "editor_semantic",
                "no_unrelated_controls",
                "no_unrelated_rows",
                "profile_id",
                "target",
                "value_column",
            ]
        );
        assert_eq!(request["profile_id"], "list04-record-status-en-v1");
        assert_eq!(request["editor_semantic"], "record-status-en");
        assert_eq!(request["target"]["conditions"][0]["column_name"], "Record");
        assert_eq!(request["desired_choice"], "Reviewed");
        assert!(request.get("kind").is_none());
    }

    #[test]
    fn row_popup_scope_rejects_nonwatch_mismatched_table_and_unregistered_source() {
        let mut probe = list04_source_configure();
        probe
            .settings
            .insert("native_capture_mode".into(), "probe".into());
        assert!(SourceConfig::from_configure(&probe).is_err());

        let mut wrong_table = list04_source_configure();
        wrong_table.settings.insert(
            "native_table_scope".into(),
            serde_json::json!({"scroll_path":[{"role":"ax_scroll_area","label":"Other"}],
                "column_headers":["Record","Status","Updated"]})
            .to_string(),
        );
        assert!(SourceConfig::from_configure(&wrong_table).is_err());

        let mut wrong_bundle = list04_source_configure();
        wrong_bundle.settings.insert(
            "target_bundle_id".into(),
            "com.lingxi.computer-user.guard-fixture".into(),
        );
        assert!(SourceConfig::from_configure(&wrong_bundle).is_err());

        let mut fixture_backend = list04_source_configure();
        fixture_backend.settings.remove("source_backend");
        assert!(SourceConfig::from_configure(&fixture_backend).is_err());

        let mut wrong_variant = list04_source_configure();
        wrong_variant.settings.insert(
            "native_row_popup_scope".into(),
            serde_json::to_string(&BindingProofScope::WholeStructure).unwrap(),
        );
        assert!(SourceConfig::from_configure(&wrong_variant).is_err());
    }

    #[test]
    fn row_revisit_scope_is_a_fixed_registered_window_watch_request() {
        let scope = list01_row_revisit_scope();
        let source = SourceConfig::from_configure(&list01_source_configure()).unwrap();
        let SourceBackend::Native(native) = source.backend else {
            panic!("expected native source");
        };
        assert_eq!(native.row_revisit_scope, Some(scope.clone()));
        let request = native_row_revisit_scope_request(&scope).unwrap();
        let mut keys = request
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        keys.sort();
        assert_eq!(keys, vec!["profile_id", "revisit", "target"]);
        assert_eq!(request["profile_id"], "list01-saved-views-en-v1");
        assert_eq!(request["target"]["conditions"][0]["column_name"], "Entry");
        assert_eq!(request["revisit"]["home"]["semantic_target"], "page-settings");
        assert_eq!(request["revisit"]["away"]["semantic_target"], "page-overview");
    }

    #[test]
    fn row_revisit_scope_rejects_probe_wrong_table_unregistered_app_and_conflicts() {
        let mut probe = list01_source_configure();
        probe.settings.insert("native_capture_mode".into(), "probe".into());
        assert!(SourceConfig::from_configure(&probe).is_err());

        let mut wrong_table = list01_source_configure();
        wrong_table.settings.insert(
            "native_table_scope".into(),
            serde_json::json!({"scroll_path":[{"role":"ax_scroll_area","label":"Other"}],
                "column_headers":["Entry"]})
            .to_string(),
        );
        assert!(SourceConfig::from_configure(&wrong_table).is_err());

        let mut wrong_bundle = list01_source_configure();
        wrong_bundle.settings.insert(
            "target_bundle_id".into(),
            "com.lingxi.computer-user.guard-fixture".into(),
        );
        assert!(SourceConfig::from_configure(&wrong_bundle).is_err());

        let mut row_popup_conflict = list01_source_configure();
        row_popup_conflict.settings.insert(
            "native_row_popup_scope".into(),
            serde_json::to_string(&list04_row_popup_scope()).unwrap(),
        );
        assert!(SourceConfig::from_configure(&row_popup_conflict).is_err());

        let mut modal_conflict = list01_source_configure();
        modal_conflict.settings.insert(
            "native_modal_scope".into(),
            serde_json::to_string(&modal_scope()).unwrap(),
        );
        modal_conflict.settings.insert(
            "native_modal_parent_window_id".into(),
            "window-7".into(),
        );
        assert!(SourceConfig::from_configure(&modal_conflict).is_err());

        let mut fixture_backend = list01_source_configure();
        fixture_backend.settings.remove("source_backend");
        assert!(SourceConfig::from_configure(&fixture_backend).is_err());
    }

    #[test]
    fn modal_scope_is_a_fixed_parent_bound_watch_request() {
        let source = SourceConfig::from_configure(&modal_source_configure()).unwrap();
        let SourceBackend::Native(native) = source.backend else {
            panic!("expected native source");
        };
        assert_eq!(native.modal_scope, Some(modal_scope()));
        assert_eq!(native.modal_parent_window_id.as_deref(), Some("window-7"));
        let request = native_modal_scope_request(native.modal_scope.as_ref().unwrap()).unwrap();
        assert_eq!(request["kind"], "dismiss_notice");
        assert_eq!(request["modal"], "Session notice");
        assert_eq!(request["control"], "Continue");
        assert_eq!(request["background"], "unchanged");
        assert_eq!(request["no_unrelated_controls"], true);
    }

    #[test]
    fn modal_scope_rejects_unpinned_or_conflicting_source_requests() {
        let accepted = modal_source_configure();
        for (key, remove_scope, remove_parent) in [
            ("missing scope", true, false),
            ("missing parent", false, true),
        ] {
            let mut bad = accepted.clone();
            if remove_scope {
                bad.settings.remove("native_modal_scope");
            }
            if remove_parent {
                bad.settings.remove("native_modal_parent_window_id");
            }
            assert!(SourceConfig::from_configure(&bad).is_err(), "{key}");
        }

        for (key, value) in [
            ("native_modal_parent_window_id", "window-0"),
            ("native_modal_parent_window_id", "window-07"),
            ("native_capture_mode", "probe"),
            ("target_bundle_id", "com.apple.TextEdit"),
        ] {
            let mut bad = accepted.clone();
            bad.settings.insert(key.into(), value.into());
            assert!(SourceConfig::from_configure(&bad).is_err(), "{key}={value}");
        }

        let mut text_conflict = accepted.clone();
        text_conflict
            .settings
            .insert("native_text_policy".into(), "registered_editor".into());
        text_conflict
            .settings
            .insert("native_text_window_id".into(), "window-7".into());
        assert!(SourceConfig::from_configure(&text_conflict).is_err());

        let mut malformed = accepted.clone();
        malformed.settings.insert(
            "native_modal_scope".into(),
            serde_json::json!({"kind":"dismiss_notice","application":"Interaction Fixture",
                "modal":"Session notice","control":"Close","background":"unchanged",
                "no_unrelated_controls":true})
            .to_string(),
        );
        assert!(SourceConfig::from_configure(&malformed).is_err());

        let mut fixture = accepted;
        fixture.settings.remove("source_backend");
        assert!(SourceConfig::from_configure(&fixture).is_err());
    }

    #[test]
    fn dynamic_refresh_scope_requires_registered_native_watch_and_none_clears_any_lane() {
        let mut native_configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.lingxi.computer-user.mvp-fixture"),
            ("target_pid", "42"),
            ("native_text_policy", "registered_editor"),
            ("native_text_window_id", "window-7"),
        ] {
            native_configure.settings.insert(key.into(), value.into());
        }
        let source = SourceConfig::from_configure(&native_configure).unwrap();
        let scope = RowTableScope {
            scroll_path: vec![interaction_contracts::desktop::task::RowContainerScope {
                role: interaction_contracts::desktop::task::RowContainerRole::AxScrollArea,
                label: "Archive".into(),
            }],
            column_headers: vec!["Name".into()],
        };
        assert!(validate_refresh_table_scope(&source, Some(&scope)).is_ok());
        assert!(validate_refresh_table_scope(&source, None).is_ok());

        let mut pinned_configure = native_configure.clone();
        pinned_configure.settings.insert(
            "native_table_scope".into(),
            serde_json::to_string(&scope).unwrap(),
        );
        let pinned = SourceConfig::from_configure(&pinned_configure).unwrap();
        assert!(validate_refresh_table_scope(&pinned, Some(&scope)).is_ok());
        assert!(validate_refresh_table_scope(&pinned, None).is_ok());
        let different_scope = RowTableScope {
            scroll_path: vec![interaction_contracts::desktop::task::RowContainerScope {
                role: interaction_contracts::desktop::task::RowContainerRole::AxScrollArea,
                label: "Other view".into(),
            }],
            column_headers: vec!["Name".into()],
        };
        assert_eq!(
            validate_refresh_table_scope(&pinned, Some(&different_scope)),
            Err("table_scope_exceeds_initial_read_policy")
        );

        let mut probe = source.clone();
        let SourceBackend::Native(native) = &mut probe.backend else {
            unreachable!();
        };
        native.mode = NativeCaptureMode::Probe;
        assert_eq!(
            validate_refresh_table_scope(&probe, Some(&scope)),
            Err("table_scope_requires_registered_watch_target")
        );

        let fixture = SourceConfig::from_configure(&configure()).unwrap();
        assert_eq!(
            validate_refresh_table_scope(&fixture, Some(&scope)),
            Err("table_scope_requires_native_watch")
        );
        assert!(validate_refresh_table_scope(&fixture, None).is_ok());

        let mut unregistered = source.clone();
        let SourceBackend::Native(native) = &mut unregistered.backend else {
            unreachable!();
        };
        native.bundle_id = "unregistered.app".into();
        assert!(validate_refresh_table_scope(&unregistered, Some(&scope)).is_err());

        let mut no_fixed_window = source;
        let SourceBackend::Native(native) = &mut no_fixed_window.backend else {
            unreachable!();
        };
        native.text_policy = None;
        assert!(validate_refresh_table_scope(&no_fixed_window, Some(&scope)).is_err());

        let mut owned_configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.apple.TextEdit"),
            ("target_pid", "42"),
        ] {
            owned_configure.settings.insert(key.into(), value.into());
        }
        let owned = SourceConfig::from_configure_with_owned_document(
            &owned_configure,
            Some(owned_registration(unix_ms())),
        )
        .unwrap();
        assert_eq!(
            validate_refresh_table_scope(&owned, Some(&scope)),
            Err("table_scope_requires_registered_watch_target")
        );
        assert!(validate_refresh_table_scope(&owned, None).is_ok());
    }

    #[test]
    fn private_owned_bootstrap_uses_bounded_length_prefix_and_strict_json() {
        let now = unix_ms();
        let registration = owned_registration(now);
        let mut framed = Vec::new();
        write_owned_document_prefix(&registration, &mut framed, now).unwrap();
        let mut input = Cursor::new(framed.clone());
        assert_eq!(
            read_owned_document_prefix(&mut input).unwrap(),
            registration
        );
        assert_eq!(input.position() as usize, framed.len());

        let payload = serde_json::to_vec(&registration).unwrap();
        for malformed in [
            String::from_utf8(payload.clone()).unwrap().replacen(
                "\"version\":1,",
                "\"version\":1,\"version\":1,",
                1,
            ),
            String::from_utf8(payload.clone())
                .unwrap()
                .trim_end_matches('}')
                .to_string()
                + ",\"unexpected\":true}",
        ] {
            let malformed = malformed.into_bytes();
            let mut bytes = (malformed.len() as u32).to_be_bytes().to_vec();
            bytes.extend(malformed);
            assert!(read_owned_document_prefix(&mut Cursor::new(bytes)).is_err());
        }
        assert!(read_owned_document_prefix(&mut Cursor::new(8_193_u32.to_be_bytes())).is_err());
        assert!(write_owned_document_prefix(&registration, &mut Vec::new(), now + 5_001).is_err());
        assert!(
            write_owned_document_prefix(&owned_registration(now + 1_001), &mut Vec::new(), now)
                .is_err()
        );
        let stale = serde_json::to_vec(&owned_registration(now.saturating_sub(5_001))).unwrap();
        let mut stale_frame = (stale.len() as u32).to_be_bytes().to_vec();
        stale_frame.extend(stale);
        assert!(read_owned_document_prefix(&mut Cursor::new(stale_frame)).is_err());
    }

    #[test]
    fn private_bootstrap_dispatch_preserves_the_strict_untitled_shape() {
        let directory = tempfile::tempdir().unwrap();
        let now = unix_ms();
        let registration = untitled_registration(directory.path(), now);
        let mut framed = Vec::new();
        write_owned_untitled_document_prefix(&registration, &mut framed, now).unwrap();
        let parsed = read_private_owned_document_prefix(&mut Cursor::new(framed.clone())).unwrap();
        match parsed {
            PrivateOwnedDocumentBootstrap::UntitledReceiver(actual) => {
                assert_eq!(actual, registration);
            }
            PrivateOwnedDocumentBootstrap::FileBacked(_) => {
                panic!("untitled registration used the file-backed bootstrap variant");
            }
            PrivateOwnedDocumentBootstrap::FrozenCatalogOutput(_) => {
                panic!("untitled registration used the frozen catalog variant");
            }
            PrivateOwnedDocumentBootstrap::FrozenExistingTextEditOutput(_) => {
                panic!("untitled registration used the frozen existing-file variant");
            }
        }

        let mut file_backed = Vec::new();
        write_owned_document_prefix(&owned_registration(now), &mut file_backed, now).unwrap();
        assert!(matches!(
            read_private_owned_document_prefix(&mut Cursor::new(file_backed)),
            Ok(PrivateOwnedDocumentBootstrap::FileBacked(_))
        ));

        let payload = serde_json::to_vec(&registration).unwrap();
        let payload = String::from_utf8(payload).unwrap();
        for malformed in [
            payload.replacen(
                "\"kind\":\"untitled_textedit_v1\",",
                "\"kind\":\"untitled_textedit_v1\",\"kind\":\"untitled_textedit_v1\",",
                1,
            ),
            payload
                .trim_end_matches('}')
                .to_string()
                + ",\"unexpected\":true}",
        ] {
            let malformed = malformed.into_bytes();
            let mut bytes = (malformed.len() as u32).to_be_bytes().to_vec();
            bytes.extend(malformed);
            assert!(read_private_owned_document_prefix(&mut Cursor::new(bytes)).is_err());
        }
    }

    #[test]
    fn frozen_catalog_bootstrap_requires_the_explicit_policy_and_fixed_textedit_filename() {
        let now = unix_ms();
        let mut registration = owned_registration(now);
        registration.document_path =
            "/Users/test/catalog/cu-mvp-textedit-01.txt".into();
        let mut framed = Vec::new();
        write_owned_document_prefix(&registration, &mut framed, now).unwrap();
        assert!(matches!(
            read_private_catalog_owned_document_prefix(&mut Cursor::new(framed.clone())),
            Ok(PrivateOwnedDocumentBootstrap::FrozenCatalogOutput(_))
        ));
        assert!(matches!(
            read_private_owned_document_prefix(&mut Cursor::new(framed)),
            Ok(PrivateOwnedDocumentBootstrap::FileBacked(_))
        ));

        let mut catalog_configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.apple.TextEdit"),
            ("target_pid", "42"),
            ("owned_document_directory_policy", "frozen_catalog_output"),
        ] {
            catalog_configure.settings.insert(key.into(), value.into());
        }
        let source = SourceConfig::from_configure_with_private_owned_bootstrap(
            &catalog_configure,
            Some(PrivateOwnedDocumentBootstrap::FrozenCatalogOutput(
                registration.clone(),
            )),
        )
        .unwrap();
        let SourceBackend::Native(native) = source.backend else {
            panic!("catalog registration must select the native watch");
        };
        let bootstrap = native.owned_document_bootstrap.as_deref().unwrap();
        assert_eq!(
            bootstrap.directory_policy(),
            OwnedDocumentDirectoryPolicy::FrozenCatalogOutput
        );
        assert_eq!(
            native_owned_document_bootstrap_argument(&native),
            Some("--owned-catalog-document-bootstrap")
        );

        let generic_with_catalog_setting = catalog_configure.clone();
        assert!(SourceConfig::from_configure_with_private_owned_bootstrap(
            &generic_with_catalog_setting,
            Some(PrivateOwnedDocumentBootstrap::FileBacked(
                registration.clone(),
            )),
        )
        .is_err());

        let mut missing_policy = catalog_configure.clone();
        missing_policy
            .settings
            .remove("owned_document_directory_policy");
        assert!(SourceConfig::from_configure_with_private_owned_bootstrap(
            &missing_policy,
            Some(PrivateOwnedDocumentBootstrap::FrozenCatalogOutput(
                registration.clone(),
            )),
        )
        .is_err());

        let mut unknown_policy = catalog_configure.clone();
        unknown_policy.settings.insert(
            "owned_document_directory_policy".into(),
            "infer_from_filename".into(),
        );
        assert!(SourceConfig::from_configure_with_private_owned_bootstrap(
            &unknown_policy,
            Some(PrivateOwnedDocumentBootstrap::FrozenCatalogOutput(
                registration.clone(),
            )),
        )
        .is_err());

        let mut outside_catalog = registration.clone();
        outside_catalog.document_path = "/Users/test/catalog/cu-mvp-textedit-11.txt".into();
        assert!(SourceConfig::from_configure_with_private_owned_bootstrap(
            &catalog_configure,
            Some(PrivateOwnedDocumentBootstrap::FrozenCatalogOutput(outside_catalog)),
        )
        .is_err());

        let mut generic_path = registration;
        generic_path.document_path = "/Users/test/catalog/document.txt".into();
        let mut generic_frame = Vec::new();
        write_owned_document_prefix(&generic_path, &mut generic_frame, now).unwrap();
        assert!(
            read_private_catalog_owned_document_prefix(&mut Cursor::new(generic_frame)).is_err()
        );
    }

    #[test]
    fn frozen_existing_textedit_bootstrap_is_separate_and_exactly_11_through_20() {
        let now = unix_ms();
        let mut registration = owned_registration(now);
        registration.document_path = "/Users/test/catalog/cu-mvp-textedit-11.txt".into();
        let mut framed = Vec::new();
        write_owned_document_prefix(&registration, &mut framed, now).unwrap();
        assert!(matches!(
            read_private_existing_textedit_document_prefix(&mut Cursor::new(framed.clone())),
            Ok(PrivateOwnedDocumentBootstrap::FrozenExistingTextEditOutput(_))
        ));
        assert!(matches!(
            read_private_owned_document_prefix(&mut Cursor::new(framed.clone())),
            Ok(PrivateOwnedDocumentBootstrap::FileBacked(_))
        ));
        assert!(read_private_catalog_owned_document_prefix(&mut Cursor::new(framed)).is_err());

        let mut configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.apple.TextEdit"),
            ("target_pid", "42"),
            (
                "owned_document_directory_policy",
                "frozen_existing_textedit_output",
            ),
        ] {
            configure.settings.insert(key.into(), value.into());
        }
        let source = SourceConfig::from_configure_with_private_owned_bootstrap(
            &configure,
            Some(PrivateOwnedDocumentBootstrap::FrozenExistingTextEditOutput(
                registration.clone(),
            )),
        )
        .unwrap();
        let SourceBackend::Native(native) = source.backend else {
            panic!("existing frozen TextEdit registration must select the native watch");
        };
        assert_eq!(
            native.owned_document_bootstrap.as_deref().unwrap().directory_policy(),
            OwnedDocumentDirectoryPolicy::FrozenExistingTextEditOutput
        );
        assert_eq!(
            native_owned_document_bootstrap_argument(&native),
            Some("--owned-overwrite-document-bootstrap")
        );

        let mut outside_existing_range = registration.clone();
        outside_existing_range.document_path = "/Users/test/catalog/cu-mvp-textedit-10.txt".into();
        assert!(SourceConfig::from_configure_with_private_owned_bootstrap(
            &configure,
            Some(PrivateOwnedDocumentBootstrap::FrozenExistingTextEditOutput(
                outside_existing_range,
            )),
        )
        .is_err());

        let mut generic = registration.clone();
        generic.document_path = "/Users/test/catalog/document.txt".into();
        let mut generic_frame = Vec::new();
        write_owned_document_prefix(&generic, &mut generic_frame, now).unwrap();
        assert!(read_private_existing_textedit_document_prefix(&mut Cursor::new(generic_frame)).is_err());

        let mut first_save_setting = configure.clone();
        first_save_setting.settings.insert(
            "owned_document_directory_policy".into(),
            "frozen_catalog_output".into(),
        );
        assert!(SourceConfig::from_configure_with_private_owned_bootstrap(
            &first_save_setting,
            Some(PrivateOwnedDocumentBootstrap::FrozenExistingTextEditOutput(
                registration,
            )),
        )
        .is_err());
    }

    #[test]
    fn untitled_source_is_a_separate_read_only_private_watch() {
        let directory = tempfile::tempdir().unwrap();
        let now = unix_ms();
        let registration = untitled_registration(directory.path(), now);
        let source = SourceConfig::from_configure_with_private_owned_bootstrap(
            &untitled_configure(),
            Some(PrivateOwnedDocumentBootstrap::UntitledReceiver(
                registration.clone(),
            )),
        )
        .unwrap();
        let SourceBackend::Native(native) = source.backend else {
            panic!("private untitled bootstrap must select native Source");
        };
        assert_eq!(native.mode, NativeCaptureMode::Watch);
        assert_eq!(native.bundle_id, "com.apple.TextEdit");
        assert_eq!(native.pid, Some(registration.pid));
        assert!(native.text_policy.is_none());
        assert!(native.table_scope.is_none());
        assert!(native.row_popup_scope.is_none());
        assert!(native.row_revisit_scope.is_none());
        assert!(native.modal_scope.is_none());
        assert!(native.background_target.is_none());
        assert!(native.owned_document_bootstrap.is_none());
        assert_eq!(
            native.owned_untitled_document_bootstrap.as_deref(),
            Some(&registration)
        );

        for (name, configure) in [
            ("probe", {
                let mut value = untitled_configure();
                value
                    .settings
                    .insert("native_capture_mode".into(), "probe".into());
                value
            }),
            ("wrong PID", {
                let mut value = untitled_configure();
                value.settings.insert("target_pid".into(), "43".into());
                value
            }),
            ("wrong bundle", {
                let mut value = untitled_configure();
                value
                    .settings
                    .insert("target_bundle_id".into(), "com.example.Other".into());
                value
            }),
            ("public text policy", {
                let mut value = untitled_configure();
                value
                    .settings
                    .insert("native_text_policy".into(), "registered_editor".into());
                value
                    .settings
                    .insert("native_text_window_id".into(), "window-7".into());
                value
            }),
            ("image token", {
                let mut value = untitled_configure();
                value
                    .settings
                    .insert("image_token".into(), "a".repeat(32));
                value
            }),
        ] {
            assert!(
                SourceConfig::from_configure_with_private_owned_bootstrap(
                    &configure,
                    Some(PrivateOwnedDocumentBootstrap::UntitledReceiver(
                        registration.clone()
                    )),
                )
                .is_err(),
                "untitled Source unexpectedly accepted {name}"
            );
        }
    }

    #[test]
    fn first_save_scope_requires_the_matching_untitled_watch_and_source_epoch() {
        let directory = tempfile::tempdir().unwrap();
        let registration = untitled_registration(directory.path(), unix_ms());
        let scope = first_save_scope(&registration);
        let mut configure = untitled_configure();
        configure.settings.insert(
            "native_owned_first_save_scope".into(),
            serde_json::to_string(&scope).unwrap(),
        );

        let source = SourceConfig::from_configure_with_private_owned_bootstrap(
            &configure,
            Some(PrivateOwnedDocumentBootstrap::UntitledReceiver(
                registration.clone(),
            )),
        )
        .unwrap();
        let SourceBackend::Native(native) = source.backend else {
            panic!("first-save watch must remain on native Source");
        };
        assert_eq!(native.owned_first_save_scope.as_deref(), Some(&scope));
        assert_eq!(
            native.owned_untitled_document_bootstrap.as_deref(),
            Some(&registration)
        );
        assert!(native.owned_document_bootstrap.is_none());

        assert!(
            SourceConfig::from_configure(&configure).is_err(),
            "a digest-only first-save scope cannot replace the private untitled registration"
        );

        let mut wrong_epoch = scope;
        wrong_epoch.session_epoch += 1;
        let mut wrong_configure = untitled_configure();
        wrong_configure.settings.insert(
            "native_owned_first_save_scope".into(),
            serde_json::to_string(&wrong_epoch).unwrap(),
        );
        assert!(
            SourceConfig::from_configure_with_private_owned_bootstrap(
                &wrong_configure,
                Some(PrivateOwnedDocumentBootstrap::UntitledReceiver(
                    registration
                )),
            )
            .is_err()
        );
    }

    #[test]
    fn untitled_child_handoff_rechecks_directory_identity_and_target_absence() {
        let directory = tempfile::tempdir().unwrap();
        let accepted_at = unix_ms();
        let registration = untitled_registration(directory.path(), accepted_at);
        let source = SourceConfig::from_configure_with_private_owned_bootstrap(
            &untitled_configure(),
            Some(PrivateOwnedDocumentBootstrap::UntitledReceiver(
                registration.clone(),
            )),
        )
        .unwrap();
        let SourceBackend::Native(mut native) = source.backend else {
            unreachable!();
        };
        native
            .owned_untitled_document_bootstrap
            .as_mut()
            .unwrap()
            .issued_unix_ms = accepted_at.saturating_sub(6_000);
        let child_started_at = unix_ms();
        let mut framed = Vec::new();
        write_owned_untitled_document_child_prefix(&native, &mut framed, child_started_at)
            .unwrap();
        let child = read_private_owned_document_prefix(&mut Cursor::new(framed)).unwrap();
        let PrivateOwnedDocumentBootstrap::UntitledReceiver(child) = child else {
            panic!("untitled child bootstrap changed mode");
        };
        let mut expected = registration.clone();
        expected.issued_unix_ms = child_started_at;
        assert_eq!(child, expected);

        let mut wrong_directory = native.clone();
        wrong_directory
            .owned_untitled_document_bootstrap
            .as_mut()
            .unwrap()
            .directory_ino += 1;
        assert!(write_owned_untitled_document_child_prefix(
            &wrong_directory,
            &mut Vec::new(),
            child_started_at
        )
        .is_err());

        fs::write(
            Path::new(&registration.output_directory).join(&registration.document_name),
            b"saved",
        )
        .unwrap();
        assert!(write_owned_untitled_document_child_prefix(
            &native,
            &mut Vec::new(),
            child_started_at
        )
        .is_err());
    }

    #[test]
    fn accepted_owned_source_scope_gets_a_fresh_child_prefix_without_changing_identity() {
        let accepted_at = unix_ms();
        let registration = owned_registration(accepted_at);
        let mut configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.apple.TextEdit"),
            ("target_pid", "42"),
        ] {
            configure.settings.insert(key.into(), value.into());
        }
        let accepted = SourceConfig::from_configure_with_owned_document(
            &configure,
            Some(registration.clone()),
        )
        .unwrap();
        let SourceBackend::Native(mut native) = accepted.backend else {
            panic!("accepted owned registration must select native watch");
        };
        assert_eq!(
            native_owned_document_bootstrap_argument(&native),
            Some("--owned-document-bootstrap")
        );

        // Model the long-lived Source after its one-time Main bootstrap has
        // aged out. Its private child handoff may refresh freshness only.
        native
            .owned_document_bootstrap
            .as_mut()
            .unwrap()
            .issued_unix_ms = accepted_at.saturating_sub(6_000);
        let child_started_at = unix_ms();
        let mut framed = Vec::new();
        write_owned_document_child_prefix(&native, &mut framed, child_started_at).unwrap();
        let child_registration = read_owned_document_prefix(&mut Cursor::new(framed)).unwrap();
        let mut expected = registration.clone();
        expected.issued_unix_ms = child_started_at;
        assert_eq!(child_registration, expected);

        let original = native.owned_document_bootstrap.as_deref().unwrap();
        assert_eq!(original.issued_unix_ms, accepted_at.saturating_sub(6_000));
        let document_path = original.document_path.clone();

        let mut wrong_pid = native.clone();
        wrong_pid.pid = Some(43);
        let error =
            write_owned_document_child_prefix(&wrong_pid, &mut Vec::new(), child_started_at)
                .unwrap_err();
        assert!(!error.contains(&document_path));

        let mut wrong_bundle = native.clone();
        wrong_bundle.bundle_id = "com.example.Other".into();
        let error =
            write_owned_document_child_prefix(&wrong_bundle, &mut Vec::new(), child_started_at)
                .unwrap_err();
        assert!(!error.contains(&document_path));

        let mut invalid_identity = native;
        invalid_identity
            .owned_document_bootstrap
            .as_mut()
            .unwrap()
            .registration_id = "not-a-registration-id".into();
        let error =
            write_owned_document_child_prefix(&invalid_identity, &mut Vec::new(), child_started_at)
                .unwrap_err();
        assert!(!error.contains(&document_path));
    }

    #[test]
    fn private_owned_bootstrap_requires_an_exact_native_watch_and_no_public_text_policy() {
        let now = unix_ms();
        let registration = owned_registration(now);
        let mut configure = configure();
        for (key, value) in [
            ("source_backend", "native"),
            ("native_helper_path", "/tmp/cu/helper"),
            ("native_assets_dir", "/tmp/cu/assets"),
            ("target_bundle_id", "com.apple.TextEdit"),
            ("target_pid", "42"),
        ] {
            configure.settings.insert(key.into(), value.into());
        }
        let source = SourceConfig::from_configure_with_owned_document(
            &configure,
            Some(registration.clone()),
        )
        .unwrap();
        let SourceBackend::Native(native) = source.backend else {
            panic!("expected native source");
        };
        assert_eq!(native.mode, NativeCaptureMode::Watch);
        assert!(native.table_scope.is_none());
        assert!(native.text_policy.is_none());
        assert!(native.owned_document_bootstrap.is_some());

        for (key, value) in [
            ("target_pid", "43"),
            ("target_bundle_id", "com.example.Other"),
            ("native_capture_mode", "probe"),
            ("source_backend", "fixture"),
        ] {
            let mut bad = configure.clone();
            bad.settings.insert(key.into(), value.into());
            assert!(
                SourceConfig::from_configure_with_owned_document(&bad, Some(registration.clone()))
                    .is_err(),
                "{key}"
            );
        }
        let mut public_policy = configure;
        public_policy
            .settings
            .insert("native_text_policy".into(), "registered_editor".into());
        public_policy
            .settings
            .insert("native_text_window_id".into(), "window-1".into());
        assert!(
            SourceConfig::from_configure_with_owned_document(&public_policy, Some(registration))
                .is_err()
        );
    }
}
