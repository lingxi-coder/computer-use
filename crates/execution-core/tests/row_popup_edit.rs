//! Core lifecycle tests for the frozen LIST-04 row popup route.
//! The Source values are synthetic contract DTOs; SimBackend records the
//! admitted actions and makes no claim about native AX behavior.

use execution_core::core::{CoreConfig, ExecutionCore};
use execution_core::sim_backend::SimBackend;
use interaction_contracts::desktop::binding::{
    BindingProof, BindingProofScope, RowPopupAnchor, RowPopupBindingScope,
    RowPopupEditBindingEvidence, RowPopupMenuContext, RowPopupSourceProjection,
    derive_row_popup_edit_binding_evidence, instance_fingerprint,
};
use interaction_contracts::desktop::device::{
    ActionIntent, CoordinateSpace, GrantPermit, Observation, ObservationPurpose, PermitRef,
    Receipt, ReceiptStatus, RootGrant, ScheduledPrimitive, SimFault, SourceFreshness, StopCommand,
    StopDisposition, StopScope, StopSource, SubmitIntent,
};
use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::ids::{
    AttemptId, BindingRef, ObjectRef, RequestId, SemanticTargetRef,
};
use interaction_contracts::desktop::primitive::{AxActionKind, Primitive};
use interaction_contracts::desktop::source::{
    AxActionName, MenuAnchorContinuity, ObjectIdentityContinuity, Rect, StructureSnapshot,
    TableViewportCell, TableViewportColumn, UiObject, UiValue,
};
use interaction_contracts::desktop::task::{
    ExpectedValue, RowColumnConditionSpec, RowContainerRole, RowContainerScope, RowTableScope,
    RowTargetSpec,
};

type Core = ExecutionCore<SimBackend>;

const ROOT_ID: &str = "list04-root";
const ATTEMPT_ID: &str = "list04-attempt-1";
const OPEN_INTENT_ID: &str = "list04-open-1";
const ATTEMPT_DEADLINE_MS: u64 = 9_000;
const TARGET: &str = "record-status-zh";

fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

fn scope() -> BindingProofScope {
    BindingProofScope::RowPopupEdit {
        application: "Interaction Fixture".into(),
        profile_id: "list04-record-status-zh-v1".into(),
        target: RowTargetSpec {
            table_scope: RowTableScope {
                scroll_path: vec![
                    RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "偏好设置内容".into(),
                    },
                    RowContainerScope {
                        role: RowContainerRole::AxScrollArea,
                        label: "记录".into(),
                    },
                ],
                column_headers: vec!["记录".into(), "状态".into(), "更新时间".into()],
            },
            conditions: vec![RowColumnConditionSpec {
                column_name: "记录".into(),
                value: ExpectedValue::Text {
                    value: "北区团队记录 01".into(),
                },
            }],
        },
        value_column: "状态".into(),
        editor_semantic: SemanticTargetRef::new(TARGET).unwrap(),
        editor_label: "状态".into(),
        allowed_choices: vec!["未处理".into(), "已审核".into()],
        desired_choice: "已审核".into(),
        no_unrelated_rows: true,
        no_unrelated_controls: true,
    }
}

fn production() -> Core {
    let mut core = ExecutionCore::new(CoreConfig::production("test"), SimBackend::new());
    core.renew_lease(10_000);
    core.register_root(&RootGrant {
        root_id: ROOT_ID.into(),
        revision: 1,
        root_epoch: 1,
        deadline_ms: 12_000,
    })
    .unwrap();
    core.advance_to(100).unwrap();
    core
}

fn object_mut<'a>(snapshot: &'a mut StructureSnapshot, reference: &ObjectRef) -> &'a mut UiObject {
    snapshot
        .objects
        .iter_mut()
        .find(|object| &object.instance_ref == reference)
        .expect("synthetic Source fixture contains referenced object")
}

