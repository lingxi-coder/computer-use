//! Narrow Source evidence for the fixed LIST-01 away/home revisit.
//!
//! This contract describes an exact registered pair of page radios in the
//! same read as a complete local table census. It never upgrades a partial
//! `StructureSnapshot` to globally complete and is not, by itself, input
//! authority.

use std::collections::BTreeSet;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::device::SurfaceRef;
use super::ids::{ObjectRef, RequestId};
use super::row::RowColumnCondition;
use super::source::{
    AxActionName, LayerKind, SourceIdentityBoundary, SourceWindowContext, StructureSnapshot,
    Rect, UiObject, UiValue,
};
use super::table_scope::TableScopeSearchState;
use super::task::{ExpectedValue, RowContainerRole, RowTargetSpec, ScopedUiRevisit, TargetSpec};

const MVP_FIXTURE_BUNDLE: &str = "com.lingxi.computer-user.mvp-fixture";
const MAX_ROW_REVISIT_NAVIGATION_NODES: u8 = 64;

/// One Host-registered LIST-01 variant. The profile fixes the table scope and
/// bilingual page-radio pair; the row value remains the user's frozen row
/// selector and carries no live Source identity.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RowRevisitScope {
    /// Closed profile id, currently `list01-saved-views-{en,zh}-v1`.
    #[schemars(length(min = 1, max = 64))]
    pub profile_id: String,
    pub target: RowTargetSpec,
    /// Host-derived endpoints. Validation requires the exact bilingual pair
    /// belonging to `profile_id`.
    pub revisit: ScopedUiRevisit,
}

impl RowRevisitScope {
    pub fn list01_saved_views_en(target: RowTargetSpec) -> Result<Self, String> {
        Self::for_profile("list01-saved-views-en-v1", target)
    }

    pub fn list01_saved_views_zh(target: RowTargetSpec) -> Result<Self, String> {
        Self::for_profile("list01-saved-views-zh-v1", target)
    }

    fn for_profile(profile_id: &str, target: RowTargetSpec) -> Result<Self, String> {
        let (home, away) = match profile_id {
            "list01-saved-views-en-v1" => (
                page_target("page-settings", "Settings"),
                page_target("page-overview", "Overview"),
            ),
            "list01-saved-views-zh-v1" => (
                page_target("page-settings-zh", "设置"),
                page_target("page-overview-zh", "概览"),
            ),
            _ => return Err("row revisit profile is not registered".into()),
        };
        let scope = Self {
            profile_id: profile_id.into(),
            target,
            revisit: ScopedUiRevisit { home, away },
        };
        scope.validate()?;
        Ok(scope)
    }

    pub fn validate(&self) -> Result<(), String> {
        self.target.validate()?;
        self.revisit.validate()?;
        let (outer, inner, header, home_semantic, home_label, away_semantic, away_label) =
            match self.profile_id.as_str() {
                "list01-saved-views-en-v1" => (
                    "Preferences content",
                    "Saved views",
                    "Entry",
                    "page-settings",
                    "Settings",
                    "page-overview",
                    "Overview",
                ),
                "list01-saved-views-zh-v1" => (
                    "偏好设置内容",
                    "已保存视图",
                    "条目",
                    "page-settings-zh",
                    "设置",
                    "page-overview-zh",
                    "概览",
                ),
                _ => return Err("row revisit profile is not registered".into()),
            };
        if self.target.table_scope.scroll_path.len() != 2
            || self.target.table_scope.scroll_path[0].role != RowContainerRole::AxScrollArea
            || self.target.table_scope.scroll_path[0].label != outer
            || self.target.table_scope.scroll_path[1].role != RowContainerRole::AxScrollArea
            || self.target.table_scope.scroll_path[1].label != inner
            || self.target.table_scope.column_headers.len() != 1
            || self.target.table_scope.column_headers[0].as_str() != header
            || self.target.conditions.len() != 1
            || self.target.conditions[0].column_name != header
            || !matches!(
                &self.target.conditions[0].value,
                ExpectedValue::Text { value } if !value.trim().is_empty()
            )
        {
            return Err("row revisit target differs from the exact LIST-01 table profile".into());
        }
        if !endpoint_matches(&self.revisit.home, home_semantic, home_label)
            || !endpoint_matches(&self.revisit.away, away_semantic, away_label)
        {
            return Err("row revisit endpoints differ from the exact registered page pair".into());
        }
        Ok(())
    }
}

