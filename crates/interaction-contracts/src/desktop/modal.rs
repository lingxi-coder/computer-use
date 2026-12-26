//! Typed, profile-scoped evidence for the fixed native modal fixture tasks.
//!
//! These values deliberately stay separate from generic window, menu, and
//! whole-structure input proofs. Source references in `ModalSourceContext` are
//! valid only for its one current read; the menu anchor retains value-only
//! identity and never carries an AX object reference across reads. Completion
//! contexts are read-only verification results and are not input witnesses.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::binding::{
    DeviceContextDrawingWindow, DeviceContextFingerprint, InstanceFingerprint, MenuOpeningRef,
    instance_fingerprint, normalize_label,
};
use super::ids::ObjectRef;
use super::source::{
    AxActionName, KernelProcessIdentity, LayerKind, MenuAnchorContinuity, MenuDrawingWindow,
    ObservationFact, Rect, StructureSnapshot, UiObject, UiValue, WindowInfo,
    fingerprint_matches_frame, validate_menu_id,
};
use super::task::{AllowedModalScope, ModalBackgroundPolicy};

pub const MAX_MODAL_CONTROLS: usize = 32;
pub const MAX_MODAL_MENU_ITEMS: usize = 8;
pub const MAX_MODAL_WITNESS_BYTES: usize = 4 * 1024;
/// Fixed app identity for the scoped MODAL fixture route. The visible
/// `AllowedModalScope.application` remains the product label, not a bundle id.
pub const MODAL_FIXTURE_BUNDLE_ID: &str = "com.lingxi.computer-user.mvp-fixture";

/// Source's same-read normal parent window identity. `instance_ref` is a
/// current-read reference and must never be retained as a menu anchor.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalParentWindow {
    pub instance_ref: ObjectRef,
    pub window_id: String,
    pub frame: Rect,
    pub z_index: u32,
}

/// Source's same-read attached sheet facts. `ax_modal` describes the actual
/// AXModal attribute separately from the window's semantic sheet layer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalSheetWindow {
    pub instance_ref: ObjectRef,
    pub window_id: String,
    pub parent_window_id: String,
    pub frame: Rect,
    pub z_index: u32,
    pub ax_modal: ModalAxModalState,
    pub focused: bool,
}

/// The fixture publishes AXModal only when it is explicitly false or absent.
/// Unknown, malformed and true values are intentionally unrepresentable.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ModalAxModalState {
    Absent,
    False,
}

/// One interactive descendant in the complete, bounded sheet-content control
/// census. Static text and the sheet's native title-bar chrome are excluded.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalControlProjection {
    pub instance_ref: ObjectRef,
    pub fingerprint: InstanceFingerprint,
    #[schemars(length(min = 1, max = 512))]
    pub label: String,
    pub frame: Rect,
    pub enabled: bool,
    pub in_view: bool,
    pub secure: bool,
    #[schemars(length(max = 8))]
    pub actions: Vec<AxActionName>,
    pub value: Option<UiValue>,
}

/// A modal scope is requested for one sample. The current sheet and complete
/// bounded content-control census are tied to that exact request and Source
/// read; this does not promote the rest of the application tree to complete.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalSourceContext {
    pub allowed_scope: AllowedModalScope,
    #[schemars(length(min = 1, max = 256))]
    pub source_session_id: String,
    pub session_epoch: u64,
    pub process: KernelProcessIdentity,
    pub parent: ModalParentWindow,
    pub sheet: ModalSheetWindow,
    pub focused_window_id: String,
    pub controls_complete: bool,
    #[schemars(length(min = 1, max = 32))]
    pub controls: Vec<ModalControlProjection>,
    pub menu_stage: Option<ModalSourceMenuStage>,
    pub verified_source_sequence: u64,
    pub verified_observed_ms: u64,
}

impl ModalSourceContext {
    /// Validate the bounded typed projection. `StructureSnapshot` performs the
    /// stronger same-read cross-check against its actual windows/object tree.
    pub fn validate(&self) -> Result<(), String> {
        self.allowed_scope.validate()?;
        validate_menu_id("modal source session id", &self.source_session_id)?;
        validate_menu_id("modal parent window id", &self.parent.window_id)?;
        validate_menu_id("modal sheet window id", &self.sheet.window_id)?;
        validate_menu_id("modal focused window id", &self.focused_window_id)?;
        self.process.validate()?;
        if self.session_epoch == 0
            || self.verified_source_sequence == 0
            || !self.parent.frame.valid_bounded()
            || !self.sheet.frame.valid_bounded()
            || self.parent.window_id == self.sheet.window_id
            || self.sheet.parent_window_id != self.parent.window_id
            || self.sheet.z_index >= self.parent.z_index
            || !self.sheet.focused
            || self.focused_window_id != self.sheet.window_id
            || !self.controls_complete
            || self.controls.is_empty()
            || self.controls.len() > MAX_MODAL_CONTROLS
        {
            return Err(
                "modal Source context is incomplete, stale, or not one focused attached sheet"
                    .into(),
            );
        }

        let (control_label, expected_role, expected_action, category) = match &self.allowed_scope {
            AllowedModalScope::DismissNotice { control, .. }
            | AllowedModalScope::KeepPreferences { control, .. } => {
                (control.as_str(), "AXButton", AxActionName::Press, false)
            }
            AllowedModalScope::SetReminderCategory { control, .. } => (
                control.as_str(),
                "AXPopUpButton",
                AxActionName::ShowMenu,
                true,
            ),
        };
        let matching: Vec<_> = self
            .controls
            .iter()
            .filter(|c| c.label == control_label)
            .collect();
        let [control] = matching.as_slice() else {
            return Err("modal scope requires one exact current interactive control".into());
        };
        if self.controls.len() != 1
            || control.fingerprint.role != expected_role
            || control.fingerprint.label != normalize_label(control_label)
            || control.fingerprint.app_pid != self.process.pid
            || control.fingerprint.window_id != self.sheet.window_id
            || !fingerprint_matches_frame(&control.fingerprint, control.frame)
            || !control.enabled
            || !control.in_view
            || control.secure
            || !control.actions.contains(&expected_action)
        {
            return Err(
                "modal control census differs from the frozen enabled sheet control".into(),
            );
        }
        if category {
            let Some(UiValue::Text(value)) = &control.value else {
                return Err("modal category popup requires its current visible text value".into());
            };
            if !modal_category_options(&self.allowed_scope)?.contains(&value.as_str()) {
                return Err(
                    "modal category popup value is outside the frozen finite choice set".into(),
                );
            }
            if self
                .menu_stage
                .as_ref()
                .is_some_and(|stage| stage.allowed_scope() != &self.allowed_scope)
            {
                return Err("modal menu stage differs from the frozen scope".into());
            }
            if let Some(stage) = &self.menu_stage {
                stage.validate(self)?;
            }
        } else if control.value.is_some() || self.menu_stage.is_some() {
            return Err("button modal scopes do not accept popup values or menu stages".into());
        }
        let mut refs = std::collections::BTreeSet::new();
        if self
            .controls
            .iter()
            .any(|c| !refs.insert(c.instance_ref.as_str()))
        {
            return Err("modal control census contains duplicate current-read references".into());
        }
        Ok(())
    }

    /// Cross-check the typed modal projection against the actual same-read
    /// Source windows and objects. Generic window/focus/menu contexts stay
    /// unavailable for this sheet-only route.
    pub fn validate_against_snapshot(&self, snapshot: &StructureSnapshot) -> Result<(), String> {
        self.validate()?;
        validate_modal_snapshot_provenance(
            &self.allowed_scope,
            &self.source_session_id,
            self.session_epoch,
            &self.process,
            self.verified_source_sequence,
            self.verified_observed_ms,
            snapshot,
        )?;
        require_current_focus(snapshot, &self.focused_window_id)?;
        if snapshot.complete
            || snapshot.target_context.is_some()
            || snapshot.window_context.is_some()
            || snapshot.focus_context.is_some()
            || snapshot.menu_context.is_some()
        {
            return Err("modal input context must remain a scoped partial Source read".into());
        }

        let parent = source_object(snapshot, &self.parent.instance_ref)?;
        let sheet = source_object(snapshot, &self.sheet.instance_ref)?;
        if parent.role != "AXWindow"
            || parent.subrole.as_deref() != Some("AXStandardWindow")
            || parent.parent.is_some()
            || parent.window_id != self.parent.window_id
            || parent.frame != self.parent.frame
            || !parent.in_view
            || parent.secure
            || sheet.role != "AXSheet"
            || sheet.window_id != self.sheet.window_id
            || sheet.parent.as_ref() != Some(&self.parent.instance_ref)
            || sheet.frame != self.sheet.frame
            || !sheet.in_view
            || sheet.secure
        {
            return Err(
                "modal Source references do not identify the attached standard-window sheet".into(),
            );
        }

        let parent_window = unique_window(snapshot, &self.parent.window_id)?;
        let sheet_window = unique_window(snapshot, &self.sheet.window_id)?;
        if parent_window.kind != LayerKind::Window
            || parent_window.modal
            || parent_window.owner_bundle_id != snapshot.app.bundle_id
            || parent_window.frame != self.parent.frame
            || parent_window.z_index != self.parent.z_index
            || sheet_window.kind != LayerKind::Sheet
            || sheet_window.owner_bundle_id != snapshot.app.bundle_id
            || sheet_window.title.as_deref() != Some(modal_label(&self.allowed_scope))
            || sheet_window.frame != self.sheet.frame
            || sheet_window.z_index != self.sheet.z_index
        {
            return Err(
                "modal Source context differs from its actual parent or sheet window".into(),
            );
        }

        for control in &self.controls {
            let object = source_object(snapshot, &control.instance_ref)?;
            let (label, fingerprint) =
                modal_control_source_facts(snapshot, object, &self.allowed_scope)?;
            if label.as_deref() != Some(control.label.as_str())
                || object.window_id != self.sheet.window_id
                || !is_source_descendant(snapshot, object, sheet)
                || object.frame != control.frame
                || object.enabled != control.enabled
                || object.in_view != control.in_view
                || object.secure != control.secure
                || object.actions.as_slice() != control.actions.as_slice()
                || object.value.as_ref() != control.value.as_ref()
                || fingerprint != control.fingerprint
            {
                return Err(
                    "modal control projection differs from its current Source object".into(),
                );
            }
        }

        // Do not traverse or project the page beneath the sheet. The scoped
        // Source read may contain the parent root and sheet subtree only.
        if snapshot.objects.iter().any(|object| {
            object.instance_ref != self.parent.instance_ref
                && !is_source_descendant(snapshot, object, sheet)
        }) {
            return Err("modal Source projection includes unrelated background UI".into());
        }

        match &self.menu_stage {
            Some(ModalSourceMenuStage::Anchor { .. }) => {
                if snapshot
                    .objects
                    .iter()
                    .any(|object| object.role == "AXMenu")
                {
                    return Err("modal popup opener proof cannot coexist with an open menu".into());
                }
            }
            Some(ModalSourceMenuStage::Choice { context }) => {
                let menu = source_object(snapshot, &context.menu_instance_ref)?;
                if context.verified_source_sequence != snapshot.source_sequence
                    || context.verified_observed_ms != snapshot.observed_ms
                    || menu.role != "AXMenu"
                    || menu.window_id != self.sheet.window_id
                    || menu.parent.as_ref() != Some(&self.controls[0].instance_ref)
                    || menu.frame != context.menu_frame
                    || menu.secure
                    || !menu.enabled
                    || !menu.in_view
                    || instance_fingerprint(snapshot, menu) != context.menu_fingerprint
                {
                    return Err("modal menu context differs from its current popup menu".into());
                }
                for item in &context.items {
                    let object = source_object(snapshot, &item.instance_ref)?;
                    let label = object.title.as_deref().or(object.description.as_deref());
                    if label != Some(item.label.as_str())
                        || object.role != "AXMenuItem"
                        || object.parent.as_ref() != Some(&context.menu_instance_ref)
                        || object.window_id != self.sheet.window_id
                        || object.frame != item.frame
                        || object.secure
                        || object.enabled != item.enabled
                        || object.in_view != item.in_view
                        || instance_fingerprint(snapshot, object) != item.fingerprint
                    {
                        return Err("modal menu item differs from its current direct child".into());
                    }
                }
            }
            None => {}
        }
        Ok(())
    }
}

