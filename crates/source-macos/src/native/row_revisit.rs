//! LIST-01 Source-side attachment of trusted read identity to the helper's
//! bounded navigation census. Away-page projections remain valid without a
//! table census; Home projections are checked against the exact local table
//! census by the interaction contract.

use interaction_contracts::desktop::ids::ObjectRef;
use interaction_contracts::desktop::row_revisit::{
    RowRevisitNavigationCensus, RowRevisitPage, RowRevisitReadIdentity, RowRevisitScope,
    RowRevisitSourceProjection,
};
use interaction_contracts::desktop::source::{SourceWindowContext, StructureSnapshot};
use interaction_contracts::desktop::task::RowTargetSpec;
use serde::{Deserialize, Serialize};

/// Raw facts emitted by the native helper before Source attaches its own
/// request, window, process, identity-registry, and clock provenance.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct NativeRowRevisitProjection {
    pub profile_id: String,
    pub target: RowTargetSpec,
    pub navigation_census: RowRevisitNavigationCensus,
    pub home_instance_ref: String,
    pub away_instance_ref: String,
    pub current_page: RowRevisitPage,
    /// Native same-read normal-window facts before Source applies trusted
    /// stream sequence and observation-time normalization.
    pub window: SourceWindowContext,
}

/// Complete the raw Source projection using only provenance already attached
/// to this exact snapshot and the active watch registry. A missing raw census,
/// identity boundary, or normal-window context remains an error; this helper
/// never infers identity from UI labels and never upgrades global completeness.
pub(crate) fn attach_trusted_read_identity(
    raw: NativeRowRevisitProjection,
    scope: &RowRevisitScope,
    trusted_source_session_id: &str,
    trusted_process: &interaction_contracts::desktop::source::KernelProcessIdentity,
    expected_window_id: &str,
    raw_finished_unix_ms: Option<u64>,
    snapshot: &StructureSnapshot,
) -> Result<RowRevisitSourceProjection, String> {
    scope.validate()?;
    if raw.profile_id != scope.profile_id || raw.target != scope.target {
        return Err("native row revisit projection differs from the configured Host scope".into());
    }
    raw.navigation_census.validate()?;
    if trusted_source_session_id.trim().is_empty()
        || trusted_source_session_id.len() > 256
        || trusted_source_session_id.chars().any(char::is_control)
    {
        return Err("row revisit has no previously trusted Source session identity".into());
    }
    let identity_boundary = snapshot
        .identity_boundary
        .clone()
        .ok_or("row revisit has no Source identity-registry boundary")?;
    identity_boundary.validate()?;
    let mut window: SourceWindowContext = raw.window;
    window.validate()?;
    if window.source_session_id != trusted_source_session_id
        || window.source_session_id.trim().is_empty()
        || window.source_session_id.len() > 256
        || window.source_session_id.chars().any(char::is_control)
        || &window.process != trusted_process
        || expected_window_id.trim().is_empty()
        || expected_window_id.len() > 256
        || expected_window_id.chars().any(char::is_control)
        || window.origin_window_id != expected_window_id
        || window.session_epoch != snapshot.session_epoch
        || window.process.pid != snapshot.app.pid
        || window.verified_source_sequence != snapshot.source_sequence
        || raw_finished_unix_ms.is_none_or(|finished| {
            finished == 0 || window.verified_observed_ms != finished
        })
        || snapshot.source_sequence == 0
        || snapshot.observed_ms == 0
    {
        return Err("row revisit raw window does not match its trusted Source session, process, window, or read".into());
    }
    // The native WindowContext is raw read data. Source—not that payload—owns
    // the normalized observation sequence and monotonic age boundary.
    window.verified_source_sequence = snapshot.source_sequence;
    window.verified_observed_ms = snapshot.observed_ms;

    let home_instance_ref = ObjectRef::new(raw.home_instance_ref)
        .map_err(|_| "row revisit home radio reference is invalid".to_string())?;
    let away_instance_ref = ObjectRef::new(raw.away_instance_ref)
        .map_err(|_| "row revisit away radio reference is invalid".to_string())?;
    let projection = RowRevisitSourceProjection {
        profile_id: raw.profile_id,
        target: raw.target,
        read: RowRevisitReadIdentity {
            snapshot_id: snapshot.snapshot_id.clone(),
            session_epoch: snapshot.session_epoch,
            surface: snapshot.surface.clone(),
            clock_domain: snapshot.clock_domain.clone(),
            source_sequence: snapshot.source_sequence,
            observed_ms: snapshot.observed_ms,
            identity_boundary,
            window,
        },
        navigation_census: raw.navigation_census,
        home_instance_ref,
        away_instance_ref,
        current_page: raw.current_page,
    };
    projection.validate_for_scope(scope, snapshot)?;
    Ok(projection)
}