fn page_target(semantic: &str, label: &str) -> TargetSpec {
    TargetSpec {
        semantic_target: super::ids::SemanticTargetRef::new(semantic)
            .expect("fixed row revisit semantics are valid"),
        label: label.into(),
        group: None,
        role_hint: Some("AXRadioButton".into()),
        row: None,
    }
}

fn endpoint_matches(target: &TargetSpec, semantic: &str, label: &str) -> bool {
    target.semantic_target.as_str() == semantic
        && target.label == label
        && target.role_hint.as_deref() == Some("AXRadioButton")
        && target.group.is_none()
        && target.row.is_none()
}

/// The current page established by the two registered page-radio values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RowRevisitPage {
    Home,
    Away,
}

/// One exact, profile-fixed page transition derived from a fresh row-revisit
/// projection. This is separate from generic target binding and input authority.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RowRevisitTransition {
    HomeToAway,
    AwayToHome,
}

/// Same-read proof input for one dedicated LIST-01 navigation action. The
/// Engine must still enforce the Root phase and completed prior receipts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RowRevisitNavigationProof {
    pub profile_id: String,
    pub target: RowTargetSpec,
    pub transition: RowRevisitTransition,
    pub from_page: RowRevisitPage,
    pub to_page: RowRevisitPage,
    pub navigation_target: TargetSpec,
    pub target_instance_ref: ObjectRef,
    /// Exact same-read rectangle of the destination radio. This is a point
    /// proposal only; Device still re-reads the actual direct-child census.
    pub navigation_frame: Rect,
    /// Both page refs and the bounded closure are retained so the Device
    /// witness can be compiled from this exact snapshot without a generic
    /// BindingReducer path.
    pub home_instance_ref: ObjectRef,
    pub away_instance_ref: ObjectRef,
    pub navigation_census: RowRevisitNavigationCensus,
    pub read: RowRevisitReadIdentity,
}

/// Producer attestation that it fully enumerated the actual AXWindow's direct
/// children in one stable read. `scanned_nodes` counts those children,
/// excluding the root itself. The page-radio references must have that exact
/// AXWindow as their parent in the accompanying snapshot; any truncation,
/// reparenting, or extra radio prevents an admissible projection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RowRevisitNavigationCensus {
    pub complete: bool,
    #[schemars(range(min = 2, max = 64))]
    pub scanned_nodes: u8,
    #[schemars(range(min = 1, max = 1))]
    pub matching_home: u8,
    #[schemars(range(min = 1, max = 1))]
    pub matching_away: u8,
    #[schemars(range(min = 2, max = 2))]
    pub radio_controls: u8,
    #[schemars(range(min = 0, max = 0))]
    pub secure_nodes: u8,
}

impl RowRevisitNavigationCensus {
    pub fn validate(&self) -> Result<(), String> {
        if !self.complete
            || !(2..=MAX_ROW_REVISIT_NAVIGATION_NODES).contains(&self.scanned_nodes)
            || self.matching_home != 1
            || self.matching_away != 1
            || self.radio_controls != 2
            || self.secure_nodes != 0
        {
            return Err("row revisit navigation census is incomplete or ambiguous".into());
        }
        Ok(())
    }
}

/// Exact identity of the Source read that reported the navigation pair.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RowRevisitReadIdentity {
    pub snapshot_id: RequestId,
    #[schemars(range(min = 1))]
    pub session_epoch: u64,
    pub surface: SurfaceRef,
    #[schemars(length(min = 1, max = 256))]
    pub clock_domain: String,
    #[schemars(range(min = 1))]
    pub source_sequence: u64,
    #[schemars(range(min = 0))]
    pub observed_ms: u64,
    pub identity_boundary: SourceIdentityBoundary,
    /// The normal-window context carries Source session, kernel process birth,
    /// window identity, geometry, and this read's source stamps.
    pub window: SourceWindowContext,
}