/// Apply the fixed category-popup label policy to raw Source facts. Device's
/// future typed modal reader must apply this same rule to its live AX title,
/// description, and value before comparing the fingerprint. Other controls
/// continue to use the generic title-first fingerprint unchanged.
pub fn validated_modal_popup_label(
    scope: &AllowedModalScope,
    title: Option<&str>,
    description: Option<&str>,
    value: Option<&UiValue>,
) -> Result<String, String> {
    let AllowedModalScope::SetReminderCategory { control, .. } = scope else {
        return Err("modal popup label policy is restricted to category popups".into());
    };
    if description != Some(control.as_str()) {
        return Err(
            "modal category popup description differs from its frozen control label".into(),
        );
    }
    let Some(UiValue::Text(value)) = value else {
        return Err("modal category popup requires its current visible text value".into());
    };
    if !modal_category_options(scope)?.contains(&value.as_str()) {
        return Err("modal category popup value is outside the frozen finite choice set".into());
    }
    if title.is_some_and(|title| title != value && title != control) {
        return Err(
            "modal category popup title must match its value or frozen control label".into(),
        );
    }
    Ok(normalize_label(control))
}

fn modal_control_source_facts(
    snapshot: &StructureSnapshot,
    object: &UiObject,
    scope: &AllowedModalScope,
) -> Result<(Option<String>, InstanceFingerprint), String> {
    if matches!(scope, AllowedModalScope::SetReminderCategory { .. }) {
        if object.role != "AXPopUpButton" {
            return Err("modal category scope requires its native popup control".into());
        }
        let label = validated_modal_popup_label(
            scope,
            object.title.as_deref(),
            object.description.as_deref(),
            object.value.as_ref(),
        )?;
        let mut fingerprint = instance_fingerprint(snapshot, object);
        // Only this exact typed category popup prefers the observed description
        // over a title that may expose the current selection value.
        fingerprint.label = label;
        Ok((object.description.clone(), fingerprint))
    } else {
        Ok((
            object
                .title
                .as_deref()
                .or(object.description.as_deref())
                .map(str::to_owned),
            instance_fingerprint(snapshot, object),
        ))
    }
}

/// Value-only continuation identity for a category popup. No Source object
/// references or private AX identifiers survive the opener read.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalMenuAnchor {
    pub anchor_id: String,
    pub anchor_revision: u64,
    pub allowed_scope: AllowedModalScope,
    pub source_session_id: String,
    pub session_epoch: u64,
    pub process: KernelProcessIdentity,
    pub parent_window_id: String,
    pub parent_window_frame: Rect,
    pub sheet_window_id: String,
    pub sheet_frame: Rect,
    pub popup_fingerprint: InstanceFingerprint,
    pub popup_frame: Rect,
    pub verified_source_sequence: u64,
    pub verified_observed_ms: u64,
    pub continuity: MenuAnchorContinuity,
}

impl ModalMenuAnchor {
    pub fn validate(&self) -> Result<(), String> {
        self.allowed_scope.validate()?;
        let AllowedModalScope::SetReminderCategory { control, .. } = &self.allowed_scope else {
            return Err("modal menu anchor is restricted to the reminder-category popup".into());
        };
        self.process.validate()?;
        self.popup_fingerprint.validate()?;
        validate_menu_id("modal menu anchor id", &self.anchor_id)?;
        validate_menu_id("modal menu source session id", &self.source_session_id)?;
        validate_menu_id("modal menu parent id", &self.parent_window_id)?;
        validate_menu_id("modal menu sheet id", &self.sheet_window_id)?;
        if self.session_epoch == 0
            || self.anchor_revision == 0
            || self.verified_source_sequence == 0
            || self.continuity != MenuAnchorContinuity::ObservedLifetime
            || self.parent_window_id == self.sheet_window_id
            || !self.parent_window_frame.valid_bounded()
            || !self.sheet_frame.valid_bounded()
            || !self.popup_frame.valid_bounded()
            || self.process.pid != self.popup_fingerprint.app_pid
            || self.sheet_window_id != self.popup_fingerprint.window_id
            || self.popup_fingerprint.role != "AXPopUpButton"
            || self.popup_fingerprint.label != normalize_label(control)
            || !self
                .popup_fingerprint
                .ancestor_roles
                .iter()
                .any(|role| role == "AXSheet")
            || self
                .popup_fingerprint
                .ancestor_roles
                .iter()
                .filter(|role| role.as_str() == "AXSheet")
                .count()
                != 1
            || self.popup_fingerprint.scroll_container.is_some()
            || !fingerprint_matches_frame(&self.popup_fingerprint, self.popup_frame)
        {
            return Err("invalid modal popup anchor identity or geometry".into());
        }
        Ok(())
    }