#[allow(clippy::too_many_arguments)] // Fixture mirrors the AX object's explicit fields.
fn add_object(
    snapshot: &mut StructureSnapshot,
    reference: &str,
    parent: Option<&ObjectRef>,
    role: &str,
    frame: Rect,
    title: Option<&str>,
    description: Option<&str>,
    value: Option<UiValue>,
    actions: Vec<AxActionName>,
) -> ObjectRef {
    let reference = ObjectRef::new(reference).unwrap();
    let window_id = snapshot
        .global_focus
        .known_window_id()
        .expect("synthetic app window is focused")
        .to_owned();
    snapshot.objects.push(UiObject {
        instance_ref: reference.clone(),
        parent: parent.cloned(),
        window_id,
        role: role.into(),
        subrole: None,
        title: title.map(str::to_owned),
        description: description.map(str::to_owned),
        value,
        enabled: true,
        focused: false,
        frame,
        actions,
        ax_action_names: None,
        in_view: true,
        group: None,
        secure: false,
        scroll: None,
        identity_continuity: ObjectIdentityContinuity::ReadScoped,
    });
    reference
}

fn list04_source_snapshot(core: &Core, sequence: u64) -> StructureSnapshot {
    let mut snapshot: StructureSnapshot = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
    )))
    .expect("bounded synthetic Source fixture is valid contract data");
    snapshot.snapshot_id =
        RequestId::new(format!("list04-source-{sequence}")).expect("test snapshot ID is valid");
    snapshot.session_epoch = core.session_epoch();
    snapshot.surface = core.surface();
    snapshot.clock_domain = core.clock_domain();
    snapshot.source_sequence = sequence;
    snapshot.observed_ms = core.now_ms();

    let window_context = snapshot
        .window_context
        .as_mut()
        .expect("fixture has a same-watch window context");
    window_context.session_epoch = core.session_epoch();
    window_context.verified_source_sequence = sequence;
    window_context.verified_observed_ms = core.now_ms();

    let outer_ref = snapshot
        .objects
        .iter()
        .find(|object| {
            object.role == "AXScrollArea" && object.description.as_deref() == Some("偏好设置内容")
        })
        .expect("fixture has Preferences content scroll")
        .instance_ref
        .clone();
    let inner_ref = snapshot
        .objects
        .iter()
        .find(|object| {
            object.role == "AXScrollArea" && object.description.as_deref() == Some("归档")
        })
        .expect("fixture has the nested table scroll")
        .instance_ref
        .clone();
    let table_ref = snapshot
        .objects
        .iter()
        .find(|object| object.role == "AXTable")
        .expect("fixture has one table")
        .instance_ref
        .clone();
    object_mut(&mut snapshot, &inner_ref).description = Some("记录".into());

    let record_scope = match scope() {
        BindingProofScope::RowPopupEdit { target, .. } => target.table_scope,
        _ => unreachable!(),
    };
    let search = snapshot.table_scope_search.as_mut().unwrap();
    search.requested_scope = record_scope.clone();
    search.process_id = snapshot.app.pid;
    search.window_id = snapshot.global_focus.known_window_id().unwrap().to_owned();
    let candidate = search.candidates.first_mut().unwrap();
    candidate.scroll_path[0].label = "偏好设置内容".into();
    candidate.scroll_path[1].label = "记录".into();
    candidate.column_headers = record_scope.column_headers.clone();

    let table_frame = rect(224.0, 304.0, 765.0, 112.0);
    object_mut(&mut snapshot, &table_ref).frame = table_frame;
    let (base_column_ref, record_header_ref) = {
        let viewport = snapshot
            .table_viewports
            .iter_mut()
            .find(|viewport| viewport.table_instance_ref == table_ref)
            .unwrap();
        viewport.table_frame = table_frame;
        (
            viewport.columns[0]
                .instance_ref
                .clone()
                .expect("fixture has a real AXColumn"),
            viewport.columns[0]
                .header_instance_ref
                .clone()
                .expect("fixture has a real column header object"),
        )
    };
    let header_parent = snapshot
        .objects
        .iter()
        .find(|object| object.instance_ref == record_header_ref)
        .and_then(|object| object.parent.clone())
        .expect("fixture header has an actual parent");
    let record_header = object_mut(&mut snapshot, &record_header_ref);
    record_header.title = Some("记录".into());
    record_header.frame = rect(225.0, 277.0, 255.0, 28.0);

    let base_column_object = snapshot
        .objects
        .iter()
        .find(|object| object.instance_ref == base_column_ref)
        .unwrap()
        .clone();
    let base_header_object = snapshot
        .objects
        .iter()
        .find(|object| object.instance_ref == record_header_ref)
        .unwrap()
        .clone();
    let mut extra_column_objects = Vec::new();
    let mut extra_header_objects = Vec::new();
    let mut columns = Vec::new();
    for (index, header) in ["记录", "状态", "更新时间"].iter().enumerate() {
        let x = 224.0 + (index as f64 * 255.0);
        let frame = rect(x, 304.0, 255.0, 112.0);
        let (column_ref, header_ref) = if index == 0 {
            object_mut(&mut snapshot, &base_column_ref).frame = frame;
            (base_column_ref.clone(), record_header_ref.clone())
        } else {
            let column_ref = ObjectRef::new(format!("list04-column-{index}"))
                .expect("synthetic column ref is valid");
            let header_ref = ObjectRef::new(format!("list04-header-{index}"))
                .expect("synthetic header ref is valid");
            let mut column_object = base_column_object.clone();
            column_object.instance_ref = column_ref.clone();
            column_object.parent = Some(table_ref.clone());
            column_object.frame = frame;
            extra_column_objects.push(column_object);

            let mut header_object = base_header_object.clone();
            header_object.instance_ref = header_ref.clone();
            header_object.parent = Some(header_parent.clone());
            header_object.title = Some((*header).into());
            header_object.frame = rect(225.0 + index as f64 * 255.0, 277.0, 255.0, 28.0);
            extra_header_objects.push(header_object);
            (column_ref, header_ref)
        };
        columns.push(TableViewportColumn {
            instance_ref: Some(column_ref),
            parent_instance_ref: table_ref.clone(),
            frame,
            header_instance_ref: Some(header_ref),
            header: Some((*header).into()),
            ax_index: Some(index as u32),
        });
    }
    snapshot.objects.extend(extra_column_objects);
    snapshot.objects.extend(extra_header_objects);
    snapshot
        .table_viewports
        .iter_mut()
        .find(|viewport| viewport.table_instance_ref == table_ref)
        .unwrap()
        .columns = columns;

    let mut new_cell_objects = Vec::new();
    let mut record_cell_updates = Vec::new();
    let window_id = snapshot.global_focus.known_window_id().unwrap().to_owned();
    let (column_refs, header_refs) = {
        let viewport = snapshot
            .table_viewports
            .iter()
            .find(|viewport| viewport.table_instance_ref == table_ref)
            .unwrap();
        (
            viewport
                .columns
                .iter()
                .map(|column| column.instance_ref.clone().unwrap())
                .collect::<Vec<_>>(),
            viewport
                .columns
                .iter()
                .map(|column| column.header_instance_ref.clone().unwrap())
                .collect::<Vec<_>>(),
        )
    };
    {
        let viewport = snapshot
            .table_viewports
            .iter_mut()
            .find(|viewport| viewport.table_instance_ref == table_ref)
            .unwrap();
        viewport.viewport_frame = rect(224.0, 276.0, 780.0, 139.0);
        viewport.visible_rows.truncate(5);
        for row in &mut viewport.visible_rows {
            let row_index = row.ax_index.expect("fixture rows have actual AX indexes");
            let row_ref = row
                .instance_ref
                .clone()
                .expect("fixture rows have actual references");
            let record = if row_index == 2 {
                "北区团队记录 01".to_owned()
            } else {
                format!("其它记录 {:02}", row_index + 1)
            };
            row.selected = Some(row_index == 2);
            let cell_y = row.frame.y;
            let record_cell_ref = row.cells[0]
                .instance_ref
                .clone()
                .expect("fixture cells have actual refs");
            let record_cell = &mut row.cells[0];
            record_cell.frame = rect(231.0, cell_y, 248.0, 22.0);
            record_cell.column_ax_index = Some(0);
            record_cell.column_instance_ref = Some(column_refs[0].clone());
            record_cell.header_instance_ref = Some(header_refs[0].clone());
            record_cell.column_header = Some("记录".into());
            record_cell.value = Some(UiValue::Text(record.clone()));
            record_cell_updates.push((
                record_cell_ref,
                record_cell.frame,
                record_cell.value.clone(),
            ));

            let status_value = if row_index == 2 {
                "未处理"
            } else {
                "已审核"
            };
            for (column_index, (header, value)) in
                [("状态", status_value), ("更新时间", "2026-10-17")]
                    .iter()
                    .enumerate()
            {
                let actual_column_index = column_index + 1;
                let cell_width = if column_index == 0 { 248.0 } else { 241.0 };
                let cell_frame = rect(
                    486.0 + column_index as f64 * 255.0,
                    cell_y,
                    cell_width,
                    22.0,
                );
                let cell_ref =
                    ObjectRef::new(format!("list04-cell-{row_index}-{actual_column_index}"))
                        .expect("synthetic cell ref is valid");
                row.cells.push(TableViewportCell {
                    instance_ref: Some(cell_ref.clone()),
                    parent_instance_ref: Some(row_ref.clone()),
                    frame: cell_frame,
                    row_ax_index: Some(row_index),
                    column_ax_index: Some(actual_column_index as u32),
                    column_instance_ref: Some(column_refs[actual_column_index].clone()),
                    header_instance_ref: Some(header_refs[actual_column_index].clone()),
                    column_header: Some((*header).into()),
                    value: Some(UiValue::Text((*value).into())),
                });
                new_cell_objects.push(UiObject {
                    instance_ref: cell_ref,
                    parent: Some(row_ref.clone()),
                    window_id: window_id.clone(),
                    role: "AXCell".into(),
                    subrole: None,
                    title: None,
                    description: None,
                    value: Some(UiValue::Text((*value).into())),
                    enabled: true,
                    focused: false,
                    frame: cell_frame,
                    actions: vec![],
                    ax_action_names: None,
                    in_view: true,
                    group: None,
                    secure: false,
                    scroll: None,
                    identity_continuity: ObjectIdentityContinuity::ReadScoped,
                });
            }
        }
    }
    for (reference, frame, value) in record_cell_updates {
        let cell = object_mut(&mut snapshot, &reference);
        cell.frame = frame;
        cell.value = value;
    }
    snapshot.objects.extend(new_cell_objects);

    let (table_row_refs, visible_row_refs, visible_cell_refs) = {
        let viewport = snapshot
            .table_viewports
            .iter()
            .find(|viewport| viewport.table_instance_ref == table_ref)
            .unwrap();
        let visible_row_refs = viewport
            .visible_rows
            .iter()
            .map(|row| row.instance_ref.clone().unwrap())
            .collect::<std::collections::BTreeSet<_>>();
        let visible_cell_refs = viewport
            .visible_rows
            .iter()
            .flat_map(|row| row.cells.iter())
            .filter_map(|cell| cell.instance_ref.clone())
            .collect::<std::collections::BTreeSet<_>>();
        let table_row_refs = snapshot
            .objects
            .iter()
            .filter(|object| object.role == "AXRow" && object.parent.as_ref() == Some(&table_ref))
            .map(|object| object.instance_ref.clone())
            .collect::<std::collections::BTreeSet<_>>();
        (table_row_refs, visible_row_refs, visible_cell_refs)
    };
    snapshot.objects.retain(|object| {
        if object.role == "AXRow" && object.parent.as_ref() == Some(&table_ref) {
            visible_row_refs.contains(&object.instance_ref)
        } else if object.role == "AXCell"
            && object
                .parent
                .as_ref()
                .is_some_and(|parent| table_row_refs.contains(parent))
        {
            visible_cell_refs.contains(&object.instance_ref)
        } else {
            true
        }
    });

    let popup_ref = add_object(
        &mut snapshot,
        "list04-status-popup",
        Some(&outer_ref),
        "AXPopUpButton",
        rect(1020.0, 230.0, 160.0, 30.0),
        Some("状态"),
        None,
        Some(UiValue::Text("未处理".into())),
        vec![AxActionName::ShowMenu],
    );
    snapshot.table_scope_search.as_mut().unwrap().row_popup_edit = None;
    snapshot.observer_coverage =
        interaction_contracts::desktop::source::ObserverCoverage::for_projected_objects(
            &snapshot.objects,
        );
    let _ = popup_ref;
    snapshot
}