/// Same-read bounded census of the two exact, registered LIST-01 page radios.
/// The referenced objects must also exist uniquely in `StructureSnapshot`;
/// that enclosing snapshot remains globally partial when its row subtree was
/// omitted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RowRevisitSourceProjection {
    #[schemars(length(min = 1, max = 64))]
    pub profile_id: String,
    pub target: RowTargetSpec,
    pub read: RowRevisitReadIdentity,
    pub navigation_census: RowRevisitNavigationCensus,
    pub home_instance_ref: ObjectRef,
    pub away_instance_ref: ObjectRef,
    pub current_page: RowRevisitPage,
}

impl RowRevisitSourceProjection {
    /// Validate the Source-owned local navigation census against the exact
    /// frozen profile and current snapshot. The Home stage additionally needs
    /// the selected row's complete local table census; the Away stage is a
    /// navigation-only observation and remains valid when that table is
    /// absent from the current page. Neither stage grants a Device permit.
    pub fn validate_for_scope(
        &self,
        scope: &RowRevisitScope,
        snapshot: &StructureSnapshot,
    ) -> Result<(), String> {
        scope.validate()?;
        self.navigation_census.validate()?;
        if self.profile_id != scope.profile_id || self.target != scope.target {
            return Err("row revisit projection differs from its frozen Host scope".into());
        }
        let read = &self.read;
        if read.snapshot_id != snapshot.snapshot_id
            || read.session_epoch != snapshot.session_epoch
            || read.surface != snapshot.surface
            || read.clock_domain != snapshot.clock_domain
            || read.source_sequence != snapshot.source_sequence
            || read.observed_ms != snapshot.observed_ms
            || snapshot.identity_boundary.as_ref() != Some(&read.identity_boundary)
            || snapshot.session_epoch == 0
            || snapshot.source_sequence == 0
            || snapshot.observed_ms > 9_007_199_254_740_991
            || read.surface.id.trim().is_empty()
            || read.surface.id.len() > 256
            || read.surface.id.chars().any(char::is_control)
            || read.surface.epoch != snapshot.session_epoch
            || read.clock_domain.trim().is_empty()
            || read.clock_domain.len() > 256
            || read.clock_domain.chars().any(char::is_control)
            || snapshot.app.pid == 0
            || snapshot.app.pid > i32::MAX as u32
        {
            return Err("row revisit projection has stale or foreign Source read identity".into());
        }
        read.identity_boundary.validate()?;
        read.window.validate()?;
        if snapshot
            .window_context
            .as_ref()
            .is_some_and(|context| context != &read.window)
            || read.window.session_epoch != snapshot.session_epoch
            || read.window.verified_source_sequence != snapshot.source_sequence
            || read.window.verified_observed_ms != snapshot.observed_ms
            || read.window.process.pid != snapshot.app.pid
            || snapshot.app.bundle_id != MVP_FIXTURE_BUNDLE
            || snapshot.global_focus.known_window_for_app(&snapshot.app)
                != Some(read.window.origin_window_id.as_str())
        {
            return Err("row revisit projection is outside its current app/window read".into());
        }

        let matching_windows: Vec<_> = snapshot
            .windows
            .iter()
            .filter(|window| window.window_id == read.window.origin_window_id)
            .collect();
        let [window] = matching_windows.as_slice() else {
            return Err("row revisit projection has no unique current window".into());
        };
        if window.kind != LayerKind::Window
            || window.modal
            || window.owner_bundle_id != snapshot.app.bundle_id
            || window.frame != read.window.origin_window_frame
            || snapshot.windows.iter().any(|candidate| candidate.modal)
            || snapshot.modal_context.is_some()
            || snapshot.modal_completion_context.is_some()
            || snapshot.modal_parent_activation_context.is_some()
        {
            return Err("row revisit projection requires its exact normal app window".into());
        }

        let search = if let Some(search) = snapshot.table_scope_search.as_ref() {
            if search.requested_scope != scope.target.table_scope
                || search.process_id != snapshot.app.pid
                || search.window_id != read.window.origin_window_id
            {
                return Err(
                    "row revisit projection has a mismatched table-scope observation".into(),
                );
            }
            search.validate_against_snapshot(snapshot)?;
            Some(search)
        } else {
            None
        };

        let roots: Vec<_> = snapshot
            .objects
            .iter()
            .filter(|object| {
                object.window_id == read.window.origin_window_id
                    && object.role == "AXWindow"
                    && object.parent.is_none()
            })
            .collect();
        let [root] = roots.as_slice() else {
            return Err("row revisit projection requires one actual window root".into());
        };
        if root.subrole.as_deref() != Some("AXStandardWindow")
            || root.frame != window.frame
            || !root.in_view
            || root.secure
        {
            return Err("row revisit projection has an invalid normal-window root".into());
        }

        let (home_label, away_label) = profile_labels(&scope.profile_id)?;
        let home = unique_page_radio(
            snapshot,
            &read.window.origin_window_id,
            &root.instance_ref,
            &self.home_instance_ref,
            home_label,
            &window.frame,
        )?;
        let away = unique_page_radio(
            snapshot,
            &read.window.origin_window_id,
            &root.instance_ref,
            &self.away_instance_ref,
            away_label,
            &window.frame,
        )?;
        if home.instance_ref == away.instance_ref {
            return Err("row revisit projection reused one radio for both pages".into());
        }
        let direct_children: Vec<_> = snapshot
            .objects
            .iter()
            .filter(|object| {
                object.window_id == read.window.origin_window_id
                    && object.parent.as_ref() == Some(&root.instance_ref)
            })
            .collect();
        if direct_children.len() != usize::from(self.navigation_census.scanned_nodes) {
            return Err(
                "row revisit navigation census differs from projected direct children".into(),
            );
        }
        let mut direct_refs = BTreeSet::new();
        for child in &direct_children {
            if !direct_refs.insert(child.instance_ref.clone()) {
                return Err(
                    "row revisit navigation census contains duplicate child identities".into(),
                );
            }
        }
        let actual_direct_radios = direct_children
            .iter()
            .filter(|object| object.role == "AXRadioButton")
            .count();
        let actual_secure_nodes = direct_children
            .iter()
            .filter(|object| object.secure)
            .count();
        if actual_direct_radios != usize::from(self.navigation_census.radio_controls)
            || actual_secure_nodes != usize::from(self.navigation_census.secure_nodes)
        {
            return Err("row revisit navigation census differs from projected controls".into());
        }
        let home_selected = match home.value.as_ref() {
            Some(UiValue::Bool(selected)) => *selected,
            _ => return Err("row revisit home radio has no actual Boolean value".into()),
        };
        let away_selected = match away.value.as_ref() {
            Some(UiValue::Bool(selected)) => *selected,
            _ => return Err("row revisit away radio has no actual Boolean value".into()),
        };
        let current_page = match (home_selected, away_selected) {
            (true, false) => RowRevisitPage::Home,
            (false, true) => RowRevisitPage::Away,
            _ => return Err("row revisit page radios do not identify one current page".into()),
        };
        if current_page != self.current_page {
            return Err("row revisit current-page claim differs from the same-read radios".into());
        }

        if self.current_page == RowRevisitPage::Home {
            let search = search.ok_or("row revisit Home requires a same-read table census")?;
            if !matches!(&search.state, TableScopeSearchState::Complete) {
                return Err("row revisit Home requires a complete table census".into());
            }
            let candidate = search
                .unique_candidate()
                .ok_or("row revisit Home requires one exact table candidate")?;
            validate_selected_row(scope, snapshot, candidate)?;
        }
        Ok(())
    }

