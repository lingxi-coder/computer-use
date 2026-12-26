//! Dedicated, value-only binding evidence for activating a fixed modal's
//! normal parent window.
//!
//! This route is deliberately separate from `WindowRootV1`: the Source read is
//! partial and contains an attached modal sheet while another application has
//! global focus. The compiler binds only the configured parent window and the
//! exact, bounded activation certificate. It does not make the sheet or any
//! control an input target.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::binding::{
    instance_fingerprint, BindingContinuityProof, BindingProof, BindingProofScope,
    DeviceContextApp, DeviceContextWitness, InstanceFingerprint,
};
use super::ids::{BindingRef, ObjectRef, RequestId};
use super::modal::{ModalAxModalState, MODAL_FIXTURE_BUNDLE_ID};
use super::modal_activation::{ModalActivationCensus, ModalParentActivationContext};
use super::source::{
    KernelProcessIdentity, LayerKind, ObjectIdentityContinuity, Rect, SourceState,
    StructureSnapshot, UiObject, WindowInfo,
};
use super::task::AllowedModalScope;

const MAX_ACTIVATION_SOURCE_AGE_MS: u64 = 10_000;
pub const MAX_MODAL_PARENT_ACTIVATION_WITNESS_BYTES: usize = 4096;

/// The static boundary later embedded in `BindingProofScope`.
///
/// `parent_window_id` must come from trusted session configuration. It is
/// intentionally not inferred from the Source witness.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalParentActivationBindingScope {
    pub allowed_scope: AllowedModalScope,
    #[schemars(length(min = 1, max = 256))]
    pub parent_window_id: String,
}

impl ModalParentActivationBindingScope {
    pub fn validate(&self) -> Result<(), String> {
        self.allowed_scope.validate()?;
        validate_window_id(&self.parent_window_id)?;
        Ok(())
    }
}

/// A minimal value-only description of the configured normal parent window.
/// Window titles are omitted so arbitrary parent content cannot enter the
/// Device witness.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct DeviceContextModalActivationParent {
    #[schemars(length(min = 1, max = 256))]
    pub window_id: String,
    pub frame: Rect,
    pub z_index: u32,
    pub kind: LayerKind,
    pub modal: bool,
}

/// A minimal value-only description of the attached sheet. No Source AX
/// object reference, control label, value, or action declaration is included.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct DeviceContextModalActivationSheet {
    #[schemars(length(min = 1, max = 256))]
    pub window_id: String,
    #[schemars(length(min = 1, max = 256))]
    pub parent_window_id: String,
    pub frame: Rect,
    pub z_index: u32,
    pub kind: LayerKind,
    pub modal: bool,
    pub ax_modal: ModalAxModalState,
}

/// Current-read, value-only Device comparison context for one window
/// activation. It contains no Source `ObjectRef`s and cannot authorize a
/// control action or ordinary native input.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct DeviceContextModalParentActivationV1 {
    pub app: DeviceContextApp,
    #[schemars(length(min = 1, max = 256))]
    pub source_session_id: String,
    pub session_epoch: u64,
    pub process: KernelProcessIdentity,
    pub parent: DeviceContextModalActivationParent,
    pub sheet: DeviceContextModalActivationSheet,
    pub census: ModalActivationCensus,
    pub verified_source_sequence: u64,
    pub verified_observed_ms: u64,
}

impl DeviceContextModalParentActivationV1 {
    pub fn validate_unbound(&self) -> Result<(), String> {
        self.process.validate()?;
        self.census.validate()?;
        validate_window_id(&self.source_session_id)?;
        validate_window_id(&self.parent.window_id)?;
        validate_window_id(&self.sheet.window_id)?;
        validate_window_id(&self.sheet.parent_window_id)?;

        if self.app.bundle_id != MODAL_FIXTURE_BUNDLE_ID
            || self.app.pid == 0
            || self.process.pid != self.app.pid
            || self.session_epoch == 0
            || self.verified_source_sequence == 0
            || self.verified_observed_ms == 0
            || self.sheet.parent_window_id != self.parent.window_id
            || self.sheet.window_id == self.parent.window_id
            || self.parent.kind != LayerKind::Window
            || self.parent.modal
            || self.sheet.kind != LayerKind::Sheet
            || !self.sheet.modal
            || self.sheet.z_index >= self.parent.z_index
            || !matches!(
                self.sheet.ax_modal,
                ModalAxModalState::Absent | ModalAxModalState::False
            )
            || !self.parent.frame.valid_bounded()
            || !self.sheet.frame.valid_bounded()
        {
            return Err(
                "modal activation witness differs from its frozen parent, attached sheet or process"
                    .into(),
            );
        }
        Ok(())
    }