fn anchor_for_snapshot(snapshot: &StructureSnapshot, sequence: u64) -> RowPopupAnchor {
    let window_context = snapshot
        .window_context
        .as_ref()
        .expect("opener read retains same-watch normal window provenance");
    let popup = snapshot
        .objects
        .iter()
        .find(|object| object.role == "AXPopUpButton")
        .expect("Source read has one registered Status popup");
    let mut popup_fingerprint = instance_fingerprint(snapshot, popup);
    popup_fingerprint.scroll_container = Some("偏好设置内容".into());
    RowPopupAnchor {
        anchor_id: format!("list04-anchor-{sequence}"),
        source_session_id: window_context.source_session_id.clone(),
        anchor_revision: sequence,
        process: window_context.process.clone(),
        origin_window_id: window_context.origin_window_id.clone(),
        origin_window_frame: window_context.origin_window_frame,
        popup_fingerprint,
        popup_frame: popup.frame,
        verified_source_sequence: sequence,
        verified_observed_ms: snapshot.observed_ms,
        continuity: MenuAnchorContinuity::ObservedLifetime,
    }
}

fn add_menu(snapshot: &mut StructureSnapshot, anchor: &RowPopupAnchor) -> RowPopupMenuContext {
    let popup_ref = snapshot
        .objects
        .iter()
        .find(|object| object.role == "AXPopUpButton")
        .unwrap()
        .instance_ref
        .clone();
    let frame = rect(1018.0, 262.0, 180.0, 64.0);
    let menu_ref = add_object(
        snapshot,
        "list04-status-menu",
        Some(&popup_ref),
        "AXMenu",
        frame,
        None,
        Some("状态"),
        None,
        vec![],
    );
    add_object(
        snapshot,
        "list04-status-choice-open",
        Some(&menu_ref),
        "AXMenuItem",
        rect(1018.0, 262.0, 180.0, 32.0),
        Some("未处理"),
        None,
        None,
        vec![AxActionName::Press],
    );
    add_object(
        snapshot,
        "list04-status-choice-reviewed",
        Some(&menu_ref),
        "AXMenuItem",
        rect(1018.0, 294.0, 180.0, 32.0),
        Some("已审核"),
        None,
        None,
        vec![AxActionName::Press],
    );
    snapshot.window_context = None;
    snapshot.menu_context = None;
    snapshot.menu_anchors.clear();
    snapshot.complete = false;
    snapshot.incomplete_reason = Some("synthetic row popup menu projection".into());
    snapshot.observer_coverage =
        interaction_contracts::desktop::source::ObserverCoverage::for_projected_objects(
            &snapshot.objects,
        );
    let menu = snapshot
        .objects
        .iter()
        .find(|object| object.instance_ref == menu_ref)
        .unwrap();
    RowPopupMenuContext {
        context_id: "list04-menu-context-1".into(),
        source_session_id: anchor.source_session_id.clone(),
        opener: anchor.clone(),
        menu_fingerprint: instance_fingerprint(snapshot, menu),
        menu_frame: frame,
        drawing_window: interaction_contracts::desktop::source::MenuDrawingWindow {
            window_id: 101,
            owner_pid: snapshot.app.pid,
            layer: 101,
            frame,
        },
    }
}