    /// Recover the closed registered scope from this projection and validate
    /// it against the same Source snapshot. This is used by the enclosing
    /// `StructureSnapshot` validator; Engine still compares it with its frozen
    /// Host scope before consuming it.
    pub fn validate_for_embedded_profile(&self, snapshot: &StructureSnapshot) -> Result<(), String> {
        let scope = match self.profile_id.as_str() {
            "list01-saved-views-en-v1" => {
                RowRevisitScope::list01_saved_views_en(self.target.clone())?
            }
            "list01-saved-views-zh-v1" => {
                RowRevisitScope::list01_saved_views_zh(self.target.clone())?
            }
            _ => return Err("row revisit projection has an unregistered profile".into()),
        };
        self.validate_for_scope(&scope, snapshot)
    }

    /// Produce the only permitted next page transition from the current page
    /// after independently revalidating the frozen scope and this exact read.
    pub fn transition_for_current_page(
        &self,
        scope: &RowRevisitScope,
        snapshot: &StructureSnapshot,
    ) -> Result<RowRevisitNavigationProof, String> {
        self.validate_for_scope(scope, snapshot)?;
        let (transition, from_page, to_page, navigation_target, target_instance_ref) =
            match self.current_page {
                RowRevisitPage::Home => (
                    RowRevisitTransition::HomeToAway,
                    RowRevisitPage::Home,
                    RowRevisitPage::Away,
                    scope.revisit.away.clone(),
                    self.away_instance_ref.clone(),
                ),
                RowRevisitPage::Away => (
                    RowRevisitTransition::AwayToHome,
                    RowRevisitPage::Away,
                    RowRevisitPage::Home,
                    scope.revisit.home.clone(),
                    self.home_instance_ref.clone(),
                ),
            };
        let navigation_frame = match self.current_page {
            RowRevisitPage::Home => snapshot
                .objects
                .iter()
                .find(|object| object.instance_ref == self.away_instance_ref)
                .map(|object| object.frame),
            RowRevisitPage::Away => snapshot
                .objects
                .iter()
                .find(|object| object.instance_ref == self.home_instance_ref)
                .map(|object| object.frame),
        }
        .ok_or("row revisit destination radio disappeared from the validated snapshot")?;
        Ok(RowRevisitNavigationProof {
            profile_id: self.profile_id.clone(),
            target: self.target.clone(),
            transition,
            from_page,
            to_page,
            navigation_target,
            target_instance_ref,
            navigation_frame,
            home_instance_ref: self.home_instance_ref.clone(),
            away_instance_ref: self.away_instance_ref.clone(),
            navigation_census: self.navigation_census,
            read: self.read.clone(),
        })
    }
}

