//! Main-authorized scope for one frozen TextEdit document task.
//!
//! The directory here is a canonical lexical path supplied by the trusted
//! caller. This contract does not prove that the directory exists, is private,
//! or is owned by Main; those facts must be verified from Main's private run
//! token and filesystem checks. The scope deliberately excludes evaluator
//! truth, desired text, initial file contents, and filesystem identity tokens.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::task::FrozenTaskProfile;

const TEXTEDIT_SUITE: &str = "textedit";
const TEXTEDIT_SEED: u32 = 1;
const TEXTEDIT_PREFIX: &str = "TEXTEDIT-";
const DOCUMENT_PREFIX: &str = "cu-mvp-textedit-";
const MAX_OUTPUT_DIRECTORY_BYTES: usize = 4_096;

/// The one application that can receive these frozen document tasks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct OwnedDocumentApplication {
    pub name: String,
    pub bundle_id: String,
}

impl OwnedDocumentApplication {
    fn textedit() -> Self {
        Self {
            name: "TextEdit".into(),
            bundle_id: "com.apple.TextEdit".into(),
        }
    }
}

/// Public initial-state branch for the task. It does not carry the private
/// initial bytes or overwrite-confirmation token.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OwnedDocumentInitialState {
    AbsentUntitledFirstSave,
    ExistingDisposableOverwriteConfirmation,
}

/// The only document format available to this scope.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OwnedDocumentFormat {
    PlainText,
}

/// The ordered operations granted by the frozen TextEdit task.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OwnedDocumentOperation {
    WriteRequestedContents,
    Save,
    Close,
    ReopenAndReadBack,
}

/// Immutable, value-only authority for one task-specific owned document.
///
/// `output_directory` is a lexical path assertion, not a filesystem
/// authorization. The caller must pass its independently verified Main-owned
/// run directory to [`Self::validate_for_profile`] before admitting this
/// scope. In particular, do not use the serialized path as the source of the
/// trusted directory or private registration token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AllowedOwnedDocumentScope {
    pub task_id: String,
    pub seed: u32,
    pub application: OwnedDocumentApplication,
    /// Canonical lexical path to Main's per-run private directory.
    #[schemars(length(min = 1, max = 4096))]
    pub output_directory: String,
    /// Exact fixed leaf assigned by Main from the frozen profile.
    pub file_name: String,
    pub document_format: OwnedDocumentFormat,
    pub initial_state: OwnedDocumentInitialState,
    pub no_other_files: bool,
    pub operations: Vec<OwnedDocumentOperation>,
}

impl AllowedOwnedDocumentScope {
    /// Construct the public scope for a validated frozen TextEdit profile.
    /// `output_directory` must come from Main's run-directory allocator; this
    /// constructor only validates its lexical spelling.
    pub fn for_profile(
        profile: &FrozenTaskProfile,
        output_directory: impl Into<String>,
    ) -> Result<Self, String> {
        profile.validate()?;
        validate_textedit_profile(profile)?;
        let output_directory = output_directory.into();
        validate_lexical_output_directory(&output_directory)?;

        let task_number = task_number(profile)?;
        Ok(Self {
            task_id: profile.task_id.clone(),
            seed: profile.seed,
            application: OwnedDocumentApplication::textedit(),
            output_directory,
            file_name: format!("{DOCUMENT_PREFIX}{task_number:02}.txt"),
            document_format: OwnedDocumentFormat::PlainText,
            initial_state: if task_number <= 10 {
                OwnedDocumentInitialState::AbsentUntitledFirstSave
            } else {
                OwnedDocumentInitialState::ExistingDisposableOverwriteConfirmation
            },
            no_other_files: true,
            operations: frozen_operations(),
        })
    }

    /// Check that this scope exactly matches a frozen profile and the
    /// independently trusted Main output directory.
    pub fn validate_for_profile(
        &self,
        profile: &FrozenTaskProfile,
        trusted_output_directory: &str,
    ) -> Result<(), String> {
        profile.validate()?;
        validate_textedit_profile(profile)?;
        validate_lexical_output_directory(trusted_output_directory)?;
        validate_lexical_output_directory(&self.output_directory)?;

        let expected = Self::for_profile(profile, trusted_output_directory)?;
        if self != &expected {
            return Err(
                "owned document scope does not match its frozen profile and Main directory".into(),
            );
        }
        Ok(())
    }
}