    pub fn same_identity(&self, other: &Self) -> bool {
        self.anchor_id == other.anchor_id
            && self.anchor_revision == other.anchor_revision
            && self.allowed_scope == other.allowed_scope
            && self.source_session_id == other.source_session_id
            && self.session_epoch == other.session_epoch
            && self.process == other.process
            && self.parent_window_id == other.parent_window_id
            && self.parent_window_frame == other.parent_window_frame
            && self.sheet_window_id == other.sheet_window_id
            && self.sheet_frame == other.sheet_frame
            && self.popup_fingerprint == other.popup_fingerprint
            && self.popup_frame == other.popup_frame
            && self.continuity == other.continuity
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalMenuItemProjection {
    /// Current-read Source registry reference; never retained in the opener.
    pub instance_ref: ObjectRef,
    pub fingerprint: InstanceFingerprint,
    pub label: String,
    pub frame: Rect,
    pub direct_child: bool,
    pub enabled: bool,
    pub in_view: bool,
}

/// Fresh menu facts from one Source read. The opener remains value-only and is
/// rechecked against the current popup before the menu's desired item is used.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalMenuContext {
    pub context_id: String,
    pub opener: ModalMenuAnchor,
    pub source_session_id: String,
    pub menu_instance_ref: ObjectRef,
    pub menu_fingerprint: InstanceFingerprint,
    pub menu_frame: Rect,
    pub drawing_window: MenuDrawingWindow,
    #[schemars(length(min = 1, max = 8))]
    pub items: Vec<ModalMenuItemProjection>,
    pub verified_source_sequence: u64,
    pub verified_observed_ms: u64,
}

impl ModalMenuContext {
    pub fn validate(&self) -> Result<(), String> {
        self.opener.validate()?;
        self.drawing_window.validate()?;
        validate_menu_id("modal menu context id", &self.context_id)?;
        validate_menu_id(
            "modal menu context source session id",
            &self.source_session_id,
        )?;
        let AllowedModalScope::SetReminderCategory { desired, .. } = &self.opener.allowed_scope
        else {
            return Err("modal menu context is restricted to the reminder-category scope".into());
        };
        let options = modal_category_options(&self.opener.allowed_scope)?;
        let mut expected_menu_ancestors = self.opener.popup_fingerprint.ancestor_roles.clone();
        expected_menu_ancestors.push(self.opener.popup_fingerprint.role.clone());
        if self.source_session_id != self.opener.source_session_id
            || self.verified_source_sequence <= self.opener.verified_source_sequence
            || self.verified_observed_ms <= self.opener.verified_observed_ms
            || self.menu_instance_ref.as_str().is_empty()
            || self.menu_fingerprint.app_pid != self.opener.process.pid
            || self.menu_fingerprint.window_id != self.opener.sheet_window_id
            || self.menu_fingerprint.role != "AXMenu"
            || self.menu_fingerprint.scroll_container.is_some()
            || self.menu_fingerprint.ancestor_roles != expected_menu_ancestors
            || !self.menu_frame.valid_bounded()
            || !fingerprint_matches_frame(&self.menu_fingerprint, self.menu_frame)
            || self.drawing_window.owner_pid != self.opener.process.pid
            || self.drawing_window.frame != self.menu_frame
            || self.items.len() != options.len()
        {
            return Err("modal menu context does not continue one fresh scoped popup".into());
        }
        let mut labels = std::collections::BTreeSet::new();
        for item in &self.items {
            item.fingerprint.validate()?;
            if !labels.insert(item.label.as_str())
                || !options.contains(&item.label.as_str())
                || item.fingerprint.app_pid != self.opener.process.pid
                || item.fingerprint.window_id != self.opener.sheet_window_id
                || item.fingerprint.role != "AXMenuItem"
                || item.fingerprint.label != normalize_label(&item.label)
                || !item
                    .fingerprint
                    .ancestor_roles
                    .ends_with(&["AXMenu".into()])
                || item.fingerprint.scroll_container.is_some()
                || !fingerprint_matches_frame(&item.fingerprint, item.frame)
                || !item.direct_child
                || !item.enabled
                || !item.in_view
                || !self.menu_frame.contains_rect(&item.frame)
            {
                return Err("modal menu items must be exact visible direct children in the frozen choice set".into());
            }
        }
        if !labels.contains(desired.as_str()) {
            return Err("modal menu lacks the frozen desired category".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ModalSourceMenuStage {
    Anchor { anchor: Box<ModalMenuAnchor> },
    Choice { context: Box<ModalMenuContext> },
}

impl ModalSourceMenuStage {
    pub fn allowed_scope(&self) -> &AllowedModalScope {
        match self {
            Self::Anchor { anchor } => &anchor.allowed_scope,
            Self::Choice { context } => &context.opener.allowed_scope,
        }
    }

    fn validate(&self, source: &ModalSourceContext) -> Result<(), String> {
        match self {
            Self::Anchor { anchor } => {
                anchor.validate()?;
                if anchor.allowed_scope != source.allowed_scope
                    || anchor.source_session_id != source.source_session_id
                    || anchor.session_epoch != source.session_epoch
                    || anchor.process != source.process
                    || anchor.parent_window_id != source.parent.window_id
                    || anchor.parent_window_frame != source.parent.frame
                    || anchor.sheet_window_id != source.sheet.window_id
                    || anchor.sheet_frame != source.sheet.frame
                    || anchor.verified_source_sequence != source.verified_source_sequence
                    || anchor.verified_observed_ms != source.verified_observed_ms
                    || source.controls[0].fingerprint != anchor.popup_fingerprint
                    || source.controls[0].frame != anchor.popup_frame
                {
                    return Err(
                        "modal popup anchor does not belong to its current Source control read"
                            .into(),
                    );
                }
            }
            Self::Choice { context } => {
                context.validate()?;
                let AllowedModalScope::SetReminderCategory { .. } = &source.allowed_scope else {
                    return Err(
                        "modal menu choice stage is restricted to category selection".into(),
                    );
                };
                if context.opener.allowed_scope != source.allowed_scope
                    || context.source_session_id != source.source_session_id
                    || context.opener.session_epoch != source.session_epoch
                    || context.opener.process != source.process
                    || context.opener.parent_window_id != source.parent.window_id
                    || context.opener.parent_window_frame != source.parent.frame
                    || context.opener.sheet_window_id != source.sheet.window_id
                    || context.opener.sheet_frame != source.sheet.frame
                    || source.verified_source_sequence <= context.opener.verified_source_sequence
                    || context.verified_source_sequence != source.verified_source_sequence
                    || context.verified_observed_ms != source.verified_observed_ms
                    || source.controls[0].fingerprint != context.opener.popup_fingerprint
                    || source.controls[0].frame != context.opener.popup_frame
                {
                    return Err(
                        "modal choice menu or popup differs from its fresh current source read"
                            .into(),
                    );
                }
            }
        }
        Ok(())
    }
}

/// Read-only result produced after a submitted modal action. It is deliberately
/// separate from `DeviceContextWitness`, so a successful result cannot become
/// an input authorization.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ModalCompletionContext {
    pub allowed_scope: AllowedModalScope,
    #[schemars(length(min = 1, max = 256))]
    pub source_session_id: String,
    pub session_epoch: u64,
    pub process: KernelProcessIdentity,
    pub result: ModalCompletionResult,
    pub verified_source_sequence: u64,
    pub verified_observed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ModalCompletionResult {
    Closed {
        parent_window_id: String,
        parent_window_frame: Rect,
        parent_z_index: u32,
        focused_window_id: String,
        matching_sheet_absent: bool,
        background_policy: ModalBackgroundPolicy,
    },
    CategoryReadback {
        parent_window_id: String,
        parent_window_frame: Rect,
        sheet_window_id: String,
        sheet_frame: Rect,
        focused_window_id: String,
        control_label: String,
        value: String,
    },
}

impl ModalCompletionContext {
    /// Validates the exact completion claim. Source snapshot validation must
    /// additionally prove its window/focus/absence facts against that same read.
    pub fn validate(&self) -> Result<(), String> {
        self.allowed_scope.validate()?;
        validate_menu_id(
            "modal completion source session id",
            &self.source_session_id,
        )?;
        self.process.validate()?;
        if self.session_epoch == 0 || self.verified_source_sequence == 0 {
            return Err("modal completion context lacks current Source provenance".into());
        }
        match (&self.allowed_scope, &self.result) {
            (
                AllowedModalScope::DismissNotice { background, .. }
                | AllowedModalScope::KeepPreferences { background, .. },
                ModalCompletionResult::Closed {
                    parent_window_id,
                    parent_window_frame,
                    focused_window_id,
                    matching_sheet_absent: true,
                    background_policy,
                    ..
                },
            ) if parent_window_id == focused_window_id
                && parent_window_frame.valid_bounded()
                && background_policy == background =>
            {
                Ok(())
            }
            (
                AllowedModalScope::SetReminderCategory {
                    control, desired, ..
                },
                ModalCompletionResult::CategoryReadback {
                    parent_window_id,
                    parent_window_frame,
                    sheet_window_id,
                    sheet_frame,
                    focused_window_id,
                    control_label,
                    value,
                },
            ) if parent_window_id != sheet_window_id
                && focused_window_id == sheet_window_id
                && control_label == control
                && value == desired
                && parent_window_frame.valid_bounded()
                && sheet_frame.valid_bounded() =>
            {
                Ok(())
            }
            _ => Err("modal completion result does not prove its exact frozen outcome".into()),
        }
    }

    /// Verify a completion claim against the same Source read. A close result
    /// contains only the parent root, so underlying page controls are not
    /// collected or exposed during dismissal verification.
    pub fn validate_against_snapshot(&self, snapshot: &StructureSnapshot) -> Result<(), String> {
        self.validate()?;
        validate_modal_snapshot_provenance(
            &self.allowed_scope,
            &self.source_session_id,
            self.session_epoch,
            &self.process,
            self.verified_source_sequence,
            self.verified_observed_ms,
            snapshot,
        )?;
        if snapshot.target_context.is_some()
            || snapshot.window_context.is_some()
            || snapshot.focus_context.is_some()
            || snapshot.menu_context.is_some()
        {
            return Err(
                "modal completion read cannot carry generic background or focus evidence".into(),
            );
        }

        match (&self.allowed_scope, &self.result) {
            (
                scope @ (AllowedModalScope::DismissNotice { .. }
                | AllowedModalScope::KeepPreferences { .. }),
                ModalCompletionResult::Closed {
                    parent_window_id,
                    parent_window_frame,
                    parent_z_index,
                    focused_window_id,
                    matching_sheet_absent: true,
                    ..
                },
            ) => {
                if snapshot.complete || snapshot.modal_context.is_some() {
                    return Err("modal close verification must be a scoped read-only result".into());
                }
                require_current_focus(snapshot, focused_window_id)?;
                let parent_window = unique_window(snapshot, parent_window_id)?;
                if parent_window.kind != LayerKind::Window
                    || parent_window.modal
                    || parent_window.owner_bundle_id != snapshot.app.bundle_id
                    || parent_window.frame != *parent_window_frame
                    || parent_window.z_index != *parent_z_index
                    || window_title(scope).is_some_and(|title| {
                        snapshot.windows.iter().any(|window| {
                            window.kind == LayerKind::Sheet
                                && window.owner_bundle_id == snapshot.app.bundle_id
                                && window.title.as_deref() == Some(title)
                        })
                    })
                    || snapshot.objects.iter().any(|object| {
                        object.role == "AXSheet" && object.title.as_deref() == window_title(scope)
                    })
                {
                    return Err(
                        "modal close result does not match the current parent or sheet absence"
                            .into(),
                    );
                }
                let roots: Vec<_> = snapshot
                    .objects
                    .iter()
                    .filter(|object| object.window_id == *parent_window_id)
                    .collect();
                if roots.len() != 1
                    || roots[0].role != "AXWindow"
                    || roots[0].subrole.as_deref() != Some("AXStandardWindow")
                    || roots[0].parent.is_some()
                    || roots[0].frame != *parent_window_frame
                    || !roots[0].in_view
                    || roots[0].secure
                    || snapshot.objects.len() != 1
                {
                    return Err(
                        "modal close verification must expose only the current parent root".into(),
                    );
                }
                Ok(())
            }
            (
                AllowedModalScope::SetReminderCategory { desired, .. },
                ModalCompletionResult::CategoryReadback {
                    parent_window_id,
                    parent_window_frame,
                    sheet_window_id,
                    sheet_frame,
                    focused_window_id,
                    control_label,
                    value,
                },
            ) => {
                let context = snapshot
                    .modal_context
                    .as_ref()
                    .ok_or("category readback requires its current modal Source context")?;
                context.validate_against_snapshot(snapshot)?;
                require_current_focus(snapshot, focused_window_id)?;
                let control = context
                    .controls
                    .first()
                    .ok_or("category readback requires one exact popup control")?;
                if snapshot.complete
                    || context.allowed_scope != self.allowed_scope
                    || context.parent.window_id != *parent_window_id
                    || context.parent.frame != *parent_window_frame
                    || context.sheet.window_id != *sheet_window_id
                    || context.sheet.frame != *sheet_frame
                    || context.focused_window_id != *focused_window_id
                    || context.menu_stage.is_some()
                    || control.label != *control_label
                    || control.value.as_ref() != Some(&UiValue::Text(value.clone()))
                    || value != desired
                {
                    return Err(
                        "category readback differs from its exact current modal popup".into(),
                    );
                }
                Ok(())
            }
            _ => Err("modal completion result does not match its Source read".into()),
        }
    }
}

fn validate_modal_snapshot_provenance(
    scope: &AllowedModalScope,
    source_session_id: &str,
    session_epoch: u64,
    process: &KernelProcessIdentity,
    verified_source_sequence: u64,
    verified_observed_ms: u64,
    snapshot: &StructureSnapshot,
) -> Result<(), String> {
    scope.validate()?;
    validate_menu_id("modal source session id", source_session_id)?;
    process.validate()?;
    if !(snapshot.app.name == scope_application(scope)
        && snapshot.app.pid == process.pid
        && session_epoch != 0
        && session_epoch == snapshot.session_epoch
        && verified_source_sequence != 0
        && verified_source_sequence == snapshot.source_sequence
        && verified_observed_ms == snapshot.observed_ms)
    {
        return Err(
            "modal evidence differs from its exact Source read, process, or profile".into(),
        );
    }
    Ok(())
}

fn scope_application(scope: &AllowedModalScope) -> &str {
    match scope {
        AllowedModalScope::DismissNotice { application, .. }
        | AllowedModalScope::SetReminderCategory { application, .. }
        | AllowedModalScope::KeepPreferences { application, .. } => application,
    }
}

fn modal_label(scope: &AllowedModalScope) -> &str {
    match scope {
        AllowedModalScope::DismissNotice { modal, .. }
        | AllowedModalScope::SetReminderCategory { modal, .. }
        | AllowedModalScope::KeepPreferences { modal, .. } => modal,
    }
}

fn window_title(scope: &AllowedModalScope) -> Option<&str> {
    Some(modal_label(scope))
}

fn source_object<'a>(
    snapshot: &'a StructureSnapshot,
    instance_ref: &ObjectRef,
) -> Result<&'a UiObject, String> {
    let matches: Vec<_> = snapshot
        .objects
        .iter()
        .filter(|object| object.instance_ref == *instance_ref)
        .collect();
    let [object] = matches.as_slice() else {
        return Err("modal evidence reference is not one current Source object".into());
    };
    Ok(object)
}

fn unique_window<'a>(snapshot: &'a StructureSnapshot, id: &str) -> Result<&'a WindowInfo, String> {
    let matches: Vec<_> = snapshot
        .windows
        .iter()
        .filter(|window| window.window_id == id)
        .collect();
    let [window] = matches.as_slice() else {
        return Err("modal evidence requires one current Source window".into());
    };
    Ok(window)
}

fn require_current_focus(snapshot: &StructureSnapshot, window_id: &str) -> Result<(), String> {
    if !matches!(
        &snapshot.global_focus.app,
        ObservationFact::Known { value } if value == &snapshot.app
    ) || snapshot.global_focus.known_window_id() != Some(window_id)
    {
        return Err(
            "modal result requires the exact focused window in the same Source read".into(),
        );
    }
    Ok(())
}

fn is_source_descendant(
    snapshot: &StructureSnapshot,
    object: &UiObject,
    ancestor: &UiObject,
) -> bool {
    if object.instance_ref == ancestor.instance_ref {
        return true;
    }
    let objects: std::collections::BTreeMap<_, _> = snapshot
        .objects
        .iter()
        .map(|candidate| (candidate.instance_ref.as_str(), candidate))
        .collect();
    let mut current = object.parent.as_ref();
    let mut seen = std::collections::BTreeSet::new();
    for _ in 0..=snapshot.objects.len().min(512) {
        let Some(reference) = current else {
            return false;
        };
        if reference == &ancestor.instance_ref {
            return true;
        }
        if !seen.insert(reference.as_str()) {
            return false;
        }
        current = objects
            .get(reference.as_str())
            .and_then(|candidate| candidate.parent.as_ref());
    }
    false
}

/// Value-only copy sent to Device for independent comparison against the live
/// sheet. It never contains a Source object reference.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct DeviceContextModalControl {
    pub fingerprint: DeviceContextFingerprint,
    pub frame: Rect,
    pub enabled: bool,
    pub in_view: bool,
    pub secure: bool,
    #[schemars(length(max = 8))]
    pub actions: Vec<AxActionName>,
    pub value: Option<UiValue>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct DeviceContextModalSheet {
    pub window: super::binding::DeviceContextWindow,
    pub parent_window_id: String,
    pub ax_modal: ModalAxModalState,
    pub focused: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct DeviceContextModalMenuItem {
    pub fingerprint: DeviceContextFingerprint,
    pub label: String,
    pub frame: Rect,
    pub direct_child: bool,
    pub enabled: bool,
    pub in_view: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum DeviceContextModalStage {
    Button {
        target: DeviceContextFingerprint,
    },
    CategoryOpener {
        target: DeviceContextFingerprint,
    },
    CategoryChoice {
        opener: DeviceContextFingerprint,
        menu: Box<DeviceContextFingerprint>,
        menu_frame: Rect,
        drawing_window: DeviceContextDrawingWindow,
        #[schemars(length(min = 1, max = 8))]
        items: Vec<DeviceContextModalMenuItem>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct DeviceContextModalV1 {
    pub stage: DeviceContextModalStage,
    pub app: super::binding::DeviceContextApp,
    pub parent: super::binding::DeviceContextWindow,
    pub sheet: DeviceContextModalSheet,
    pub focused_window_id: String,
    pub controls_complete: bool,
    #[schemars(length(min = 1, max = 32))]
    pub controls: Vec<DeviceContextModalControl>,
    pub verified_source_sequence: u64,
    pub verified_observed_ms: u64,
}

impl DeviceContextModalV1 {
    /// Structural validation that does not imply an authorized profile or
    /// action. `BindingProof` must additionally call `validate_against_scope`.
    pub fn validate_unbound(&self) -> Result<(), String> {
        if self.app.bundle_id != MODAL_FIXTURE_BUNDLE_ID
            || self.app.pid == 0
            || !valid_modal_window_id(&self.parent.window_id)
            || self.parent.kind != LayerKind::Window
            || self.parent.modal
            || self.parent.owner_bundle_id != self.app.bundle_id
            || !self.parent.frame.valid_bounded()
            || !valid_modal_window_id(&self.sheet.parent_window_id)
            || !valid_modal_window_id(&self.sheet.window.window_id)
            || self.sheet.parent_window_id != self.parent.window_id
            || self.sheet.window.window_id == self.parent.window_id
            || self.sheet.window.kind != LayerKind::Sheet
            || !self.sheet.window.modal
            || self.sheet.window.owner_bundle_id != self.app.bundle_id
            || self
                .sheet
                .window
                .title
                .as_ref()
                .is_some_and(|title| title.len() > 512 || *title != normalize_label(title))
            || !self.sheet.window.frame.valid_bounded()
            || !self.parent.frame.contains_rect(&self.sheet.window.frame)
            || !self.sheet.focused
            || self.focused_window_id != self.sheet.window.window_id
            || !self.controls_complete
            || self.controls.len() != 1
            || self.verified_source_sequence == 0
            || self.verified_observed_ms == 0
        {
            return Err("Device modal witness is incomplete or unbounded".into());
        }

        let control = &self.controls[0];
        validate_device_modal_fingerprint(&control.fingerprint)?;
        if control.fingerprint.app != self.app.bundle_id
            || control.fingerprint.app_pid != self.app.pid
            || control.fingerprint.window_id != self.sheet.window.window_id
            || control
                .fingerprint
                .ancestor_roles
                .first()
                .map(String::as_str)
                != Some("AXWindow")
            || control
                .fingerprint
                .ancestor_roles
                .iter()
                .filter(|role| role.as_str() == "AXSheet")
                .count()
                != 1
            || !device_frame_matches_rect(control.fingerprint.frame, control.frame)
            || !control.frame.valid_bounded()
            || !self.sheet.window.frame.contains_rect(&control.frame)
            || !control.enabled
            || !control.in_view
            || control.secure
            || control.actions.is_empty()
            || control.actions.len() > 8
            || control.value.as_ref().is_some_and(|value| match value {
                UiValue::Text(text) => text.len() > 512 || text.chars().any(char::is_control),
                UiValue::Bool(_) | UiValue::Number(_) => true,
            })
        {
            return Err("Device modal control facts are incomplete or inconsistent".into());
        }

        match &self.stage {
            DeviceContextModalStage::Button { target } => {
                if target != &control.fingerprint
                    || control.fingerprint.role != "AXButton"
                    || control.value.is_some()
                    || !control.actions.contains(&AxActionName::Press)
                {
                    return Err("modal button stage differs from its current AXButton".into());
                }
            }
            DeviceContextModalStage::CategoryOpener { target } => {
                if target != &control.fingerprint
                    || control.fingerprint.role != "AXPopUpButton"
                    || !matches!(control.value.as_ref(), Some(UiValue::Text(_)))
                    || !control.actions.contains(&AxActionName::ShowMenu)
                {
                    return Err("modal opener stage differs from its current category popup".into());
                }
            }
            DeviceContextModalStage::CategoryChoice {
                opener,
                menu,
                menu_frame,
                drawing_window,
                items,
            } => {
                let mut menu_ancestors = control.fingerprint.ancestor_roles.clone();
                menu_ancestors.push(control.fingerprint.role.clone());
                let mut item_ancestors = menu_ancestors.clone();
                item_ancestors.push("AXMenu".into());
                let mut labels = std::collections::BTreeSet::new();
                if opener != &control.fingerprint
                    || control.fingerprint.role != "AXPopUpButton"
                    || !matches!(control.value.as_ref(), Some(UiValue::Text(_)))
                    || !control.actions.contains(&AxActionName::ShowMenu)
                    || menu.role != "AXMenu"
                    || menu.app != self.app.bundle_id
                    || menu.app_pid != self.app.pid
                    || menu.window_id != self.sheet.window.window_id
                    || menu.ancestor_roles != menu_ancestors
                    || menu
                        .ancestor_roles
                        .iter()
                        .any(|role| role == "AXScrollArea")
                    || !device_frame_matches_rect(menu.frame, *menu_frame)
                    || !menu_frame.valid_bounded()
                    || !self.sheet.window.frame.contains_rect(menu_frame)
                    || drawing_window.window_id == 0
                    || drawing_window.owner_pid != self.app.pid
                    || drawing_window.layer != 101
                    || drawing_window.frame != *menu_frame
                    || items.is_empty()
                    || items.len() > MAX_MODAL_MENU_ITEMS
                {
                    return Err("modal choice stage has invalid current menu facts".into());
                }
                for item in items {
                    validate_device_modal_fingerprint(&item.fingerprint)?;
                    if item.fingerprint.app != self.app.bundle_id
                        || item.fingerprint.app_pid != self.app.pid
                        || item.fingerprint.window_id != self.sheet.window.window_id
                        || item.fingerprint.role != "AXMenuItem"
                        || item.fingerprint.ancestor_roles != item_ancestors
                        || !device_frame_matches_rect(item.fingerprint.frame, item.frame)
                        || !labels.insert(item.label.as_str())
                        || item.label != normalize_label(&item.label)
                        || !item.frame.valid_bounded()
                        || !menu_frame.contains_rect(&item.frame)
                        || !item.direct_child
                        || !item.enabled
                        || !item.in_view
                    {
                        return Err(
                            "modal choice items must be bounded visible direct children".into()
                        );
                    }
                }
            }
        }
        Ok(())
    }

    /// Validate one live Device modal witness against the immutable profile,
    /// the trusted parent window supplied by the execution scope, and the
    /// dedicated stage proof. The witness's own parent ID is never its trust
    /// root: callers must pass the parent ID pinned at native startup.
    pub fn validate_against_scope(
        &self,
        allowed_scope: &AllowedModalScope,
        pinned_parent_window_id: &str,
        binding_stage: &ModalBindingScope,
    ) -> Result<(), String> {
        allowed_scope.validate()?;
        binding_stage.validate()?;
        self.validate_unbound()?;
        validate_menu_id("pinned modal parent window id", pinned_parent_window_id)?;

        let (modal, control_label, expected_role, expected_action, category) = match allowed_scope {
            AllowedModalScope::DismissNotice { modal, control, .. }
            | AllowedModalScope::KeepPreferences { modal, control, .. } => (
                modal.as_str(),
                control.as_str(),
                "AXButton",
                AxActionName::Press,
                false,
            ),
            AllowedModalScope::SetReminderCategory { modal, control, .. } => (
                modal.as_str(),
                control.as_str(),
                "AXPopUpButton",
                AxActionName::ShowMenu,
                true,
            ),
        };
        let normalized_modal = normalize_label(modal);

        if self.app.bundle_id != MODAL_FIXTURE_BUNDLE_ID
            || self.app.pid == 0
            || self.parent.window_id != pinned_parent_window_id
            || self.parent.kind != LayerKind::Window
            || self.parent.modal
            || self.parent.owner_bundle_id != self.app.bundle_id
            || !self.parent.frame.valid_bounded()
            || self.sheet.parent_window_id != pinned_parent_window_id
            || self.sheet.window.window_id == pinned_parent_window_id
            || self.sheet.window.kind != LayerKind::Sheet
            || !self.sheet.window.modal
            || self.sheet.window.owner_bundle_id != self.app.bundle_id
            || self.sheet.window.title.as_deref() != Some(normalized_modal.as_str())
            || !self.sheet.window.frame.valid_bounded()
            || !self.parent.frame.contains_rect(&self.sheet.window.frame)
            || !matches!(
                self.sheet.ax_modal,
                ModalAxModalState::Absent | ModalAxModalState::False
            )
            || !self.sheet.focused
            || self.focused_window_id != self.sheet.window.window_id
            || !self.controls_complete
            || self.controls.len() != 1
            || self.verified_source_sequence == 0
            || self.verified_observed_ms == 0
        {
            return Err(
                "Device modal witness is not the exact focused sheet under its pinned parent"
                    .into(),
            );
        }

        let control = &self.controls[0];
        validate_device_modal_fingerprint(&control.fingerprint)?;
        if control.fingerprint.app != self.app.bundle_id
            || control.fingerprint.app_pid != self.app.pid
            || control.fingerprint.window_id != self.sheet.window.window_id
            || control.fingerprint.role != expected_role
            || control.fingerprint.label != normalize_label(control_label)
            || control
                .fingerprint
                .ancestor_roles
                .first()
                .map(String::as_str)
                != Some("AXWindow")
            || control
                .fingerprint
                .ancestor_roles
                .iter()
                .filter(|role| role.as_str() == "AXSheet")
                .count()
                != 1
            || !device_frame_matches_rect(control.fingerprint.frame, control.frame)
            || !control.frame.valid_bounded()
            || !self.sheet.window.frame.contains_rect(&control.frame)
            || !control.enabled
            || !control.in_view
            || control.secure
            || !control.actions.contains(&expected_action)
            || control.actions.len() > 8
        {
            return Err(
                "Device modal control differs from the exact enabled frozen control".into(),
            );
        }

        if category {
            let Some(UiValue::Text(value)) = control.value.as_ref() else {
                return Err("Device modal category popup has no current text value".into());
            };
            if !modal_category_options(allowed_scope)?.contains(&value.as_str()) {
                return Err(
                    "Device modal category value is outside the frozen finite choices".into(),
                );
            }
        } else if control.value.is_some() {
            return Err("Device modal button witness cannot carry a popup value".into());
        }

        match (allowed_scope, binding_stage, &self.stage) {
            (
                AllowedModalScope::DismissNotice { .. } | AllowedModalScope::KeepPreferences { .. },
                ModalBindingScope::Button,
                DeviceContextModalStage::Button { target },
            ) if target == &control.fingerprint => Ok(()),
            (
                AllowedModalScope::SetReminderCategory { .. },
                ModalBindingScope::CategoryOpener {
                    anchor,
                    attempt_deadline_ms,
                },
                DeviceContextModalStage::CategoryOpener { target },
            ) => {
                anchor.validate()?;
                if anchor.allowed_scope != *allowed_scope
                    || anchor.process.pid != self.app.pid
                    || anchor.parent_window_id != pinned_parent_window_id
                    || anchor.parent_window_frame != self.parent.frame
                    || anchor.sheet_window_id != self.sheet.window.window_id
                    || anchor.sheet_frame != self.sheet.window.frame
                    || anchor.verified_source_sequence != self.verified_source_sequence
                    || anchor.verified_observed_ms != self.verified_observed_ms
                    || self.verified_observed_ms > *attempt_deadline_ms
                    || !device_fingerprint_matches_instance(
                        &control.fingerprint,
                        &anchor.popup_fingerprint,
                    )
                    || target != &control.fingerprint
                {
                    return Err(
                        "Device modal opener does not match its current anchored popup".into(),
                    );
                }
                Ok(())
            }
            (
                AllowedModalScope::SetReminderCategory { .. },
                ModalBindingScope::CategoryChoice { context, opened_by },
                DeviceContextModalStage::CategoryChoice {
                    opener: _,
                    menu,
                    menu_frame,
                    drawing_window,
                    items,
                },
            ) => {
                context.validate()?;
                opened_by.validate()?;
                let anchor = &context.opener;
                if anchor.allowed_scope != *allowed_scope
                    || anchor.process.pid != self.app.pid
                    || anchor.parent_window_id != pinned_parent_window_id
                    || anchor.parent_window_frame != self.parent.frame
                    || anchor.sheet_window_id != self.sheet.window.window_id
                    || anchor.sheet_frame != self.sheet.window.frame
                    || context.verified_source_sequence != self.verified_source_sequence
                    || context.verified_observed_ms != self.verified_observed_ms
                    || self.verified_observed_ms > opened_by.attempt_deadline_ms
                    || !device_fingerprint_matches_instance(
                        &control.fingerprint,
                        &anchor.popup_fingerprint,
                    )
                    || !device_fingerprint_matches_instance(menu, &context.menu_fingerprint)
                    || menu_frame != &context.menu_frame
                    || drawing_window.window_id != context.drawing_window.window_id
                    || drawing_window.owner_pid != context.drawing_window.owner_pid
                    || drawing_window.layer != context.drawing_window.layer
                    || drawing_window.frame != context.drawing_window.frame
                    || !self.sheet.window.frame.contains_rect(menu_frame)
                    || items.len() != context.items.len()
                {
                    return Err(
                        "Device modal menu does not match its fresh anchored choice context".into(),
                    );
                }
                for (actual, expected) in items.iter().zip(&context.items) {
                    validate_device_modal_fingerprint(&actual.fingerprint)?;
                    if !device_fingerprint_matches_instance(
                        &actual.fingerprint,
                        &expected.fingerprint,
                    ) || actual.label != normalize_label(&expected.label)
                        || actual.frame != expected.frame
                        || actual.direct_child != expected.direct_child
                        || actual.enabled != expected.enabled
                        || actual.in_view != expected.in_view
                    {
                        return Err(
                            "Device modal menu item differs from its exact current Source item"
                                .into(),
                        );
                    }
                }
                Ok(())
            }
            _ => Err("Device modal proof scope, stage, and native action do not match".into()),
        }
    }

    /// Pair the trusted Host semantic and source binding with this current
    /// Device witness. The caller passes the configured parent at higher
    /// layers; the native Device independently checks its startup window pin.
    pub fn binding_target_matches(
        &self,
        allowed_scope: &AllowedModalScope,
        binding_stage: &ModalBindingScope,
        binding: &super::ids::BindingRef,
        fingerprint: &InstanceFingerprint,
        display_frame: Rect,
    ) -> Result<bool, String> {
        self.validate_against_scope(allowed_scope, &self.parent.window_id, binding_stage)?;
        let control = self
            .controls
            .first()
            .ok_or("modal witness has no current binding target")?;
        Ok(binding.as_str() == modal_control_semantic(allowed_scope)?
            && device_fingerprint_matches_instance(&control.fingerprint, fingerprint)
            && control.frame == display_frame)
    }
}

fn validate_device_modal_fingerprint(fingerprint: &DeviceContextFingerprint) -> Result<(), String> {
    let bounded = |value: &str, limit: usize| {
        !value.is_empty() && value.len() <= limit && !value.chars().any(char::is_control)
    };
    if !bounded(&fingerprint.app, 256)
        || fingerprint.app_pid == 0
        || !bounded(&fingerprint.window_id, 256)
        || fingerprint.ancestor_roles.len() > super::binding::MAX_DEVICE_CONTEXT_ANCESTRY
        || fingerprint
            .ancestor_roles
            .iter()
            .any(|role| !bounded(role, 64))
        || !bounded(&fingerprint.role, 64)
        || fingerprint
            .subrole
            .as_ref()
            .is_some_and(|role| !bounded(role, 128))
        || fingerprint.group.as_ref().is_some_and(|group| {
            group.len() > 512
                || group.chars().any(char::is_control)
                || *group != normalize_label(group)
        })
        || fingerprint.label.len() > 512
        || fingerprint.label.chars().any(char::is_control)
        || fingerprint.label != normalize_label(&fingerprint.label)
        || fingerprint.sibling_index >= super::binding::MAX_DEVICE_CONTEXT_SIBLINGS as u32
        || fingerprint
            .frame
            .iter()
            .any(|value| !(-100_000..=100_000).contains(value))
        || fingerprint.frame[2] <= 0
        || fingerprint.frame[3] <= 0
    {
        return Err("Device modal fingerprint is invalid or unbounded".into());
    }
    Ok(())
}

fn valid_modal_window_id(window_id: &str) -> bool {
    validate_menu_id("modal window id", window_id).is_ok()
}

fn device_frame_matches_rect(frame: [i64; 4], rect: Rect) -> bool {
    frame
        == [
            rect.x.round() as i64,
            rect.y.round() as i64,
            rect.width.round() as i64,
            rect.height.round() as i64,
        ]
}

fn device_fingerprint_matches_instance(
    device: &DeviceContextFingerprint,
    source: &InstanceFingerprint,
) -> bool {
    source.scroll_container.is_none()
        && device.app == source.app
        && device.app_pid == source.app_pid
        && device.window_id == source.window_id
        && device.ancestor_roles == source.ancestor_roles
        && device.group == source.group
        && device.role == source.role
        && device.subrole == source.subrole
        && device.label == source.label
        && device.sibling_index == source.sibling_index
        && device.frame == source.frame
}

/// The exact popup actions allowed by a frozen modal scope. Generic menu
/// bindings intentionally remain unavailable for AXSheet descendants.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ModalBindingScope {
    Button,
    CategoryOpener {
        anchor: Box<ModalMenuAnchor>,
        attempt_deadline_ms: u64,
    },
    CategoryChoice {
        context: Box<ModalMenuContext>,
        opened_by: MenuOpeningRef,
    },
}

impl ModalBindingScope {
    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Button => Ok(()),
            Self::CategoryOpener {
                anchor,
                attempt_deadline_ms,
            } => {
                anchor.validate()?;
                if *attempt_deadline_ms <= anchor.verified_observed_ms {
                    return Err("modal menu opener deadline must follow its Source read".into());
                }
                Ok(())
            }
            Self::CategoryChoice { context, opened_by } => {
                context.validate()?;
                opened_by.validate()?;
                if opened_by.attempt_deadline_ms <= context.verified_observed_ms {
                    return Err(
                        "modal category-choice deadline must follow its current menu read".into(),
                    );
                }
                Ok(())
            }
        }
    }

    pub fn same_identity(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Button, Self::Button) => true,
            (
                Self::CategoryOpener {
                    anchor: a,
                    attempt_deadline_ms: a_deadline,
                },
                Self::CategoryOpener {
                    anchor: b,
                    attempt_deadline_ms: b_deadline,
                },
            ) => a.same_identity(b) && a_deadline == b_deadline,
            (
                Self::CategoryChoice {
                    context: a,
                    opened_by: a_opened,
                },
                Self::CategoryChoice {
                    context: b,
                    opened_by: b_opened,
                },
            ) => a == b && a_opened == b_opened,
            _ => false,
        }
    }