fn profile_labels(profile_id: &str) -> Result<(&'static str, &'static str), String> {
    match profile_id {
        "list01-saved-views-en-v1" => Ok(("Settings", "Overview")),
        "list01-saved-views-zh-v1" => Ok(("设置", "概览")),
        _ => Err("row revisit profile is not registered".into()),
    }
}

fn unique_page_radio<'a>(
    snapshot: &'a StructureSnapshot,
    window_id: &str,
    window_root: &ObjectRef,
    expected_ref: &ObjectRef,
    expected_label: &str,
    window_frame: &super::source::Rect,
) -> Result<&'a UiObject, String> {
    let matching: Vec<_> = snapshot
        .objects
        .iter()
        .filter(|object| {
            object.window_id == window_id
                && object.role == "AXRadioButton"
                && object.title.as_deref().or(object.description.as_deref()) == Some(expected_label)
        })
        .collect();
    let [object] = matching.as_slice() else {
        return Err("row revisit page radio is missing or ambiguous in the current window".into());
    };
    if &object.instance_ref != expected_ref
        || object.parent.as_ref() != Some(window_root)
        || object.secure
        || !object.enabled
        || !object.in_view
        || object.scroll.is_some()
        || object.group.is_some()
        || !object.frame.valid_bounded()
        || !window_frame.contains_rect(&object.frame)
        || !object.actions.contains(&AxActionName::Press)
        || !matches!(object.value.as_ref(), Some(UiValue::Bool(_)))
    {
        return Err("row revisit page radio failed its same-read eligibility checks".into());
    }
    Ok(object)
}