fn validate_textedit_profile(profile: &FrozenTaskProfile) -> Result<(), String> {
    if profile.suite != TEXTEDIT_SUITE || profile.seed != TEXTEDIT_SEED {
        return Err("owned document scope requires a seed-1 TextEdit profile".into());
    }
    Ok(())
}

fn task_number(profile: &FrozenTaskProfile) -> Result<u32, String> {
    profile
        .task_id
        .strip_prefix(TEXTEDIT_PREFIX)
        .and_then(|suffix| suffix.parse::<u32>().ok())
        .filter(|number| (1..=20).contains(number))
        .ok_or_else(|| "owned document scope requires a frozen TEXTEDIT-01..20 profile".into())
}

fn frozen_operations() -> Vec<OwnedDocumentOperation> {
    vec![
        OwnedDocumentOperation::WriteRequestedContents,
        OwnedDocumentOperation::Save,
        OwnedDocumentOperation::Close,
        OwnedDocumentOperation::ReopenAndReadBack,
    ]
}

/// Validate only the path's lexical form. This does not resolve symlinks or
/// make any claim about filesystem ownership, permissions, inode, or privacy.
fn validate_lexical_output_directory(path: &str) -> Result<(), String> {
    let components_are_canonical = path
        .strip_prefix('/')
        .is_some_and(|suffix| !suffix.is_empty() && suffix.split('/').all(valid_path_component));
    if path.len() > MAX_OUTPUT_DIRECTORY_BYTES
        || !components_are_canonical
        || path.chars().any(char::is_control)
    {
        return Err("output directory must be an absolute canonical lexical path".into());
    }
    Ok(())
}