    pub fn validate(&self, scope: &ModalParentActivationBindingScope) -> Result<(), String> {
        scope.validate()?;
        self.validate_unbound()?;
        if self.parent.window_id != scope.parent_window_id {
            return Err(
                "modal activation witness differs from its frozen parent window identity".into(),
            );
        }
        Ok(())
    }
}

/// Result of compiling one current Source activation certificate. `instance`
/// is valid only for this read; the Device witness contains no instance refs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalParentActivationBindingEvidence {
    pub binding: BindingRef,
    pub instance: ObjectRef,
    pub fingerprint: InstanceFingerprint,
    pub display_frame: Rect,
    pub snapshot_id: RequestId,
    pub source_sequence: u64,
    pub identity_continuity: ObjectIdentityContinuity,
    pub scope: ModalParentActivationBindingScope,
    pub device_context: DeviceContextModalParentActivationV1,
    pub context_digest: String,
}

impl ModalParentActivationBindingEvidence {
    pub fn validate(&self) -> Result<(), String> {
        self.scope.validate()?;
        self.fingerprint.validate()?;
        self.device_context.validate(&self.scope)?;
        if self.binding.as_str() != "native-window"
            || self.source_sequence != self.device_context.verified_source_sequence
            || self.source_sequence == 0
            || self.identity_continuity != ObjectIdentityContinuity::ReadScoped
            || self.display_frame != self.device_context.parent.frame
            || self.fingerprint.app != self.device_context.app.bundle_id
            || self.fingerprint.app_pid != self.device_context.app.pid
            || self.fingerprint.window_id != self.device_context.parent.window_id
            || self.fingerprint.role != "AXWindow"
            || self.fingerprint.subrole.as_deref() != Some("AXStandardWindow")
            || !self.fingerprint.ancestor_roles.is_empty()
            || self.fingerprint.group.is_some()
            || !self.fingerprint.label.is_empty()
            || self.fingerprint.scroll_container.is_some()
            || self.fingerprint.frame != rounded_frame(self.display_frame)
        {
            return Err("modal activation binding evidence is inconsistent".into());
        }
        let expected = modal_parent_activation_context_digest(self)?;
        if self.context_digest != expected {
            return Err(
                "modal activation binding digest differs from its exact scope or witness".into(),
            );
        }
        Ok(())
    }

    /// Build the exact single-use WindowActivation proof from this validated
    /// Source compiler result. `binding` is the Engine's per-attempt handle;
    /// the digest retains the fixed `native-window` semantic from the source
    /// evidence.
    pub fn to_binding_proof(
        &self,
        binding: BindingRef,
        environment_revision: u64,
        layer_revision: u64,
    ) -> Result<BindingProof, String> {
        self.validate()?;
        if environment_revision == 0 || layer_revision == 0 {
            return Err("MODAL parent activation requires positive Engine revisions".into());
        }
        let continuity = BindingContinuityProof {
            kind: self.identity_continuity,
            source_sequence: self.source_sequence,
            context_digest: self.context_digest.clone(),
            scope: BindingProofScope::ModalParentActivationV1 {
                allowed_scope: self.scope.allowed_scope.clone(),
                parent_window_id: self.scope.parent_window_id.clone(),
            },
        };
        let proof = BindingProof {
            binding,
            instance: self.instance.clone(),
            snapshot_id: self.snapshot_id.clone(),
            environment_revision,
            layer_revision,
            fingerprint: self.fingerprint.clone(),
            display_frame: self.display_frame,
            continuity,
            device_context: DeviceContextWitness::ModalParentActivationV1 {
                context: Box::new(self.device_context.clone()),
            },
            menu_scope: None,
            focus_scope: None,
            row_popup_scope: None,
            modal_scope: None,
        };
        proof.validate()?;
        if !proof.supports_window_activation() {
            return Err("MODAL parent activation proof does not support WindowActivation".into());
        }
        Ok(proof)
    }
}