#[cfg(test)]
mod tests {
    use super::*;
    use interaction_contracts::desktop::source::UiValue;
    use interaction_contracts::desktop::task::{
        ExpectedValue, RowColumnConditionSpec, RowContainerRole, RowContainerScope, RowTableScope,
    };
    use serde_json::Value;

    fn source_snapshot() -> StructureSnapshot {
        let mut wire: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
        )))
        .expect("synthetic scoped row Source parses");
        wire["table_scope_search"]["requested_scope"]["scroll_path"][1]["label"] =
            Value::String("已保存视图".into());
        wire["table_scope_search"]["requested_scope"]["column_headers"] =
            serde_json::json!(["条目"]);
        wire["table_scope_search"]["candidates"][0]["scroll_path"][1]["label"] =
            Value::String("已保存视图".into());
        wire["table_scope_search"]["candidates"][0]["column_headers"] =
            serde_json::json!(["条目"]);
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
        serde_json::from_value(wire).expect("the LIST-01 synthetic Source is valid")
    }

    fn scope() -> RowRevisitScope {
        RowRevisitScope::list01_saved_views_zh(RowTargetSpec {
            table_scope: RowTableScope {
                scroll_path: vec![
                    RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "偏好设置内容".into(),
                    },
                    RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "已保存视图".into(),
                    },
                ],
                column_headers: vec!["条目".into()],
            },
            conditions: vec![RowColumnConditionSpec {
                column_name: "条目".into(),
                value: ExpectedValue::Text {
                    value: "季度回顾 01".into(),
                },
            }],
        })
        .unwrap()
    }

    fn raw_projection(
        scope: &RowRevisitScope,
        snapshot: &StructureSnapshot,
        page: RowRevisitPage,
        trusted_window: &SourceWindowContext,
    ) -> NativeRowRevisitProjection {
        let root = snapshot
            .objects
            .iter()
            .find(|object| {
                object.role == "AXWindow"
                    && object.subrole.as_deref() == Some("AXStandardWindow")
                    && object.parent.is_none()
            })
            .expect("synthetic Source has one normal window root");
        let home = snapshot
            .objects
            .iter()
            .find(|object| object.role == "AXRadioButton" && object.title.as_deref() == Some("设置"))
            .expect("synthetic Source has a Settings radio");
        let away = snapshot
            .objects
            .iter()
            .find(|object| object.role == "AXRadioButton" && object.title.as_deref() == Some("概览"))
            .expect("synthetic Source has an Overview radio");
        let direct_children = snapshot
            .objects
            .iter()
            .filter(|object| object.parent.as_ref() == Some(&root.instance_ref))
            .collect::<Vec<_>>();
        NativeRowRevisitProjection {
            profile_id: scope.profile_id.clone(),
            target: scope.target.clone(),
            navigation_census: RowRevisitNavigationCensus {
                complete: true,
                scanned_nodes: u8::try_from(direct_children.len()).unwrap(),
                matching_home: 1,
                matching_away: 1,
                radio_controls: u8::try_from(
                    direct_children
                        .iter()
                        .filter(|object| object.role == "AXRadioButton")
                        .count(),
                )
                .unwrap(),
                secure_nodes: u8::try_from(
                    direct_children.iter().filter(|object| object.secure).count(),
                )
                .unwrap(),
            },
            home_instance_ref: home.instance_ref.to_string(),
            away_instance_ref: away.instance_ref.to_string(),
            current_page: page,
            window: trusted_window.clone(),
        }
    }

    fn attach(
        raw: NativeRowRevisitProjection,
        scope: &RowRevisitScope,
        trusted_window: &SourceWindowContext,
        snapshot: &StructureSnapshot,
    ) -> Result<RowRevisitSourceProjection, String> {
        let expected_window_id = trusted_window.origin_window_id.clone();
        let raw_finished_unix_ms = raw.window.verified_observed_ms;
        attach_trusted_read_identity(
            raw,
            scope,
            &trusted_window.source_session_id,
            &trusted_window.process,
            &expected_window_id,
            Some(raw_finished_unix_ms),
            snapshot,
        )
    }

    #[test]
    fn source_attaches_only_the_previously_trusted_ax_session_identity() {
        let scope = scope();
        let snapshot = source_snapshot();
        let watch_id = snapshot
            .window_context
            .as_ref()
            .expect("synthetic Source has a normal window read")
            .clone();
        let raw = raw_projection(&scope, &snapshot, RowRevisitPage::Home, &watch_id);
        assert!(attach(raw.clone(), &scope, &watch_id, &snapshot).is_ok());
        assert!(attach_trusted_read_identity(
            raw.clone(),
            &scope,
            "watch-stream-id-is-not-the-ax-session-id",
            &watch_id.process,
            &watch_id.origin_window_id,
            Some(raw.window.verified_observed_ms),
            &snapshot,
        )
        .is_err());
        let mut wrong_trusted_session = watch_id.clone();
        wrong_trusted_session.source_session_id = "different-source-session".into();
        assert!(attach(raw, &scope, &wrong_trusted_session, &snapshot).is_err());
    }

    #[test]
    fn source_accepts_away_without_table_but_keeps_home_table_requirement() {
        let scope = scope();
        let mut away = source_snapshot();
        let trusted_window = away.window_context.as_ref().unwrap().clone();
        for object in &mut away.objects {
            if object.role == "AXRadioButton" {
                let label = object.title.as_deref().or(object.description.as_deref());
                object.value = Some(UiValue::Bool(label == Some("概览")));
            }
        }
        away.complete = false;
        away.incomplete_reason = Some("the current page has no LIST-01 table projection".into());
        away.table_scope_search = None;
        away.table_viewports.clear();
        let raw = raw_projection(&scope, &away, RowRevisitPage::Away, &trusted_window);
        away.window_context = None;
        assert!(attach(raw, &scope, &trusted_window, &away).is_ok());

        let home = source_snapshot();
        let trusted_window = home.window_context.as_ref().unwrap().clone();
        let raw = raw_projection(&scope, &home, RowRevisitPage::Home, &trusted_window);
        let mut without_table = home;
        without_table.window_context = None;
        without_table.table_scope_search = None;
        without_table.table_viewports.clear();
        assert!(attach(raw, &scope, &trusted_window, &without_table).is_err());
    }

    #[test]
    fn source_projection_rejects_foreign_page_radio_references() {
        let scope = scope();
        let snapshot = source_snapshot();
        let trusted_window = snapshot.window_context.as_ref().unwrap().clone();
        let mut raw = raw_projection(&scope, &snapshot, RowRevisitPage::Home, &trusted_window);
        raw.away_instance_ref = ObjectRef::new("foreign-away-radio").unwrap().to_string();
        assert!(attach(raw, &scope, &trusted_window, &snapshot).is_err());
    }
}
