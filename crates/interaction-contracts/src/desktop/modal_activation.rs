//! Read-only, fixed-profile evidence for activating a known modal parent.
//!
//! This projection is used only when the registered fixture is not the
//! system-focused application. It certifies the exact parent/sheet topology
//! and that Source completed the bounded sheet privacy census, while omitting
//! all control labels, values, actions and private AX references beyond this
//! current read. It grants no control-input authority.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::ids::ObjectRef;
use super::modal::{MODAL_FIXTURE_BUNDLE_ID, ModalAxModalState, ModalParentWindow};
use super::source::{
    KernelProcessIdentity, LayerKind, ObservationFact, Rect, StructureSnapshot, WindowInfo,
};
use super::task::AllowedModalScope;

pub const MAX_MODAL_ACTIVATION_CENSUS_NODES: u16 = 128;

/// Same-read attached-sheet facts needed only to bind the inactive window
/// activation. Focus is deliberately verified after activation by the regular
/// `ModalSourceContext` path.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalActivationSheet {
    pub instance_ref: ObjectRef,
    pub window_id: String,
    pub parent_window_id: String,
    pub frame: Rect,
    pub z_index: u32,
    pub ax_modal: ModalAxModalState,
}

/// Non-content summary of the complete, bounded same-read sheet census.
/// Source emits it only after validating every sheet descendant against the
/// frozen modal profile and finding exactly one matching interactive control
/// and no secure nodes. It contains no control identity or user value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalActivationCensus {
    pub complete: bool,
    #[schemars(range(min = 1, max = 128))]
    pub scanned_nodes: u16,
    #[schemars(range(min = 1, max = 1))]
    pub interactive_controls: u8,
    #[schemars(range(min = 1, max = 1))]
    pub matching_scope_controls: u8,
    #[schemars(range(max = 0))]
    pub secure_nodes: u8,
}

impl ModalActivationCensus {
    pub fn validate(&self) -> Result<(), String> {
        if !self.complete
            || self.scanned_nodes == 0
            || self.scanned_nodes > MAX_MODAL_ACTIVATION_CENSUS_NODES
            || self.interactive_controls != 1
            || self.matching_scope_controls != 1
            || self.secure_nodes != 0
        {
            return Err(
                "modal activation requires one exact non-secure control in a complete bounded census"
                    .into(),
            );
        }
        Ok(())
    }
}

/// Read-only certificate for the exact fixed parent window and its attached
/// sheet while another application owns global focus. The two `ObjectRef`s
/// address only this Source read; the activation Device witness is value-only.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalParentActivationContext {
    pub allowed_scope: AllowedModalScope,
    #[schemars(length(min = 1, max = 256))]
    pub source_session_id: String,
    pub session_epoch: u64,
    pub process: KernelProcessIdentity,
    pub parent: ModalParentWindow,
    pub sheet: ModalActivationSheet,
    pub census: ModalActivationCensus,
    pub verified_source_sequence: u64,
    pub verified_observed_ms: u64,
}

impl ModalParentActivationContext {
    pub fn validate(&self) -> Result<(), String> {
        self.allowed_scope.validate()?;
        self.process.validate()?;
        self.census.validate()?;
        let valid_id = |value: &str| {
            !value.trim().is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
        };
        if !valid_id(&self.source_session_id)
            || !valid_id(&self.parent.window_id)
            || !valid_id(&self.sheet.window_id)
            || !valid_id(&self.sheet.parent_window_id)
            || self.session_epoch == 0
            || self.verified_source_sequence == 0
            || self.verified_observed_ms == 0
            || self.parent.instance_ref == self.sheet.instance_ref
            || self.parent.window_id == self.sheet.window_id
            || self.sheet.parent_window_id != self.parent.window_id
            || self.sheet.z_index >= self.parent.z_index
            || !self.parent.frame.valid_bounded()
            || !self.sheet.frame.valid_bounded()
            || !matches!(
                self.sheet.ax_modal,
                ModalAxModalState::Absent | ModalAxModalState::False
            )
        {
            return Err("modal parent activation context is invalid or unbounded".into());
        }
        Ok(())
    }