/// Compile an activation certificate from one fresh, exact Source read.
///
/// `trusted_parent_window_id` is supplied by the caller's immutable native
/// session configuration. It is checked against both the certificate and the
/// actual current-read window; the witness never establishes this trust pin.
pub fn derive_modal_parent_activation_binding_evidence(
    snapshot: &StructureSnapshot,
    allowed_scope: &AllowedModalScope,
    trusted_parent_window_id: &str,
    now_ms: u64,
    max_age_ms: u64,
) -> Result<ModalParentActivationBindingEvidence, String> {
    if max_age_ms == 0
        || max_age_ms > MAX_ACTIVATION_SOURCE_AGE_MS
        || now_ms < snapshot.observed_ms
        || now_ms.saturating_sub(snapshot.observed_ms) >= max_age_ms
    {
        return Err("modal parent activation requires a fresh bounded Source read".into());
    }
    snapshot.validate()?;

    let scope = ModalParentActivationBindingScope {
        allowed_scope: allowed_scope.clone(),
        parent_window_id: trusted_parent_window_id.to_owned(),
    };
    scope.validate()?;
    if snapshot.observer_coverage.state == SourceState::Unavailable {
        return Err("modal parent activation requires available Source observation".into());
    }

    let certificate = snapshot
        .modal_parent_activation_context
        .as_ref()
        .ok_or("modal parent activation requires its typed Source certificate")?;
    certificate.validate_against_snapshot(snapshot)?;
    if certificate.allowed_scope != *allowed_scope
        || certificate.parent.window_id != trusted_parent_window_id
        || certificate.process.pid != snapshot.app.pid
        || certificate.session_epoch != snapshot.session_epoch
        || certificate.verified_source_sequence != snapshot.source_sequence
        || certificate.verified_observed_ms != snapshot.observed_ms
    {
        return Err(
            "modal activation Source certificate differs from trusted scope or current provenance"
                .into(),
        );
    }

    let parent_window = unique_window(&snapshot.windows, trusted_parent_window_id)?;
    let sheet_window = unique_window(&snapshot.windows, &certificate.sheet.window_id)?;
    if snapshot.windows.len() != 2
        || parent_window.kind != LayerKind::Window
        || parent_window.modal
        || parent_window.owner_bundle_id != snapshot.app.bundle_id
        || parent_window.frame != certificate.parent.frame
        || parent_window.z_index != certificate.parent.z_index
        || sheet_window.kind != LayerKind::Sheet
        || !sheet_window.modal
        || sheet_window.owner_bundle_id != snapshot.app.bundle_id
        || sheet_window.title.as_deref() != Some(modal_label(allowed_scope))
        || sheet_window.frame != certificate.sheet.frame
        || sheet_window.z_index != certificate.sheet.z_index
    {
        return Err("modal activation windows differ from the trusted Source certificate".into());
    }

    let [parent, sheet] = snapshot.objects.as_slice() else {
        return Err(
            "modal activation requires exactly the parent and sheet structural objects".into(),
        );
    };
    validate_structural_parent(parent, certificate)?;
    validate_structural_sheet(sheet, certificate)?;
    if parent.identity_continuity != ObjectIdentityContinuity::ReadScoped {
        return Err(
            "modal activation parent reference must remain scoped to this Source read".into(),
        );
    }
    if sheet.identity_continuity != ObjectIdentityContinuity::ReadScoped {
        return Err(
            "modal activation sheet reference must remain scoped to this Source read".into(),
        );
    }

    let device_context = DeviceContextModalParentActivationV1 {
        app: DeviceContextApp {
            bundle_id: snapshot.app.bundle_id.clone(),
            pid: snapshot.app.pid,
        },
        source_session_id: certificate.source_session_id.clone(),
        session_epoch: certificate.session_epoch,
        process: certificate.process.clone(),
        parent: DeviceContextModalActivationParent {
            window_id: parent_window.window_id.clone(),
            frame: parent_window.frame,
            z_index: parent_window.z_index,
            kind: parent_window.kind,
            modal: parent_window.modal,
        },
        sheet: DeviceContextModalActivationSheet {
            window_id: sheet_window.window_id.clone(),
            parent_window_id: certificate.sheet.parent_window_id.clone(),
            frame: sheet_window.frame,
            z_index: sheet_window.z_index,
            kind: sheet_window.kind,
            modal: sheet_window.modal,
            ax_modal: certificate.sheet.ax_modal,
        },
        census: certificate.census,
        verified_source_sequence: snapshot.source_sequence,
        verified_observed_ms: snapshot.observed_ms,
    };
    device_context.validate(&scope)?;

    let fingerprint = instance_fingerprint(snapshot, parent);
    let mut evidence = ModalParentActivationBindingEvidence {
        binding: BindingRef::new("native-window")
            .map_err(|_| "modal activation binding target is invalid")?,
        instance: parent.instance_ref.clone(),
        fingerprint,
        display_frame: parent.frame,
        snapshot_id: snapshot.snapshot_id.clone(),
        source_sequence: snapshot.source_sequence,
        identity_continuity: parent.identity_continuity,
        scope,
        device_context,
        context_digest: String::new(),
    };
    evidence.context_digest = modal_parent_activation_context_digest(&evidence)?;
    evidence.validate()?;
    Ok(evidence)
}