fn valid_path_component(component: &str) -> bool {
    !component.is_empty() && component != "." && component != ".."
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile(task_number: u32) -> FrozenTaskProfile {
        FrozenTaskProfile {
            catalog_id: "a".repeat(64),
            selector: "b".repeat(64),
            source_freeze_sha256: "c".repeat(64),
            source_request_sha256: "d".repeat(64),
            goals_sha256: "e".repeat(64),
            suite: TEXTEDIT_SUITE.into(),
            task_id: format!("TEXTEDIT-{task_number:02}"),
            seed: TEXTEDIT_SEED,
        }
    }

    const TRUSTED_DIRECTORY: &str = "/private/tmp/lingxi-owned-run-01";

    #[test]
    fn all_twenty_profiles_map_to_exact_leaf_and_initial_state_branch() {
        for task_number in 1..=20 {
            let profile = profile(task_number);
            let scope = AllowedOwnedDocumentScope::for_profile(&profile, TRUSTED_DIRECTORY)
                .expect("valid frozen TextEdit profile");
            assert_eq!(scope.task_id, profile.task_id);
            assert_eq!(scope.seed, 1);
            assert_eq!(scope.application.name, "TextEdit");
            assert_eq!(scope.application.bundle_id, "com.apple.TextEdit");
            assert_eq!(
                scope.file_name,
                format!("cu-mvp-textedit-{task_number:02}.txt")
            );
            assert_eq!(scope.document_format, OwnedDocumentFormat::PlainText);
            assert!(scope.no_other_files);
            assert_eq!(scope.operations, frozen_operations());
            assert_eq!(
                scope.initial_state,
                if task_number <= 10 {
                    OwnedDocumentInitialState::AbsentUntitledFirstSave
                } else {
                    OwnedDocumentInitialState::ExistingDisposableOverwriteConfirmation
                }
            );
            scope
                .validate_for_profile(&profile, TRUSTED_DIRECTORY)
                .expect("scope bound to its profile and Main directory");
        }
    }

    #[test]
    fn profile_identity_and_main_directory_must_match_exactly() {
        let frozen_profile = profile(1);
        let scope =
            AllowedOwnedDocumentScope::for_profile(&frozen_profile, TRUSTED_DIRECTORY).unwrap();
        assert!(
            scope
                .validate_for_profile(&profile(2), TRUSTED_DIRECTORY)
                .is_err()
        );
        assert!(
            scope
                .validate_for_profile(&frozen_profile, "/private/tmp/other-run")
                .is_err()
        );

        let mut wrong_seed = frozen_profile.clone();
        wrong_seed.seed = 2;
        assert!(AllowedOwnedDocumentScope::for_profile(&wrong_seed, TRUSTED_DIRECTORY).is_err());
        let mut wrong_suite = frozen_profile.clone();
        wrong_suite.suite = "fixture".into();
        assert!(AllowedOwnedDocumentScope::for_profile(&wrong_suite, TRUSTED_DIRECTORY).is_err());
        let mut out_of_range = frozen_profile.clone();
        out_of_range.task_id = "TEXTEDIT-21".into();
        assert!(AllowedOwnedDocumentScope::for_profile(&out_of_range, TRUSTED_DIRECTORY).is_err());
    }

    #[test]
    fn scope_rejects_mutated_application_format_branch_leaf_and_operation_grants() {
        let profile = profile(11);
        let valid = AllowedOwnedDocumentScope::for_profile(&profile, TRUSTED_DIRECTORY).unwrap();

        let mut bad = valid.clone();
        bad.application.bundle_id = "com.example.OtherEditor".into();
        assert!(
            bad.validate_for_profile(&profile, TRUSTED_DIRECTORY)
                .is_err()
        );

        let mut bad = valid.clone();
        bad.file_name = "document.txt".into();
        assert!(
            bad.validate_for_profile(&profile, TRUSTED_DIRECTORY)
                .is_err()
        );

        let mut bad = valid.clone();
        bad.initial_state = OwnedDocumentInitialState::AbsentUntitledFirstSave;
        assert!(
            bad.validate_for_profile(&profile, TRUSTED_DIRECTORY)
                .is_err()
        );

        let mut bad = valid.clone();
        bad.no_other_files = false;
        assert!(
            bad.validate_for_profile(&profile, TRUSTED_DIRECTORY)
                .is_err()
        );

        let mut bad = valid.clone();
        bad.operations.swap(0, 1);
        assert!(
            bad.validate_for_profile(&profile, TRUSTED_DIRECTORY)
                .is_err()
        );

        let mut bad = valid;
        bad.operations.push(OwnedDocumentOperation::Save);
        assert!(
            bad.validate_for_profile(&profile, TRUSTED_DIRECTORY)
                .is_err()
        );
    }

    #[test]
    fn output_directory_requires_absolute_canonical_lexical_path() {
        for path in [
            "relative/run",
            "~/.lingxi/run",
            "/",
            "/private//tmp/run",
            "/private/tmp/./run",
            "/private/tmp/../run",
            "/private/tmp/run/",
            "/private/tmp/run\n",
        ] {
            assert!(
                AllowedOwnedDocumentScope::for_profile(&profile(1), path).is_err(),
                "accepted noncanonical path {path:?}"
            );
        }
        assert!(
            AllowedOwnedDocumentScope::for_profile(
                &profile(1),
                format!("/{}", "x".repeat(MAX_OUTPUT_DIRECTORY_BYTES))
            )
            .is_err()
        );
    }

    #[test]
    fn serialized_scope_contains_no_initial_state_truth_or_filesystem_tokens() {
        let value =
            AllowedOwnedDocumentScope::for_profile(&profile(11), TRUSTED_DIRECTORY).unwrap();
        let json = serde_json::to_value(value).unwrap();
        let object = json.as_object().expect("scope object");
        let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
        // Workspace consumers can enable serde_json's insertion-order map;
        // this contract checks the field set, not map iteration order.
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "application",
                "document_format",
                "file_name",
                "initial_state",
                "no_other_files",
                "operations",
                "output_directory",
                "seed",
                "task_id",
            ]
        );
        let serialized = json.to_string();
        for forbidden in [
            "sha256",
            "hash",
            "inode",
            "device",
            "initial_bytes",
            "Disposable initial fixture content",
            "overwrite-textedit-11",
            "confirmation_id",
            "desired_text",
        ] {
            assert!(!serialized.contains(forbidden), "serialized {forbidden}");
        }
    }

    #[test]
    fn unknown_scope_fields_are_rejected() {
        let value = AllowedOwnedDocumentScope::for_profile(&profile(1), TRUSTED_DIRECTORY).unwrap();
        let mut json = serde_json::to_value(value).unwrap();
        json["initial_bytes"] = serde_json::json!("must never be a scope field");
        assert!(serde_json::from_value::<AllowedOwnedDocumentScope>(json).is_err());
    }
}