fn validate_selected_row(
    scope: &RowRevisitScope,
    snapshot: &StructureSnapshot,
    candidate: &super::table_scope::TableScopeCandidate,
) -> Result<(), String> {
    let mut viewports = snapshot
        .table_viewports
        .iter()
        .filter(|viewport| viewport.table_instance_ref == candidate.table_instance_ref);
    let viewport = viewports
        .next()
        .ok_or("row revisit table has no same-read viewport")?;
    if viewports.next().is_some()
        || viewport.process_id != snapshot.app.pid
        || !viewport.visible_rows_complete
        || !viewport.columns_complete
        || viewport.visible_rows.is_empty()
        || viewport.visible_rows.len() > 256
    {
        return Err("row revisit Home requires one complete same-read table viewport".into());
    }
    let conditions: Vec<_> = scope
        .target
        .conditions
        .iter()
        .map(|condition| {
            let value = match &condition.value {
                ExpectedValue::Bool { value } => UiValue::Bool(*value),
                ExpectedValue::Text { value } => UiValue::Text(value.clone()),
                ExpectedValue::Number { value } => UiValue::Number(*value as f64),
            };
            Ok(RowColumnCondition {
                column_name: condition.column_name.clone(),
                value,
            })
        })
        .collect::<Result<_, String>>()?;
    let mut selected_row = None;
    for row in &viewport.visible_rows {
        if !row.cells_complete
            || row.parent_instance_ref != candidate.table_instance_ref
            || !row.frame.valid_bounded()
            || !viewport.table_frame.contains_rect(&row.frame)
            || !row.frame.intersects(&viewport.viewport_frame)
        {
            return Err("row revisit table has incomplete or invalid visible-row coverage".into());
        }
        let mut matches_conditions = true;
        for condition in &conditions {
            let cells: Vec<_> = row
                .cells
                .iter()
                .filter(|cell| {
                    cell.column_header.as_deref() == Some(condition.column_name.as_str())
                })
                .collect();
            let [cell] = cells.as_slice() else {
                return Err("row revisit row has missing or duplicate selector cells".into());
            };
            let Some(value) = cell.value.as_ref() else {
                return Err("row revisit selector cell value is unavailable".into());
            };
            if !ui_values_equal(value, &condition.value) {
                matches_conditions = false;
            }
        }
        if matches_conditions && selected_row.replace(row).is_some() {
            return Err("row revisit selector matches multiple visible rows".into());
        }
    }
    let row = selected_row.ok_or("row revisit selector has no visible matching row")?;
    if row.instance_ref.is_none()
        || !viewport.viewport_frame.contains_rect(&row.frame)
        || row.selected != Some(true)
    {
        return Err(
            "row revisit requires the frozen row to be selected in this Source read".into(),
        );
    }
    Ok(())
}