#[derive(Serialize)]
struct ModalParentActivationBindingClosure<'a> {
    version: u8,
    source_instance: &'a ObjectRef,
    snapshot_id: &'a RequestId,
    source_sequence: u64,
    continuity_kind: ObjectIdentityContinuity,
    static_scope: ModalParentActivationScopeDigest<'a>,
    binding: &'a BindingRef,
    fingerprint: &'a InstanceFingerprint,
    display_frame: Rect,
    device_context: ModalParentActivationWitnessDigest<'a>,
}

#[derive(Serialize)]
struct ModalParentActivationScopeDigest<'a> {
    kind: &'static str,
    allowed_scope: &'a AllowedModalScope,
    parent_window_id: &'a str,
}

#[derive(Serialize)]
#[serde(tag = "scope", rename_all = "snake_case")]
enum ModalParentActivationWitnessDigest<'a> {
    ModalParentActivationV1 {
        context: &'a DeviceContextModalParentActivationV1,
    },
}

/// Canonical digest for a compiler-validated MODAL parent activation closure.
pub fn modal_parent_activation_context_digest(
    evidence: &ModalParentActivationBindingEvidence,
) -> Result<String, String> {
    let closure = ModalParentActivationBindingClosure {
        version: 1,
        source_instance: &evidence.instance,
        snapshot_id: &evidence.snapshot_id,
        source_sequence: evidence.source_sequence,
        continuity_kind: evidence.identity_continuity,
        static_scope: ModalParentActivationScopeDigest {
            kind: "modal_parent_activation_v1",
            allowed_scope: &evidence.scope.allowed_scope,
            parent_window_id: &evidence.scope.parent_window_id,
        },
        binding: &evidence.binding,
        fingerprint: &evidence.fingerprint,
        display_frame: evidence.display_frame,
        device_context: ModalParentActivationWitnessDigest::ModalParentActivationV1 {
            context: &evidence.device_context,
        },
    };
    let canonical = serde_json::to_vec(&closure)
        .map_err(|_| "modal activation binding context could not be canonicalized")?;
    let mut digest = String::from("bc1:");
    for byte in Sha256::digest(canonical) {
        digest.push_str(&format!("{byte:02x}"));
    }
    Ok(digest)
}

fn validate_structural_parent(
    object: &UiObject,
    certificate: &ModalParentActivationContext,
) -> Result<(), String> {
    if object.instance_ref != certificate.parent.instance_ref
        || object.window_id != certificate.parent.window_id
        || object.parent.is_some()
        || object.role != "AXWindow"
        || object.subrole.as_deref() != Some("AXStandardWindow")
        || object.frame != certificate.parent.frame
        || object.enabled
        || !object.in_view
        || object.secure
        || object.focused
        || object.title.is_some()
        || object.description.is_some()
        || object.value.is_some()
        || !object.actions.is_empty()
        || object.ax_action_names.is_some()
        || object.group.is_some()
        || object.scroll.is_some()
    {
        return Err("modal activation parent is not a disabled structural-only root".into());
    }
    Ok(())
}