fn row_popup_observation(
    core: &Core,
    id: &str,
    sequence: u64,
    stage: ObservationPurpose,
    prior_anchor: Option<&RowPopupAnchor>,
) -> (Observation, RowPopupAnchor) {
    let mut snapshot = list04_source_snapshot(core, sequence);
    let frozen_scope = scope();
    let anchor = match stage {
        ObservationPurpose::RowPopupEditOpen => anchor_for_snapshot(&snapshot, sequence),
        ObservationPurpose::RowPopupEditChoice => prior_anchor
            .expect("choice read must retain the completed opener's public anchor")
            .clone(),
        _ => panic!("test helper accepts only LIST-04 popup stages"),
    };
    let dynamic_scope = if stage == ObservationPurpose::RowPopupEditOpen {
        RowPopupBindingScope::Opener {
            anchor: Box::new(anchor.clone()),
            attempt_deadline_ms: ATTEMPT_DEADLINE_MS,
        }
    } else {
        let context = add_menu(&mut snapshot, &anchor);
        RowPopupBindingScope::Item {
            context: Box::new(context.clone()),
            opened_by: interaction_contracts::desktop::binding::MenuOpeningRef {
                attempt_id: AttemptId::new(ATTEMPT_ID).unwrap(),
                intent_id: OPEN_INTENT_ID.into(),
                attempt_deadline_ms: ATTEMPT_DEADLINE_MS,
            },
        }
    };
    snapshot.table_scope_search.as_mut().unwrap().row_popup_edit = Some(RowPopupSourceProjection {
        profile_id: "list04-record-status-zh-v1".into(),
        anchor: (stage == ObservationPurpose::RowPopupEditOpen).then(|| anchor.clone()),
        menu_context: match &dynamic_scope {
            RowPopupBindingScope::Item { context, .. } => Some(context.as_ref().clone()),
            RowPopupBindingScope::Opener { .. } => None,
        },
    });
    snapshot
        .validate()
        .unwrap_or_else(|error| panic!("invalid synthetic LIST-04 Source fixture: {error}"));
    let evidence: RowPopupEditBindingEvidence = derive_row_popup_edit_binding_evidence(
        &snapshot,
        &frozen_scope,
        &dynamic_scope,
        snapshot.observed_ms,
        5_000,
    )
    .unwrap_or_else(|error| panic!("could not derive LIST-04 proof: {error}"));
    let binding = match &frozen_scope {
        BindingProofScope::RowPopupEdit {
            editor_semantic, ..
        } => BindingRef::new(editor_semantic.as_str()).unwrap(),
        _ => unreachable!(),
    };
    let proof = BindingProof {
        binding,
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
        row_popup_scope: Some(dynamic_scope),
        modal_scope: None,
    };
    proof.validate().unwrap();
    let dependencies = core
        .dependency_versions()
        .into_iter()
        .filter(|(name, _)| {
            matches!(
                name.as_str(),
                "authorization" | "binding" | "focus" | "geometry" | "layer" | "menu"
            )
        })
        .filter(|(name, _)| stage != ObservationPurpose::RowPopupEditOpen || name != "menu")
        .collect();
    let valid_until_ms = ATTEMPT_DEADLINE_MS.min(snapshot.observed_ms + 1_000);
    (
        Observation {
            observation_id: id.into(),
            session_epoch: core.session_epoch(),
            surface: core.surface(),
            target_ref: TARGET.into(),
            clock_domain: core.clock_domain(),
            source_sequence: sequence,
            observed_ms: snapshot.observed_ms,
            valid_until_ms,
            freshness: SourceFreshness::Verified,
            execution_domain: ExecutionDomain::ForegroundNative,
            purpose: stage,
            binding_proof: Some(proof),
            owned_document_proof: None,
            dependencies,
        },
        anchor,
    )
}

