//! Project table fixture shared by unit and integration tests.
use interaction_contracts::desktop::ids::{ObjectRef, SemanticTargetRef};
use interaction_contracts::desktop::source::{ObjectIdentityContinuity, Rect, UiObject, UiValue};
use interaction_contracts::desktop::task::{
    ExpectedValue, RowColumnConditionSpec, RowContainerRole, RowContainerScope, RowTableScope,
    RowTargetSpec, TargetSpec,
};

pub const SEMANTIC: &str = "project-row";
pub const WINDOW_ID: &str = "window-1";

pub fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

pub fn reference(value: String) -> ObjectRef {
    ObjectRef::new(value).expect("fixture references are valid")
}

pub fn object(
    instance_ref: &ObjectRef,
    parent: Option<&ObjectRef>,
    role: &str,
    frame: Rect,
    title: Option<&str>,
    description: Option<&str>,
    value: Option<UiValue>,
) -> UiObject {
    UiObject {
        instance_ref: instance_ref.clone(),
        parent: parent.cloned(),
        window_id: WINDOW_ID.into(),
        role: role.into(),
        subrole: None,
        title: title.map(str::to_owned),
        description: description.map(str::to_owned),
        value,
        enabled: true,
        focused: false,
        frame,
        actions: Vec::new(),
        ax_action_names: None,
        in_view: true,
        group: None,
        secure: false,
        scroll: None,
        identity_continuity: ObjectIdentityContinuity::ReadScoped,
    }
}

pub fn row_target() -> TargetSpec {
    TargetSpec {
        semantic_target: SemanticTargetRef::new(SEMANTIC).unwrap(),
        label: "Monthly report".into(),
        group: None,
        role_hint: Some("AXRow".into()),
        row: Some(RowTargetSpec {
            table_scope: RowTableScope {
                scroll_path: vec![
                    RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "Preferences content".into(),
                    },
                    RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "Projects".into(),
                    },
                ],
                column_headers: vec!["Name".into(), "Owner".into(), "Status".into()],
            },
            conditions: vec![
                RowColumnConditionSpec {
                    column_name: "Name".into(),
                    value: ExpectedValue::Text {
                        value: "Monthly report".into(),
                    },
                },
                RowColumnConditionSpec {
                    column_name: "Owner".into(),
                    value: ExpectedValue::Text {
                        value: "Acme".into(),
                    },
                },
            ],
        }),
    }
}