fn validate_structural_sheet(
    object: &UiObject,
    certificate: &ModalParentActivationContext,
) -> Result<(), String> {
    if object.instance_ref != certificate.sheet.instance_ref
        || object.parent.as_ref() != Some(&certificate.parent.instance_ref)
        || object.window_id != certificate.sheet.window_id
        || object.role != "AXSheet"
        || object.frame != certificate.sheet.frame
        || object.enabled
        || !object.in_view
        || object.secure
        || object.focused
        || object.title.is_some()
        || object.description.is_some()
        || object.value.is_some()
        || !object.actions.is_empty()
        || object.ax_action_names.is_some()
        || object.group.is_some()
        || object.scroll.is_some()
    {
        return Err("modal activation sheet is not a disabled structural-only child".into());
    }
    Ok(())
}

fn unique_window<'a>(windows: &'a [WindowInfo], window_id: &str) -> Result<&'a WindowInfo, String> {
    let mut matching = windows
        .iter()
        .filter(|window| window.window_id == window_id);
    let Some(window) = matching.next() else {
        return Err("modal activation window is absent from this Source read".into());
    };
    if matching.next().is_some() {
        return Err("modal activation window is ambiguous in this Source read".into());
    }
    Ok(window)
}

fn modal_label(scope: &AllowedModalScope) -> &str {
    match scope {
        AllowedModalScope::DismissNotice { modal, .. }
        | AllowedModalScope::SetReminderCategory { modal, .. }
        | AllowedModalScope::KeepPreferences { modal, .. } => modal,
    }
}

fn validate_window_id(value: &str) -> Result<(), String> {
    if value.trim().is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
        return Err("modal activation identifier is empty, invalid or unbounded".into());
    }
    Ok(())
}

fn rounded_frame(frame: Rect) -> [i64; 4] {
    [frame.x, frame.y, frame.width, frame.height].map(|value| value.round() as i64)
}

#[cfg(test)]
mod tests {
    use super::super::modal_activation::valid_activation_snapshot;
    use super::super::task::ModalBackgroundPolicy;
    use super::*;

    fn activation_scope(task: &str, seed: u32) -> AllowedModalScope {
        let task_index = match task {
            "MODAL-01" => 17,
            "MODAL-02" => 18,
            "MODAL-03" => 19,
            _ => panic!("unknown modal profile"),
        };
        let chinese = (task_index + seed as usize - 1) % 2 == 1;
        match task {
            "MODAL-01" => AllowedModalScope::DismissNotice {
                application: "Interaction Fixture".into(),
                modal: if chinese {
                    "会话提示"
                } else {
                    "Session notice"
                }
                .into(),
                control: if chinese { "继续" } else { "Continue" }.into(),
                background: ModalBackgroundPolicy::Unchanged,
                no_unrelated_controls: true,
            },
            "MODAL-02" => AllowedModalScope::SetReminderCategory {
                application: "Interaction Fixture".into(),
                modal: if chinese {
                    "创建提醒"
                } else {
                    "Create reminder"
                }
                .into(),
                control: if chinese {
                    "提醒类别"
                } else {
                    "Reminder category"
                }
                .into(),
                desired: match (chinese, seed % 2) {
                    (false, 1) => "Personal",
                    (false, 0) => "Work",
                    (true, 1) => "个人",
                    (true, 0) => "工作",
                    _ => unreachable!(),
                }
                .into(),
                no_unrelated_controls: true,
            },
            "MODAL-03" => AllowedModalScope::KeepPreferences {
                application: "Interaction Fixture".into(),
                modal: if chinese {
                    "确认偏好设置"
                } else {
                    "Confirm preferences"
                }
                .into(),
                control: if chinese {
                    "保留当前选择"
                } else {
                    "Keep current selection"
                }
                .into(),
                background: ModalBackgroundPolicy::ReadOnly,
                no_unrelated_controls: true,
            },
            _ => unreachable!(),
        }
    }

    fn snapshot_for(scope: AllowedModalScope) -> StructureSnapshot {
        let mut snapshot = valid_activation_snapshot();
        let context = snapshot
            .modal_parent_activation_context
            .as_mut()
            .expect("test fixture activation certificate");
        context.allowed_scope = scope.clone();
        snapshot.windows[1].title = Some(modal_label(&scope).to_owned());
        snapshot
    }