    pub fn attempt_deadline_ms(&self) -> Option<u64> {
        match self {
            Self::Button => None,
            Self::CategoryOpener {
                attempt_deadline_ms,
                ..
            } => Some(*attempt_deadline_ms),
            Self::CategoryChoice { opened_by, .. } => Some(opened_by.attempt_deadline_ms),
        }
    }

    pub fn current_source_sequence(&self) -> Option<u64> {
        match self {
            Self::Button => None,
            Self::CategoryOpener { anchor, .. } => Some(anchor.verified_source_sequence),
            Self::CategoryChoice { context, .. } => Some(context.verified_source_sequence),
        }
    }

    pub fn current_observed_ms(&self) -> Option<u64> {
        match self {
            Self::Button => None,
            Self::CategoryOpener { anchor, .. } => Some(anchor.verified_observed_ms),
            Self::CategoryChoice { context, .. } => Some(context.verified_observed_ms),
        }
    }
}

/// Exact finite choices visible in the fixed modal category popup, including
/// its current initial option. This is not a general-purpose menu allowlist.
pub fn modal_category_options(scope: &AllowedModalScope) -> Result<Vec<&'static str>, String> {
    let AllowedModalScope::SetReminderCategory { modal, .. } = scope else {
        return Err("modal category options require the reminder-category scope".into());
    };
    if modal == "Create reminder" {
        Ok(vec!["Other", "Personal", "Work"])
    } else if modal == "创建提醒" {
        Ok(vec!["其他", "个人", "工作"])
    } else {
        Err("modal category options require the exact frozen locale".into())
    }
}