fn grant(core: &mut Core, observation: &Observation, acked_stop_seq: u64) -> PermitRef {
    core.grant_permit(&GrantPermit {
        acked_stop_seq,
        task_id: ROOT_ID.into(),
        target_ref: TARGET.into(),
        evidence_id: observation.observation_id.clone(),
        valid_until_ms: observation.valid_until_ms,
    })
    .expect("one fresh LIST-04 stage read issues one permit")
}

fn intent(
    core: &Core,
    observation: &Observation,
    permit: &PermitRef,
    intent_id: &str,
    primitive: AxActionKind,
) -> ActionIntent {
    let proof = observation.binding_proof.clone().unwrap();
    ActionIntent {
        intent_id: intent_id.into(),
        attempt_id: Some(ATTEMPT_ID.into()),
        task_id: ROOT_ID.into(),
        task_revision: 1,
        root_epoch: 1,
        session_epoch: core.session_epoch(),
        execution_domain: ExecutionDomain::ForegroundNative,
        permit: permit.clone(),
        surface: core.surface(),
        target_ref: TARGET.into(),
        binding_fingerprint: Some(proof.fingerprint.digest()),
        binding_proof: Some(proof),
        owned_document_proof: None,
        coordinate_space: CoordinateSpace::DisplayPoints,
        dependencies: observation.dependencies.clone(),
        evidence_id: observation.observation_id.clone(),
        latest_start_ms: core.now_ms() + 500,
        duration_ms: 50,
        steps: vec![ScheduledPrimitive {
            offset_ms: 0,
            primitive: Primitive::AxAction { action: primitive },
        }],
    }
}