    /// Cross-check the readonly certificate against its exact enclosing Source
    /// read. Only the parent root and sheet are published as objects; the full
    /// control/secure census was consumed by Source and reduced to `census`.
    pub fn validate_against_snapshot(&self, snapshot: &StructureSnapshot) -> Result<(), String> {
        self.validate()?;
        let application = match &self.allowed_scope {
            AllowedModalScope::DismissNotice { application, .. }
            | AllowedModalScope::SetReminderCategory { application, .. }
            | AllowedModalScope::KeepPreferences { application, .. } => application,
        };
        if snapshot.complete
            || snapshot.app.name != *application
            || snapshot.app.bundle_id != MODAL_FIXTURE_BUNDLE_ID
            || snapshot.app.pid != self.process.pid
            || snapshot.session_epoch != self.session_epoch
            || snapshot.source_sequence != self.verified_source_sequence
            || snapshot.observed_ms != self.verified_observed_ms
            || snapshot.target_context.is_some()
            || snapshot.window_context.is_some()
            || snapshot.focus_context.is_some()
            || snapshot.menu_context.is_some()
            || !snapshot.menu_anchors.is_empty()
            || snapshot.modal_context.is_some()
            || snapshot.modal_completion_context.is_some()
            || snapshot.table_scope_search.is_some()
            || !snapshot.table_viewports.is_empty()
            || snapshot.owned_document_evidence.is_some()
        {
            return Err(
                "modal parent activation must remain an exact partial read without generic authority"
                    .into(),
            );
        }
        let ObservationFact::Known { value: focused_app } = &snapshot.global_focus.app else {
            return Err(
                "modal parent activation requires known focus on another application".into(),
            );
        };
        if focused_app.bundle_id == snapshot.app.bundle_id || focused_app.pid == snapshot.app.pid {
            return Err(
                "modal parent activation cannot use focus on the target application".into(),
            );
        }
        if !matches!(
            &snapshot.global_focus.window_id,
            ObservationFact::Known { .. } | ObservationFact::Unavailable
        ) {
            return Err("modal parent activation has invalid global focus provenance".into());
        }
        if matches!(
            &snapshot.global_focus.window_id,
            ObservationFact::Known { value }
                if value == &self.parent.window_id || value == &self.sheet.window_id
        ) {
            return Err("modal parent activation focus window aliases the target sheet".into());
        }

        let parent_window = unique_window(&snapshot.windows, &self.parent.window_id)?;
        let sheet_window = unique_window(&snapshot.windows, &self.sheet.window_id)?;
        if snapshot.windows.len() != 2
            || parent_window.kind != LayerKind::Window
            || parent_window.modal
            || parent_window.owner_bundle_id != snapshot.app.bundle_id
            || parent_window.frame != self.parent.frame
            || parent_window.z_index != self.parent.z_index
            || sheet_window.kind != LayerKind::Sheet
            || !sheet_window.modal
            || sheet_window.owner_bundle_id != snapshot.app.bundle_id
            || sheet_window.title.as_deref() != Some(modal_label(&self.allowed_scope))
            || sheet_window.frame != self.sheet.frame
            || sheet_window.z_index != self.sheet.z_index
        {
            return Err(
                "modal activation certificate differs from its parent/sheet windows".into(),
            );
        }

        let [parent, sheet] = snapshot.objects.as_slice() else {
            return Err(
                "modal activation Source projection must contain only the parent and sheet".into(),
            );
        };
        if parent.instance_ref != self.parent.instance_ref
            || parent.window_id != self.parent.window_id
            || parent.parent.is_some()
            || parent.role != "AXWindow"
            || parent.subrole.as_deref() != Some("AXStandardWindow")
            || parent.frame != self.parent.frame
            || !parent.in_view
            || parent.secure
            || parent.focused
            || parent.title.is_some()
            || parent.description.is_some()
            || parent.value.is_some()
            || !parent.actions.is_empty()
            || parent.ax_action_names.is_some()
            || parent.group.is_some()
            || sheet.instance_ref != self.sheet.instance_ref
            || sheet.parent.as_ref() != Some(&self.parent.instance_ref)
            || sheet.window_id != self.sheet.window_id
            || sheet.role != "AXSheet"
            || sheet.frame != self.sheet.frame
            || !sheet.in_view
            || sheet.secure
            || sheet.focused
            || sheet.title.is_some()
            || sheet.description.is_some()
            || sheet.value.is_some()
            || !sheet.actions.is_empty()
            || sheet.ax_action_names.is_some()
            || sheet.group.is_some()
        {
            return Err(
                "modal activation objects expose unrelated UI or differ from the certificate"
                    .into(),
            );
        }
        Ok(())
    }
}