    fn compile(
        snapshot: &StructureSnapshot,
        scope: &AllowedModalScope,
    ) -> Result<ModalParentActivationBindingEvidence, String> {
        derive_modal_parent_activation_binding_evidence(
            snapshot,
            scope,
            "parent-window",
            snapshot.observed_ms + 1,
            2_000,
        )
    }

    fn proof_for(snapshot: &StructureSnapshot, scope: &AllowedModalScope) -> BindingProof {
        compile(snapshot, scope)
            .unwrap()
            .to_binding_proof(
                BindingRef::new("modal-parent-activation-test").unwrap(),
                1,
                1,
            )
            .unwrap()
    }

    #[test]
    fn all_six_frozen_modal_profiles_compile_to_value_only_parent_activation_evidence() {
        for task in ["MODAL-01", "MODAL-02", "MODAL-03"] {
            for seed in [1, 2] {
                let scope = activation_scope(task, seed);
                let snapshot = snapshot_for(scope.clone());
                let evidence = compile(&snapshot, &scope).unwrap();
                evidence.validate().unwrap();
                let proof = evidence
                    .to_binding_proof(
                        BindingRef::new("modal-parent-activation-test").unwrap(),
                        1,
                        1,
                    )
                    .unwrap();
                assert!(proof.supports_window_activation());
                assert!(!proof.supports_native_input());
                assert!(proof.modal_scope.is_none());
                assert_eq!(evidence.scope.allowed_scope, scope);
                assert_eq!(evidence.scope.parent_window_id, "parent-window");
                assert_eq!(evidence.device_context.parent.kind, LayerKind::Window);
                assert_eq!(evidence.device_context.sheet.kind, LayerKind::Sheet);
                assert_eq!(evidence.source_sequence, snapshot.source_sequence);
                let wire = serde_json::to_string(&evidence.device_context).unwrap();
                assert!(!wire.contains("instance_ref"));
                assert!(!wire.contains("Session notice"));
                assert!(!wire.contains("Continue"));
            }
        }
    }

    #[test]
    fn modal_parent_activation_proof_pairs_one_frozen_scope_and_witness() {
        let scope = activation_scope("MODAL-02", 1);
        let snapshot = snapshot_for(scope.clone());
        let proof = proof_for(&snapshot, &scope);
        proof.validate().unwrap();
        assert_eq!(
            proof.continuity.scope,
            BindingProofScope::ModalParentActivationV1 {
                allowed_scope: scope.clone(),
                parent_window_id: "parent-window".into(),
            }
        );
        let wire = serde_json::to_value(&proof).unwrap();
        assert_eq!(
            wire["continuity"]["scope"]["kind"],
            "modal_parent_activation_v1"
        );
        assert_eq!(
            wire["device_context"]["scope"],
            "modal_parent_activation_v1"
        );
        assert!(wire.get("modal_scope").is_none());
        let encoded = serde_json::to_string(&proof.device_context).unwrap();
        assert!(!encoded.contains("instance_ref"));
        assert!(!encoded.contains("Create reminder"));
        assert!(!encoded.contains("Reminder category"));

        let mut wrong_parent = proof.clone();
        let BindingProofScope::ModalParentActivationV1 {
            parent_window_id, ..
        } = &mut wrong_parent.continuity.scope
        else {
            unreachable!()
        };
        *parent_window_id = "another-window".into();
        assert!(wrong_parent.validate().is_err());

        let mut wrong_scope = proof.clone();
        let BindingProofScope::ModalParentActivationV1 { allowed_scope, .. } =
            &mut wrong_scope.continuity.scope
        else {
            unreachable!()
        };
        *allowed_scope = activation_scope("MODAL-03", 2);
        assert!(wrong_scope.validate().is_err());

        let mut modal_stage = proof;
        modal_stage.modal_scope = Some(super::super::modal::ModalBindingScope::Button);
        assert!(modal_stage.validate().is_err());
    }