fn ui_values_equal(actual: &UiValue, expected: &UiValue) -> bool {
    match (actual, expected) {
        (UiValue::Number(left), UiValue::Number(right)) => left == right,
        _ => actual == expected,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn source_snapshot() -> StructureSnapshot {
        let mut wire: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
        )))
        .expect("synthetic scoped row source parses");
        wire["table_scope_search"]["requested_scope"]["scroll_path"][1]["label"] =
            Value::String("已保存视图".into());
        wire["table_scope_search"]["requested_scope"]["column_headers"] =
            serde_json::json!(["条目"]);
        wire["table_scope_search"]["candidates"][0]["scroll_path"][1]["label"] =
            Value::String("已保存视图".into());
        wire["table_scope_search"]["candidates"][0]["column_headers"] = serde_json::json!(["条目"]);
        for object in wire["objects"].as_array_mut().unwrap() {
            if object["role"] == "AXScrollArea" && object["description"] == "归档" {
                object["description"] = Value::String("已保存视图".into());
            }
        }
        let viewport = &mut wire["table_viewports"][0];
        viewport["columns"][0]["header"] = Value::String("条目".into());
        for (index, row) in viewport["visible_rows"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .enumerate()
        {
            row["selected"] = Value::Bool(index == 0);
            for cell in row["cells"].as_array_mut().unwrap() {
                cell["column_header"] = Value::String("条目".into());
                if index == 0 {
                    cell["value"] = serde_json::json!({
                        "type": "text", "value": "季度回顾 01"
                    });
                }
            }
        }
        serde_json::from_value(wire).expect("the LIST-01 synthetic Source snapshot is valid")
    }

    fn scope() -> RowRevisitScope {
        RowRevisitScope::list01_saved_views_zh(RowTargetSpec {
            table_scope: super::super::task::RowTableScope {
                scroll_path: vec![
                    super::super::task::RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "偏好设置内容".into(),
                    },
                    super::super::task::RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "已保存视图".into(),
                    },
                ],
                column_headers: vec!["条目".into()],
            },
            conditions: vec![super::super::task::RowColumnConditionSpec {
                column_name: "条目".into(),
                value: ExpectedValue::Text {
                    value: "季度回顾 01".into(),
                },
            }],
        })
        .unwrap()
    }

    fn projection(
        scope: &RowRevisitScope,
        snapshot: &StructureSnapshot,
    ) -> RowRevisitSourceProjection {
        let window = snapshot.window_context.clone().unwrap();
        let home = snapshot
            .objects
            .iter()
            .find(|object| object.title.as_deref() == Some("设置"))
            .unwrap();
        let away = snapshot
            .objects
            .iter()
            .find(|object| object.title.as_deref() == Some("概览"))
            .unwrap();
        let window_root = home
            .parent
            .as_ref()
            .expect("synthetic page radio has a window-root parent");
        RowRevisitSourceProjection {
            profile_id: scope.profile_id.clone(),
            target: scope.target.clone(),
            read: RowRevisitReadIdentity {
                snapshot_id: snapshot.snapshot_id.clone(),
                session_epoch: snapshot.session_epoch,
                surface: snapshot.surface.clone(),
                clock_domain: snapshot.clock_domain.clone(),
                source_sequence: snapshot.source_sequence,
                observed_ms: snapshot.observed_ms,
                identity_boundary: snapshot.identity_boundary.clone().unwrap(),
                window,
            },
            navigation_census: RowRevisitNavigationCensus {
                complete: true,
                scanned_nodes: u8::try_from(
                    snapshot
                        .objects
                        .iter()
                        .filter(|object| object.parent.as_ref() == Some(window_root))
                        .count(),
                )
                .expect("synthetic window direct-child count fits the bounded census"),
                matching_home: 1,
                matching_away: 1,
                radio_controls: 2,
                secure_nodes: 0,
            },
            home_instance_ref: home.instance_ref.clone(),
            away_instance_ref: away.instance_ref.clone(),
            current_page: RowRevisitPage::Home,
        }
    }

    #[test]
    fn list01_row_revisit_scope_freezes_exact_bilingual_page_pair() {
        let scope = scope();
        assert!(scope.validate().is_ok());
        assert_eq!(scope.revisit.home.label, "设置");
        assert_eq!(scope.revisit.away.label, "概览");
        let mut wrong = scope.clone();
        wrong.revisit.away = page_target("page-settings-zh", "设置");
        assert!(wrong.validate().is_err());
        wrong = scope;
        wrong.target.table_scope.column_headers = vec!["状态".into()];
        assert!(wrong.validate().is_err());
    }

    #[test]
    fn row_revisit_navigation_census_is_closed_and_bounded() {
        let valid = RowRevisitNavigationCensus {
            complete: true,
            scanned_nodes: 2,
            matching_home: 1,
            matching_away: 1,
            radio_controls: 2,
            secure_nodes: 0,
        };
        assert!(valid.validate().is_ok());

        let mut invalid = valid;
        invalid.complete = false;
        assert!(invalid.validate().is_err());
        invalid = valid;
        invalid.scanned_nodes = MAX_ROW_REVISIT_NAVIGATION_NODES + 1;
        assert!(invalid.validate().is_err());
        invalid = valid;
        invalid.scanned_nodes = 1;
        assert!(invalid.validate().is_err());
        invalid = valid;
        invalid.matching_home = 2;
        assert!(invalid.validate().is_err());
        invalid = valid;
        invalid.matching_away = 0;
        assert!(invalid.validate().is_err());
        invalid = valid;
        invalid.radio_controls = 3;
        assert!(invalid.validate().is_err());
        invalid = valid;
        invalid.secure_nodes = 1;
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn list01_projection_is_current_exact_read_and_selected_row_only() {
        let scope = scope();
        let snapshot = source_snapshot();
        let projection = projection(&scope, &snapshot);
        assert!(projection.validate_for_scope(&scope, &snapshot).is_ok());

        let mut stale = projection.clone();
        stale.read.source_sequence += 1;
        assert!(stale.validate_for_scope(&scope, &snapshot).is_err());

        let mut wrong_page = projection.clone();
        wrong_page.current_page = RowRevisitPage::Away;
        assert!(wrong_page.validate_for_scope(&scope, &snapshot).is_err());

        let mut unselected = snapshot.clone();
        unselected.table_viewports[0].visible_rows[0].selected = Some(false);
        assert!(projection.validate_for_scope(&scope, &unselected).is_err());
    }

    #[test]
    fn list01_away_projection_does_not_require_the_table_to_be_present() {
        let scope = scope();
        let mut away = source_snapshot();
        let mut away_projection = projection(&scope, &away);
        away.window_context = None;
        away.table_scope_search = None;
        away.table_viewports.clear();
        away.complete = false;
        away.incomplete_reason = Some("the current page has no LIST-01 table projection".into());
        for object in &mut away.objects {
            if object.role == "AXRadioButton" {
                let label = object.title.as_deref().or(object.description.as_deref());
                object.value = Some(UiValue::Bool(label == Some("概览")));
            }
        }
        away_projection.current_page = RowRevisitPage::Away;
        assert!(away_projection.validate_for_scope(&scope, &away).is_ok());

        let mut home_projection = away_projection;
        home_projection.current_page = RowRevisitPage::Home;
        assert!(home_projection.validate_for_scope(&scope, &away).is_err());
    }

    #[test]
    fn list01_projection_rejects_ambiguous_or_ineligible_page_radios() {
        let scope = scope();
        let snapshot = source_snapshot();
        let projection = projection(&scope, &snapshot);

        let mut duplicate = snapshot.clone();
        let mut extra = duplicate
            .objects
            .iter()
            .find(|object| object.instance_ref == projection.home_instance_ref)
            .unwrap()
            .clone();
        extra.instance_ref = ObjectRef::new("duplicate-home-radio").unwrap();
        duplicate.objects.push(extra);
        duplicate.observer_coverage.covered_objects += 1;
        assert!(projection.validate_for_scope(&scope, &duplicate).is_err());

        let mut disabled = snapshot.clone();
        disabled
            .objects
            .iter_mut()
            .find(|object| object.instance_ref == projection.away_instance_ref)
            .unwrap()
            .enabled = false;
        assert!(projection.validate_for_scope(&scope, &disabled).is_err());

        let mut no_press = snapshot.clone();
        no_press
            .objects
            .iter_mut()
            .find(|object| object.instance_ref == projection.away_instance_ref)
            .unwrap()
            .actions
            .clear();
        assert!(projection.validate_for_scope(&scope, &no_press).is_err());

        let mut offscreen = snapshot.clone();
        offscreen
            .objects
            .iter_mut()
            .find(|object| object.instance_ref == projection.away_instance_ref)
            .unwrap()
            .in_view = false;
        assert!(projection.validate_for_scope(&scope, &offscreen).is_err());

        let mut secure = snapshot.clone();
        let away = secure
            .objects
            .iter_mut()
            .find(|object| object.instance_ref == projection.away_instance_ref)
            .unwrap();
        away.secure = true;
        away.value = None;
        assert!(projection.validate_for_scope(&scope, &secure).is_err());

        let mut not_bool = snapshot;
        not_bool
            .objects
            .iter_mut()
            .find(|object| object.instance_ref == projection.away_instance_ref)
            .unwrap()
            .value = Some(UiValue::Text("Overview".into()));
        assert!(projection.validate_for_scope(&scope, &not_bool).is_err());
    }

    #[test]
    fn list01_projection_requires_the_exact_window_root_ancestry_and_child_count() {
        let scope = scope();
        let snapshot = source_snapshot();
        let projection = projection(&scope, &snapshot);

        let mut nested_radio = snapshot.clone();
        let navigation_group = nested_radio
            .objects
            .iter()
            .find(|object| {
                object.role == "AXScrollArea" && object.description.as_deref() == Some("已保存视图")
            })
            .unwrap()
            .instance_ref
            .clone();
        let away = nested_radio
            .objects
            .iter_mut()
            .find(|object| object.instance_ref == projection.away_instance_ref)
            .unwrap();
        away.parent = Some(navigation_group);
        let mut nested_projection = projection.clone();
        nested_projection.navigation_census.scanned_nodes -= 1;
        assert!(nested_projection
            .validate_for_scope(&scope, &nested_radio)
            .is_err());

        let mut count_mismatch = projection.clone();
        count_mismatch.navigation_census.scanned_nodes += 1;
        assert!(count_mismatch
            .validate_for_scope(&scope, &snapshot)
            .is_err());
    }
}