/// The exact Host-registered semantic control behind each frozen public
/// modal scope. Unrecognized label combinations never receive a semantic id.
pub fn modal_control_semantic(scope: &AllowedModalScope) -> Result<&'static str, String> {
    scope.validate()?;
    match scope {
        AllowedModalScope::DismissNotice { modal, control, .. }
            if modal == "Session notice" && control == "Continue" =>
        {
            Ok("modal-session-notice-continue-en")
        }
        AllowedModalScope::DismissNotice { modal, control, .. }
            if modal == "会话提示" && control == "继续" =>
        {
            Ok("modal-session-notice-continue-zh")
        }
        AllowedModalScope::SetReminderCategory { modal, control, .. }
            if modal == "Create reminder" && control == "Reminder category" =>
        {
            Ok("modal-reminder-category-en")
        }
        AllowedModalScope::SetReminderCategory { modal, control, .. }
            if modal == "创建提醒" && control == "提醒类别" =>
        {
            Ok("modal-reminder-category-zh")
        }
        AllowedModalScope::KeepPreferences { modal, control, .. }
            if modal == "Confirm preferences" && control == "Keep current selection" =>
        {
            Ok("modal-confirm-preferences-keep-en")
        }
        AllowedModalScope::KeepPreferences { modal, control, .. }
            if modal == "确认偏好设置" && control == "保留当前选择" =>
        {
            Ok("modal-confirm-preferences-keep-zh")
        }
        _ => Err("modal scope does not match one registered control semantic".into()),
    }
}

/// Compile the current typed modal Source read into the value-only Device
/// witness. This does not create a generic sheet or menu witness.
pub fn compile_modal_device_context(
    snapshot: &StructureSnapshot,
    allowed_scope: &AllowedModalScope,
    binding_stage: &ModalBindingScope,
    pinned_parent_window_id: &str,
    now_ms: u64,
    max_age_ms: u64,
) -> Result<DeviceContextModalV1, String> {
    allowed_scope.validate()?;
    modal_control_semantic(allowed_scope)?;
    binding_stage.validate()?;
    if max_age_ms == 0
        || max_age_ms > 10_000
        || now_ms < snapshot.observed_ms
        || now_ms.saturating_sub(snapshot.observed_ms) >= max_age_ms
    {
        return Err("modal binding requires a fresh bounded Source read".into());
    }
    snapshot.validate()?;
    let source = snapshot
        .modal_context
        .as_ref()
        .ok_or("MODAL binding requires its exact current scoped Source context")?;
    source.validate_against_snapshot(snapshot)?;
    if source.allowed_scope != *allowed_scope || source.parent.window_id != pinned_parent_window_id
    {
        return Err("modal Source scope or parent differs from its trusted fixed profile".into());
    }

    match (binding_stage, &source.menu_stage) {
        (ModalBindingScope::Button, None)
            if !matches!(allowed_scope, AllowedModalScope::SetReminderCategory { .. }) => {}
        (
            ModalBindingScope::CategoryOpener { anchor, .. },
            Some(ModalSourceMenuStage::Anchor { anchor: current }),
        ) if anchor == current
            && matches!(allowed_scope, AllowedModalScope::SetReminderCategory { .. }) => {}
        (
            ModalBindingScope::CategoryChoice { context, .. },
            Some(ModalSourceMenuStage::Choice { context: current }),
        ) if context == current
            && matches!(allowed_scope, AllowedModalScope::SetReminderCategory { .. }) => {}
        _ => return Err("MODAL Source context differs from its exact requested stage".into()),
    }

    let parent_window = unique_window(snapshot, &source.parent.window_id)?;
    let sheet_window = unique_window(snapshot, &source.sheet.window_id)?;
    let control = source
        .controls
        .first()
        .ok_or("MODAL Source context has no exact current control")?;
    let target = source_object(snapshot, &control.instance_ref)?;
    let control_fingerprint = modal_device_fingerprint(&control.fingerprint);
    let stage = match binding_stage {
        ModalBindingScope::Button => DeviceContextModalStage::Button {
            target: control_fingerprint.clone(),
        },
        ModalBindingScope::CategoryOpener { .. } => DeviceContextModalStage::CategoryOpener {
            target: control_fingerprint.clone(),
        },
        ModalBindingScope::CategoryChoice { context, .. } => {
            DeviceContextModalStage::CategoryChoice {
                opener: modal_device_fingerprint(&context.opener.popup_fingerprint),
                menu: Box::new(modal_device_fingerprint(&context.menu_fingerprint)),
                menu_frame: context.menu_frame,
                drawing_window: DeviceContextDrawingWindow {
                    window_id: context.drawing_window.window_id,
                    owner_pid: context.drawing_window.owner_pid,
                    layer: context.drawing_window.layer,
                    frame: context.drawing_window.frame,
                },
                items: context
                    .items
                    .iter()
                    .map(|item| DeviceContextModalMenuItem {
                        fingerprint: modal_device_fingerprint(&item.fingerprint),
                        label: normalize_label(&item.label),
                        frame: item.frame,
                        direct_child: item.direct_child,
                        enabled: item.enabled,
                        in_view: item.in_view,
                    })
                    .collect(),
            }
        }
    };
    let compiled = DeviceContextModalV1 {
        stage,
        app: super::binding::DeviceContextApp {
            bundle_id: snapshot.app.bundle_id.clone(),
            pid: snapshot.app.pid,
        },
        parent: modal_device_window(parent_window),
        sheet: DeviceContextModalSheet {
            window: modal_device_window(sheet_window),
            parent_window_id: source.sheet.parent_window_id.clone(),
            ax_modal: source.sheet.ax_modal,
            focused: source.sheet.focused,
        },
        focused_window_id: source.focused_window_id.clone(),
        controls_complete: source.controls_complete,
        controls: source
            .controls
            .iter()
            .map(|control| DeviceContextModalControl {
                fingerprint: modal_device_fingerprint(&control.fingerprint),
                frame: control.frame,
                enabled: control.enabled,
                in_view: control.in_view,
                secure: control.secure,
                actions: control.actions.clone(),
                value: control.value.clone(),
            })
            .collect(),
        verified_source_sequence: source.verified_source_sequence,
        verified_observed_ms: source.verified_observed_ms,
    };
    compiled.validate_against_scope(allowed_scope, pinned_parent_window_id, binding_stage)?;
    if target.frame != control.frame
        || !target.in_view
        || target.secure
        || target.window_id != source.sheet.window_id
    {
        return Err("MODAL target differs from its current exact Source control".into());
    }
    Ok(compiled)
}

fn modal_device_window(window: &WindowInfo) -> super::binding::DeviceContextWindow {
    super::binding::DeviceContextWindow {
        window_id: window.window_id.clone(),
        title: window.title.as_deref().map(normalize_label),
        frame: window.frame,
        kind: window.kind,
        modal: window.modal,
        owner_bundle_id: window.owner_bundle_id.clone(),
    }
}

fn modal_device_fingerprint(fingerprint: &InstanceFingerprint) -> DeviceContextFingerprint {
    DeviceContextFingerprint {
        app: fingerprint.app.clone(),
        app_pid: fingerprint.app_pid,
        window_id: fingerprint.window_id.clone(),
        ancestor_roles: fingerprint.ancestor_roles.clone(),
        group: fingerprint.group.clone(),
        role: fingerprint.role.clone(),
        subrole: fingerprint.subrole.clone(),
        label: fingerprint.label.clone(),
        sibling_index: fingerprint.sibling_index,
        frame: fingerprint.frame,
    }
}

impl ModalSourceMenuStage {
    /// Narrow local validation used by the source context before it is paired
    /// with its exact StructureSnapshot object tree.
    pub fn validate_stage(&self, source: &ModalSourceContext) -> Result<(), String> {
        self.validate(source)
    }
}