fn submit_and_dispatch(
    core: &mut Core,
    observation: &Observation,
    acked_stop_seq: u64,
    intent_id: &str,
    action: AxActionKind,
) -> Receipt {
    let permit = grant(core, observation, acked_stop_seq);
    let intent = intent(core, observation, &permit, intent_id, action);
    let queued = core.submit(SubmitIntent {
        acked_stop_seq,
        intent: intent.into(),
    });
    if queued.status == ReceiptStatus::Accepted {
        core.dispatch_next().expect("accepted input is queued");
        core.query_receipt(core.session_epoch(), intent_id)
            .expect("dispatched receipt remains queryable")
    } else {
        queued
    }
}

fn advance_past_input(core: &mut Core, receipt: &Receipt) {
    let input_end = receipt
        .input_end_ms
        .expect("completed input has an end time");
    core.advance_to(core.now_ms().max(input_end).saturating_add(1))
        .unwrap();
}

fn choice_observation(core: &Core, sequence: u64, anchor: &RowPopupAnchor) -> Observation {
    row_popup_observation(
        core,
        &format!("list04-choice-read-{sequence}"),
        sequence,
        ObservationPurpose::RowPopupEditChoice,
        Some(anchor),
    )
    .0
}

#[test]
fn completed_opener_allows_one_fresh_same_attempt_choice_without_repeated_input() {
    let mut core = production();
    let (open, anchor) = row_popup_observation(
        &core,
        "list04-open-read-1",
        1,
        ObservationPurpose::RowPopupEditOpen,
        None,
    );
    core.observe(open.clone()).unwrap();
    let open_receipt =
        submit_and_dispatch(&mut core, &open, 0, OPEN_INTENT_ID, AxActionKind::ShowMenu);
    assert_eq!(open_receipt.status, ReceiptStatus::Completed);
    advance_past_input(&mut core, &open_receipt);

    let choice = choice_observation(&core, 2, &anchor);
    assert!(choice.observed_ms > open_receipt.input_end_ms.unwrap());
    core.observe(choice.clone()).unwrap();
    let choice_receipt = submit_and_dispatch(
        &mut core,
        &choice,
        0,
        "list04-choice-1",
        AxActionKind::Press,
    );
    assert_eq!(choice_receipt.status, ReceiptStatus::Completed);
    assert_eq!(core.backend().events().len(), 2);
    assert!(matches!(
        core.backend().events()[0].primitive,
        Primitive::AxAction {
            action: AxActionKind::ShowMenu
        }
    ));
    assert!(matches!(
        core.backend().events()[1].primitive,
        Primitive::AxAction {
            action: AxActionKind::Press
        }
    ));

    advance_past_input(&mut core, &choice_receipt);
    let repeated_choice = choice_observation(&core, 3, &anchor);
    core.observe(repeated_choice.clone()).unwrap();
    assert_eq!(
        submit_and_dispatch(
            &mut core,
            &repeated_choice,
            0,
            "list04-choice-2",
            AxActionKind::Press,
        )
        .status,
        ReceiptStatus::Rejected,
        "the same attempt cannot submit a second menu choice"
    );
    assert_eq!(core.backend().events().len(), 2);

    let repeated_open = row_popup_observation(
        &core,
        "list04-open-read-4",
        4,
        ObservationPurpose::RowPopupEditOpen,
        None,
    )
    .0;
    core.observe(repeated_open.clone()).unwrap();
    assert_eq!(
        submit_and_dispatch(
            &mut core,
            &repeated_open,
            0,
            "list04-open-2",
            AxActionKind::ShowMenu,
        )
        .status,
        ReceiptStatus::Rejected,
        "the same attempt cannot reopen the popup"
    );
    assert_eq!(core.backend().events().len(), 2);
}