    /// Exports compiler-produced, content-free proofs for the native Device
    /// wire contract. Run only in the focused fixture-export lane.
    #[test]
    #[ignore = "explicit fixture export only: MODAL_PARENT_ACTIVATION_FIXTURES_JSON=1"]
    fn export_modal_parent_activation_fixtures() {
        assert!(
            std::env::var("MODAL_PARENT_ACTIVATION_FIXTURES_JSON").is_ok_and(|value| value == "1"),
            "set MODAL_PARENT_ACTIVATION_FIXTURES_JSON=1 to emit fixtures"
        );
        let profiles = [
            ("MODAL-01", 2),
            ("MODAL-01", 1),
            ("MODAL-02", 1),
            ("MODAL-02", 2),
            ("MODAL-03", 2),
            ("MODAL-03", 1),
        ];
        let fixtures = profiles
            .into_iter()
            .map(|(task_id, seed)| {
                let scope = activation_scope(task_id, seed);
                let snapshot = snapshot_for(scope.clone());
                let proof = proof_for(&snapshot, &scope);
                serde_json::json!({
                    "profile": {"task_id": task_id, "seed": seed},
                    "purpose": "window_activation",
                    "target_ref": proof.binding.as_str(),
                    "source_sequence": snapshot.source_sequence,
                    "source_observed_ms": snapshot.observed_ms,
                    "proof": proof,
                })
            })
            .collect::<Vec<_>>();
        assert_eq!(fixtures.len(), 6);
        println!(
            "MODAL_PARENT_ACTIVATION_FIXTURES_JSON={}",
            serde_json::to_string(&fixtures).unwrap()
        );
    }

    #[test]
    fn compiler_rejects_wrong_parent_stale_scope_and_old_source_reads() {
        let scope = activation_scope("MODAL-01", 1);
        let snapshot = snapshot_for(scope.clone());
        assert!(derive_modal_parent_activation_binding_evidence(
            &snapshot,
            &scope,
            "another-parent",
            snapshot.observed_ms + 1,
            2_000,
        )
        .is_err());
        assert!(derive_modal_parent_activation_binding_evidence(
            &snapshot,
            &activation_scope("MODAL-03", 2),
            "parent-window",
            snapshot.observed_ms + 1,
            2_000,
        )
        .is_err());
        assert!(derive_modal_parent_activation_binding_evidence(
            &snapshot,
            &scope,
            "parent-window",
            snapshot.observed_ms + 2_000,
            2_000,
        )
        .is_err());
        assert!(derive_modal_parent_activation_binding_evidence(
            &snapshot,
            &scope,
            "parent-window",
            snapshot.observed_ms.saturating_sub(1),
            2_000,
        )
        .is_err());
    }

    #[test]
    fn compiler_rejects_enabled_or_content_bearing_structural_objects() {
        let scope = activation_scope("MODAL-01", 1);
        let snapshot = snapshot_for(scope.clone());
        for object_index in [0, 1] {
            let mut enabled = snapshot.clone();
            enabled.objects[object_index].enabled = true;
            assert!(compile(&enabled, &scope).is_err());

            let mut scrollable = snapshot.clone();
            scrollable.objects[object_index].scroll = Some(super::super::source::ScrollState {
                horizontal: None,
                vertical: Some(super::super::source::ScrollAxisState {
                    value: 0.0,
                    min: Some(0.0),
                    max: Some(1.0),
                }),
            });
            assert!(compile(&scrollable, &scope).is_err());
        }
    }

    #[test]
    fn compiler_rejects_identity_scope_and_parent_sheet_topology_mismatches() {
        let scope = activation_scope("MODAL-02", 1);
        let snapshot = snapshot_for(scope.clone());

        let mut stale_sequence = snapshot.clone();
        stale_sequence.source_sequence += 1;
        assert!(compile(&stale_sequence, &scope).is_err());

        let mut wrong_process = snapshot.clone();
        wrong_process.app.pid += 1;
        assert!(compile(&wrong_process, &scope).is_err());

        let mut detached_sheet = snapshot.clone();
        detached_sheet.objects[1].parent = None;
        assert!(compile(&detached_sheet, &scope).is_err());

        let mut ambiguous_parent = snapshot.clone();
        ambiguous_parent
            .windows
            .push(ambiguous_parent.windows[0].clone());
        assert!(compile(&ambiguous_parent, &scope).is_err());
    }
}