/// Keep the expected source window layer explicit for source and Device
/// compilers without changing generic sheet admission.
pub const MODAL_PARENT_LAYER: LayerKind = LayerKind::Window;
pub const MODAL_SHEET_LAYER: LayerKind = LayerKind::Sheet;

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::desktop::binding::{
        BindingProof, BindingProofScope, DeviceContextWitness, derive_modal_binding_evidence,
    };
    use crate::desktop::device::{Observation, ObservationPurpose, SourceFreshness, SurfaceRef};
    use crate::desktop::domain::ExecutionDomain;
    use crate::desktop::ids::BindingRef;
    use crate::desktop::source::{
        AppIdentity, GlobalFocusObservation, ObjectIdentityContinuity, ObserverCoverage, UiObject,
    };
    use crate::desktop::task::{FrozenTaskProfile, ModalBackgroundPolicy};

    const APP_BUNDLE: &str = MODAL_FIXTURE_BUNDLE_ID;
    const PID: u32 = 42;
    const PARENT_WINDOW_ID: &str = "window-101";
    const SHEET_WINDOW_ID: &str = "window-102";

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

    fn scope(task_id: &str, seed: u32) -> AllowedModalScope {
        let task_index = match task_id {
            "MODAL-01" => 17,
            "MODAL-02" => 18,
            "MODAL-03" => 19,
            _ => panic!("unknown test profile"),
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

    fn is_chinese_scope(scope: &AllowedModalScope) -> bool {
        match scope {
            AllowedModalScope::DismissNotice { modal, .. }
            | AllowedModalScope::SetReminderCategory { modal, .. }
            | AllowedModalScope::KeepPreferences { modal, .. } => {
                modal != "Session notice"
                    && modal != "Create reminder"
                    && modal != "Confirm preferences"
            }
        }
    }

    fn process(pid: u32) -> KernelProcessIdentity {
        KernelProcessIdentity {
            pid,
            start_seconds: 123,
            start_micros: 456,
        }
    }

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    fn object_ref(id: &str) -> ObjectRef {
        ObjectRef::new(id).unwrap()
    }

    fn fingerprint(
        role: &str,
        label: &str,
        window_id: &str,
        ancestors: Vec<String>,
        frame: Rect,
        sibling_index: u32,
    ) -> InstanceFingerprint {
        InstanceFingerprint {
            app: APP_BUNDLE.into(),
            app_pid: PID,
            window_id: window_id.into(),
            ancestor_roles: ancestors,
            group: None,
            role: role.into(),
            subrole: None,
            label: normalize_label(label),
            sibling_index,
            frame: [
                frame.x.round() as i64,
                frame.y.round() as i64,
                frame.width.round() as i64,
                frame.height.round() as i64,
            ],
            scroll_container: None,
        }
    }

    fn category_choice_binding(source: &ModalSourceContext) -> ModalBindingScope {
        let Some(ModalSourceMenuStage::Choice { context }) = &source.menu_stage else {
            panic!("category choice helper requires a current menu context");
        };
        ModalBindingScope::CategoryChoice {
            context: context.clone(),
            opened_by: MenuOpeningRef {
                attempt_id: crate::desktop::ids::AttemptId::new("modal-attempt-1").unwrap(),
                intent_id: "modal-open-intent-1".into(),
                attempt_deadline_ms: 2_000,
            },
        }
    }

    fn proof_for_stage(
        snapshot: &StructureSnapshot,
        allowed_scope: &AllowedModalScope,
        binding_stage: ModalBindingScope,
    ) -> BindingProof {
        let evidence = derive_modal_binding_evidence(
            snapshot,
            allowed_scope,
            &binding_stage,
            PARENT_WINDOW_ID,
            snapshot.observed_ms + 100,
            2_000,
        )
        .expect("the exact scoped modal snapshot compiles into dedicated evidence");
        BindingProof {
            binding: BindingRef::new(modal_control_semantic(allowed_scope).unwrap()).unwrap(),
            instance: evidence.instance,
            snapshot_id: snapshot.snapshot_id.clone(),
            environment_revision: 1,
            layer_revision: 1,
            fingerprint: evidence.fingerprint,
            display_frame: evidence.display_frame,
            continuity: evidence.continuity,
            device_context: evidence.device_context,
            menu_scope: None,
            focus_scope: None,
            row_popup_scope: None,
            modal_scope: Some(evidence.modal_scope),
        }
    }

    fn modal_observation(
        purpose: ObservationPurpose,
        proof: BindingProof,
        source_sequence: u64,
        observed_ms: u64,
    ) -> Observation {
        let category_choice = purpose == ObservationPurpose::ModalCategoryChoice;
        Observation {
            observation_id: format!("modal-observation-{source_sequence}"),
            session_epoch: 2,
            surface: SurfaceRef {
                id: "main".into(),
                epoch: 2,
            },
            target_ref: proof.modal_target_semantic().unwrap().into(),
            clock_domain: "native/1/monotonic".into(),
            source_sequence,
            observed_ms,
            valid_until_ms: if category_choice { 1_800 } else { 800 },
            freshness: SourceFreshness::Verified,
            execution_domain: ExecutionDomain::ForegroundNative,
            purpose,
            binding_proof: Some(proof),
            owned_document_proof: None,
            dependencies: if category_choice {
                BTreeMap::from([
                    ("authorization".into(), 1),
                    ("binding".into(), 1),
                    ("focus".into(), 1),
                    ("geometry".into(), 1),
                    ("layer".into(), 1),
                    ("menu".into(), 1),
                ])
            } else {
                BTreeMap::from([
                    ("authorization".into(), 1),
                    ("binding".into(), 1),
                    ("focus".into(), 1),
                    ("geometry".into(), 1),
                    ("layer".into(), 1),
                ])
            },
        }
    }

    fn source_context(
        allowed_scope: AllowedModalScope,
        value_override: Option<&str>,
        with_anchor: bool,
    ) -> ModalSourceContext {
        let (control_label, role, action, value) = match &allowed_scope {
            AllowedModalScope::DismissNotice { control, .. }
            | AllowedModalScope::KeepPreferences { control, .. } => {
                (control.as_str(), "AXButton", AxActionName::Press, None)
            }
            AllowedModalScope::SetReminderCategory { control, .. } => (
                control.as_str(),
                "AXPopUpButton",
                AxActionName::ShowMenu,
                Some(value_override.unwrap_or_else(|| {
                    if is_chinese_scope(&allowed_scope) {
                        "其他"
                    } else {
                        "Other"
                    }
                })),
            ),
        };
        let process = process(PID);
        let parent_frame = rect(0.0, 0.0, 1000.0, 700.0);
        let sheet_frame = rect(100.0, 120.0, 500.0, 300.0);
        let control_frame = rect(250.0, 260.0, 220.0, 32.0);
        let parent_ref = object_ref("parent-ref");
        let sheet_ref = object_ref("sheet-ref");
        let control_ref = object_ref("control-ref");
        let control_fingerprint = fingerprint(
            role,
            control_label,
            SHEET_WINDOW_ID,
            vec!["AXWindow".into(), "AXSheet".into()],
            control_frame,
            0,
        );
        let control = ModalControlProjection {
            instance_ref: control_ref,
            fingerprint: control_fingerprint.clone(),
            label: control_label.into(),
            frame: control_frame,
            enabled: true,
            in_view: true,
            secure: false,
            actions: vec![action],
            value: value.map(|value| UiValue::Text(value.into())),
        };
        let session_id = "source-session-1".to_owned();
        let sequence = 10;
        let observed_ms = 100;
        let menu_stage = if with_anchor {
            match &allowed_scope {
                AllowedModalScope::SetReminderCategory { .. } => {
                    Some(ModalSourceMenuStage::Anchor {
                        anchor: Box::new(ModalMenuAnchor {
                            anchor_id: "modal-anchor-1".into(),
                            anchor_revision: 1,
                            allowed_scope: allowed_scope.clone(),
                            source_session_id: session_id.clone(),
                            session_epoch: 2,
                            process: process.clone(),
                            parent_window_id: PARENT_WINDOW_ID.into(),
                            parent_window_frame: parent_frame,
                            sheet_window_id: SHEET_WINDOW_ID.into(),
                            sheet_frame,
                            popup_fingerprint: control_fingerprint,
                            popup_frame: control_frame,
                            verified_source_sequence: sequence,
                            verified_observed_ms: observed_ms,
                            continuity: MenuAnchorContinuity::ObservedLifetime,
                        }),
                    })
                }
                _ => None,
            }
        } else {
            None
        };
        ModalSourceContext {
            allowed_scope,
            source_session_id: session_id,
            session_epoch: 2,
            process,
            parent: ModalParentWindow {
                instance_ref: parent_ref,
                window_id: PARENT_WINDOW_ID.into(),
                frame: parent_frame,
                z_index: 1,
            },
            sheet: ModalSheetWindow {
                instance_ref: sheet_ref,
                window_id: SHEET_WINDOW_ID.into(),
                parent_window_id: PARENT_WINDOW_ID.into(),
                frame: sheet_frame,
                z_index: 0,
                ax_modal: ModalAxModalState::Absent,
                focused: true,
            },
            focused_window_id: SHEET_WINDOW_ID.into(),
            controls_complete: true,
            controls: vec![control],
            menu_stage,
            verified_source_sequence: sequence,
            verified_observed_ms: observed_ms,
        }
    }

    fn source_snapshot(
        context: Option<ModalSourceContext>,
        completion: Option<ModalCompletionContext>,
    ) -> StructureSnapshot {
        let mut objects = Vec::new();
        let mut windows = Vec::new();
        let app = AppIdentity {
            bundle_id: APP_BUNDLE.into(),
            name: "Interaction Fixture".into(),
            pid: PID,
        };
        let (focused_window_id, sequence, observed_ms) = if let Some(modal) = &context {
            let parent_frame = modal.parent.frame;
            let sheet_frame = modal.sheet.frame;
            windows.extend([
                WindowInfo {
                    window_id: modal.parent.window_id.clone(),
                    title: None,
                    frame: parent_frame,
                    z_index: modal.parent.z_index,
                    kind: LayerKind::Window,
                    modal: false,
                    owner_bundle_id: APP_BUNDLE.into(),
                },
                WindowInfo {
                    window_id: modal.sheet.window_id.clone(),
                    title: Some(match &modal.allowed_scope {
                        AllowedModalScope::DismissNotice { modal, .. }
                        | AllowedModalScope::SetReminderCategory { modal, .. }
                        | AllowedModalScope::KeepPreferences { modal, .. } => modal.clone(),
                    }),
                    frame: sheet_frame,
                    z_index: modal.sheet.z_index,
                    kind: LayerKind::Sheet,
                    modal: true,
                    owner_bundle_id: APP_BUNDLE.into(),
                },
            ]);
            objects.push(UiObject {
                instance_ref: modal.parent.instance_ref.clone(),
                parent: None,
                window_id: modal.parent.window_id.clone(),
                role: "AXWindow".into(),
                subrole: Some("AXStandardWindow".into()),
                title: None,
                description: None,
                value: None,
                enabled: true,
                focused: false,
                frame: parent_frame,
                actions: vec![],
                ax_action_names: None,
                in_view: true,
                group: None,
                secure: false,
                scroll: None,
                identity_continuity: ObjectIdentityContinuity::ReadScoped,
            });
            objects.push(UiObject {
                instance_ref: modal.sheet.instance_ref.clone(),
                parent: Some(modal.parent.instance_ref.clone()),
                window_id: modal.sheet.window_id.clone(),
                role: "AXSheet".into(),
                subrole: None,
                title: Some(match &modal.allowed_scope {
                    AllowedModalScope::DismissNotice { modal, .. }
                    | AllowedModalScope::SetReminderCategory { modal, .. }
                    | AllowedModalScope::KeepPreferences { modal, .. } => modal.clone(),
                }),
                description: None,
                value: None,
                enabled: true,
                focused: true,
                frame: sheet_frame,
                actions: vec![],
                ax_action_names: None,
                in_view: true,
                group: None,
                secure: false,
                scroll: None,
                identity_continuity: ObjectIdentityContinuity::ReadScoped,
            });
            let control = &modal.controls[0];
            let category_popup = matches!(
                &modal.allowed_scope,
                AllowedModalScope::SetReminderCategory { .. }
            );
            objects.push(UiObject {
                instance_ref: control.instance_ref.clone(),
                parent: Some(modal.sheet.instance_ref.clone()),
                window_id: modal.sheet.window_id.clone(),
                role: control.fingerprint.role.clone(),
                subrole: control.fingerprint.subrole.clone(),
                title: if category_popup {
                    match control.value.as_ref() {
                        Some(UiValue::Text(value)) => Some(value.clone()),
                        _ => None,
                    }
                } else {
                    Some(control.label.clone())
                },
                description: category_popup.then(|| control.label.clone()),
                value: control.value.clone(),
                enabled: control.enabled,
                focused: false,
                frame: control.frame,
                actions: control.actions.clone(),
                ax_action_names: None,
                in_view: control.in_view,
                group: None,
                secure: control.secure,
                scroll: None,
                identity_continuity: ObjectIdentityContinuity::ReadScoped,
            });
            if let Some(ModalSourceMenuStage::Choice { context }) = &modal.menu_stage {
                objects.push(UiObject {
                    instance_ref: context.menu_instance_ref.clone(),
                    parent: Some(control.instance_ref.clone()),
                    window_id: modal.sheet.window_id.clone(),
                    role: "AXMenu".into(),
                    subrole: None,
                    title: None,
                    description: None,
                    value: None,
                    enabled: true,
                    focused: false,
                    frame: context.menu_frame,
                    actions: vec![],
                    ax_action_names: None,
                    in_view: true,
                    group: None,
                    secure: false,
                    scroll: None,
                    identity_continuity: ObjectIdentityContinuity::ReadScoped,
                });
                for item in &context.items {
                    objects.push(UiObject {
                        instance_ref: item.instance_ref.clone(),
                        parent: Some(context.menu_instance_ref.clone()),
                        window_id: modal.sheet.window_id.clone(),
                        role: "AXMenuItem".into(),
                        subrole: None,
                        title: Some(item.label.clone()),
                        description: None,
                        value: None,
                        enabled: item.enabled,
                        focused: false,
                        frame: item.frame,
                        actions: vec![],
                        ax_action_names: None,
                        in_view: item.in_view,
                        group: None,
                        secure: false,
                        scroll: None,
                        identity_continuity: ObjectIdentityContinuity::ReadScoped,
                    });
                }
            }
            (
                modal.focused_window_id.clone(),
                modal.verified_source_sequence,
                modal.verified_observed_ms,
            )
        } else if let Some(result) = &completion {
            match &result.result {
                ModalCompletionResult::Closed {
                    parent_window_id,
                    parent_window_frame,
                    parent_z_index,
                    focused_window_id,
                    ..
                } => {
                    windows.push(WindowInfo {
                        window_id: parent_window_id.clone(),
                        title: None,
                        frame: *parent_window_frame,
                        z_index: *parent_z_index,
                        kind: LayerKind::Window,
                        modal: false,
                        owner_bundle_id: APP_BUNDLE.into(),
                    });
                    objects.push(UiObject {
                        instance_ref: object_ref("parent-ref"),
                        parent: None,
                        window_id: parent_window_id.clone(),
                        role: "AXWindow".into(),
                        subrole: Some("AXStandardWindow".into()),
                        title: None,
                        description: None,
                        value: None,
                        enabled: true,
                        focused: true,
                        frame: *parent_window_frame,
                        actions: vec![],
                        ax_action_names: None,
                        in_view: true,
                        group: None,
                        secure: false,
                        scroll: None,
                        identity_continuity: ObjectIdentityContinuity::ReadScoped,
                    });
                    (
                        focused_window_id.clone(),
                        result.verified_source_sequence,
                        result.verified_observed_ms,
                    )
                }
                ModalCompletionResult::CategoryReadback { .. } => {
                    panic!("category readback snapshot requires its current modal context")
                }
            }
        } else {
            panic!("a test snapshot requires modal evidence");
        };
        StructureSnapshot {
            snapshot_id: crate::desktop::ids::RequestId::new("modal-snapshot-1").unwrap(),
            session_epoch: 2,
            surface: SurfaceRef {
                id: "main".into(),
                epoch: 2,
            },
            clock_domain: "native/1/monotonic".into(),
            identity_boundary: None,
            frame_ref: None,
            source_sequence: sequence,
            observed_ms,
            app: app.clone(),
            windows,
            global_focus: GlobalFocusObservation {
                app: ObservationFact::Known { value: app },
                window_id: ObservationFact::Known {
                    value: focused_window_id,
                },
            },
            target_context: None,
            complete: false,
            incomplete_reason: Some("modal-scoped test read".into()),
            observer_coverage: ObserverCoverage::for_projected_objects(&objects),
            objects,
            menu_anchors: vec![],
            menu_context: None,
            focus_context: None,
            window_context: None,
            modal_context: context,
            modal_completion_context: completion,
            modal_parent_activation_context: None,
            row_revisit: None,
            table_viewports: vec![],
            table_scope_search: None,
            owned_document_evidence: None,
            owned_untitled_document_evidence: None,
        }
    }

    fn menu_context(scope: AllowedModalScope) -> ModalSourceContext {
        let mut source = source_context(scope.clone(), None, true);
        let ModalSourceMenuStage::Anchor { anchor } = source.menu_stage.take().unwrap() else {
            panic!("category scope must have an opener anchor");
        };
        source.verified_source_sequence = anchor.verified_source_sequence + 1;
        source.verified_observed_ms = anchor.verified_observed_ms + 10;
        let options = modal_category_options(&scope).unwrap();
        let menu_frame = rect(230.0, 300.0, 250.0, 100.0);
        let mut menu_ancestors = anchor.popup_fingerprint.ancestor_roles.clone();
        menu_ancestors.push(anchor.popup_fingerprint.role.clone());
        let menu_fingerprint = fingerprint(
            "AXMenu",
            "",
            &anchor.sheet_window_id,
            menu_ancestors.clone(),
            menu_frame,
            0,
        );
        let mut item_ancestors = menu_ancestors;
        item_ancestors.push("AXMenu".into());
        let items = options
            .iter()
            .enumerate()
            .map(|(index, label)| {
                let frame = rect(240.0, 310.0 + index as f64 * 25.0, 230.0, 24.0);
                ModalMenuItemProjection {
                    instance_ref: object_ref(&format!("menu-item-{index}")),
                    fingerprint: fingerprint(
                        "AXMenuItem",
                        label,
                        &anchor.sheet_window_id,
                        item_ancestors.clone(),
                        frame,
                        index as u32,
                    ),
                    label: (*label).into(),
                    frame,
                    direct_child: true,
                    enabled: true,
                    in_view: true,
                }
            })
            .collect();
        let context = ModalMenuContext {
            context_id: "modal-menu-context-1".into(),
            opener: *anchor,
            source_session_id: source.source_session_id.clone(),
            menu_instance_ref: object_ref("menu-ref"),
            menu_fingerprint,
            menu_frame,
            drawing_window: MenuDrawingWindow {
                window_id: 88,
                owner_pid: PID,
                layer: 101,
                frame: menu_frame,
            },
            items,
            verified_source_sequence: source.verified_source_sequence,
            verified_observed_ms: source.verified_observed_ms,
        };
        source.menu_stage = Some(ModalSourceMenuStage::Choice {
            context: Box::new(context),
        });
        source
    }

    #[test]
    fn source_context_matches_all_six_frozen_modal_profiles() {
        for task_id in ["MODAL-01", "MODAL-02", "MODAL-03"] {
            for seed in [1, 2] {
                let profile = profile(task_id, seed);
                let scope = scope(task_id, seed);
                assert!(scope.validate_for_profile(&profile).is_ok());
                let context = source_context(scope, None, true);
                assert!(context.validate().is_ok(), "{task_id} seed {seed}");
            }
        }
    }

    #[test]
    fn modal_semantics_and_binding_proofs_are_exact_for_all_six_profiles() {
        let expected_semantics = [
            ("MODAL-01", 1, "modal-session-notice-continue-zh"),
            ("MODAL-01", 2, "modal-session-notice-continue-en"),
            ("MODAL-02", 1, "modal-reminder-category-en"),
            ("MODAL-02", 2, "modal-reminder-category-zh"),
            ("MODAL-03", 1, "modal-confirm-preferences-keep-zh"),
            ("MODAL-03", 2, "modal-confirm-preferences-keep-en"),
        ];
        for (task_id, seed, expected_semantic) in expected_semantics {
            let frozen = profile(task_id, seed);
            let allowed = scope(task_id, seed);
            assert!(allowed.validate_for_profile(&frozen).is_ok());
            assert_eq!(modal_control_semantic(&allowed).unwrap(), expected_semantic);

            if task_id == "MODAL-02" {
                let opener_source = source_context(allowed.clone(), None, true);
                let ModalSourceMenuStage::Anchor { anchor } =
                    opener_source.menu_stage.as_ref().unwrap()
                else {
                    panic!("category opening must have its exact current popup anchor");
                };
                let opener_stage = ModalBindingScope::CategoryOpener {
                    anchor: anchor.clone(),
                    attempt_deadline_ms: 900,
                };
                let opener_snapshot = source_snapshot(Some(opener_source), None);
                let opener = proof_for_stage(&opener_snapshot, &allowed, opener_stage);
                assert!(opener.supports_modal_category_open());
                assert!(!opener.supports_modal_button());
                assert!(!opener.supports_modal_category_choice());

                let choice_source = menu_context(allowed.clone());
                let choice_stage = category_choice_binding(&choice_source);
                let choice_snapshot = source_snapshot(Some(choice_source), None);
                let choice = proof_for_stage(&choice_snapshot, &allowed, choice_stage);
                assert!(choice.supports_modal_category_choice());
                assert!(!choice.supports_modal_button());
                assert!(!choice.supports_modal_category_open());
                assert!(!choice.supports_native_input());
                assert!(!choice.device_context.supports_native_input());
                assert!(!choice.device_context.supports_execution_domain(
                    crate::desktop::domain::ExecutionDomain::ForegroundNative
                ));
                let AllowedModalScope::SetReminderCategory { desired, .. } = &allowed else {
                    unreachable!()
                };
                let expected_point = match &choice.device_context {
                    DeviceContextWitness::ModalSheetV1 { context } => {
                        let DeviceContextModalStage::CategoryChoice { items, .. } = &context.stage
                        else {
                            unreachable!()
                        };
                        items
                            .iter()
                            .find(|item| {
                                item.label == normalize_label(desired)
                                    && item.enabled
                                    && item.in_view
                            })
                            .map(|item| item.frame.center())
                    }
                    _ => unreachable!(),
                };
                assert!(expected_point.is_some());
                assert_eq!(choice.modal_category_choice_point(), expected_point);
                assert!(serde_json::to_vec(&choice).unwrap().len() < 8 * 1024);
            } else {
                let button_source = source_context(allowed.clone(), None, false);
                let button_snapshot = source_snapshot(Some(button_source), None);
                let button = proof_for_stage(&button_snapshot, &allowed, ModalBindingScope::Button);
                assert!(button.supports_modal_button());
                assert!(!button.supports_modal_category_open());
                assert!(!button.supports_modal_category_choice());
                assert!(!button.supports_native_input());
                assert!(!button.device_context.supports_native_input());
            }
        }
    }

    #[test]
    fn modal_menu_stage_source_epochs_must_match_the_observation_session() {
        let allowed = scope("MODAL-02", 1);
        let opener_source = source_context(allowed.clone(), None, true);
        let ModalSourceMenuStage::Anchor { anchor } = opener_source.menu_stage.as_ref().unwrap()
        else {
            unreachable!()
        };
        let anchor = anchor.clone();
        let opener_proof = proof_for_stage(
            &source_snapshot(Some(opener_source), None),
            &allowed,
            ModalBindingScope::CategoryOpener {
                anchor: anchor.clone(),
                attempt_deadline_ms: 900,
            },
        );
        let valid_open =
            modal_observation(ObservationPurpose::ModalCategoryOpen, opener_proof, 10, 100);
        assert!(valid_open.validate().is_ok());
        let mut wrong_open_epoch = valid_open;
        wrong_open_epoch.session_epoch += 1;
        assert!(wrong_open_epoch.validate().is_err());

        let choice_source = menu_context(allowed.clone());
        let choice_stage = category_choice_binding(&choice_source);
        let choice_proof = proof_for_stage(
            &source_snapshot(Some(choice_source), None),
            &allowed,
            choice_stage,
        );
        let valid_choice = modal_observation(
            ObservationPurpose::ModalCategoryChoice,
            choice_proof,
            11,
            110,
        );
        assert!(valid_choice.validate().is_ok());
        let mut wrong_choice_epoch = valid_choice;
        wrong_choice_epoch.session_epoch += 1;
        assert!(wrong_choice_epoch.validate().is_err());
    }

    #[test]
    fn modal_binding_rejects_cross_profile_scope_and_stage_reuse() {
        let english = scope("MODAL-02", 1);
        let source = source_context(english.clone(), None, true);
        let ModalSourceMenuStage::Anchor { anchor } = source.menu_stage.as_ref().unwrap() else {
            unreachable!()
        };
        let stage = ModalBindingScope::CategoryOpener {
            anchor: anchor.clone(),
            attempt_deadline_ms: 900,
        };
        let snapshot = source_snapshot(Some(source), None);
        let proof = proof_for_stage(&snapshot, &english, stage);
        assert!(proof.validate().is_ok());

        let mut wrong_stage = proof.clone();
        wrong_stage.modal_scope = Some(ModalBindingScope::Button);
        assert!(wrong_stage.validate().is_err());

        let mut wrong_profile = proof;
        let chinese = scope("MODAL-02", 2);
        wrong_profile.continuity.scope = BindingProofScope::ModalV1 {
            allowed_scope: chinese,
        };
        assert!(wrong_profile.validate().is_err());
    }

    #[test]
    fn modal_source_rejects_stale_provenance_extra_controls_and_wrong_window() {
        let valid_scope = scope("MODAL-01", 2);
        let mut stale_epoch = source_context(valid_scope.clone(), None, true);
        stale_epoch.session_epoch = 0;
        assert!(stale_epoch.validate().is_err());

        let mut stale_sequence = source_context(valid_scope.clone(), None, true);
        stale_sequence.verified_source_sequence = 0;
        assert!(stale_sequence.validate().is_err());

        let mut wrong_pid = source_context(valid_scope.clone(), None, true);
        wrong_pid.process.pid += 1;
        assert!(wrong_pid.validate().is_err());

        let mut extra_control = source_context(valid_scope.clone(), None, true);
        extra_control
            .controls
            .push(extra_control.controls[0].clone());
        assert!(extra_control.validate().is_err());

        let mut incomplete_census = source_context(valid_scope.clone(), None, true);
        incomplete_census.controls_complete = false;
        assert!(incomplete_census.validate().is_err());

        let mut mismatched_window = source_context(valid_scope, None, true);
        mismatched_window.sheet.window_id = "replacement-sheet".into();
        assert!(mismatched_window.validate().is_err());
    }

    #[test]
    fn modal_snapshot_rejects_stale_sequence_and_replaced_current_read_references() {
        let scope = scope("MODAL-01", 2);
        let context = source_context(scope.clone(), None, true);
        let mut stale = source_snapshot(Some(context.clone()), None);
        stale
            .modal_context
            .as_mut()
            .unwrap()
            .verified_source_sequence += 1;
        assert!(stale.validate().is_err());

        let mut replaced = source_snapshot(Some(context), None);
        replaced.modal_context.as_mut().unwrap().parent.instance_ref = object_ref("missing-parent");
        assert!(replaced.validate().is_err());
    }

    #[test]
    fn category_popup_fingerprint_uses_exact_description_and_keeps_observed_title() {
        let scope = scope("MODAL-02", 1);
        let context = source_context(scope.clone(), Some("Other"), true);
        let mut snapshot = source_snapshot(Some(context), None);
        {
            let popup = snapshot
                .objects
                .iter_mut()
                .find(|object| object.role == "AXPopUpButton")
                .unwrap();
            // Source retains AX's actual title/value rather than rewriting it
            // to the task's control label. The typed fingerprint alone uses
            // the frozen description for identity.
            popup.title = Some("Other".into());
            popup.description = Some("Reminder category".into());
        }

        assert!(snapshot.validate().is_ok());
        assert_eq!(
            snapshot
                .objects
                .iter()
                .find(|object| object.role == "AXPopUpButton")
                .unwrap()
                .title
                .as_deref(),
            Some("Other")
        );
        assert_eq!(
            snapshot.modal_context.as_ref().unwrap().controls[0]
                .fingerprint
                .label,
            "reminder category"
        );
    }

    #[test]
    fn category_popup_fingerprint_rejects_wrong_description_title_and_value() {
        let scope = scope("MODAL-02", 1);
        let context = source_context(scope.clone(), Some("Other"), true);

        let mut wrong_description = source_snapshot(Some(context.clone()), None);
        let popup = wrong_description
            .objects
            .iter_mut()
            .find(|object| object.role == "AXPopUpButton")
            .unwrap();
        popup.title = Some("Other".into());
        popup.description = Some("A different control".into());
        assert!(wrong_description.validate().is_err());

        let mut arbitrary_title = source_snapshot(Some(context.clone()), None);
        let popup = arbitrary_title
            .objects
            .iter_mut()
            .find(|object| object.role == "AXPopUpButton")
            .unwrap();
        popup.title = Some("Unrelated title".into());
        popup.description = Some("Reminder category".into());
        assert!(arbitrary_title.validate().is_err());

        let mut mismatched_title_value = source_snapshot(Some(context.clone()), None);
        let popup = mismatched_title_value
            .objects
            .iter_mut()
            .find(|object| object.role == "AXPopUpButton")
            .unwrap();
        popup.title = Some("Personal".into());
        popup.description = Some("Reminder category".into());
        assert!(mismatched_title_value.validate().is_err());

        let mut unapproved_value = source_snapshot(Some(context), None);
        let popup = unapproved_value
            .objects
            .iter_mut()
            .find(|object| object.role == "AXPopUpButton")
            .unwrap();
        popup.title = Some("A new value".into());
        popup.description = Some("Reminder category".into());
        popup.value = Some(UiValue::Text("A new value".into()));
        assert!(unapproved_value.validate().is_err());
    }

    #[test]
    fn category_menu_stage_is_fresh_finite_and_direct_child_only() {
        let scope = scope("MODAL-02", 1);
        let source = menu_context(scope.clone());
        assert!(source.validate().is_ok());
        let snapshot = source_snapshot(Some(source.clone()), None);
        assert!(snapshot.validate().is_ok());

        let mut wrong_choice = source;
        let Some(ModalSourceMenuStage::Choice { context }) = &mut wrong_choice.menu_stage else {
            panic!("menu context must be a choice stage");
        };
        context.items[0].label = "Unrelated choice".into();
        context.items[0].fingerprint.label = normalize_label("Unrelated choice");
        assert!(context.validate().is_err());

        let mut stale_menu = menu_context(scope);
        if let Some(ModalSourceMenuStage::Choice { context }) = &mut stale_menu.menu_stage {
            context.verified_source_sequence = context.opener.verified_source_sequence;
        }
        assert!(stale_menu.validate().is_err());
    }

    #[test]
    fn completion_is_read_only_and_requires_exact_fresh_result() {
        let scope = scope("MODAL-01", 2);
        let completion = ModalCompletionContext {
            allowed_scope: scope.clone(),
            source_session_id: "source-session-1".into(),
            session_epoch: 2,
            process: process(PID),
            result: ModalCompletionResult::Closed {
                parent_window_id: PARENT_WINDOW_ID.into(),
                parent_window_frame: rect(0.0, 0.0, 1000.0, 700.0),
                parent_z_index: 0,
                focused_window_id: PARENT_WINDOW_ID.into(),
                matching_sheet_absent: true,
                background_policy: ModalBackgroundPolicy::Unchanged,
            },
            verified_source_sequence: 11,
            verified_observed_ms: 110,
        };
        assert!(completion.validate().is_ok());
        let wire = serde_json::to_value(&completion).unwrap();
        assert_eq!(wire["result"]["kind"], "closed");
        assert!(wire["result"].get("target").is_none());
        assert!(wire["result"].get("action").is_none());
        assert!(wire["result"].get("stage").is_none());
        assert!(
            source_snapshot(None, Some(completion.clone()))
                .validate()
                .is_ok()
        );

        let mut false_absence = completion.clone();
        if let ModalCompletionResult::Closed {
            matching_sheet_absent,
            ..
        } = &mut false_absence.result
        {
            *matching_sheet_absent = false;
        }
        assert!(false_absence.validate().is_err());

        let mut wrong_policy = completion;
        if let ModalCompletionResult::Closed {
            background_policy, ..
        } = &mut wrong_policy.result
        {
            *background_policy = ModalBackgroundPolicy::ReadOnly;
        }
        assert!(wrong_policy.validate().is_err());
    }

    #[test]
    fn category_completion_requires_exact_fresh_value_readback() {
        let scope = scope("MODAL-02", 1);
        let AllowedModalScope::SetReminderCategory { desired, .. } = &scope else {
            unreachable!()
        };
        let mut context = source_context(scope.clone(), Some(desired), false);
        context.verified_source_sequence = 12;
        context.verified_observed_ms = 120;
        let completion = ModalCompletionContext {
            allowed_scope: scope.clone(),
            source_session_id: context.source_session_id.clone(),
            session_epoch: context.session_epoch,
            process: context.process.clone(),
            result: ModalCompletionResult::CategoryReadback {
                parent_window_id: context.parent.window_id.clone(),
                parent_window_frame: context.parent.frame,
                sheet_window_id: context.sheet.window_id.clone(),
                sheet_frame: context.sheet.frame,
                focused_window_id: context.sheet.window_id.clone(),
                control_label: "Reminder category".into(),
                value: desired.clone(),
            },
            verified_source_sequence: context.verified_source_sequence,
            verified_observed_ms: context.verified_observed_ms,
        };
        assert!(completion.validate().is_ok());
        assert!(
            source_snapshot(Some(context.clone()), Some(completion.clone()))
                .validate()
                .is_ok()
        );

        let mut wrong_value = completion;
        if let ModalCompletionResult::CategoryReadback { value, .. } = &mut wrong_value.result {
            *value = "Other".into();
        }
        assert!(wrong_value.validate().is_err());
    }

    /// Emit actual Source-compiler products for the Device's full native probe
    /// request budget test. This is deliberately ignored unless explicitly
    /// selected with `MODAL_FIXTURES_JSON=1`; it is not a production fixture
    /// API and does not bypass any proof validation.
    #[test]
    #[ignore = "explicit fixture export only: MODAL_FIXTURES_JSON=1"]
    fn export_modal_binding_fixtures() {
        assert!(
            std::env::var("MODAL_FIXTURES_JSON").is_ok_and(|value| value == "1"),
            "set MODAL_FIXTURES_JSON=1 to emit modal binding fixtures"
        );

        let mut fixtures = Vec::new();
        let representative_profiles = [
            ("MODAL-01", 2), // English
            ("MODAL-01", 1), // Chinese
            ("MODAL-02", 1), // English, Personal
            ("MODAL-02", 2), // Chinese, Work
            ("MODAL-03", 2), // English
            ("MODAL-03", 1), // Chinese
        ];
        for (task_id, seed) in representative_profiles {
            let allowed = scope(task_id, seed);
            assert!(
                allowed
                    .validate_for_profile(&profile(task_id, seed))
                    .is_ok(),
                "export fixture must match its frozen profile: {task_id} seed {seed}"
            );
            match &allowed {
                AllowedModalScope::SetReminderCategory { .. } => {
                    let opener_source = source_context(allowed.clone(), None, true);
                    let ModalSourceMenuStage::Anchor { anchor } =
                        opener_source.menu_stage.as_ref().unwrap()
                    else {
                        panic!("category profile must compile its exact opener stage");
                    };
                    let opener_stage = ModalBindingScope::CategoryOpener {
                        anchor: anchor.clone(),
                        attempt_deadline_ms: 2_000,
                    };
                    let opener_snapshot = source_snapshot(Some(opener_source), None);
                    let opener = proof_for_stage(&opener_snapshot, &allowed, opener_stage);
                    assert!(opener.supports_modal_category_open());
                    fixtures.push(serde_json::json!({
                        "profile": {
                            "task_id": task_id,
                            "seed": seed,
                            "locale": if is_chinese_scope(&allowed) { "zh" } else { "en" },
                        },
                        "stage": "category_open",
                        "purpose": crate::desktop::device::ObservationPurpose::ModalCategoryOpen,
                        "target_ref": opener.binding.as_str(),
                        "source_observed_ms": opener_snapshot.observed_ms,
                        "source_sequence": opener_snapshot.source_sequence,
                        "deadline_ms": 2_000,
                        "proof": opener,
                    }));

                    let choice_source = menu_context(allowed.clone());
                    let choice_stage = category_choice_binding(&choice_source);
                    let choice_snapshot = source_snapshot(Some(choice_source), None);
                    let choice = proof_for_stage(&choice_snapshot, &allowed, choice_stage);
                    assert!(choice.supports_modal_category_choice());
                    fixtures.push(serde_json::json!({
                        "profile": {
                            "task_id": task_id,
                            "seed": seed,
                            "locale": if is_chinese_scope(&allowed) { "zh" } else { "en" },
                        },
                        "stage": "category_choice",
                        "purpose": crate::desktop::device::ObservationPurpose::ModalCategoryChoice,
                        "target_ref": choice.binding.as_str(),
                        "source_observed_ms": choice_snapshot.observed_ms,
                        "source_sequence": choice_snapshot.source_sequence,
                        "deadline_ms": 2_000,
                        "proof": choice,
                    }));
                }
                _ => {
                    let button_source = source_context(allowed.clone(), None, false);
                    let button_snapshot = source_snapshot(Some(button_source), None);
                    let button =
                        proof_for_stage(&button_snapshot, &allowed, ModalBindingScope::Button);
                    assert!(button.supports_modal_button());
                    fixtures.push(serde_json::json!({
                        "profile": {
                            "task_id": task_id,
                            "seed": seed,
                            "locale": if is_chinese_scope(&allowed) { "zh" } else { "en" },
                        },
                        "stage": "button",
                        "purpose": crate::desktop::device::ObservationPurpose::ModalButton,
                        "target_ref": button.binding.as_str(),
                        "source_observed_ms": button_snapshot.observed_ms,
                        "source_sequence": button_snapshot.source_sequence,
                        "deadline_ms": serde_json::Value::Null,
                        "proof": button,
                    }));
                }
            }
        }
        assert_eq!(fixtures.len(), 8, "six locale profiles yield eight stages");
        let encoded = serde_json::to_string(&fixtures).unwrap();
        println!("MODAL_FIXTURES_JSON={encoded}");
    }
}