#[test]
fn unknown_opener_fences_choice_after_channel_recovery() {
    let mut core = production();
    core.backend_mut()
        .fail_submission_on(1, SimFault::UnknownApplied);
    let (open, anchor) = row_popup_observation(
        &core,
        "list04-open-read-1",
        1,
        ObservationPurpose::RowPopupEditOpen,
        None,
    );
    core.observe(open.clone()).unwrap();
    let unknown = submit_and_dispatch(&mut core, &open, 0, OPEN_INTENT_ID, AxActionKind::ShowMenu);
    assert_eq!(unknown.status, ReceiptStatus::Unknown);
    assert_eq!(core.backend().events().len(), 1);
    core.recover_channel().unwrap();
    // An Unknown receipt deliberately has no terminal input-end timestamp.
    // Advance the virtual clock directly before taking a newer Source read;
    // never infer completion from the simulated effect.
    core.advance_to(core.now_ms().saturating_add(1)).unwrap();

    let choice = choice_observation(&core, 2, &anchor);
    core.observe(choice.clone()).unwrap();
    assert_eq!(
        submit_and_dispatch(
            &mut core,
            &choice,
            0,
            "list04-choice-after-unknown",
            AxActionKind::Press,
        )
        .status,
        ReceiptStatus::Rejected
    );
    assert_eq!(core.backend().events().len(), 1);
}