fn unique_window<'a>(windows: &'a [WindowInfo], id: &str) -> Result<&'a WindowInfo, String> {
    let mut matching = windows.iter().filter(|window| window.window_id == id);
    let Some(window) = matching.next() else {
        return Err("modal activation window is absent from the same Source read".into());
    };
    if matching.next().is_some() {
        return Err("modal activation window is ambiguous in the same Source read".into());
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

#[cfg(test)]
pub(crate) fn valid_activation_snapshot() -> StructureSnapshot {
    tests::snapshot(tests::scope("MODAL-01", 1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop::device::SurfaceRef;
    use crate::desktop::ids::RequestId;
    use crate::desktop::task::ModalBackgroundPolicy;
    use crate::desktop::source::{
        AppIdentity, GlobalFocusObservation, ObjectIdentityContinuity, ObserverCoverage, UiObject,
    };
    use crate::desktop::task::FrozenTaskProfile;

    const PID: u32 = 42;

    fn profile(task_id: &str, seed: u32) -> FrozenTaskProfile {
        FrozenTaskProfile {
            catalog_id: "a".repeat(64),
            selector: "b".repeat(64),
            source_freeze_sha256: "c".repeat(64),
            source_request_sha256: "d".repeat(64),
            goals_sha256: "e".repeat(64),
            suite: "fixture".into(),
            task_id: task_id.into(),
            seed,
        }
    }

    pub(super) fn scope(task_id: &str, seed: u32) -> AllowedModalScope {
        let task_index = match task_id {
            "MODAL-01" => 17,
            "MODAL-02" => 18,
            "MODAL-03" => 19,
            _ => panic!("unknown modal fixture"),
        };
        let chinese = (task_index + seed as usize - 1) % 2 == 1;
        match task_id {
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

    fn object(
        id: &str,
        parent: Option<&str>,
        window_id: &str,
        role: &str,
        subrole: Option<&str>,
        frame: Rect,
    ) -> UiObject {
        UiObject {
            instance_ref: ObjectRef::new(id).unwrap(),
            parent: parent.map(|parent| ObjectRef::new(parent).unwrap()),
            window_id: window_id.into(),
            role: role.into(),
            subrole: subrole.map(str::to_owned),
            title: None,
            description: None,
            value: None,
            enabled: false,
            focused: false,
            frame,
            actions: vec![],
            ax_action_names: None,
            in_view: true,
            group: None,
            secure: false,
            scroll: None,
            identity_continuity: ObjectIdentityContinuity::ReadScoped,
        }
    }

    pub(super) fn snapshot(scope: AllowedModalScope) -> StructureSnapshot {
        let parent_frame = Rect {
            x: 0.0,
            y: 0.0,
            width: 800.0,
            height: 600.0,
        };
        let sheet_frame = Rect {
            x: 180.0,
            y: 100.0,
            width: 440.0,
            height: 300.0,
        };
        let parent = object(
            "parent-ref",
            None,
            "parent-window",
            "AXWindow",
            Some("AXStandardWindow"),
            parent_frame,
        );
        let sheet = object(
            "sheet-ref",
            Some("parent-ref"),
            "sheet-window",
            "AXSheet",
            None,
            sheet_frame,
        );
        let objects = vec![parent, sheet];
        let app = AppIdentity {
            bundle_id: MODAL_FIXTURE_BUNDLE_ID.into(),
            name: "Interaction Fixture".into(),
            pid: PID,
        };
        let context = ModalParentActivationContext {
            allowed_scope: scope.clone(),
            source_session_id: "source-session-1".into(),
            session_epoch: 1,
            process: KernelProcessIdentity {
                pid: PID,
                start_seconds: 100,
                start_micros: 20,
            },
            parent: ModalParentWindow {
                instance_ref: ObjectRef::new("parent-ref").unwrap(),
                window_id: "parent-window".into(),
                frame: parent_frame,
                z_index: 1,
            },
            sheet: ModalActivationSheet {
                instance_ref: ObjectRef::new("sheet-ref").unwrap(),
                window_id: "sheet-window".into(),
                parent_window_id: "parent-window".into(),
                frame: sheet_frame,
                z_index: 0,
                ax_modal: ModalAxModalState::Absent,
            },
            census: ModalActivationCensus {
                complete: true,
                scanned_nodes: 12,
                interactive_controls: 1,
                matching_scope_controls: 1,
                secure_nodes: 0,
            },
            verified_source_sequence: 7,
            verified_observed_ms: 1234,
        };
        StructureSnapshot {
            snapshot_id: RequestId::new("activation-snapshot").unwrap(),
            session_epoch: 1,
            surface: SurfaceRef {
                id: "main".into(),
                epoch: 1,
            },
            clock_domain: "native/1/monotonic".into(),
            identity_boundary: None,
            frame_ref: None,
            source_sequence: 7,
            observed_ms: 1234,
            app: app.clone(),
            windows: vec![
                WindowInfo {
                    window_id: "parent-window".into(),
                    title: None,
                    frame: parent_frame,
                    z_index: 1,
                    kind: LayerKind::Window,
                    modal: false,
                    owner_bundle_id: app.bundle_id.clone(),
                },
                WindowInfo {
                    window_id: "sheet-window".into(),
                    title: Some(modal_label(&scope).into()),
                    frame: sheet_frame,
                    z_index: 0,
                    kind: LayerKind::Sheet,
                    modal: true,
                    owner_bundle_id: app.bundle_id.clone(),
                },
            ],
            global_focus: GlobalFocusObservation {
                app: ObservationFact::Known {
                    value: AppIdentity {
                        bundle_id: "com.apple.finder".into(),
                        name: "Finder".into(),
                        pid: 84,
                    },
                },
                window_id: ObservationFact::Known {
                    value: "finder-window".into(),
                },
            },
            target_context: None,
            complete: false,
            incomplete_reason: Some("bounded sheet activation read".into()),
            objects: objects.clone(),
            observer_coverage: ObserverCoverage::for_projected_objects(&objects),
            menu_anchors: vec![],
            menu_context: None,
            focus_context: None,
            window_context: None,
            modal_context: None,
            modal_completion_context: None,
            modal_parent_activation_context: Some(context),
            row_revisit: None,
            table_viewports: vec![],
            table_scope_search: None,
            owned_document_evidence: None,
            owned_untitled_document_evidence: None,
        }
    }

    #[test]
    fn all_six_frozen_profiles_accept_the_bounded_activation_projection() {
        for task_id in ["MODAL-01", "MODAL-02", "MODAL-03"] {
            for seed in 1..=2 {
                let allowed = scope(task_id, seed);
                allowed
                    .validate_for_profile(&profile(task_id, seed))
                    .unwrap();
                snapshot(allowed).validate().unwrap();
            }
        }
    }

    #[test]
    fn activation_context_rejects_wrong_focus_provenance_and_current_read_identity() {
        let mut source = snapshot(scope("MODAL-01", 1));
        source.global_focus.app = ObservationFact::Known {
            value: source.app.clone(),
        };
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-01", 1));
        source.global_focus.window_id = ObservationFact::Known {
            value: "parent-window".into(),
        };
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-01", 1));
        source
            .modal_parent_activation_context
            .as_mut()
            .unwrap()
            .verified_source_sequence += 1;
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-01", 1));
        source
            .modal_parent_activation_context
            .as_mut()
            .unwrap()
            .process
            .pid += 1;
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-01", 1));
        source
            .modal_parent_activation_context
            .as_mut()
            .unwrap()
            .session_epoch += 1;
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-01", 1));
        source
            .modal_parent_activation_context
            .as_mut()
            .unwrap()
            .parent
            .instance_ref = ObjectRef::new("stale-parent-ref").unwrap();
        assert!(source.validate().is_err());
    }

    #[test]
    fn activation_context_rejects_unbounded_census_and_extra_or_nonstructural_objects() {
        let mut source = snapshot(scope("MODAL-03", 2));
        source
            .modal_parent_activation_context
            .as_mut()
            .unwrap()
            .census
            .scanned_nodes = MAX_MODAL_ACTIVATION_CENSUS_NODES + 1;
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-03", 2));
        source
            .modal_parent_activation_context
            .as_mut()
            .unwrap()
            .census
            .secure_nodes = 1;
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-01", 1));
        let mut extra = object(
            "extra-control",
            Some("sheet-ref"),
            "sheet-window",
            "AXButton",
            None,
            Rect {
                x: 200.0,
                y: 160.0,
                width: 100.0,
                height: 30.0,
            },
        );
        extra.title = Some("Continue".into());
        extra
            .actions
            .push(crate::desktop::source::AxActionName::Press);
        source.objects.push(extra);
        source.observer_coverage = ObserverCoverage::for_projected_objects(&source.objects);
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-01", 1));
        source.objects[1].focused = true;
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-01", 1));
        source.objects[1].description = Some("Continue".into());
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-01", 1));
        source.objects[0].in_view = false;
        assert!(source.validate().is_err());
    }

    #[test]
    fn activation_context_rejects_window_mismatch_and_conflicting_modal_read() {
        let mut source = snapshot(scope("MODAL-01", 1));
        source.windows[1].z_index = 2;
        assert!(source.validate().is_err());

        let mut source = snapshot(scope("MODAL-01", 1));
        source.modal_completion_context = Some(crate::desktop::modal::ModalCompletionContext {
            allowed_scope: scope("MODAL-01", 1),
            source_session_id: "source-session-1".into(),
            session_epoch: 1,
            process: KernelProcessIdentity {
                pid: PID,
                start_seconds: 100,
                start_micros: 20,
            },
            result: crate::desktop::modal::ModalCompletionResult::Closed {
                parent_window_id: "parent-window".into(),
                parent_window_frame: Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 800.0,
                    height: 600.0,
                },
                parent_z_index: 1,
                focused_window_id: "parent-window".into(),
                matching_sheet_absent: true,
                background_policy: ModalBackgroundPolicy::Unchanged,
            },
            verified_source_sequence: 8,
            verified_observed_ms: 1240,
        });
        let context = source.modal_parent_activation_context.as_ref().unwrap();
        assert!(context.validate_against_snapshot(&source).is_err());
    }
}