#[test]
fn stop_then_explicit_resume_still_fences_the_open_attempt() {
    let mut core = production();
    let (open, anchor) = row_popup_observation(
        &core,
        "list04-open-read-1",
        1,
        ObservationPurpose::RowPopupEditOpen,
        None,
    );
    core.observe(open.clone()).unwrap();
    let open_receipt =
        submit_and_dispatch(&mut core, &open, 0, OPEN_INTENT_ID, AxActionKind::ShowMenu);
    assert_eq!(open_receipt.status, ReceiptStatus::Completed);
    advance_past_input(&mut core, &open_receipt);

    let stop = core.stop(&StopCommand {
        scope: StopScope::Root {
            root_id: ROOT_ID.into(),
        },
        disposition: StopDisposition::Pause,
        source: StopSource::OperatorButton,
        reason: "pause after popup open".into(),
    });
    assert!(
        core.resume(&interaction_contracts::desktop::device::ResumeCommand {
            scope: StopScope::Root {
                root_id: ROOT_ID.into(),
            },
        })
        .resumed
    );

    let choice = choice_observation(&core, 2, &anchor);
    core.observe(choice.clone()).unwrap();
    assert_eq!(
        submit_and_dispatch(
            &mut core,
            &choice,
            stop.stop_floor,
            "list04-choice-after-stop",
            AxActionKind::Press,
        )
        .status,
        ReceiptStatus::Rejected,
        "acknowledging the pause cannot revive the previous edit attempt"
    );
    assert_eq!(core.backend().events().len(), 1);
}

#[test]
fn reconnect_requires_a_new_epoch_but_cannot_continue_the_old_popup_attempt() {
    let mut core = production();
    let (open, anchor) = row_popup_observation(
        &core,
        "list04-open-read-1",
        1,
        ObservationPurpose::RowPopupEditOpen,
        None,
    );
    core.observe(open.clone()).unwrap();
    let open_receipt =
        submit_and_dispatch(&mut core, &open, 0, OPEN_INTENT_ID, AxActionKind::ShowMenu);
    assert_eq!(open_receipt.status, ReceiptStatus::Completed);
    advance_past_input(&mut core, &open_receipt);

    core.reconnect();
    core.renew_lease(10_000);
    core.register_root(&RootGrant {
        root_id: ROOT_ID.into(),
        revision: 1,
        root_epoch: 1,
        deadline_ms: 12_000,
    })
    .unwrap();
    let choice = choice_observation(&core, 2, &anchor);
    core.observe(choice.clone()).unwrap();
    assert_eq!(
        submit_and_dispatch(
            &mut core,
            &choice,
            0,
            "list04-choice-after-reconnect",
            AxActionKind::Press,
        )
        .status,
        ReceiptStatus::Rejected,
        "a fresh transport epoch does not restore the previous opener"
    );
    assert_eq!(core.backend().events().len(), 1);
}
