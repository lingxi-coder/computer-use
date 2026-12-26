use super::{
    Header, ModalProjectionContext, OwnedFirstSaveProjectionContext, WatchTracker,
    attach_modal_projection, attach_row_popup_projection, map_owned_first_save_source_proof,
    map_owned_untitled_document_evidence, validate_owned_first_save_observation_scope,
    validate_untitled_identity_boundary_pin,
};
use crate::config::{
    NativeCaptureMode, NativeConfig, NativeOwnedDocumentBootstrap, OwnedDocumentDirectoryPolicy,
};
use crate::native::NativeStructure;
use interaction_contracts::desktop::binding::BindingProofScope;
use interaction_contracts::desktop::ids::{AttemptId, ObjectRef, RequestId, RootTaskId};
use interaction_contracts::desktop::modal::{
    ModalAxModalState, ModalCompletionContext, ModalCompletionResult, ModalParentWindow,
};
use interaction_contracts::desktop::modal_activation::{
    ModalActivationCensus, ModalActivationSheet, ModalParentActivationContext,
};
use interaction_contracts::desktop::owned_first_save::{
    OwnedFirstSaveActionTargetEvidence, OwnedFirstSaveActionTargetRole,
    OwnedFirstSaveDocumentFormat, OwnedFirstSaveDocumentFormatEvidence, OwnedFirstSaveReadIdentity,
    OwnedFirstSaveScope, OwnedFirstSaveSourceEvent, OwnedFirstSaveSourceFact,
    OwnedFirstSaveSourceProof, OwnedFirstSaveStage, OwnedFirstSaveTargetChild,
    OwnedFirstSaveValueReadback, directory_commitment, requested_content_commitment,
    target_path_commitment_for_untitled,
};
use interaction_contracts::desktop::owned_registration::OwnedDocumentRegistration;
use interaction_contracts::desktop::owned_untitled_document::{
    OwnedUntitledDocumentReceiverEvidence, OwnedUntitledDocumentRegistration,
};
use interaction_contracts::desktop::source::{
    AppIdentity, AxEnabledObservation, FrameStatus, GlobalFocusObservation, LayerKind,
    ObjectIdentityContinuity, ObservationFact, ObserverCoverage, Rect, SourceIdentityBoundary,
    SourceKind, SourceState, UiObject, WindowInfo,
};
use interaction_contracts::desktop::task::{AllowedModalScope, ModalBackgroundPolicy};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;

const ORIGIN_MS: u64 = 1_000_000;
const UPTIME_NS: u64 = 10_000_000_000;
const IMAGE: &[u8] = b"bounded mock PNG bytes";

fn menu_tracker(assets: &Path) -> WatchTracker {
    let mut config = config(assets);
    config.bundle_id = "com.lingxi.computer-user.guard-fixture".into();
    config.text_policy = Some(crate::config::TextReadPolicy::RegisteredEditor {
        window_id: "window-1".into(),
    });
    WatchTracker::new(config, 7, "macos/7/wall".into(), ORIGIN_MS, 100)
}

fn list04_scope() -> BindingProofScope {
    serde_json::from_value(json!({
        "kind":"row_popup_edit",
        "application":"Interaction Fixture",
        "profile_id":"list04-record-status-en-v1",
        "target":{
            "table_scope":{
                "scroll_path":[
                    {"role":"ax_scroll_area","label":"Preferences content"},
                    {"role":"ax_scroll_area","label":"Records"}
                ],
                "column_headers":["Record","Status","Updated"]
            },
            "conditions":[{"column_name":"Record","value":{"type":"text","value":"North team record 01"}}]
        },
        "value_column":"Status",
        "editor_semantic":"record-status-en",
        "editor_label":"Status",
        "allowed_choices":["Open","Reviewed"],
        "desired_choice":"Reviewed",
        "no_unrelated_rows":true,
        "no_unrelated_controls":true
    }))
    .unwrap()
}

fn row_popup_anchor(sequence: u64, observed_ms: u64) -> Value {
    json!({
        "anchor_id":"row-popup-anchor-1",
        "source_session_id":"row-popup-source-session",
        "anchor_revision":1,
        "process":{"pid":42,"start_seconds":100,"start_micros":200},
        "origin_window_id":"window-1",
        "origin_window_frame":{"x":20.0,"y":30.0,"width":160.0,"height":100.0},
        "popup_fingerprint":{
            "app":"com.lingxi.computer-user.mvp-fixture","app_pid":42,"window_id":"window-1",
            "ancestor_roles":["AXWindow","AXScrollArea"],"group":null,"role":"AXPopUpButton",
            "subrole":null,"label":"status","sibling_index":0,"frame":[40,50,80,25],
            "scroll_container":"preferences content"
        },
        "popup_frame":{"x":40.0,"y":50.0,"width":80.0,"height":25.0},
        "verified_source_sequence":sequence,
        "verified_observed_ms":observed_ms,
        "continuity":"observed_lifetime"
    })
}

fn row_popup_census(scope: &BindingProofScope) -> Value {
    let BindingProofScope::RowPopupEdit { target, .. } = scope else {
        unreachable!()
    };
    let frame = json!({"x":20.0,"y":30.0,"width":160.0,"height":100.0});
    json!({
        "requested_scope":target.table_scope.clone(),
        "process_id":42,
        "window_id":"window-1",
        "state":{"state":"complete"},
        "candidates":[{
            "table_instance_ref":"list04-table",
            "scroll_container_instance_ref":"list04-records-scroll",
            "scroll_path":[
                {"instance_ref":"list04-preferences-scroll","label":"Preferences content","frame":frame},
                {"instance_ref":"list04-records-scroll","label":"Records","frame":frame}
            ],
            "column_headers":["Record","Status","Updated"]
        }]
    })
}

fn row_popup_native_config(assets: &Path) -> NativeConfig {
    let scope = list04_scope();
    let BindingProofScope::RowPopupEdit { target, .. } = &scope else {
        unreachable!()
    };
    let mut config = config(assets);
    config.bundle_id = "com.lingxi.computer-user.mvp-fixture".into();
    config.pid = Some(42);
    config.table_scope = Some(target.table_scope.clone());
    config.row_popup_scope = Some(scope);
    config.text_policy = Some(crate::config::TextReadPolicy::RegisteredEditor {
        window_id: "window-1".into(),
    });
    config
}

fn row_popup_structure(scope: &BindingProofScope, projection: Value) -> NativeStructure {
    let mut value = menu_record(1, 100, "row-popup-source-session", false, "row-popup-tree");
    value["structure"]["app"]["bundle_id"] = json!("com.lingxi.computer-user.mvp-fixture");
    value["structure"]["windows"][0]["owner_bundle_id"] =
        json!("com.lingxi.computer-user.mvp-fixture");
    value["structure"]["table_scope_search"] = row_popup_census(scope);
    value["structure"]["row_popup_edit"] = projection;
    serde_json::from_value(value["structure"].clone()).unwrap()
}

fn row_popup_header(sequence: u64, callback_ms: u64) -> Header {
    Header {
        protocol_version: 1,
        kind: "observation".into(),
        stream_id: "row-popup-stream".into(),
        sequence,
        received_uptime_ns: UPTIME_NS + callback_ms * 1_000_000,
        received_unix_ms: ORIGIN_MS + callback_ms,
    }
}

#[test]
fn row_popup_projection_merges_only_with_the_fixed_census_and_same_watch_opener() {
    let directory = tempfile::tempdir().unwrap();
    let config = row_popup_native_config(directory.path());
    let scope = config.row_popup_scope.as_ref().unwrap();
    let raw_anchor = row_popup_anchor(1, ORIGIN_MS + 100);
    let mut opener_structure = row_popup_structure(
        scope,
        json!({"profile_id":"list04-record-status-en-v1","anchor":raw_anchor.clone(),"menu_context":null}),
    );
    let opener_header = row_popup_header(1, 100);
    let tracked =
        attach_row_popup_projection(&config, &mut opener_structure, &opener_header, 75, None)
            .unwrap()
            .unwrap();
    let merged_anchor = opener_structure
        .table_scope_search
        .as_ref()
        .unwrap()
        .row_popup_edit
        .as_ref()
        .unwrap()
        .anchor
        .as_ref()
        .unwrap();
    assert_eq!(merged_anchor.verified_source_sequence, 1);
    assert_eq!(merged_anchor.verified_observed_ms, 75);
    assert_eq!(tracked.raw.verified_observed_ms, ORIGIN_MS + 100);

    let context = json!({
        "context_id":"row-popup-context-1",
        "source_session_id":"row-popup-source-session",
        "opener":raw_anchor,
        "menu_fingerprint":{
            "app":"com.lingxi.computer-user.mvp-fixture","app_pid":42,"window_id":"window-1",
            "ancestor_roles":["AXWindow","AXScrollArea","AXPopUpButton"],
            "group":null,"role":"AXMenu","subrole":null,"label":"status menu",
            "sibling_index":1,"frame":[40,75,100,54],"scroll_container":null
        },
        "menu_frame":{"x":40.0,"y":75.0,"width":100.0,"height":54.0},
        "drawing_window":{"window_id":99,"owner_pid":42,"layer":101,
            "frame":{"x":40.0,"y":75.0,"width":100.0,"height":54.0}}
    });
    let mut menu_without_prior = row_popup_structure(
        scope,
        json!({"profile_id":"list04-record-status-en-v1","anchor":null,"menu_context":context.clone()}),
    );
    let menu_header = row_popup_header(2, 200);
    assert!(
        attach_row_popup_projection(&config, &mut menu_without_prior, &menu_header, 175, None,)
            .is_err(),
        "a fresh watch cannot import an earlier helper opener"
    );
    let mut menu_structure = row_popup_structure(
        scope,
        json!({"profile_id":"list04-record-status-en-v1","anchor":null,"menu_context":context}),
    );
    attach_row_popup_projection(
        &config,
        &mut menu_structure,
        &menu_header,
        175,
        Some(&tracked),
    )
    .unwrap();
    let merged_opener = &menu_structure
        .table_scope_search
        .as_ref()
        .unwrap()
        .row_popup_edit
        .as_ref()
        .unwrap()
        .menu_context
        .as_ref()
        .unwrap()
        .opener;
    assert_eq!(merged_opener.verified_source_sequence, 1);
    assert_eq!(merged_opener.verified_observed_ms, 75);
}

#[test]
fn row_popup_projection_is_fail_closed_without_request_unique_census_or_stage_history() {
    let directory = tempfile::tempdir().unwrap();
    let config = row_popup_native_config(directory.path());
    let scope = config.row_popup_scope.as_ref().unwrap();
    let header = row_popup_header(1, 100);

    let mut absent = row_popup_structure(scope, Value::Null);
    assert!(
        attach_row_popup_projection(&config, &mut absent, &header, 75, None)
            .unwrap()
            .is_none()
    );
    assert!(absent.table_scope_search.unwrap().row_popup_edit.is_none());

    let raw_anchor = row_popup_anchor(1, ORIGIN_MS + 100);
    let projection =
        json!({"profile_id":"list04-record-status-en-v1","anchor":raw_anchor,"menu_context":null});
    let mut unrequested = row_popup_structure(scope, projection.clone());
    let mut no_scope = config.clone();
    no_scope.row_popup_scope = None;
    assert!(attach_row_popup_projection(&no_scope, &mut unrequested, &header, 75, None).is_err());

    let mut ambiguous = row_popup_structure(scope, projection);
    let search = ambiguous.table_scope_search.as_mut().unwrap();
    let duplicate = search.candidates[0].clone();
    search.candidates.push(duplicate);
    assert!(attach_row_popup_projection(&config, &mut ambiguous, &header, 75, None).is_err());

    let mut embedded = row_popup_structure(scope, Value::Null);
    embedded.table_scope_search.as_mut().unwrap().row_popup_edit = Some(
        serde_json::from_value(json!({
            "profile_id":"list04-record-status-en-v1",
            "anchor":row_popup_anchor(1, ORIGIN_MS + 100),
            "menu_context":null
        }))
        .unwrap(),
    );
    assert!(attach_row_popup_projection(&config, &mut embedded, &header, 75, None).is_err());
}

#[test]
fn partial_window_facts_keep_raw_provenance_and_the_exact_requested_table_domain() {
    let scope = json!({"scroll_path":[{"role":"ax_scroll_area","label":"Archive"}],"column_headers":["Name"]});
    let mut record = menu_record(1, 100, "window-scope-session", false, "window-tree");
    let root = record["structure"]["objects"][0].clone();
    let root_ref = root["instance_ref"].clone();
    let root_frame = root["frame"].clone();
    let make_object = |id: &str, parent: Value, role: &str, title: Option<&str>| {
        let mut object = root.clone();
        object["instance_ref"] = json!(id);
        object["parent"] = parent;
        object["role"] = json!(role);
        object["subrole"] = Value::Null;
        object["title"] = json!(title);
        if role == "AXScrollArea" {
            object["description"] = json!(title);
        }
        object
    };
    record["structure"]["objects"] = json!([
        root,
        make_object("scope-scroll", root_ref, "AXScrollArea", Some("Archive")),
        make_object("scope-table", json!("scope-scroll"), "AXTable", None),
        make_object(
            "scope-column",
            json!("scope-table"),
            "AXColumn",
            Some("Name")
        )
    ]);
    record["structure"]["observer_coverage"]["read_scoped_objects"] = json!(4);
    record["structure"]["complete"] = json!(false);
    record["structure"]["incomplete_reason"] = json!("scoped table descendants were pruned");
    record["structure"]["menu_anchors"] = json!([]);
    record["structure"]["menu_context"] = Value::Null;
    record["structure"]["table_viewports"] = json!([{
        "table_instance_ref":"scope-table","scroll_container_instance_ref":"scope-scroll",
        "process_id":42,"ax_enabled":"enabled","table_frame":root_frame,"viewport_frame":root_frame,
        "visible_rows_complete":false,"visible_rows":[],"columns_complete":true,
        "columns":[{"instance_ref":"scope-column","parent_instance_ref":"scope-table","frame":root_frame,
            "header_instance_ref":null,"header":"Name","ax_index":0}]
    }]);
    record["structure"]["table_scope_search"] = json!({
        "requested_scope":scope,"process_id":42,"window_id":"window-1","state":{"state":"complete"},
        "candidates":[{"table_instance_ref":"scope-table","scroll_container_instance_ref":"scope-scroll",
            "scroll_path":[{"instance_ref":"scope-scroll","label":"Archive","frame":root_frame}],"column_headers":["Name"]}]
    });
    record["structure"]["window_context"] = json!({
        "source_session_id":"window-scope-session","session_epoch":7,
        "process":{"pid":42,"start_seconds":100,"start_micros":200},
        "origin_window_id":"window-1","origin_window_frame":root_frame,
        "verified_source_sequence":1,"verified_observed_ms":ORIGIN_MS+100
    });
    let assets = assets();
    let make_tracker = || {
        let mut config = config(assets.path());
        config.bundle_id = "com.lingxi.computer-user.guard-fixture".into();
        config.text_policy = Some(crate::config::TextReadPolicy::RegisteredEditor {
            window_id: "window-1".into(),
        });
        config.table_scope = Some(serde_json::from_value(scope.clone()).unwrap());
        WatchTracker::new(config, 7, "macos/7/wall".into(), ORIGIN_MS, 100)
    };
    let report = make_tracker()
        .ingest(record.clone(), assets.path(), ORIGIN_MS + 150)
        .unwrap();
    let snapshot = report.snapshot.unwrap();
    assert!(!snapshot.complete);
    assert_eq!(
        snapshot
            .window_context
            .as_ref()
            .unwrap()
            .verified_observed_ms,
        snapshot.observed_ms
    );
    assert_eq!(snapshot.observed_ms, 75);
    assert!(snapshot.focus_context.is_none());
    assert!(report.frame_meta.is_none());
    for field in ["sequence", "time", "window", "scope", "census"] {
        let mut other = record.clone();
        match field {
            "sequence" => {
                other["structure"]["window_context"]["verified_source_sequence"] = json!(2)
            }
            "time" => {
                other["structure"]["window_context"]["verified_observed_ms"] = json!(ORIGIN_MS + 99)
            }
            "window" => {
                other["structure"]["window_context"]["origin_window_id"] = json!("window-2")
            }
            "scope" => {
                other["structure"]["table_scope_search"]["requested_scope"]["column_headers"] =
                    json!(["Other"])
            }
            _ => {
                other["structure"]["table_scope_search"]["state"] =
                    json!({"state":"incomplete","reason":"deadline"})
            }
        }
        assert!(
            make_tracker()
                .ingest(other, assets.path(), ORIGIN_MS + 150)
                .is_err(),
            "{field}"
        );
    }
}

#[test]
fn watch_table_census_requires_the_request_and_preserves_partial_read_identity() {
    let scope = json!({"scroll_path":[{"role":"ax_scroll_area", "label":"Archive"}], "column_headers":["Name"]});
    let mut record = menu_record(1, 100, "scope-session", false, "scope-tree");
    record["structure"]["complete"] = json!(false);
    record["structure"]["incomplete_reason"] = json!("AX node budget exceeded");
    record["structure"]["menu_anchors"] = json!([]);
    record["structure"]["menu_context"] = Value::Null;
    record["structure"]["table_scope_search"] = json!({
        "requested_scope":scope, "process_id":42, "window_id":"window-1",
        "state":{"state":"complete"}, "candidates":[]
    });
    let assets = assets();
    let error = menu_tracker(assets.path())
        .ingest(record.clone(), assets.path(), ORIGIN_MS + 150)
        .unwrap_err();
    assert!(
        error.contains("native table census was not requested"),
        "{error}"
    );
    let make_tracker = || {
        let mut config = config(assets.path());
        config.bundle_id = "com.lingxi.computer-user.guard-fixture".into();
        config.text_policy = Some(crate::config::TextReadPolicy::RegisteredEditor {
            window_id: "window-1".into(),
        });
        config.table_scope = Some(serde_json::from_value(scope.clone()).unwrap());
        WatchTracker::new(config, 7, "macos/7/wall".into(), ORIGIN_MS, 100)
    };
    let report = make_tracker()
        .ingest(record.clone(), assets.path(), ORIGIN_MS + 150)
        .unwrap();
    let snapshot = report.snapshot.unwrap();
    assert!(!snapshot.complete);
    assert_eq!(snapshot.source_sequence, 1);
    assert_eq!(snapshot.clock_domain, "macos/7/wall");
    assert!(
        snapshot
            .table_scope_search
            .unwrap()
            .unique_candidate()
            .is_none()
    );
    for (field, value) in [
        ("process_id", json!(43)),
        ("window_id", json!("window-2")),
        (
            "requested_scope",
            json!({"scroll_path":[{"role":"ax_scroll_area", "label":"Other"}], "column_headers":["Name"]}),
        ),
    ] {
        let mut wrong = record.clone();
        wrong["structure"]["table_scope_search"][field] = value;
        assert!(
            make_tracker()
                .ingest(wrong, assets.path(), ORIGIN_MS + 150)
                .is_err(),
            "{field}"
        );
    }
}

fn owned_tracker(assets: &Path) -> WatchTracker {
    let mut config = config(assets);
    config.bundle_id = "com.apple.TextEdit".into();
    config.text_policy = None;
    config.owned_document_bootstrap = Some(Box::new(NativeOwnedDocumentBootstrap::new(
        OwnedDocumentRegistration {
            version: 1,
            registration_id: "11111111-1111-4111-8111-111111111111".into(),
            pid: 42,
            start_seconds: 100,
            start_micros: 200,
            executable_path: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit".into(),
            bundle_id: "com.apple.TextEdit".into(),
            document_path: "/private/tmp/owned-test/document.txt".into(),
            document_sha256: "a".repeat(64),
            document_dev: 1,
            document_ino: 2,
            directory_dev: 1,
            directory_ino: 3,
            issued_unix_ms: ORIGIN_MS,
        },
        OwnedDocumentDirectoryPolicy::PrivateTemporary,
    )));
    WatchTracker::new(config, 7, "macos/7/wall".into(), ORIGIN_MS, 100)
}

fn owned_sidecar(sequence: u64, callback_ms: u64, generation: u64) -> Value {
    let read_start = ORIGIN_MS + callback_ms - 25;
    let snapshot_id = format!("stream-a-tree-{sequence}");
    let receiver = "owned-receiver";
    let window = "owned-window";
    json!({
        "registration_id":"11111111-1111-4111-8111-111111111111",
        "profile":"owned_plain_text_value_setter_v1",
        "provenance":{
            "identity_boundary":{"namespace":"22222222-2222-4222-8222-222222222222","generation":generation},
            "snapshot_id":snapshot_id,"source_sequence":sequence,"observed_ms":read_start,
            "valid_until_ms":read_start+2_000,"clock_domain":"native_unix_ms"
        },
        "process":{"pid":42,"start_seconds":100,"start_micros":200},
        "window_id":"window-1","window_object_ref":window,
        "window_frame":{"x":20.0,"y":30.0,"width":160.0,"height":100.0},
        "actual_object_ref":receiver,
        "receiver_frame":{"x":30.0,"y":40.0,"width":100.0,"height":60.0},
        "application_focused_object_ref":receiver,"system_focused_object_ref":receiver,
        "ancestry":[
            {"object_ref":"owned-scroll","role":"AXScrollArea"},
            {"object_ref":window,"role":"AXWindow"}
        ],
        "scope_complete":true,"profile_eligible":true,"marked_range_stable_unmarked":true,
        "observer_state":"continuous","secure":false,"document_binding_verified":true,
        "document_binding":{
            "before":{"status":"value","api_code":0,"cf_type_id":7,"observed_ms":read_start+5,"timely":true,"registered_path_matches":true},
            "after":{"status":"value","api_code":0,"cf_type_id":7,"observed_ms":read_start+20,"timely":true,"registered_path_matches":true}
        },
        "title":{"status":"value","value":"Document"},
        "role":{"status":"value","value":"AXTextArea"},
        "subrole":{"status":"unsupported","code":-25205},
        "enabled":{"status":"unsupported","code":-25205},
        "focused":{"status":"value","value":true},
        "value_settable":{"status":"value","value":true},
        "description":{"status":"failure","code":-25200},
        "marked_range_before":{
            "receiver_object_ref":receiver,"receiver_same_cf_as_actual_object_ref":true,
            "observed_ms":read_start+8,"observation":{"status":"value","value":{"location":66,"length":0}}
        },
        "marked_range_after":{
            "receiver_object_ref":receiver,"receiver_same_cf_as_actual_object_ref":true,
            "observed_ms":read_start+15,"observation":{"status":"value","value":{"location":66,"length":0}}
        }
    })
}

fn owned_record(sequence: u64, callback_ms: u64, generation: u64) -> Value {
    let mut value = menu_record(sequence, callback_ms, "owned-source", false, "owned-tree");
    value["structure"]["app"]["bundle_id"] = json!("com.apple.TextEdit");
    value["structure"]["windows"][0]["owner_bundle_id"] = json!("com.apple.TextEdit");
    value["structure"]["complete"] = json!(false);
    value["structure"]["incomplete_reason"] =
        json!("private scope does not claim generic completeness");
    value["structure"]
        .as_object_mut()
        .unwrap()
        .remove("identity_boundary");
    value["structure"]["menu_anchors"] = json!([]);
    value["structure"]["menu_context"] = Value::Null;
    value["structure"]["owned_document_evidence"] =
        owned_sidecar(sequence, callback_ms, generation);
    value["structure_started_unix_ms"] = json!(ORIGIN_MS + callback_ms - 25);
    value["structure_finished_unix_ms"] = json!(ORIGIN_MS + callback_ms);
    value
}

fn owned_value_readback(observed_ms: u64) -> Value {
    json!({
        "receiver_object_ref":"owned-receiver",
        "receiver_same_cf_as_actual_object_ref":true,
        "observed_ms":observed_ms,
        "sha256":"abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        "utf8_byte_count":7
    })
}

fn menu_record(
    sequence: u64,
    callback_ms: u64,
    session: &str,
    open: bool,
    generation: &str,
) -> Value {
    let app = "com.lingxi.computer-user.guard-fixture";
    let root = format!("{generation}-root-read-{sequence}");
    let group = format!("{generation}-group-read-{sequence}");
    let opener = format!("{generation}-opener-read-{sequence}");
    let menu = format!("{generation}-menu-read-{sequence}");
    let root_frame = json!({"x":20.0,"y":30.0,"width":160.0,"height":100.0});
    let opener_frame = json!({"x":30.0,"y":40.0,"width":80.0,"height":25.0});
    let menu_frame = json!({"x":30.0,"y":65.0,"width":100.0,"height":54.0});
    let object = |id: String,
                  parent: Option<String>,
                  role: &str,
                  title: Option<&str>,
                  frame: Value,
                  actions: Value| {
        json!({
            "instance_ref":id,"parent":parent,"window_id":"window-1","role":role,
            "subrole":if role == "AXWindow" {Some("AXStandardWindow")} else {None},
            "title":title,"description":null,"value":null,"enabled":true,"focused":false,
            "frame":frame,"actions":actions,"in_view":true,
            "group":if ["AXMenuButton","AXMenu","AXMenuItem"].contains(&role) {Some("Menu fixture group")} else {None},
            "secure":false,"scroll":null,"identity_continuity":"read_scoped"
        })
    };
    let mut objects = vec![
        object(
            root.clone(),
            None,
            "AXWindow",
            Some("Fixture"),
            root_frame.clone(),
            json!([]),
        ),
        object(
            group.clone(),
            Some(root),
            "AXGroup",
            Some("Menu fixture group"),
            root_frame.clone(),
            json!([]),
        ),
        object(
            opener.clone(),
            Some(group),
            "AXMenuButton",
            Some("Fixture native menu"),
            opener_frame.clone(),
            json!(["show_menu"]),
        ),
    ];
    let fingerprint = |role: &str, roles: Value, label: &str, frame: Value| {
        json!({
            "app":app,"app_pid":42,"window_id":"window-1","ancestor_roles":roles,
            "group":"menu fixture group","role":role,"subrole":null,"label":label,
            "sibling_index":0,"frame":frame,"scroll_container":null
        })
    };
    let anchor = json!({
        "anchor_id":"anchor-a","source_session_id":session,"anchor_revision":1,
        "process":{"pid":42,"start_seconds":100,"start_micros":200},
        "origin_window_id":"window-1","origin_window_frame":root_frame,
        "opener_instance":opener,"opener_fingerprint":fingerprint("AXMenuButton",json!(["AXWindow","AXGroup"]),"fixture native menu",json!([30,40,80,25])),
        "opener_frame":opener_frame,"verified_source_sequence":sequence,
        "verified_observed_ms":ORIGIN_MS+callback_ms,"continuity":"direct_read"
    });
    let context = if open {
        objects.push(object(
            menu.clone(),
            Some(opener),
            "AXMenu",
            None,
            menu_frame.clone(),
            json!([]),
        ));
        for (index, y) in [(1, 70.0), (2, 92.0)] {
            objects.push(object(
                format!("{generation}-item-{index}"),
                Some(menu.clone()),
                "AXMenuItem",
                Some(if index == 1 { "First" } else { "Second" }),
                json!({"x":30.0,"y":y,"width":100.0,"height":22.0}),
                json!(["press"]),
            ));
        }
        json!({"context_id":"context-a","source_session_id":session,"opener":anchor,
            "menu_instance":menu,"menu_fingerprint":fingerprint("AXMenu",json!(["AXWindow","AXGroup","AXMenuButton"]),"",json!([30,65,100,54])),
            "menu_frame":menu_frame,"drawing_window":{"window_id":7,"owner_pid":42,"layer":101,"frame":menu_frame}})
    } else {
        Value::Null
    };
    let read_scoped_objects = objects.len();
    let mut record = record("stream-a", sequence, callback_ms, Value::Null);
    record["kind"] = json!("observation");
    record["permissions"] = json!({"accessibility":true,"screen_capture":true});
    record["structure"] = json!({"app":{"bundle_id":app,"name":"Fixture","pid":42},
        "identity_boundary":{"namespace":"11111111-1111-4111-8111-111111111111","generation":1},
        "windows":[{"window_id":"window-1","title":"Fixture","frame":root_frame,"z_index":0,"kind":"window","modal":false,"owner_bundle_id":app}],
        "global_focus":{"app":{"state":"known","value":{"bundle_id":app,"name":"Fixture","pid":42}},
            "window_id":{"state":"known","value":"window-1"}},
        "active_layer":"window-1","complete":true,"incomplete_reason":null,"objects":objects,
        "observer_coverage":{"state":"unavailable","covered_objects":0,
            "read_scoped_objects":read_scoped_objects,"failed_registrations":0,"failures":[]},
        "menu_anchors":[anchor],"menu_context":context});
    record["structure_started_uptime_ns"] = json!(UPTIME_NS + (callback_ms - 25) * 1_000_000);
    record["structure_finished_uptime_ns"] = json!(UPTIME_NS + callback_ms * 1_000_000);
    record["structure_started_unix_ms"] = json!(ORIGIN_MS + callback_ms - 25);
    record["structure_finished_unix_ms"] = json!(ORIGIN_MS + callback_ms);
    record["frame_ref"] = Value::Null;
    record["tree_revision"] = json!(sequence);
    record["observer_revision"] = json!(sequence);
    record["observer_available"] = json!(false);
    record["observer_reason"] = json!("destroy notification unsupported; direct reads");
    record["ocr"] = json!({"complete":false,"reason":"no menu pixels claimed","blocks":[]});
    record["errors"] = json!([]);
    record
}

fn table_viewport_record(ax_index: Value) -> Value {
    let mut record = menu_record(1, 100, "table-source-session", false, "stable-tree");
    let root = "stable-tree-root-read-1";
    let scroll_frame = json!({"x":20.0,"y":30.0,"width":160.0,"height":100.0});
    let table_frame = scroll_frame.clone();
    let column_frame = json!({"x":30.0,"y":40.0,"width":80.0,"height":20.0});
    let row_frame = json!({"x":30.0,"y":40.0,"width":120.0,"height":20.0});
    let cell_frame = json!({"x":30.0,"y":40.0,"width":80.0,"height":20.0});
    record["structure"]["objects"]
        .as_array_mut()
        .unwrap()
        .extend([
            json!({
                "instance_ref":"table-scroll","parent":root,"window_id":"window-1",
                "role":"AXScrollArea","subrole":null,"title":null,"description":null,
                "value":null,"enabled":true,"focused":false,"frame":scroll_frame,
                "actions":[],"in_view":true,"group":null,"secure":false,"scroll":null,
                "identity_continuity":"read_scoped"
            }),
            json!({
                "instance_ref":"table-object","parent":"table-scroll","window_id":"window-1",
                "role":"AXTable","subrole":null,"title":null,"description":null,
                "value":null,"enabled":true,"focused":false,"frame":table_frame,
                "actions":[],"in_view":true,"group":null,"secure":false,"scroll":null,
                "identity_continuity":"read_scoped"
            }),
            json!({
                "instance_ref":"table-row","parent":"table-object","window_id":"window-1",
                "role":"AXRow","subrole":null,"title":null,"description":null,
                "value":null,"enabled":true,"focused":false,"frame":row_frame,
                "actions":[],"in_view":true,"group":null,"secure":false,"scroll":null,
                "identity_continuity":"read_scoped"
            }),
            json!({
                "instance_ref":"table-cell","parent":"table-row","window_id":"window-1",
                "role":"AXCell","subrole":null,"title":null,"description":null,
                "value":{"type":"text","value":"Fixture row"},"enabled":true,"focused":false,"frame":cell_frame,
                "actions":[],"in_view":true,"group":null,"secure":false,"scroll":null,
                "identity_continuity":"read_scoped"
            }),
            json!({
                "instance_ref":"table-column","parent":"table-object","window_id":"window-1",
                "role":"AXColumn","subrole":null,"title":"Name","description":null,
                "value":null,"enabled":true,"focused":false,"frame":column_frame,
                "actions":[],"in_view":true,"group":null,"secure":false,"scroll":null,
                "identity_continuity":"read_scoped"
            }),
        ]);
    record["structure"]["observer_coverage"]["read_scoped_objects"] = json!(8);
    record["structure"]["table_viewports"] = json!([{
        "table_instance_ref":"table-object",
        "scroll_container_instance_ref":"table-scroll",
        "process_id":42,
        "table_frame":table_frame,
        "viewport_frame":scroll_frame,
        "ax_enabled":"enabled",
        "visible_rows_complete":true,"visible_rows":[{
            "instance_ref":"table-row","parent_instance_ref":"table-object",
            "frame":row_frame,"accessibility_identifier":null,"ax_enabled":"enabled","selected":false,
            "ax_selected_settable":true,"ax_index":42,"cells_complete":true,
            "cells":[{
                "instance_ref":"table-cell","parent_instance_ref":"table-row",
                "frame":cell_frame,"row_ax_index":42,"column_ax_index":2,
                "column_instance_ref":"table-column","header_instance_ref":null,
                "column_header":"Name","value":{"type":"text","value":"Fixture row"}
            }]
        }],
        "columns_complete":true,
        "columns":[{
            "instance_ref":"table-column","parent_instance_ref":"table-object",
            "frame":column_frame,"header_instance_ref":null,"header":"Name",
            "ax_index":ax_index
        }]
    }]);
    record
}

#[test]
fn native_watch_identity_boundary_namespace_is_fixed_and_generation_is_monotonic() {
    let assets = assets();
    let mut tracker = menu_tracker(assets.path());
    let first = menu_record(1, 100, "same-source-session", false, "stable-tree");
    let first_snapshot = tracker
        .ingest(first, assets.path(), ORIGIN_MS + 150)
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(
        first_snapshot
            .identity_boundary
            .as_ref()
            .unwrap()
            .generation,
        1
    );

    let same = menu_record(2, 200, "same-source-session", false, "stable-tree");
    assert_eq!(
        tracker
            .ingest(same, assets.path(), ORIGIN_MS + 250)
            .unwrap()
            .snapshot
            .unwrap()
            .identity_boundary,
        first_snapshot.identity_boundary
    );

    let mut advanced = menu_record(3, 300, "same-source-session", false, "stable-tree");
    advanced["structure"]["identity_boundary"]["generation"] = json!(2);
    let advanced_boundary = tracker
        .ingest(advanced, assets.path(), ORIGIN_MS + 350)
        .unwrap()
        .snapshot
        .unwrap()
        .identity_boundary
        .unwrap();
    assert_eq!(
        advanced_boundary.namespace,
        first_snapshot.identity_boundary.as_ref().unwrap().namespace
    );
    assert_eq!(advanced_boundary.generation, 2);

    let mut regressed = menu_record(4, 400, "same-source-session", false, "stable-tree");
    regressed["structure"]["identity_boundary"]["generation"] = json!(1);
    assert!(
        tracker
            .ingest(regressed, assets.path(), ORIGIN_MS + 450)
            .unwrap_err()
            .contains("generation moved backwards")
    );

    let mut changed_namespace = menu_record(5, 500, "same-source-session", false, "stable-tree");
    changed_namespace["structure"]["identity_boundary"]["namespace"] =
        json!("22222222-2222-4222-8222-222222222222");
    changed_namespace["structure"]["identity_boundary"]["generation"] = json!(3);
    assert!(
        tracker
            .ingest(changed_namespace, assets.path(), ORIGIN_MS + 550)
            .unwrap_err()
            .contains("namespace changed")
    );
}

#[test]
fn native_watch_table_viewport_preserves_actual_row_and_cell_indexes() {
    let sample_assets_1 = assets();
    let mut tracker = menu_tracker(sample_assets_1.path());
    let snapshot = tracker
        .ingest(
            table_viewport_record(json!(2)),
            sample_assets_1.path(),
            ORIGIN_MS + 150,
        )
        .unwrap()
        .snapshot
        .unwrap();
    let row = &snapshot.table_viewports[0].visible_rows[0];
    assert_eq!(
        snapshot.table_viewports[0].ax_enabled,
        AxEnabledObservation::Enabled
    );
    assert_eq!(row.ax_enabled, AxEnabledObservation::Enabled);
    assert_eq!(row.ax_index, Some(42));
    assert_eq!(row.cells[0].row_ax_index, Some(42));
    assert_eq!(row.cells[0].column_ax_index, Some(2));
    assert_eq!(snapshot.table_viewports[0].columns[0].ax_index, Some(2));

    let sample_assets_2 = assets();
    let mut tracker = menu_tracker(sample_assets_2.path());
    let unknown = tracker
        .ingest(
            table_viewport_record(Value::Null),
            sample_assets_2.path(),
            ORIGIN_MS + 150,
        )
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(unknown.table_viewports[0].columns[0].ax_index, None);
    assert_eq!(
        unknown.table_viewports[0].ax_enabled,
        AxEnabledObservation::Enabled
    );
    assert_eq!(
        unknown.table_viewports[0].visible_rows[0].ax_index,
        Some(42)
    );
    assert_eq!(
        unknown.table_viewports[0].visible_rows[0].ax_enabled,
        AxEnabledObservation::Enabled
    );
    assert_eq!(
        unknown.table_viewports[0].visible_rows[0].cells[0].row_ax_index,
        Some(42)
    );
    assert_eq!(
        unknown.table_viewports[0].visible_rows[0].cells[0].column_ax_index,
        Some(2)
    );

    for (wire, generic_enabled, expected) in [
        ("enabled", true, AxEnabledObservation::Enabled),
        ("disabled", false, AxEnabledObservation::Disabled),
        (
            "attribute_unsupported",
            false,
            AxEnabledObservation::AttributeUnsupported,
        ),
        ("unavailable", false, AxEnabledObservation::Unavailable),
    ] {
        let mut record = table_viewport_record(json!(2));
        record["structure"]["table_viewports"][0]["ax_enabled"] = json!(wire);
        record["structure"]["table_viewports"][0]["visible_rows"][0]["ax_enabled"] = json!(wire);
        for reference in ["table-object", "table-row"] {
            let object = record["structure"]["objects"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|object| object["instance_ref"] == reference)
                .unwrap();
            object["enabled"] = json!(generic_enabled);
        }
        let sample_assets = assets();
        let mut tracker = menu_tracker(sample_assets.path());
        let snapshot = tracker
            .ingest(record, sample_assets.path(), ORIGIN_MS + 150)
            .unwrap()
            .snapshot
            .unwrap();
        assert_eq!(
            snapshot.table_viewports[0].ax_enabled, expected,
            "table {wire}"
        );
        assert_eq!(
            snapshot.table_viewports[0].visible_rows[0].ax_enabled, expected,
            "row {wire}"
        );
    }

    for scope in ["table", "row"] {
        let mut record = table_viewport_record(json!(2));
        let projection = if scope == "table" {
            &mut record["structure"]["table_viewports"][0]
        } else {
            &mut record["structure"]["table_viewports"][0]["visible_rows"][0]
        };
        projection.as_object_mut().unwrap().remove("ax_enabled");
        let sample_assets = assets();
        let mut tracker = menu_tracker(sample_assets.path());
        assert!(
            tracker
                .ingest(record, sample_assets.path(), ORIGIN_MS + 150)
                .is_err(),
            "missing table viewport {scope}.ax_enabled must be rejected"
        );
    }

    for (target, field) in [
        ("row", "ax_index"),
        ("cell", "row_ax_index"),
        ("cell", "column_ax_index"),
    ] {
        for omit_field in [false, true] {
            let mut record = table_viewport_record(json!(2));
            let object = if target == "row" {
                &mut record["structure"]["table_viewports"][0]["visible_rows"][0]
            } else {
                &mut record["structure"]["table_viewports"][0]["visible_rows"][0]["cells"][0]
            };
            if omit_field {
                object.as_object_mut().unwrap().remove(field);
            } else {
                object[field] = Value::Null;
            }
            if field == "column_ax_index" {
                let cell =
                    &mut record["structure"]["table_viewports"][0]["visible_rows"][0]["cells"][0];
                cell["column_instance_ref"] = Value::Null;
                cell["column_header"] = Value::Null;
            }
            let sample_assets = assets();
            let mut tracker = menu_tracker(sample_assets.path());
            let snapshot = tracker
                .ingest(record, sample_assets.path(), ORIGIN_MS + 150)
                .unwrap()
                .snapshot
                .unwrap();
            let row = &snapshot.table_viewports[0].visible_rows[0];
            assert_eq!(
                row.ax_index,
                if field == "ax_index" { None } else { Some(42) }
            );
            assert_eq!(
                row.cells[0].row_ax_index,
                if field == "row_ax_index" {
                    None
                } else {
                    Some(42)
                }
            );
            assert_eq!(
                row.cells[0].column_ax_index,
                if field == "column_ax_index" {
                    None
                } else {
                    Some(2)
                }
            );
        }
    }

    let sample_assets_3 = assets();
    let mut tracker = menu_tracker(sample_assets_3.path());
    assert!(
        tracker
            .ingest(
                table_viewport_record(json!(64)),
                sample_assets_3.path(),
                ORIGIN_MS + 150
            )
            .unwrap_err()
            .contains("invalid native AX snapshot")
    );
}

#[test]
fn observation_frame_ref_is_not_inferred_from_the_last_complete_frame() {
    let assets = assets();
    let mut tracker = menu_tracker(assets.path());
    tracker
        .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
        .unwrap();

    let snapshot = tracker
        .ingest(
            menu_record(2, 200, "same-source-session", false, "stable-tree"),
            assets.path(),
            ORIGIN_MS + 200,
        )
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(snapshot.frame_ref, None);
}

#[test]
fn non_modal_list_frame_ref_does_not_require_a_modal_parent_certificate() {
    let sample_assets = assets();
    let mut tracker = menu_tracker(sample_assets.path());
    let mut record = table_viewport_record(json!(2));
    record["frame_ref"] = json!("list-image-a");

    let snapshot = tracker
        .ingest(record, sample_assets.path(), ORIGIN_MS + 150)
        .unwrap()
        .snapshot
        .unwrap();

    assert_eq!(snapshot.frame_ref.as_deref(), Some("list-image-a"));
    assert!(snapshot.modal_context.is_none());
    assert!(snapshot.modal_completion_context.is_none());
}

#[test]
fn ax_only_not_captured_placeholder_does_not_report_ocr_unavailable() {
    let assets = assets();
    let mut tracker = menu_tracker(assets.path());
    tracker
        .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
        .unwrap();

    let mut paired = menu_record(2, 200, "same-source-session", false, "stable-tree");
    paired["frame_ref"] = json!("image-a");
    paired["ocr"] = json!({"complete":true,"reason":null,"blocks":[]});
    let paired = tracker
        .ingest(paired, assets.path(), ORIGIN_MS + 200)
        .unwrap();
    assert_eq!(
        paired
            .health
            .iter()
            .find(|health| health.source == SourceKind::Ocr)
            .unwrap()
            .state,
        SourceState::Available
    );

    let mut ax_only = menu_record(3, 300, "same-source-session", false, "stable-tree");
    ax_only["frame_ref"] = Value::Null;
    ax_only["ocr"] = json!({"complete":false,"reason":"not captured","blocks":[]});
    let report = tracker
        .ingest(ax_only, assets.path(), ORIGIN_MS + 300)
        .unwrap();

    assert!(
        report
            .health
            .iter()
            .all(|health| health.source != SourceKind::Ocr),
        "an AX-only no-update placeholder must not invalidate prior OCR health"
    );
    let snapshot = report.snapshot.unwrap();
    assert_eq!(snapshot.frame_ref, None);
    assert!(report.frame_meta.is_none());
}

#[test]
fn ax_only_placeholder_does_not_hide_permission_or_capture_failures() {
    for failure in ["permission", "error", "blocks", "frame_mismatch"] {
        let assets = assets();
        let mut tracker = menu_tracker(assets.path());
        let mut observation = menu_record(1, 100, "same-source-session", false, "stable-tree");
        observation["frame_ref"] = Value::Null;
        observation["ocr"] = json!({"complete":false,"reason":"not captured","blocks":[]});
        match failure {
            "permission" => observation["permissions"]["screen_capture"] = json!(false),
            "error" => observation["errors"] = json!(["OCR capture failed"]),
            "blocks" => observation["ocr"]["blocks"] = json!([{"text":"unexpected"}]),
            _ => observation["frame_ref"] = json!("unmatched-image"),
        }

        let report = tracker
            .ingest(observation, assets.path(), ORIGIN_MS + 100)
            .unwrap();
        let ocr = report
            .health
            .iter()
            .find(|health| health.source == SourceKind::Ocr)
            .unwrap_or_else(|| panic!("{failure} must still publish OCR unavailability"));
        assert_eq!(ocr.state, SourceState::Unavailable, "{failure}");
    }
}

fn capture_command() -> interaction_contracts::desktop::source::SourceCommand {
    interaction_contracts::desktop::source::SourceCommand::CaptureNow {
        request_id: interaction_contracts::desktop::ids::RequestId::new("capture-1").unwrap(),
        watch_id: "stream-a".into(),
        session_epoch: 7,
        surface: interaction_contracts::desktop::device::SurfaceRef {
            id: "main".into(),
            epoch: 7,
        },
        after_ms: 200,
        deadline_ms: 500,
    }
}

fn capture_result_record() -> Value {
    let png = include_bytes!("../../../../../contracts/desktop-v1/image-channel/fixture.png");
    let mut observation = menu_record(2, 250, "same-source-session", false, "capture-tree");
    observation["frame_ref"] = json!("capture-image");
    json!({ "protocol_version":1,"kind":"capture_result","stream_id":"stream-a","sequence":2,
        "received_uptime_ns":UPTIME_NS+250_000_000,"received_unix_ms":ORIGIN_MS+250,
        "watch_id":"stream-a","request_id":"capture-1","session_epoch":7,"surface":{"id":"main","epoch":7},
        "status":"complete","requested_after_ms":200,"deadline_ms":500,
        "capture_started_uptime_ns":UPTIME_NS+205_000_000,"capture_finished_uptime_ns":UPTIME_NS+215_000_000,
        "capture_started_unix_ms":ORIGIN_MS+205,"capture_finished_unix_ms":ORIGIN_MS+215,"image_frame_id":"capture-image",
        "frame":{"geometry_revision":1,"width_px":320,"height_px":200,"scale_factor":2.0,"content_scale":2.0,
            "content_rect":{"x":0.0,"y":0.0,"width":160.0,"height":100.0},"window_id":"window-1","pid":42,
            "frame":{"x":20.0,"y":30.0,"width":160.0,"height":100.0},"byte_length":png.len(),"png_file":"capture.png","frame_id":"capture-event"},
        "observation":observation })
}

#[test]
fn same_watch_capture_projects_one_exact_pair_and_keeps_original_stream_pixels() {
    let assets = assets();
    let png = include_bytes!("../../../../../contracts/desktop-v1/image-channel/fixture.png");
    fs::write(assets.path().join("capture.png"), png).unwrap();
    let mut tracker = menu_tracker(assets.path());
    tracker.bind_watch("stream-a".into());
    let mut initial = complete(1, 100, "stream-image");
    initial["frame"]["byte_length"] = json!(png.len());
    tracker
        .ingest(initial, assets.path(), ORIGIN_MS + 100)
        .unwrap();
    assert!(
        tracker
            .control_record(&capture_command(), 200)
            .unwrap()
            .is_some()
    );
    let report = tracker
        .ingest(capture_result_record(), assets.path(), ORIGIN_MS + 250)
        .unwrap();
    let frame = report.frame_meta.unwrap();
    assert!(frame.stream_info().is_none());
    assert_eq!(frame.source_ms, 203);
    assert_eq!(frame.capture_info().unwrap().capture_finished_ms, 217);
    assert_eq!(
        report.snapshot.unwrap().frame_ref.as_deref(),
        frame.image_frame_id()
    );
    assert_eq!(report.image.unwrap().as_ref(), png);
    assert!(
        !report
            .health
            .iter()
            .any(|health| health.source == SourceKind::Screenshot)
    );
    let idle = tracker
        .ingest(
            idle(3, 300, Some("stream-image")),
            assets.path(),
            ORIGIN_MS + 300,
        )
        .unwrap()
        .frame_meta
        .unwrap();
    assert_eq!(idle.source_ms, 90);
    assert_eq!(idle.image_frame_id(), Some("stream-image"));
}

#[test]
fn capture_ax_proofs_keep_their_read_stamp_when_png_publication_finishes_later() {
    let assets = assets();
    let png = include_bytes!("../../../../../contracts/desktop-v1/image-channel/fixture.png");
    fs::write(assets.path().join("capture.png"), png).unwrap();
    for mutation in ["valid", "stale-ax", "clock-skew"] {
        let mut tracker = menu_tracker(assets.path());
        tracker.bind_watch("stream-a".into());
        let mut initial = complete(1, 100, "stream-image");
        initial["frame"]["byte_length"] = json!(png.len());
        tracker
            .ingest(initial, assets.path(), ORIGIN_MS + 100)
            .unwrap();
        tracker.control_record(&capture_command(), 200).unwrap();
        let mut capture = capture_result_record();
        capture["received_uptime_ns"] = json!(UPTIME_NS + 265_000_000);
        capture["received_unix_ms"] = json!(ORIGIN_MS + 265);
        if mutation == "stale-ax" {
            capture["observation"]["structure_started_uptime_ns"] = json!(UPTIME_NS + 200_000_000);
            capture["observation"]["structure_started_unix_ms"] = json!(ORIGIN_MS + 200);
        } else if mutation == "clock-skew" {
            capture["observation"]["received_unix_ms"] = json!(ORIGIN_MS + 265);
            capture["observation"]["structure_started_unix_ms"] = json!(ORIGIN_MS + 240);
            capture["observation"]["structure_finished_unix_ms"] = json!(ORIGIN_MS + 265);
            capture["observation"]["structure"]["menu_anchors"][0]["verified_observed_ms"] =
                json!(ORIGIN_MS + 265);
        }
        let result = tracker.ingest(capture, assets.path(), ORIGIN_MS + 265);
        assert_eq!(result.is_ok(), mutation == "valid", "{mutation}");
        if let Ok(report) = result {
            let snapshot = report.snapshot.unwrap();
            assert_eq!(snapshot.observed_ms, 225);
            assert_eq!(snapshot.menu_anchors[0].verified_observed_ms, 225);
            assert!(report.frame_meta.unwrap().capture_info().is_some());
        }
    }
}

#[test]
fn capture_failure_is_correlated_without_health_and_cancel_discards_late_pixels() {
    let assets = assets();
    let mut tracker = menu_tracker(assets.path());
    tracker.bind_watch("stream-a".into());
    tracker
        .ingest(
            complete(1, 100, "stream-image"),
            assets.path(),
            ORIGIN_MS + 100,
        )
        .unwrap();
    tracker.control_record(&capture_command(), 200).unwrap();
    let mut failure = capture_result_record();
    failure["status"] = json!("failed");
    failure["code"] = json!("capture_unavailable");
    for key in [
        "frame",
        "observation",
        "image_frame_id",
        "capture_started_uptime_ns",
        "capture_finished_uptime_ns",
        "capture_started_unix_ms",
        "capture_finished_unix_ms",
    ] {
        failure.as_object_mut().unwrap().remove(key);
    }
    let report = tracker
        .ingest(failure, assets.path(), ORIGIN_MS + 250)
        .unwrap();
    assert_eq!(
        report.capture_failure.unwrap().request_id.as_str(),
        "capture-1"
    );
    assert!(report.health.is_empty());
    assert!(report.frame_meta.is_none());
    tracker.control_record(&capture_command(), 260).unwrap();
    tracker
        .control_record(
            &interaction_contracts::desktop::source::SourceCommand::CancelCapture {
                request_id: interaction_contracts::desktop::ids::RequestId::new("capture-1")
                    .unwrap(),
                watch_id: "stream-a".into(),
            },
            270,
        )
        .unwrap();
    let mut late = capture_result_record();
    late["sequence"] = json!(3);
    let report = tracker
        .ingest(late, assets.path(), ORIGIN_MS + 280)
        .unwrap();
    assert!(report.frame_meta.is_none());
    assert!(report.image.is_none());
    assert!(report.snapshot.is_none());
}

#[test]
fn complete_native_watch_rejects_missing_or_invalid_identity_boundary() {
    for (missing, namespace, generation) in [
        (true, "11111111-1111-4111-8111-111111111111", 1),
        (false, "11111111-1111-4111-8111-111111111111", 0),
        (false, "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", 1),
        (false, "not-a-uuid", 1),
    ] {
        let assets = assets();
        let mut tracker = menu_tracker(assets.path());
        let mut record = menu_record(1, 100, "same-source-session", false, "stable-tree");
        if missing {
            record["structure"]
                .as_object_mut()
                .unwrap()
                .remove("identity_boundary");
        } else {
            record["structure"]["identity_boundary"]["namespace"] = json!(namespace);
            record["structure"]["identity_boundary"]["generation"] = json!(generation);
        }
        assert!(
            tracker
                .ingest(record, assets.path(), ORIGIN_MS + 150)
                .is_err()
        );
    }
}

#[test]
fn native_watch_validates_object_coverage_and_bounds_failures_to_read_scoped_objects() {
    let assets = assets();
    let mut tracker = menu_tracker(assets.path());
    let mut partial = menu_record(1, 100, "partial-coverage-session", false, "partial-tree");
    partial["observer_available"] = json!(true);
    partial["structure"]["objects"][0]["identity_continuity"] = json!("notification_covered");
    let failed_ref = partial["structure"]["objects"][2]["instance_ref"].clone();
    partial["structure"]["observer_coverage"] = json!({
        "state":"degraded", "covered_objects":1, "read_scoped_objects":2,
        "failed_registrations":1,
        "failures":[{"instance_ref":failed_ref,
            "notification":"ui_element_destroyed", "error_code":-25205}]
    });
    let report = tracker
        .ingest(partial.clone(), assets.path(), ORIGIN_MS + 150)
        .unwrap();
    assert!(report.snapshot.as_ref().unwrap().complete);
    assert_eq!(
        report
            .snapshot
            .as_ref()
            .unwrap()
            .observer_coverage
            .covered_objects,
        1
    );
    assert_eq!(
        report
            .snapshot
            .as_ref()
            .unwrap()
            .observer_coverage
            .read_scoped_objects,
        2
    );
    assert_eq!(
        report
            .health
            .iter()
            .find(|health| health.source == SourceKind::Ax)
            .unwrap()
            .state,
        SourceState::Available,
        "partial observer coverage does not downgrade bounded tree traversal"
    );
    assert_eq!(
        report
            .health
            .iter()
            .find(|health| health.source == SourceKind::AxObserver)
            .unwrap()
            .state,
        SourceState::Degraded
    );

    let mut missing_object = partial.clone();
    let mut missing_object_tracker = menu_tracker(assets.path());
    missing_object["structure"]["observer_coverage"]["failures"][0]["instance_ref"] =
        json!("not-in-the-projection");
    assert!(
        missing_object_tracker
            .ingest(missing_object, assets.path(), ORIGIN_MS + 250)
            .is_err()
    );

    let mut covered_failure = partial;
    let mut covered_failure_tracker = menu_tracker(assets.path());
    let covered_ref = covered_failure["structure"]["objects"][0]["instance_ref"].clone();
    covered_failure["structure"]["observer_coverage"]["failures"][0]["instance_ref"] = covered_ref;
    assert!(
        covered_failure_tracker
            .ingest(covered_failure, assets.path(), ORIGIN_MS + 350)
            .is_err()
    );
}

#[test]
fn read_scoped_watch_tokens_cannot_be_reused_across_structure_sequences() {
    let assets = assets();
    let mut tracker = menu_tracker(assets.path());
    let mut first = menu_record(1, 100, "read-scope-session", false, "stable-tree");
    let first_root = first["structure"]["objects"][0]["instance_ref"].clone();
    tracker
        .ingest(first.clone(), assets.path(), ORIGIN_MS + 150)
        .unwrap();

    first["sequence"] = json!(2);
    first["structure"]["menu_anchors"][0]["verified_source_sequence"] = json!(2);
    let replayed_read = tracker
        .ingest(first, assets.path(), ORIGIN_MS + 150)
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(replayed_read.source_sequence, 2);
    assert_eq!(
        replayed_read.objects[0].instance_ref.as_str(),
        first_root
            .as_str()
            .expect("the saved read-scoped instance ref is a string")
    );

    tracker
        .ingest(idle(3, 200, None), assets.path(), ORIGIN_MS + 250)
        .unwrap();
    let mut second = menu_record(4, 300, "read-scope-session", false, "stable-tree");
    second["structure"]["objects"][0]["instance_ref"] = first_root.clone();
    second["structure"]["objects"][1]["parent"] = first_root;
    assert!(
        tracker
            .ingest(second, assets.path(), ORIGIN_MS + 350)
            .unwrap_err()
            .contains("reused a read-scoped object token")
    );
}

#[test]
fn read_scoped_duplicate_index_evicts_after_eight_distinct_ax_reads() {
    let assets = assets();
    let mut tracker = menu_tracker(assets.path());
    let mut first_root = None;
    for sequence in 1..=9 {
        let callback_ms = sequence * 100;
        let mut record = menu_record(
            sequence,
            callback_ms,
            "bounded-history-session",
            false,
            "bounded-history-tree",
        );
        if sequence == 1 {
            first_root = Some(record["structure"]["objects"][0]["instance_ref"].clone());
        }
        record["structure"]["menu_anchors"] = json!([]);
        tracker
            .ingest(record, assets.path(), ORIGIN_MS + callback_ms + 50)
            .unwrap();
        assert_eq!(
            tracker.read_scoped_reads.len(),
            (sequence as usize).min(super::MAX_TRACKED_AX_READ_IDENTITIES),
            "the recent duplicate index stays bounded"
        );
    }

    let old_root = first_root.unwrap();
    let mut after_eviction = menu_record(
        10,
        1_000,
        "bounded-history-session",
        false,
        "bounded-history-tree",
    );
    after_eviction["structure"]["menu_anchors"] = json!([]);
    after_eviction["structure"]["objects"][0]["instance_ref"] = old_root.clone();
    after_eviction["structure"]["objects"][1]["parent"] = old_root;
    tracker
        .ingest(after_eviction, assets.path(), ORIGIN_MS + 1_050)
        .unwrap();
    assert_eq!(
        tracker.read_scoped_reads.len(),
        super::MAX_TRACKED_AX_READ_IDENTITIES
    );
}

#[test]
fn native_watch_rejects_missing_unknown_or_mismatched_observer_coverage() {
    for mutation in [
        "missing",
        "unknown_state",
        "mismatched_count",
        "channel_mismatch",
        "missing_read_stamp",
        "mismatched_read_stamp",
    ] {
        let assets = assets();
        let mut tracker = menu_tracker(assets.path());
        let mut record = menu_record(1, 100, "coverage-schema-session", false, "coverage-tree");
        match mutation {
            "missing" => {
                record["structure"]
                    .as_object_mut()
                    .unwrap()
                    .remove("observer_coverage");
            }
            "unknown_state" => {
                record["structure"]["observer_coverage"]["state"] = json!("unknown");
            }
            "mismatched_count" => {
                record["structure"]["observer_coverage"]["read_scoped_objects"] = json!(2);
            }
            "channel_mismatch" => record["observer_available"] = json!(true),
            "missing_read_stamp" => {
                record
                    .as_object_mut()
                    .unwrap()
                    .remove("structure_started_unix_ms");
            }
            "mismatched_read_stamp" => {
                record["structure_started_unix_ms"] = json!(ORIGIN_MS + 100 - 225);
            }
            _ => unreachable!(),
        }
        assert!(
            tracker
                .ingest(record, assets.path(), ORIGIN_MS + 150)
                .is_err(),
            "{mutation}"
        );
    }
}

fn focus_record(sequence: u64, callback_ms: u64) -> Value {
    let mut value = menu_record(
        sequence,
        callback_ms,
        "focus-session",
        false,
        "focus-generation",
    );
    let anchor = value["structure"]["menu_anchors"][0].clone();
    value["structure"]["objects"][2]["focused"] = json!(true);
    value["structure"]["menu_anchors"] = json!([]);
    value["structure"]["focus_context"] = json!({
        "source_session_id":"focus-session", "session_epoch":7,
        "process":anchor["process"], "origin_window_id":anchor["origin_window_id"],
        "origin_window_frame":anchor["origin_window_frame"],
        "target_instance":anchor["opener_instance"], "target_fingerprint":anchor["opener_fingerprint"],
        "target_frame":anchor["opener_frame"], "focused_instance":anchor["opener_instance"],
        "relation":"exact_control", "composition":{"kind":"not_applicable"},
        "keyboard":{"selected_input_source":null,"underlying_keyboard_layout":null,"keyboard_type":null,"caps_lock":null},
        "verified_source_sequence":sequence,"verified_observed_ms":ORIGIN_MS+callback_ms
    });
    value
}

fn text_composition_record(sequence: u64, callback_ms: u64, composition: &str) -> Value {
    let mut value = focus_record(sequence, callback_ms);
    let instance = value["structure"]["focus_context"]["focused_instance"].clone();
    value["structure"]["objects"][2]["role"] = json!("AXTextArea");
    value["structure"]["focus_context"]["target_fingerprint"]["role"] = json!("AXTextArea");
    value["structure"]["focus_context"]["composition"] = json!({
        "kind": composition,
        "proof": {
            "kind":"ax_text_input_marked_range",
            "focused_instance":instance,
            "verified_source_sequence":sequence,
            "verified_observed_ms":ORIGIN_MS+callback_ms
        }
    });
    value
}

#[test]
fn focus_raw_provenance_is_verified_then_normalized_to_one_outer_publication() {
    let assets = assets();
    let mut tracker = menu_tracker(assets.path());
    let mut snapshot = tracker
        .ingest(focus_record(1, 100), assets.path(), ORIGIN_MS + 150)
        .unwrap()
        .snapshot
        .unwrap();
    assert_eq!(snapshot.observed_ms, 75);
    assert_eq!(
        snapshot
            .focus_context
            .as_ref()
            .unwrap()
            .verified_observed_ms,
        75
    );
    assert_eq!(snapshot.focus_context.as_ref().unwrap().session_epoch, 7);
    crate::native::normalize_snapshot_provenance(&mut snapshot, 99);
    assert_eq!(
        snapshot
            .focus_context
            .as_ref()
            .unwrap()
            .verified_source_sequence,
        99
    );
    assert_eq!(
        snapshot
            .focus_context
            .as_ref()
            .unwrap()
            .verified_observed_ms,
        snapshot.observed_ms
    );
    snapshot.validate().unwrap();
}

#[test]
fn text_composition_verifies_raw_proof_before_stamping_to_snapshot_clock() {
    for composition in ["marked", "unmarked"] {
        let assets = assets();
        let mut tracker = menu_tracker(assets.path());
        let raw = text_composition_record(1, 100, composition);
        assert_eq!(
            raw["structure"]["focus_context"]["verified_source_sequence"],
            1
        );
        assert_eq!(
            raw["structure"]["focus_context"]["verified_observed_ms"],
            ORIGIN_MS + 100
        );
        let mut snapshot = tracker
            .ingest(raw, assets.path(), ORIGIN_MS + 150)
            .unwrap()
            .snapshot
            .unwrap();
        assert_eq!(snapshot.observed_ms, 75);
        let focus = snapshot.focus_context.as_ref().unwrap();
        assert_eq!(focus.verified_source_sequence, 1);
        assert_eq!(focus.verified_observed_ms, 75);
        let proof = match &focus.composition {
            interaction_contracts::desktop::source::CompositionState::Marked { proof }
            | interaction_contracts::desktop::source::CompositionState::Unmarked { proof } => proof,
            other => panic!("expected positive text composition, got {other:?}"),
        };
        assert_eq!(proof.focused_instance, focus.focused_instance);
        assert_eq!(
            proof.verified_source_sequence,
            focus.verified_source_sequence
        );
        assert_eq!(proof.verified_observed_ms, focus.verified_observed_ms);
        snapshot.validate().unwrap();

        crate::native::normalize_snapshot_provenance(&mut snapshot, 99);
        let focus = snapshot.focus_context.as_ref().unwrap();
        let proof = match &focus.composition {
            interaction_contracts::desktop::source::CompositionState::Marked { proof }
            | interaction_contracts::desktop::source::CompositionState::Unmarked { proof } => proof,
            other => panic!("expected positive text composition, got {other:?}"),
        };
        assert_eq!(focus.verified_source_sequence, 99);
        assert_eq!(focus.verified_observed_ms, snapshot.observed_ms);
        assert_eq!(proof.verified_source_sequence, 99);
        assert_eq!(proof.verified_observed_ms, snapshot.observed_ms);
        snapshot.validate().unwrap();

        let mut malformed = snapshot.clone();
        let focus = malformed.focus_context.as_mut().unwrap();
        match &mut focus.composition {
            interaction_contracts::desktop::source::CompositionState::Marked { proof }
            | interaction_contracts::desktop::source::CompositionState::Unmarked { proof } => {
                proof.verified_observed_ms += 1;
            }
            _ => unreachable!(),
        }
        let proof_time_before = match &malformed.focus_context.as_ref().unwrap().composition {
            interaction_contracts::desktop::source::CompositionState::Marked { proof }
            | interaction_contracts::desktop::source::CompositionState::Unmarked { proof } => {
                proof.verified_observed_ms
            }
            _ => unreachable!(),
        };
        crate::native::normalize_snapshot_provenance(&mut malformed, 100);
        let malformed_focus = malformed.focus_context.as_ref().unwrap();
        let proof_time_after = match &malformed_focus.composition {
            interaction_contracts::desktop::source::CompositionState::Marked { proof }
            | interaction_contracts::desktop::source::CompositionState::Unmarked { proof } => {
                proof.verified_observed_ms
            }
            _ => unreachable!(),
        };
        assert_eq!(
            proof_time_after, proof_time_before,
            "normalization must not repair a bad raw proof"
        );
        assert!(malformed.validate().is_err());
    }
}

#[test]
fn malformed_text_composition_proofs_are_rejected_before_normalization() {
    for mutation in ["kind", "receiver", "time", "sequence", "nontext-role"] {
        let assets = assets();
        let mut tracker = menu_tracker(assets.path());
        let mut value = text_composition_record(1, 100, "marked");
        match mutation {
            "kind" => {
                value["structure"]["focus_context"]["composition"]["proof"]["kind"] =
                    json!("ax_marked_text_marker_range")
            }
            "receiver" => {
                value["structure"]["focus_context"]["composition"]["proof"]["focused_instance"] =
                    json!("unrelated-control")
            }
            "time" => {
                value["structure"]["focus_context"]["composition"]["proof"]["verified_observed_ms"] =
                    json!(ORIGIN_MS + 99)
            }
            "sequence" => {
                value["structure"]["focus_context"]["composition"]["proof"]["verified_source_sequence"] =
                    json!(2)
            }
            "nontext-role" => {
                value["structure"]["objects"][2]["role"] = json!("AXButton");
                value["structure"]["focus_context"]["target_fingerprint"]["role"] =
                    json!("AXButton");
            }
            _ => unreachable!(),
        }
        assert!(
            tracker
                .ingest(value, assets.path(), ORIGIN_MS + 150)
                .is_err(),
            "{mutation}"
        );
    }
}

#[test]
fn focus_rejects_bad_raw_stamps_scope_field_editor_and_privacy_without_repair() {
    for mutation in [
        "sequence",
        "time",
        "epoch",
        "process",
        "window",
        "partial",
        "unfocused",
        "secure",
        "field-editor",
        "frame",
        "text-composition",
    ] {
        let assets = assets();
        let mut tracker = menu_tracker(assets.path());
        let mut value = focus_record(1, 100);
        match mutation {
            "sequence" => {
                value["structure"]["focus_context"]["verified_source_sequence"] = json!(2)
            }
            "time" => {
                value["structure"]["focus_context"]["verified_observed_ms"] = json!(ORIGIN_MS + 99)
            }
            "epoch" => value["structure"]["focus_context"]["session_epoch"] = json!(8),
            "process" => value["structure"]["focus_context"]["process"]["pid"] = json!(43),
            "window" => value["structure"]["focus_context"]["origin_window_id"] = json!("window-2"),
            "partial" => value["structure"]["complete"] = json!(false),
            "unfocused" => value["structure"]["objects"][2]["focused"] = json!(false),
            "secure" => value["structure"]["objects"][2]["secure"] = json!(true),
            "field-editor" => {
                value["structure"]["focus_context"]["focused_instance"] =
                    json!("different-actual-field-editor")
            }
            "frame" => value["structure"]["objects"][2]["frame"]["x"] = json!(31.0),
            "text-composition" => {
                value["structure"]["objects"][2]["role"] = json!("AXTextField");
                value["structure"]["focus_context"]["target_fingerprint"]["role"] =
                    json!("AXTextField");
            }
            _ => unreachable!(),
        }
        assert!(
            tracker
                .ingest(value, assets.path(), ORIGIN_MS + 150)
                .is_err(),
            "{mutation}"
        );
    }
}

#[test]
fn focus_session_and_kernel_stamp_cannot_be_replaced_within_one_watch() {
    for mutation in ["session", "kernel"] {
        let assets = assets();
        let mut tracker = menu_tracker(assets.path());
        tracker
            .ingest(focus_record(1, 100), assets.path(), ORIGIN_MS + 150)
            .unwrap();
        let mut next = focus_record(2, 200);
        if mutation == "session" {
            next["structure"]["focus_context"]["source_session_id"] =
                json!("another-owned-session");
        } else {
            next["structure"]["focus_context"]["process"]["start_seconds"] = json!(11);
        }
        assert!(
            tracker
                .ingest(next, assets.path(), ORIGIN_MS + 250)
                .is_err(),
            "{mutation}"
        );
    }
}

#[test]
fn focus_requires_fixed_authorized_window_and_unknown_text_composition_stays_unknown() {
    let assets = assets();
    let mut unregistered = tracker(assets.path());
    assert!(
        unregistered
            .ingest(focus_record(1, 100), assets.path(), ORIGIN_MS + 150)
            .is_err()
    );
    let mut allowed = menu_tracker(assets.path());
    let mut text = focus_record(1, 100);
    text["structure"]["objects"][2]["role"] = json!("AXTextField");
    text["structure"]["focus_context"]["target_fingerprint"]["role"] = json!("AXTextField");
    text["structure"]["focus_context"]["composition"] = json!({"kind":"unknown"});
    let snapshot = allowed
        .ingest(text, assets.path(), ORIGIN_MS + 150)
        .unwrap()
        .snapshot
        .unwrap();
    assert!(matches!(
        snapshot.focus_context.unwrap().composition,
        interaction_contracts::desktop::source::CompositionState::Unknown
    ));
}

#[test]
fn menu_anchor_retention_survives_ordinary_registry_generation_and_source_normalizes_all_provenance()
 {
    let assets = assets();
    let mut tracker = menu_tracker(assets.path());
    let first = tracker
        .ingest(
            menu_record(1, 100, "ax-session", false, "g1"),
            assets.path(),
            ORIGIN_MS + 150,
        )
        .unwrap()
        .snapshot
        .unwrap();
    let mut current = tracker
        .ingest(
            menu_record(2, 200, "ax-session", true, "g2"),
            assets.path(),
            ORIGIN_MS + 250,
        )
        .unwrap()
        .snapshot
        .unwrap();
    assert!(first.menu_anchors[0].same_identity(&current.menu_anchors[0]));
    assert_ne!(
        first.menu_anchors[0].opener_instance,
        current.menu_anchors[0].opener_instance
    );
    assert_eq!(current.observed_ms, 175);
    crate::native::normalize_snapshot_provenance(&mut current, 99);
    assert_eq!(current.menu_anchors[0].verified_source_sequence, 99);
    assert_eq!(
        current.menu_anchors[0].verified_observed_ms,
        current.observed_ms
    );
    assert_eq!(
        current.menu_context.as_ref().unwrap().opener,
        current.menu_anchors[0]
    );
    current.validate().unwrap();
}

#[test]
fn native_menu_provenance_rejects_untrusted_scope_stale_raw_stamps_session_change_and_false_drawing()
 {
    let assets = assets();
    let mut untrusted = tracker(assets.path());
    let record = menu_record(1, 100, "ax-session", false, "g1");
    assert!(
        untrusted
            .ingest(record.clone(), assets.path(), ORIGIN_MS + 150)
            .is_err()
    );
    for field in ["verified_source_sequence", "verified_observed_ms"] {
        let mut tracker = menu_tracker(assets.path());
        let mut bad = record.clone();
        bad["structure"]["menu_anchors"][0][field] = json!(999);
        assert!(tracker.ingest(bad, assets.path(), ORIGIN_MS + 150).is_err());
    }
    let mut tracker = menu_tracker(assets.path());
    tracker
        .ingest(record.clone(), assets.path(), ORIGIN_MS + 150)
        .unwrap();
    assert!(
        tracker
            .ingest(
                menu_record(2, 200, "new-ax-session", true, "g2"),
                assets.path(),
                ORIGIN_MS + 250
            )
            .is_err()
    );
    let mut tracker = menu_tracker(assets.path());
    let mut bad = menu_record(1, 100, "ax-session", true, "g1");
    bad["structure"]["menu_context"]["drawing_window"]["frame"]["x"] = json!(31.0);
    assert!(tracker.ingest(bad, assets.path(), ORIGIN_MS + 150).is_err());
    for mutation in ["capacity", "process", "parent", "partial"] {
        let mut tracker = menu_tracker(assets.path());
        let mut bad = record.clone();
        match mutation {
            "capacity" => {
                bad["structure"]["menu_anchors"] =
                    json!(vec![bad["structure"]["menu_anchors"][0].clone(); 9])
            }
            "process" => bad["structure"]["menu_anchors"][0]["process"]["start_seconds"] = json!(0),
            "parent" => bad["structure"]["objects"][2]["parent"] = json!("unknown-parent"),
            "partial" => {
                bad["structure"]["complete"] = json!(false);
                bad["structure"]["incomplete_reason"] = json!("AX query failed");
            }
            _ => unreachable!(),
        }
        assert!(
            tracker.ingest(bad, assets.path(), ORIGIN_MS + 150).is_err(),
            "{mutation}"
        );
    }
}

fn config(assets: &Path) -> NativeConfig {
    NativeConfig {
        helper_path: assets.join("unused-helper"),
        bundle_id: "test.app".into(),
        pid: Some(42),
        assets_dir: assets.into(),
        timeout_ms: 1_000,
        mode: NativeCaptureMode::Watch,
        table_scope: None,
        row_popup_scope: None,
        row_revisit_scope: None,
        modal_scope: None,
        modal_parent_window_id: None,
        background_target: None,
        text_policy: None,
        owned_document_bootstrap: None,
        owned_untitled_document_bootstrap: None,
        owned_first_save_scope: None,
    }
}

fn untitled_registration(directory: &Path) -> OwnedUntitledDocumentRegistration {
    std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700)).unwrap();
    let metadata = std::fs::symlink_metadata(directory).unwrap();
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
        issued_unix_ms: 1_800_000_000_000,
    }
}

fn first_save_scope(registration: &OwnedUntitledDocumentRegistration) -> OwnedFirstSaveScope {
    let (requested_content_sha256, requested_content_byte_count) =
        requested_content_commitment("TextEdit first-save fixture").unwrap();
    OwnedFirstSaveScope {
        root_task_id: RootTaskId::new("root-textedit-first-save").unwrap(),
        task_revision: 1,
        root_epoch: 1,
        attempt_id: AttemptId::new("attempt-textedit-first-save").unwrap(),
        session_epoch: 7,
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

fn first_save_source_proof(
    registration: &OwnedUntitledDocumentRegistration,
    scope: &OwnedFirstSaveScope,
    sequence: u64,
    observed_ms: u64,
) -> OwnedFirstSaveSourceProof {
    let receiver: OwnedUntitledDocumentReceiverEvidence =
        serde_json::from_value(untitled_evidence(
            registration,
            "untitled-source-session",
            sequence,
            observed_ms,
        ))
        .unwrap();
    let target_ref = receiver.actual_object_ref.clone();
    let parent_object_ref = receiver.ancestry[0].object_ref.clone();
    let frame = receiver.receiver_frame;
    let proof = OwnedFirstSaveSourceProof {
        scope: scope.clone(),
        stage: OwnedFirstSaveStage::EditReceiver,
        read: OwnedFirstSaveReadIdentity {
            source_session_id: "untitled-source-session".into(),
            session_epoch: scope.session_epoch,
            snapshot_id: RequestId::new(format!("untitled-source-session-tree-{sequence}"))
                .unwrap(),
            clock_domain: "native_unix_ms".into(),
            identity_boundary: receiver.provenance.identity_boundary.clone(),
            source_sequence: sequence,
            observed_ms,
            valid_until_ms: observed_ms + 2_000,
        },
        target_ref: OwnedFirstSaveStage::EditReceiver.target_ref().into(),
        document_format: OwnedFirstSaveDocumentFormatEvidence {
            document_format: OwnedFirstSaveDocumentFormat::PlainText,
            format_menu_census_complete: true,
            enabled_make_rich_text_item_count: 1,
            make_plain_text_item_count: 0,
        },
        action_target: OwnedFirstSaveActionTargetEvidence {
            object_ref: target_ref.clone(),
            parent_object_ref,
            containing_window_id: scope.owner_window_id.clone(),
            parent_role: "AXScrollArea".into(),
            role: OwnedFirstSaveActionTargetRole::TextReceiver,
            identifier: None,
            label: None,
            frame,
            parent_children: vec![OwnedFirstSaveTargetChild {
                object_ref: target_ref,
                role: "AXTextArea".into(),
                identifier: None,
                label: None,
                frame,
            }],
            target_child_index: 0,
            parent_census_complete: true,
            enabled: true,
            secure: false,
            value_settable: true,
            press_action: false,
        },
        fact: OwnedFirstSaveSourceFact::UntitledReceiver {
            receiver: Box::new(receiver),
            plain_text: true,
        },
    };
    proof.validate_at(observed_ms + 100).unwrap();
    proof
}

fn first_save_edited_receiver_source_proof(
    registration: &OwnedUntitledDocumentRegistration,
    scope: &OwnedFirstSaveScope,
    sequence: u64,
    observed_ms: u64,
    value_observed_ms: u64,
) -> OwnedFirstSaveSourceProof {
    let mut proof = first_save_source_proof(registration, scope, sequence, observed_ms);
    let receiver = match &proof.fact {
        OwnedFirstSaveSourceFact::UntitledReceiver { receiver, .. } => receiver.as_ref().clone(),
        _ => unreachable!("base first-save proof carries the untitled receiver"),
    };
    let action_ref = ObjectRef::new("save-as-menu-item").unwrap();
    let parent_ref = ObjectRef::new("textedit-file-menu").unwrap();
    let frame = Rect {
        x: 40.0,
        y: 50.0,
        width: 120.0,
        height: 24.0,
    };
    let identifier = Some("com.apple.TextEdit.saveAs".into());
    let label = Some("Save As…".into());
    proof.stage = OwnedFirstSaveStage::OpenSavePanel;
    proof.target_ref = OwnedFirstSaveStage::OpenSavePanel.target_ref().into();
    proof.action_target = OwnedFirstSaveActionTargetEvidence {
        object_ref: action_ref.clone(),
        parent_object_ref: parent_ref,
        containing_window_id: scope.owner_window_id.clone(),
        parent_role: "AXMenu".into(),
        role: OwnedFirstSaveActionTargetRole::SaveAsMenuItem,
        identifier: identifier.clone(),
        label: label.clone(),
        frame,
        parent_children: vec![OwnedFirstSaveTargetChild {
            object_ref: action_ref,
            role: "AXMenuItem".into(),
            identifier,
            label,
            frame,
        }],
        target_child_index: 0,
        parent_census_complete: true,
        enabled: true,
        secure: false,
        value_settable: false,
        press_action: true,
    };
    proof.fact = OwnedFirstSaveSourceFact::EditedReceiver {
        value_readback: OwnedFirstSaveValueReadback {
            receiver_object_ref: receiver.actual_object_ref.clone(),
            receiver_same_cf_as_actual_object_ref: true,
            value_sha256: scope.requested_content_sha256.clone(),
            value_byte_count: scope.requested_content_byte_count,
            observed_ms: value_observed_ms,
        },
        receiver: Box::new(receiver),
        plain_text: true,
    };
    proof.validate_at(value_observed_ms + 100).unwrap();
    proof
}

#[test]
fn first_save_edited_receiver_readback_maps_to_source_clock_and_rejects_future_time() {
    let assets = tempfile::tempdir().unwrap();
    let registration = untitled_registration(assets.path());
    let scope = first_save_scope(&registration);
    let mut tracker = first_save_tracker(assets.path(), registration.clone(), scope.clone());
    let initial = untitled_evidence(&registration, "untitled-source-session", 1, ORIGIN_MS + 75);
    let (_, initial) = untitled_observation_value(1, 100, initial);
    tracker
        .ingest(initial, assets.path(), ORIGIN_MS + 120)
        .unwrap();

    let header = Header {
        protocol_version: 1,
        kind: "observation".into(),
        stream_id: "untitled-source-session".into(),
        sequence: 2,
        received_uptime_ns: UPTIME_NS + 250_000_000,
        received_unix_ms: ORIGIN_MS + 250,
    };
    let proof = first_save_edited_receiver_source_proof(
        &registration,
        &scope,
        header.sequence,
        ORIGIN_MS + 175,
        ORIGIN_MS + 210,
    );
    let context = OwnedFirstSaveProjectionContext {
        config: &tracker.config,
        source_clock_domain: &tracker.clock_domain,
        origin_unix_ms: tracker.origin_unix_ms,
        session_epoch: tracker.session_epoch,
        header: &header,
        started_unix_ms: Some(ORIGIN_MS + 180),
        finished_unix_ms: Some(ORIGIN_MS + 220),
        started_uptime_ns: UPTIME_NS + 180_000_000,
        finished_uptime_ns: UPTIME_NS + 220_000_000,
        pinned_identity_namespace: tracker.owned_identity_boundary_namespace.as_deref(),
        pinned_identity_generation: tracker.owned_identity_boundary_generation,
        pinned_window_id: tracker.owned_untitled_window_id.as_deref(),
    };

    let mapped = map_owned_first_save_source_proof(&proof, &context).unwrap();
    let OwnedFirstSaveSourceFact::EditedReceiver { value_readback, .. } = &mapped.fact else {
        unreachable!("the mapped proof retains its EditedReceiver fact")
    };
    assert_eq!(value_readback.observed_ms, 210);
    mapped.validate_at(250).unwrap();

    let mut future_value = proof;
    let OwnedFirstSaveSourceFact::EditedReceiver { value_readback, .. } = &mut future_value.fact
    else {
        unreachable!("the raw proof retains its EditedReceiver fact")
    };
    value_readback.observed_ms = header.received_unix_ms + 1;
    assert!(map_owned_first_save_source_proof(&future_value, &context).is_err());
}

fn first_save_tracker(
    assets: &Path,
    registration: OwnedUntitledDocumentRegistration,
    scope: OwnedFirstSaveScope,
) -> WatchTracker {
    let mut native = config(assets);
    native.bundle_id = registration.bundle_id.clone();
    native.pid = Some(registration.pid);
    native.owned_untitled_document_bootstrap = Some(Box::new(registration));
    native.owned_first_save_scope = Some(Box::new(scope));
    WatchTracker::new(native, 7, "macos/7/wall".into(), ORIGIN_MS, 100)
}

fn dynamic_first_save_tracker(
    assets: &Path,
    registration: OwnedUntitledDocumentRegistration,
) -> WatchTracker {
    let mut native = config(assets);
    native.bundle_id = registration.bundle_id.clone();
    native.pid = Some(registration.pid);
    native.owned_untitled_document_bootstrap = Some(Box::new(registration));
    native.owned_first_save_scope = None;
    WatchTracker::new(native, 7, "macos/7/wall".into(), ORIGIN_MS, 100)
}

fn first_save_observation_value(
    sequence: u64,
    callback_ms: u64,
    proof: &OwnedFirstSaveSourceProof,
) -> Value {
    let (header, mut value) = untitled_observation_value(sequence, callback_ms, Value::Null);
    value["stream_id"] = json!(header.stream_id);
    value["structure"]["owned_untitled_document_evidence"] = Value::Null;
    value["structure"]["owned_first_save_source_proof"] = serde_json::to_value(proof).unwrap();
    value["structure"]["owned_first_save_saved_document_proof"] = Value::Null;
    value["structure"]["incomplete_reason"] =
        json!("generic AX Structure was not observed in owned first-save mode");
    value
}

fn untitled_evidence(
    registration: &OwnedUntitledDocumentRegistration,
    stream: &str,
    sequence: u64,
    start_unix_ms: u64,
) -> Value {
    let window = "untitled-window-object";
    let receiver = "untitled-text-area";
    let scroll = "untitled-scroll-area";
    let marked = |observed_ms| json!({
        "receiver_object_ref":receiver,
        "receiver_same_cf_as_actual_object_ref":true,
        "observed_ms":observed_ms,
        "observation":{"status":"value","value":{"location":0,"length":0}}
    });
    json!({
        "registration_id":registration.registration_id,
        "task_id":registration.task_id,
        "profile":"owned_untitled_text_edit_receiver_v1",
        "provenance":{
            "identity_boundary":{
                "namespace":"33333333-3333-4333-8333-333333333333",
                "generation":1
            },
            "snapshot_id":format!("{stream}-tree-{sequence}"),
            "source_sequence":sequence,
            "observed_ms":start_unix_ms,
            "valid_until_ms":start_unix_ms+2_000,
            "clock_domain":"native_unix_ms"
        },
        "process":{
            "pid":registration.pid,
            "start_seconds":registration.start_seconds,
            "start_micros":registration.start_micros
        },
        "window_id":"window-1",
        "window_object_ref":window,
        "window_frame":{"x":20.0,"y":30.0,"width":160.0,"height":100.0},
        "actual_object_ref":receiver,
        "receiver_frame":{"x":30.0,"y":40.0,"width":100.0,"height":60.0},
        "application_focused_object_ref":receiver,
        "system_focused_object_ref":receiver,
        "ancestry":[
            {"object_ref":scroll,"role":"AXScrollArea"},
            {"object_ref":window,"role":"AXWindow"}
        ],
        "owned_window_count":1,
        "eligible_receiver_count":1,
        "scope_complete":true,
        "profile_eligible":true,
        "marked_range_stable_unmarked":true,
        "observer_state":"continuous",
        "secure":false,
        "ax_document":{
            "before":{"status":{"status":"no_value","code":-25212},"observed_ms":start_unix_ms+5,"timely":true},
            "after":{"status":{"status":"unsupported","code":-25205},"observed_ms":start_unix_ms+10,"timely":true}
        },
        "role":{"status":"value","value":"AXTextArea"},
        "subrole":{"status":"value","value":""},
        "enabled":{"status":"value","value":true},
        "focused":{"status":"value","value":true},
        "value_settable":{"status":"value","value":true},
        "marked_range_before":marked(start_unix_ms+12),
        "marked_range_after":marked(start_unix_ms+20)
    })
}

fn untitled_observation_value(
    sequence: u64,
    callback_ms: u64,
    evidence: Value,
) -> (Header, Value) {
    let stream = "untitled-source-session";
    let mut value = menu_record(sequence, callback_ms, stream, false, "untitled-tree");
    value["stream_id"] = json!(stream);
    value["permissions"]["screen_capture"] = json!(false);
    value["structure"]["app"]["bundle_id"] = json!("com.apple.TextEdit");
    value["structure"]["app"]["name"] = json!("TextEdit");
    value["structure"]["identity_boundary"] = Value::Null;
    value["structure"]["global_focus"] = json!({
        "app":{"state":"unavailable"},
        "window_id":{"state":"unavailable"}
    });
    value["structure"]["background_window_context"] = Value::Null;
    value["structure"]["complete"] = json!(false);
    value["structure"]["incomplete_reason"] =
        json!("generic AX Structure was not observed in untitled-document mode");
    value["structure"]["windows"] = json!([]);
    value["structure"]["active_layer"] = Value::Null;
    value["structure"]["objects"] = json!([]);
    value["structure"]["observer_coverage"] = json!({
        "state":"unavailable",
        "covered_objects":0,
        "read_scoped_objects":0,
        "failed_registrations":0,
        "failures":[]
    });
    value["structure"]["owned_untitled_document_evidence"] = evidence;
    value["structure"]["owned_document_evidence"] = Value::Null;
    value["structure"]["menu_anchors"] = json!([]);
    value["structure"]["menu_context"] = Value::Null;
    value["structure"]["focus_context"] = Value::Null;
    value["structure"]["window_context"] = Value::Null;
    value["structure"]["table_viewports"] = json!([]);
    value["structure"]["table_scope_search"] = Value::Null;
    value["structure"]["row_popup_edit"] = Value::Null;
    value["structure"]["row_revisit"] = Value::Null;
    value["structure"]["modal_context"] = Value::Null;
    value["structure"]["modal_completion_context"] = Value::Null;
    value["structure"]["modal_parent_activation_context"] = Value::Null;
    value["ocr"] = json!({"complete":false,"reason":"not captured","blocks":[]});
    value["structure_started_unix_ms"] = json!(ORIGIN_MS + callback_ms - 25);
    value["structure_finished_unix_ms"] = json!(ORIGIN_MS + callback_ms);
    let header = Header {
        protocol_version: 1,
        kind: "observation".into(),
        stream_id: stream.into(),
        sequence,
        received_uptime_ns: UPTIME_NS + callback_ms * 1_000_000,
        received_unix_ms: ORIGIN_MS + callback_ms,
    };
    (header, value)
}

fn untitled_observation(
    sequence: u64,
    callback_ms: u64,
    evidence: Value,
) -> (Header, super::Observation) {
    let (header, value) = untitled_observation_value(sequence, callback_ms, evidence);
    (header, serde_json::from_value(value).unwrap())
}

#[test]
fn untitled_projection_maps_after_read_start_and_rejects_mismatched_or_expired_evidence() {
    let assets = tempfile::tempdir().unwrap();
    let registration = untitled_registration(assets.path());
    let mut native = config(assets.path());
    native.bundle_id = registration.bundle_id.clone();
    native.pid = Some(registration.pid);
    native.owned_untitled_document_bootstrap = Some(Box::new(registration.clone()));
    let start = ORIGIN_MS + 75;
    let (header, observation) = untitled_observation(
        1,
        100,
        untitled_evidence(&registration, "untitled-source-session", 1, start),
    );

    let raw = observation
        .structure
        .owned_untitled_document_evidence
        .as_ref()
        .unwrap();
    assert!(raw.validate_at(start).is_err());
    let mapped = map_owned_untitled_document_evidence(
        &native,
        "macos/7/wall",
        ORIGIN_MS,
        &header,
        &observation,
        "untitled-source-session-tree-1",
    )
    .unwrap()
    .unwrap();
    assert_eq!(mapped.provenance.observed_ms, 75);
    assert_eq!(mapped.ax_document.after.observed_ms, 85);
    assert!(mapped.ax_document.after.observed_ms > mapped.provenance.observed_ms);
    assert_eq!(mapped.provenance.clock_domain, "macos/7/wall");
    assert_eq!(mapped.provenance.source_sequence, header.sequence);
    mapped.validate_at(100).unwrap();

    for (name, mut invalid_evidence) in [
        ("registration", untitled_evidence(&registration, "untitled-source-session", 1, start)),
        ("sequence", untitled_evidence(&registration, "untitled-source-session", 1, start)),
        ("snapshot", untitled_evidence(&registration, "untitled-source-session", 1, start)),
        ("native clock", untitled_evidence(&registration, "untitled-source-session", 1, start)),
    ] {
        match name {
            "registration" => invalid_evidence["registration_id"] = json!("44444444-4444-4444-8444-444444444444"),
            "sequence" => invalid_evidence["provenance"]["source_sequence"] = json!(2),
            "snapshot" => invalid_evidence["provenance"]["snapshot_id"] = json!("wrong-tree-1"),
            "native clock" => invalid_evidence["provenance"]["clock_domain"] = json!("other"),
            _ => unreachable!(),
        }
        let (bad_header, bad_observation) =
            untitled_observation(1, 100, invalid_evidence);
        assert!(
            map_owned_untitled_document_evidence(
                &native,
                "macos/7/wall",
                ORIGIN_MS,
                &bad_header,
                &bad_observation,
                "untitled-source-session-tree-1",
            )
            .is_err(),
            "invalid {name} evidence was accepted"
        );
    }

    let mut stale = untitled_evidence(&registration, "untitled-source-session", 1, start);
    stale["provenance"]["valid_until_ms"] = json!(ORIGIN_MS + 99);
    let (mut stale_header, mut stale_observation) = untitled_observation(1, 100, stale);
    stale_header.received_unix_ms = ORIGIN_MS + 100;
    stale_observation.structure_finished_unix_ms = Some(ORIGIN_MS + 95);
    stale_observation.structure_finished_uptime_ns = UPTIME_NS + 95_000_000;
    assert!(
        map_owned_untitled_document_evidence(
            &native,
            "macos/7/wall",
            ORIGIN_MS,
            &stale_header,
            &stale_observation,
            "untitled-source-session-tree-1",
        )
        .is_err(),
        "evidence stale at normalized publish time was accepted"
    );
}

#[test]
fn untitled_identity_boundary_is_fixed_for_the_watch() {
    let boundary = SourceIdentityBoundary {
        namespace: "33333333-3333-4333-8333-333333333333".into(),
        generation: 1,
    };
    assert!(validate_untitled_identity_boundary_pin(None, None, &boundary).is_ok());
    assert!(validate_untitled_identity_boundary_pin(
        Some(&boundary.namespace),
        Some(boundary.generation),
        &boundary,
    )
    .is_ok());

    let mut changed_namespace = boundary.clone();
    changed_namespace.namespace = "55555555-5555-4555-8555-555555555555".into();
    assert!(validate_untitled_identity_boundary_pin(
        Some(&boundary.namespace),
        Some(boundary.generation),
        &changed_namespace,
    )
    .is_err());

    let mut changed_generation = boundary.clone();
    changed_generation.generation += 1;
    assert!(validate_untitled_identity_boundary_pin(
        Some(&boundary.namespace),
        Some(boundary.generation),
        &changed_generation,
    )
    .is_err());
}

fn untitled_watch_tracker(
    assets: &Path,
    registration: &OwnedUntitledDocumentRegistration,
) -> WatchTracker {
    let mut native = config(assets);
    native.bundle_id = registration.bundle_id.clone();
    native.pid = Some(registration.pid);
    native.owned_untitled_document_bootstrap = Some(Box::new(registration.clone()));
    WatchTracker::new(native, 7, "macos/7/wall".into(), ORIGIN_MS, 100)
}

#[test]
fn untitled_tracker_rejects_generic_structure_and_unapproved_contexts() {
    let assets = assets();
    let registration = untitled_registration(assets.path());
    let start = ORIGIN_MS + 75;
    let (header, valid) = untitled_observation_value(
        1,
        100,
        untitled_evidence(&registration, "untitled-source-session", 1, start),
    );
    let accepted = untitled_watch_tracker(assets.path(), &registration)
        .ingest(valid.clone(), assets.path(), header.received_unix_ms)
        .expect("the native-shaped untitled projection should be accepted");
    let snapshot = accepted.snapshot.expect("accepted AX read has a snapshot");
    assert!(snapshot.windows.is_empty());
    assert!(snapshot.objects.is_empty());
    assert!(snapshot.owned_untitled_document_evidence.is_some());

    let menu_closed = menu_record(1, 100, "untitled-source-session", false, "untitled-test");
    let menu_open = menu_record(1, 100, "untitled-source-session", true, "untitled-test");
    let window = {
        let mut window = menu_closed["structure"]["windows"][0].clone();
        window["owner_bundle_id"] = json!("com.apple.TextEdit");
        window
    };
    let mut content_object = menu_closed["structure"]["objects"][0].clone();
    content_object["role"] = json!("AXTextArea");
    content_object["title"] = Value::Null;
    content_object["value"] = json!({"type":"text","value":"private TextEdit contents"});
    let focus_context = focus_record(1, 100)["structure"]["focus_context"].clone();
    let row_scope = list04_scope();
    let row_popup_projection = serde_json::to_value(row_popup_structure(
        &row_scope,
        json!({
            "profile_id":"list04-record-status-en-v1",
            "anchor":row_popup_anchor(1, ORIGIN_MS + 100),
            "menu_context":null
        }),
    ))
    .unwrap()["row_popup_edit"]
        .clone();
    let window_context = json!({
        "source_session_id":"untitled-source-session",
        "session_epoch":7,
        "process":{"pid":42,"start_seconds":1_700_000_000,"start_micros":123_456},
        "origin_window_id":"window-1",
        "origin_window_frame":{"x":20.0,"y":30.0,"width":160.0,"height":100.0},
        "verified_source_sequence":1,
        "verified_observed_ms":ORIGIN_MS + 100
    });
    let modal_scope = serde_json::to_value(modal_activation_scope()).unwrap();
    let modal_parent_activation = serde_json::to_value(modal_activation_structure(
        modal_activation_scope(),
        "untitled-source-session",
        1,
        ORIGIN_MS + 100,
        interaction_contracts::desktop::source::KernelProcessIdentity {
            pid: registration.pid,
            start_seconds: registration.start_seconds,
            start_micros: registration.start_micros,
        },
    ))
    .unwrap()["modal_parent_activation_context"]
        .clone();
    let modal_frame = json!({"x":20.0,"y":30.0,"width":160.0,"height":100.0});
    let modal_completion = json!({
        "allowed_scope":modal_scope,
        "source_session_id":"untitled-source-session",
        "session_epoch":7,
        "process":{"pid":registration.pid,"start_seconds":registration.start_seconds,"start_micros":registration.start_micros},
        "result":{
            "kind":"closed",
            "parent_window_id":"window-1",
            "parent_window_frame":modal_frame,
            "parent_z_index":1,
            "focused_window_id":"window-1",
            "matching_sheet_absent":true,
            "background_policy":"unchanged"
        },
        "verified_source_sequence":1,
        "verified_observed_ms":ORIGIN_MS + 100
    });
    let modal_context = json!({
        "allowed_scope":serde_json::to_value(modal_activation_scope()).unwrap(),
        "source_session_id":"untitled-source-session",
        "session_epoch":7,
        "process":{"pid":registration.pid,"start_seconds":registration.start_seconds,"start_micros":registration.start_micros},
        "parent":{"instance_ref":"modal-parent","window_id":"window-1","frame":modal_frame,"z_index":1},
        "sheet":{"instance_ref":"modal-sheet","window_id":"window-2","parent_window_id":"window-1",
            "frame":{"x":35.0,"y":40.0,"width":80.0,"height":40.0},"z_index":0,"ax_modal":"absent","focused":true},
        "focused_window_id":"window-2",
        "controls_complete":true,
        "controls":[{
            "instance_ref":"modal-control",
            "fingerprint":{"app":"com.apple.TextEdit","app_pid":registration.pid,"window_id":"window-2",
                "ancestor_roles":["AXWindow","AXSheet"],"group":null,"role":"AXButton","subrole":null,
                "label":"Continue","sibling_index":0,"frame":[40,50,40,20],"scroll_container":null},
            "label":"Continue","frame":{"x":40.0,"y":50.0,"width":40.0,"height":20.0},
            "enabled":true,"in_view":true,"secure":false,"actions":["press"],"value":null
        }],
        "menu_stage":null,
        "verified_source_sequence":1,
        "verified_observed_ms":ORIGIN_MS + 100
    });
    let row_revisit = json!({
        "profile_id":"list01-saved-views-zh-v1",
        "target":{
            "table_scope":{"scroll_path":[
                {"role":"ax_scroll_area","label":"Preferences content"},
                {"role":"ax_scroll_area","label":"Saved views"}],"column_headers":["Entry"]},
            "conditions":[{"column_name":"Entry","value":{"type":"text","value":"Quarterly review"}}]
        },
        "navigation_census":{"complete":true,"scanned_nodes":2,"matching_home":1,"matching_away":1,"radio_controls":2,"secure_nodes":0},
        "home_instance_ref":"home-radio","away_instance_ref":"away-radio",
        "current_page":"home","window":window_context
    });
    let background_window_context = json!({
        "window":window_context,
        "hidden":{"state":"known","value":false},
        "minimized":{"state":"known","value":false}
    });

    let mut cases: Vec<(&str, Value)> = Vec::new();
    let mut windows_only = valid.clone();
    windows_only["structure"]["windows"] = json!([window.clone()]);
    cases.push(("windows", windows_only));

    let mut active_layer = valid.clone();
    active_layer["structure"]["active_layer"] = json!("window-1");
    cases.push(("active_layer", active_layer));

    let mut objects = valid.clone();
    objects["structure"]["windows"] = json!([window]);
    objects["structure"]["objects"] = json!([content_object]);
    objects["structure"]["observer_coverage"]["read_scoped_objects"] = json!(1);
    cases.push(("objects", objects));

    let mut menu_anchors = valid.clone();
    menu_anchors["structure"]["menu_anchors"] = menu_closed["structure"]["menu_anchors"].clone();
    cases.push(("menu_anchors", menu_anchors));
    let mut menu_context_record = valid.clone();
    menu_context_record["structure"]["menu_context"] = menu_open["structure"]["menu_context"].clone();
    cases.push(("menu_context", menu_context_record));
    let mut focus = valid.clone();
    focus["structure"]["focus_context"] = focus_context;
    cases.push(("focus_context", focus));
    let mut window_record = valid.clone();
    window_record["structure"]["window_context"] = window_context.clone();
    cases.push(("window_context", window_record));
    let mut background = valid.clone();
    background["structure"]["background_window_context"] = background_window_context;
    cases.push(("background_window_context", background));
    let mut table_viewports = valid.clone();
    table_viewports["structure"]["table_viewports"] =
        table_viewport_record(json!(0))["structure"]["table_viewports"].clone();
    cases.push(("table_viewports", table_viewports));
    let mut table_search = valid.clone();
    table_search["structure"]["table_scope_search"] = row_popup_census(&row_scope);
    cases.push(("table_scope_search", table_search));
    let mut row_popup = valid.clone();
    row_popup["structure"]["row_popup_edit"] = row_popup_projection;
    cases.push(("row_popup_edit", row_popup));
    let mut row_revisit_record = valid.clone();
    row_revisit_record["structure"]["row_revisit"] = row_revisit;
    cases.push(("row_revisit", row_revisit_record));
    let mut modal = valid.clone();
    modal["structure"]["modal_context"] = modal_context;
    cases.push(("modal_context", modal));
    let mut modal_activation = valid.clone();
    modal_activation["structure"]["modal_parent_activation_context"] = modal_parent_activation;
    cases.push(("modal_parent_activation_context", modal_activation));
    let mut modal_done = valid.clone();
    modal_done["structure"]["modal_completion_context"] = modal_completion;
    cases.push(("modal_completion_context", modal_done));
    let mut file_backed = valid.clone();
    file_backed["structure"]["owned_document_evidence"] = owned_sidecar(1, 100, 1);
    cases.push(("owned_document_evidence", file_backed));
    let mut generic_identity = valid.clone();
    generic_identity["structure"]["identity_boundary"] = json!({
        "namespace":"55555555-5555-4555-8555-555555555555","generation":1
    });
    cases.push(("identity_boundary", generic_identity));
    let mut generic_global_focus = valid.clone();
    generic_global_focus["structure"]["global_focus"] = menu_closed["structure"]["global_focus"].clone();
    cases.push(("global_focus", generic_global_focus));
    let mut generic_observer = valid.clone();
    generic_observer["structure"]["observer_coverage"]["state"] = json!("available");
    cases.push(("observer_coverage", generic_observer));
    let mut generic_observer_count = valid.clone();
    generic_observer_count["structure"]["observer_coverage"]["covered_objects"] = json!(1);
    cases.push(("observer_coverage_count", generic_observer_count));
    let mut generic_app_name = valid.clone();
    generic_app_name["structure"]["app"]["name"] = json!("Fixture");
    cases.push(("app_name", generic_app_name));
    let mut complete_structure = valid.clone();
    complete_structure["structure"]["complete"] = json!(true);
    cases.push(("complete_structure", complete_structure));
    let mut wrong_incomplete_reason = valid.clone();
    wrong_incomplete_reason["structure"]["incomplete_reason"] = json!("different source scope");
    cases.push(("incomplete_reason", wrong_incomplete_reason));
    let mut frame_reference = valid.clone();
    frame_reference["frame_ref"] = json!("unrequested-frame");
    cases.push(("frame_ref", frame_reference));
    let mut completed_ocr = valid.clone();
    completed_ocr["ocr"]["complete"] = json!(true);
    cases.push(("ocr_complete", completed_ocr));
    let mut generic_ocr_reason = valid.clone();
    generic_ocr_reason["ocr"]["reason"] = json!("unexpected text payload");
    cases.push(("ocr_reason", generic_ocr_reason));
    let mut native_error = valid.clone();
    native_error["errors"] = json!(["unexpected capture warning"]);
    cases.push(("errors", native_error));

    for (field, record) in cases {
        let error = untitled_watch_tracker(assets.path(), &registration)
            .ingest(record, assets.path(), header.received_unix_ms)
            .expect_err(field);
        assert!(
            error.contains("untitled TextEdit Source contained generic UI or capture payload"),
            "{field} was rejected by a later unrelated check: {error}"
        );
    }
}

#[test]
fn untitled_tracker_rejects_unsolicited_frame_and_capture_result_records() {
    let assets = assets();
    let registration = untitled_registration(assets.path());

    let mut frame_tracker = untitled_watch_tracker(assets.path(), &registration);
    let frame_error = frame_tracker
        .ingest(
            complete(1, 100, "untitled-unrequested-frame"),
            assets.path(),
            ORIGIN_MS + 100,
        )
        .expect_err("untitled observation cannot accept an unsolicited frame");
    assert_eq!(
        frame_error,
        "untitled TextEdit Source cannot publish frame or capture data"
    );

    let mut capture = capture_result_record();
    capture["sequence"] = json!(1);
    capture["received_uptime_ns"] = json!(UPTIME_NS + 100_000_000);
    capture["received_unix_ms"] = json!(ORIGIN_MS + 100);
    let capture_error = untitled_watch_tracker(assets.path(), &registration)
        .ingest(capture, assets.path(), ORIGIN_MS + 100)
        .expect_err("untitled observation cannot accept a capture result");
    assert_eq!(
        capture_error,
        "untitled TextEdit Source cannot publish frame or capture data"
    );
}

#[test]
fn untitled_tracker_handles_one_ms_start_floor_offset_without_extending_expiry() {
    let assets = assets();
    let registration = untitled_registration(assets.path());
    let raw_start = ORIGIN_MS + 75;
    let raw_expiry = raw_start + 2_000;
    let (header, mut record) = untitled_observation_value(
        1,
        100,
        untitled_evidence(&registration, "untitled-source-session", 1, raw_start),
    );
    // The Unix-millisecond clock pair rounds the read start up by 1 ms while
    // the monotonic-derived Source timestamp uses ceil(age), landing 1 ms
    // earlier. This remains inside the mapper's existing wall/uptime bound.
    record["structure_started_uptime_ns"] = json!(UPTIME_NS + 74_001_000);
    record["structure_started_unix_ms"] = json!(raw_start);

    let report = untitled_watch_tracker(assets.path(), &registration)
        .ingest(record, assets.path(), header.received_unix_ms)
        .expect("a bounded one-millisecond floor offset should remain admissible");
    let snapshot = report.snapshot.expect("the valid untitled read has a snapshot");
    let evidence = snapshot
        .owned_untitled_document_evidence
        .as_ref()
        .expect("typed untitled evidence remains attached");
    assert_eq!(evidence.provenance.observed_ms, raw_start - ORIGIN_MS);
    assert_eq!(snapshot.observed_ms, evidence.provenance.observed_ms);
    assert_eq!(evidence.provenance.valid_until_ms, raw_expiry - ORIGIN_MS);
    assert!(evidence.validate_at(raw_expiry - ORIGIN_MS).is_err());
}

fn modal_activation_scope() -> AllowedModalScope {
    AllowedModalScope::DismissNotice {
        application: "Interaction Fixture".into(),
        modal: "Session notice".into(),
        control: "Continue".into(),
        background: ModalBackgroundPolicy::Unchanged,
        no_unrelated_controls: true,
    }
}

fn modal_activation_structure(
    scope: AllowedModalScope,
    source_session_id: &str,
    sequence: u64,
    raw_finished_ms: u64,
    process: interaction_contracts::desktop::source::KernelProcessIdentity,
) -> NativeStructure {
    let parent_ref = ObjectRef::new("modal-parent").unwrap();
    let sheet_ref = ObjectRef::new("modal-sheet").unwrap();
    let parent_frame = Rect {
        x: 20.0,
        y: 30.0,
        width: 800.0,
        height: 600.0,
    };
    let sheet_frame = Rect {
        x: 180.0,
        y: 160.0,
        width: 420.0,
        height: 280.0,
    };
    let parent = ModalParentWindow {
        instance_ref: parent_ref.clone(),
        window_id: "window-7".into(),
        frame: parent_frame,
        z_index: 1,
    };
    let sheet = ModalActivationSheet {
        instance_ref: sheet_ref.clone(),
        window_id: "window-8".into(),
        parent_window_id: parent.window_id.clone(),
        frame: sheet_frame,
        z_index: 0,
        ax_modal: ModalAxModalState::Absent,
    };
    let context = ModalParentActivationContext {
        allowed_scope: scope,
        source_session_id: source_session_id.into(),
        session_epoch: 7,
        process: process.clone(),
        parent: parent.clone(),
        sheet: sheet.clone(),
        census: ModalActivationCensus {
            complete: true,
            scanned_nodes: 3,
            interactive_controls: 1,
            matching_scope_controls: 1,
            secure_nodes: 0,
        },
        verified_source_sequence: sequence,
        verified_observed_ms: raw_finished_ms,
    };
    let structural_object = |instance_ref: ObjectRef,
                             parent_ref: Option<ObjectRef>,
                             window_id: &str,
                             role: &str,
                             subrole: Option<&str>,
                             frame: Rect| UiObject {
        instance_ref,
        parent: parent_ref,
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
    };
    NativeStructure {
        app: AppIdentity {
            bundle_id: "com.lingxi.computer-user.mvp-fixture".into(),
            name: "Interaction Fixture".into(),
            pid: process.pid,
        },
        global_focus: Some(GlobalFocusObservation {
            app: ObservationFact::Known {
                value: AppIdentity {
                    bundle_id: "com.example.foreign".into(),
                    name: "Foreign App".into(),
                    pid: 99,
                },
            },
            window_id: ObservationFact::Unavailable,
        }),
        background_window_context: None,
        identity_boundary: None,
        owned_document_evidence: None,
        owned_untitled_document_evidence: None,
        owned_first_save_source_proof: None,
        owned_first_save_saved_document_proof: None,
        observer_coverage: ObserverCoverage {
            state: SourceState::Unavailable,
            covered_objects: 0,
            read_scoped_objects: 2,
            failed_registrations: 0,
            failures: vec![],
        },
        windows: vec![
            WindowInfo {
                window_id: parent.window_id.clone(),
                title: None,
                frame: parent_frame,
                z_index: parent.z_index,
                kind: LayerKind::Window,
                modal: false,
                owner_bundle_id: "com.lingxi.computer-user.mvp-fixture".into(),
            },
            WindowInfo {
                window_id: sheet.window_id.clone(),
                title: Some("Session notice".into()),
                frame: sheet_frame,
                z_index: sheet.z_index,
                kind: LayerKind::Sheet,
                modal: true,
                owner_bundle_id: "com.lingxi.computer-user.mvp-fixture".into(),
            },
        ],
        active_layer: None,
        complete: false,
        incomplete_reason: Some("inactive modal activation projection".into()),
        objects: vec![
            structural_object(
                parent_ref,
                None,
                &parent.window_id,
                "AXWindow",
                Some("AXStandardWindow"),
                parent_frame,
            ),
            structural_object(
                sheet_ref,
                Some(parent.instance_ref.clone()),
                &sheet.window_id,
                "AXSheet",
                None,
                sheet_frame,
            ),
        ],
        menu_anchors: vec![],
        menu_context: None,
        focus_context: None,
        window_context: None,
        table_viewports: vec![],
        table_scope_search: None,
        row_popup_edit: None,
        modal_context: None,
        modal_completion_context: None,
        modal_parent_activation_context: Some(context),
        row_revisit: None,
    }
}

#[test]
fn inactive_modal_activation_stays_readonly_and_cannot_seed_completion() {
    let directory = tempfile::tempdir().unwrap();
    let scope = modal_activation_scope();
    let mut config = config(directory.path());
    config.bundle_id = "com.lingxi.computer-user.mvp-fixture".into();
    config.pid = Some(42);
    config.modal_scope = Some(scope.clone());
    config.modal_parent_window_id = Some("window-7".into());
    let header = Header {
        protocol_version: 1,
        kind: "observation".into(),
        stream_id: "modal-activation-watch".into(),
        sequence: 9,
        received_uptime_ns: UPTIME_NS + 100_000_000,
        received_unix_ms: ORIGIN_MS + 100,
    };
    let process = interaction_contracts::desktop::source::KernelProcessIdentity {
        pid: 42,
        start_seconds: 100,
        start_micros: 200,
    };
    let mut structure = modal_activation_structure(
        scope.clone(),
        &header.stream_id,
        header.sequence,
        header.received_unix_ms,
        process.clone(),
    );
    let update = attach_modal_projection(
        &mut structure,
        ModalProjectionContext {
            config: &config,
            header: &header,
            session_epoch: 7,
            raw_finished_ms: Some(header.received_unix_ms),
            source_ms: 100,
            prior_identity: None,
            prior_anchor: None,
        },
    )
    .unwrap();
    let identity = update.identity.unwrap();
    let activation = structure.modal_parent_activation_context.as_ref().unwrap();
    assert_eq!(activation.verified_observed_ms, 100);
    assert_eq!(activation.verified_source_sequence, header.sequence);
    assert!(structure.active_layer.is_none());
    assert!(!identity.sheet_observed_while_active);
    assert!(update.menu_anchor.is_none());

    let mut active_layer_spoof = modal_activation_structure(
        scope.clone(),
        &header.stream_id,
        header.sequence,
        header.received_unix_ms,
        process.clone(),
    );
    active_layer_spoof.active_layer = Some("window-8".into());
    assert!(
        attach_modal_projection(
            &mut active_layer_spoof,
            ModalProjectionContext {
                config: &config,
                header: &header,
                session_epoch: 7,
                raw_finished_ms: Some(header.received_unix_ms),
                source_ms: 100,
                prior_identity: None,
                prior_anchor: None,
            }
        )
        .err()
        .unwrap()
        .contains("active layer")
    );

    let mut completion_after_inactive = structure;
    completion_after_inactive.modal_parent_activation_context = None;
    completion_after_inactive.modal_completion_context = Some(ModalCompletionContext {
        allowed_scope: scope,
        source_session_id: header.stream_id.clone(),
        session_epoch: 7,
        process,
        result: ModalCompletionResult::Closed {
            parent_window_id: "window-7".into(),
            parent_window_frame: Rect {
                x: 20.0,
                y: 30.0,
                width: 800.0,
                height: 600.0,
            },
            parent_z_index: 1,
            focused_window_id: "window-7".into(),
            matching_sheet_absent: true,
            background_policy: ModalBackgroundPolicy::Unchanged,
        },
        verified_source_sequence: header.sequence,
        verified_observed_ms: header.received_unix_ms,
    });
    assert!(
        attach_modal_projection(
            &mut completion_after_inactive,
            ModalProjectionContext {
                config: &config,
                header: &header,
                session_epoch: 7,
                raw_finished_ms: Some(header.received_unix_ms),
                source_ms: 100,
                prior_identity: Some(&identity),
                prior_anchor: None,
            }
        )
        .err()
        .unwrap()
        .contains("completion changed")
    );
}

fn tracker(assets: &Path) -> WatchTracker {
    WatchTracker::new(config(assets), 7, "macos/7/wall".into(), ORIGIN_MS, 100)
}

fn assets() -> tempfile::TempDir {
    let assets = tempfile::tempdir().unwrap();
    fs::write(assets.path().join("capture.png"), IMAGE).unwrap();
    assets
}

fn frame(status: &str, image_id: Option<&str>, callback_ms: u64) -> Value {
    let complete = status == "complete";
    json!({
        "status": status,
        "display_time_ticks": complete.then_some(UPTIME_NS + (callback_ms - 10) * 1_000_000),
        "display_time_uptime_ns": complete.then_some(UPTIME_NS + (callback_ms - 10) * 1_000_000),
        "source_unix_ms": complete.then_some(ORIGIN_MS + callback_ms - 10),
        "geometry_revision": 1,
        "width_px": 320,
        "height_px": 200,
        "scale_factor": 2.0,
        "content_scale": 2.0,
        "content_rect": {"x":0.0,"y":0.0,"width":160.0,"height":100.0},
        "dirty_rects": [],
        "frame_id": image_id,
        "window_id": "window-1",
        "pid": 42,
        "frame": {"x":20.0,"y":30.0,"width":160.0,"height":100.0},
        "byte_length": if complete { IMAGE.len() as u64 } else { 0 },
        "png_file": complete.then_some("capture.png"),
    })
}

fn record(stream: &str, sequence: u64, callback_ms: u64, frame: Value) -> Value {
    json!({
        "protocol_version": 1,
        "kind": "frame",
        "stream_id": stream,
        "sequence": sequence,
        "received_uptime_ns": UPTIME_NS + callback_ms * 1_000_000,
        "received_unix_ms": ORIGIN_MS + callback_ms,
        "frame": frame,
    })
}

fn complete(sequence: u64, callback_ms: u64, image_id: &str) -> Value {
    record(
        "stream-a",
        sequence,
        callback_ms,
        frame("complete", Some(image_id), callback_ms),
    )
}

fn idle(sequence: u64, callback_ms: u64, image_id: Option<&str>) -> Value {
    record(
        "stream-a",
        sequence,
        callback_ms,
        frame("idle", image_id, callback_ms),
    )
}

#[test]
fn idle_preserves_original_pixels_and_only_advances_callback_provenance() {
    let assets = assets();
    let mut tracker = tracker(assets.path());
    let first = tracker
        .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 150)
        .unwrap();
    let original = first.frame_meta.unwrap();
    assert_eq!(original.source_ms, 90);
    assert_eq!(original.byte_length, IMAGE.len() as u64);
    assert_eq!(original.checksum, format!("{:x}", Sha256::digest(IMAGE)));
    let original_stream = original.stream_info().unwrap().clone();

    let mut idle = idle(2, 900, Some("image-a"));
    // SDK IDLE metadata is not a new capture timestamp and must not refresh the image.
    idle["frame"]["display_time_ticks"] = json!(UPTIME_NS + 900_000_000);
    idle["frame"]["display_time_uptime_ns"] = json!(UPTIME_NS + 900_000_000);
    idle["frame"]["source_unix_ms"] = json!(ORIGIN_MS + 900);
    let report = tracker
        .ingest(idle, assets.path(), ORIGIN_MS + 1_200)
        .unwrap();
    let meta = report.frame_meta.unwrap();
    assert_eq!(meta.status, FrameStatus::Idle);
    assert_eq!(meta.source_ms, original.source_ms);
    assert_eq!(meta.checksum, original.checksum);
    assert_eq!(meta.byte_length, 0);
    assert_eq!(meta.source_sequence, 2);
    let stream = meta.stream_info().unwrap().clone();
    assert_eq!(stream.image_frame_id, original_stream.image_frame_id);
    assert_eq!(
        stream.display_time_ticks,
        original_stream.display_time_ticks
    );
    assert_eq!(stream.display_time_ns, original_stream.display_time_ns);
    assert_eq!(stream.callback_ms, 900);
    assert_eq!(stream.received_uptime_ns, UPTIME_NS + 900_000_000);
    assert_eq!(report.health[0].state, SourceState::Available);
}

#[test]
fn first_idle_and_wrong_image_idle_cannot_establish_current_pixels() {
    let assets = assets();
    let mut tracker = tracker(assets.path());
    let report = tracker
        .ingest(
            idle(1, 100, Some("unknown-image")),
            assets.path(),
            ORIGIN_MS + 100,
        )
        .unwrap();
    let meta = report.frame_meta.unwrap();
    assert!(meta.stream_info().unwrap().clone().image_frame_id.is_none());
    assert!(meta.checksum.is_empty());
    assert_eq!(report.health[0].state, SourceState::Unavailable);

    tracker
        .ingest(complete(2, 200, "image-a"), assets.path(), ORIGIN_MS + 200)
        .unwrap();
    let report = tracker
        .ingest(
            idle(3, 300, Some("image-b")),
            assets.path(),
            ORIGIN_MS + 300,
        )
        .unwrap();
    assert!(
        report
            .frame_meta
            .unwrap()
            .stream_info()
            .unwrap()
            .clone()
            .image_frame_id
            .is_none()
    );
    assert_eq!(report.health[0].state, SourceState::Unavailable);
}

#[test]
fn geometry_changes_on_idle_clear_pixels_until_a_new_complete_image() {
    let assets = assets();
    let changes = [
        ("window_id", json!("window-2")),
        ("width_px", json!(321)),
        ("scale_factor", json!(1.0)),
        ("content_scale", json!(1.0)),
        (
            "frame",
            json!({"x":21.0,"y":30.0,"width":160.0,"height":100.0}),
        ),
        (
            "content_rect",
            json!({"x":1.0,"y":0.0,"width":160.0,"height":100.0}),
        ),
    ];
    for (field, value) in changes {
        let mut tracker = tracker(assets.path());
        tracker
            .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
            .unwrap();
        let mut changed = idle(2, 200, Some("image-a"));
        changed["frame"]["geometry_revision"] = json!(2);
        changed["frame"][field] = value.clone();
        let report = tracker
            .ingest(changed, assets.path(), ORIGIN_MS + 200)
            .unwrap();
        assert!(
            report
                .frame_meta
                .unwrap()
                .stream_info()
                .unwrap()
                .clone()
                .image_frame_id
                .is_none(),
            "{field}"
        );
        assert_eq!(report.health[0].state, SourceState::Unavailable, "{field}");

        let mut replacement = complete(3, 300, "image-b");
        replacement["frame"]["geometry_revision"] = json!(2);
        replacement["frame"][field] = value;
        let report = tracker
            .ingest(replacement, assets.path(), ORIGIN_MS + 300)
            .unwrap();
        assert_eq!(
            report
                .frame_meta
                .unwrap()
                .stream_info()
                .unwrap()
                .clone()
                .image_frame_id
                .as_deref(),
            Some("image-b")
        );
        assert_eq!(report.health[0].state, SourceState::Available);
    }
}

#[test]
fn sequence_must_be_contiguous_and_the_stream_identity_cannot_change() {
    let assets = assets();
    for (stream, sequence) in [
        ("stream-a", 0),
        ("stream-a", 1),
        ("stream-a", 3),
        ("stream-b", 2),
    ] {
        let mut tracker = tracker(assets.path());
        tracker
            .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
            .unwrap();
        let next = record(stream, sequence, 200, frame("idle", Some("image-a"), 200));
        assert!(
            tracker
                .ingest(next, assets.path(), ORIGIN_MS + 200)
                .is_err(),
            "{stream}/{sequence}"
        );
    }
}

#[test]
fn a_helper_session_must_start_at_sequence_one() {
    let assets = assets();
    for sequence in [0, 2, u64::MAX] {
        assert!(
            tracker(assets.path())
                .ingest(idle(sequence, 100, None), assets.path(), ORIGIN_MS + 100)
                .is_err(),
            "initial sequence {sequence}"
        );
    }
    let mut tracker = tracker(assets.path());
    tracker
        .ingest(idle(1, 100, None), assets.path(), ORIGIN_MS + 100)
        .unwrap();
    tracker
        .ingest(idle(2, 200, None), assets.path(), ORIGIN_MS + 200)
        .unwrap();
    assert!(
        tracker
            .ingest(idle(1, 300, None), assets.path(), ORIGIN_MS + 300)
            .is_err()
    );
}

#[test]
fn completed_images_reject_replayed_identity_display_time_and_inconsistent_source_time() {
    let assets = assets();
    let mut cases = Vec::new();
    cases.push(complete(2, 200, "image-a"));
    for display_ns in [
        UPTIME_NS + 90_000_000,
        UPTIME_NS + 89_000_000,
        UPTIME_NS + 201_000_000,
    ] {
        let mut value = complete(2, 200, "image-b");
        value["frame"]["display_time_uptime_ns"] = json!(display_ns);
        cases.push(value);
    }
    let mut inconsistent = complete(2, 200, "image-b");
    inconsistent["frame"]["source_unix_ms"] = json!(ORIGIN_MS + 195);
    cases.push(inconsistent);
    for value in cases {
        let mut tracker = tracker(assets.path());
        tracker
            .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
            .unwrap();
        assert!(
            tracker
                .ingest(value, assets.path(), ORIGIN_MS + 200)
                .is_err()
        );
    }
}

#[test]
fn clock_discontinuities_and_stale_or_future_callbacks_are_rejected() {
    let assets = assets();
    for received_unix_ms in [ORIGIN_MS + 50, ORIGIN_MS + 350] {
        let mut tracker = tracker(assets.path());
        tracker
            .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
            .unwrap();
        let mut next = idle(2, 200, Some("image-a"));
        next["received_unix_ms"] = json!(received_unix_ms);
        assert!(
            tracker
                .ingest(next, assets.path(), ORIGIN_MS + 400)
                .is_err()
        );
    }
    for now in [ORIGIN_MS + 99, ORIGIN_MS + 3_101] {
        assert!(
            tracker(assets.path())
                .ingest(idle(1, 100, None), assets.path(), now)
                .is_err()
        );
    }
    let mut predates_origin = idle(1, 100, None);
    predates_origin["received_unix_ms"] = json!(ORIGIN_MS - 1);
    assert!(
        tracker(assets.path())
            .ingest(predates_origin, assets.path(), ORIGIN_MS)
            .is_err()
    );
}

#[test]
fn matching_backward_wall_and_uptime_clocks_are_still_rejected() {
    let assets = assets();
    let mut tracker = tracker(assets.path());
    tracker
        .ingest(complete(1, 200, "image-a"), assets.path(), ORIGIN_MS + 200)
        .unwrap();
    assert!(
        tracker
            .ingest(
                idle(2, 100, Some("image-a")),
                assets.path(),
                ORIGIN_MS + 200
            )
            .is_err()
    );
}

#[test]
fn ordered_records_can_carry_older_callbacks_from_a_different_source_lane() {
    let assets = assets();
    let mut tracker = tracker(assets.path());
    tracker
        .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
        .unwrap();

    let mut observation = record("stream-a", 2, 300, Value::Null);
    observation["kind"] = json!("observation");
    observation["permissions"] = json!({"accessibility":true,"screen_capture":true});
    observation["structure"] = json!({
        "app":{"bundle_id":"test.app","name":"Test","pid":42},
        "identity_boundary":{"namespace":"11111111-1111-4111-8111-111111111111","generation":1},
        "windows":[], "active_layer":null, "complete":true,
        "incomplete_reason":null, "objects":[],
        "observer_coverage":{"state":"available","covered_objects":0,
            "read_scoped_objects":0,"failed_registrations":0,"failures":[]},
        "menu_anchors":[], "menu_context":null,
    });
    observation["structure_started_uptime_ns"] = json!(UPTIME_NS + 250_000_000);
    observation["structure_finished_uptime_ns"] = json!(UPTIME_NS + 300_000_000);
    observation["frame_ref"] = json!("image-a");
    observation["tree_revision"] = json!(1);
    observation["observer_revision"] = json!(1);
    observation["observer_available"] = json!(true);
    observation["observer_reason"] = Value::Null;
    observation["ocr"] = json!({"complete":true,"reason":null,"blocks":[]});
    observation["errors"] = json!([]);
    observation["observer_available"] = json!(false);
    observation["observer_reason"] = json!("destroy notification unsupported");
    observation["structure"]["observer_coverage"] = json!({"state":"unavailable",
        "covered_objects":0,"read_scoped_objects":0,"failed_registrations":0,"failures":[]});
    let report = tracker
        .ingest(observation, assets.path(), ORIGIN_MS + 400)
        .unwrap();
    assert_eq!(
        report
            .health
            .iter()
            .find(|h| h.source == SourceKind::Ax)
            .unwrap()
            .state,
        SourceState::Available
    );
    let observer = report
        .health
        .iter()
        .find(|h| h.source == SourceKind::AxObserver)
        .unwrap();
    assert_eq!(observer.state, SourceState::Unavailable);
    assert_eq!(
        observer.reason.as_deref(),
        Some("AX notification observer is unavailable")
    );
    let snapshot = report.snapshot.unwrap();
    assert_eq!(snapshot.observed_ms, 250);
    assert_eq!(snapshot.frame_ref.as_deref(), Some("image-a"));

    let mut health = record("stream-a", 3, 300, Value::Null);
    health["kind"] = json!("health");
    health["source"] = json!("ax");
    health["state"] = json!("available");
    health["reason"] = Value::Null;
    let report = tracker
        .ingest(health, assets.path(), ORIGIN_MS + 400)
        .unwrap();
    assert_eq!(report.health[0].at_ms, 300);

    // The queued IDLE callback is newer than the previous frame callback but
    // older than the intervening AX read; its wall/uptime mapping still agrees.
    let report = tracker
        .ingest(
            idle(4, 200, Some("image-a")),
            assets.path(),
            ORIGIN_MS + 400,
        )
        .unwrap();
    let meta = report.frame_meta.unwrap();
    assert_eq!(meta.source_ms, 90);
    assert_eq!(meta.stream_info().unwrap().clone().callback_ms, 200);
    assert_eq!(report.health[0].state, SourceState::Available);
}

#[test]
fn a_new_tracker_starts_without_the_previous_stream_image_or_drop_counts() {
    let assets = assets();
    let mut old = tracker(assets.path());
    old.ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
        .unwrap();
    let mut gap = idle(2, 200, None);
    gap["kind"] = json!("gap");
    gap["dropped_frames"] = json!(4);
    old.ingest(gap, assets.path(), ORIGIN_MS + 200).unwrap();
    let mut fresh = WatchTracker::new(
        config(assets.path()),
        8,
        "macos/8/wall".into(),
        ORIGIN_MS,
        100,
    );
    let mut first = idle(1, 300, Some("image-a"));
    first["stream_id"] = json!("stream-b");
    let report = fresh.ingest(first, assets.path(), ORIGIN_MS + 300).unwrap();
    let meta = report.frame_meta.unwrap();
    assert_eq!(meta.session_epoch, 8);
    assert_eq!(meta.surface.epoch, 8);
    let stream = meta.stream_info().unwrap().clone();
    assert_eq!(stream.stream_id, "stream-b");
    assert!(stream.image_frame_id.is_none());
    assert_eq!(stream.dropped_frames, 0);
    assert_eq!(report.health[0].state, SourceState::Unavailable);
}

#[test]
fn gap_counts_accumulate_and_a_gap_revokes_the_cached_complete_image() {
    let assets = assets();
    let mut tracker = tracker(assets.path());
    tracker
        .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
        .unwrap();
    for (sequence, callback_ms, dropped) in [(2, 200, 4), (4, 400, 2)] {
        let mut gap = idle(sequence, callback_ms, None);
        gap["kind"] = json!("gap");
        gap["dropped_frames"] = json!(dropped);
        let report = tracker
            .ingest(gap, assets.path(), ORIGIN_MS + callback_ms)
            .unwrap();
        assert_eq!(report.health.len(), 4);
        assert!(
            report
                .health
                .iter()
                .all(|health| health.state == SourceState::Unavailable)
        );
        if sequence == 2 {
            let report = tracker
                .ingest(
                    idle(3, 300, Some("image-a")),
                    assets.path(),
                    ORIGIN_MS + 300,
                )
                .unwrap();
            let stream = report.frame_meta.unwrap().stream_info().unwrap().clone();
            assert_eq!(stream.dropped_frames, 4);
            assert!(stream.image_frame_id.is_none());
        }
    }
    let report = tracker
        .ingest(complete(5, 500, "image-b"), assets.path(), ORIGIN_MS + 500)
        .unwrap();
    assert_eq!(
        report
            .frame_meta
            .unwrap()
            .stream_info()
            .unwrap()
            .clone()
            .dropped_frames,
        6
    );
}

#[test]
fn wrong_target_and_invalid_frame_geometry_never_publish_metadata() {
    let assets = assets();
    for (field, value) in [
        ("pid", json!(0)),
        ("pid", json!(43)),
        ("window_id", json!("")),
        ("width_px", json!(0)),
        ("width_px", json!(4_097)),
        ("height_px", json!(4_097)),
        ("geometry_revision", json!(0)),
        ("scale_factor", json!(0.0)),
        ("content_scale", json!(-1.0)),
        (
            "frame",
            json!({"x":0.0,"y":0.0,"width":-1.0,"height":100.0}),
        ),
        (
            "dirty_rects",
            json!(vec![json!({"x":0.0,"y":0.0,"width":1.0,"height":1.0}); 257]),
        ),
    ] {
        let mut value_record = complete(1, 100, "image-a");
        value_record["frame"][field] = value;
        assert!(
            tracker(assets.path())
                .ingest(value_record, assets.path(), ORIGIN_MS + 100)
                .is_err(),
            "{field}"
        );
    }
}

#[test]
fn registered_frame_window_matches_fixed_target_after_contextless_startup_ax_read() {
    let assets = assets();
    let initial = menu_record(1, 100, "same-source-session", false, "stable-tree");

    let mut accepted_tracker = menu_tracker(assets.path());
    let initial_report = accepted_tracker
        .ingest(initial.clone(), assets.path(), ORIGIN_MS + 150)
        .unwrap();
    assert!(
        initial_report
            .snapshot
            .as_ref()
            .is_some_and(|snapshot| snapshot.window_context.is_none()),
        "pre-frame AX is admitted without a window-context authority claim"
    );
    assert!(
        accepted_tracker
            .ingest(complete(2, 200, "image-a"), assets.path(), ORIGIN_MS + 250)
            .unwrap()
            .frame_meta
            .is_some()
    );

    let mut rejected_tracker = menu_tracker(assets.path());
    rejected_tracker
        .ingest(initial, assets.path(), ORIGIN_MS + 150)
        .unwrap();
    let mut wrong_window = complete(2, 200, "image-b");
    wrong_window["frame"]["window_id"] = json!("window-2");
    let error = rejected_tracker
        .ingest(wrong_window, assets.path(), ORIGIN_MS + 250)
        .expect_err("the first frame must stay inside the frozen registered window");
    assert!(error.contains("fixed registered window"), "{error}");
}

#[test]
fn complete_assets_require_bounded_regular_files_and_checksum_the_actual_bytes() {
    let assets = assets();
    for (field, value) in [
        ("png_file", json!("../capture.png")),
        ("png_file", json!("/tmp/capture.png")),
        ("png_file", Value::Null),
        ("byte_length", json!(0)),
        ("byte_length", json!(IMAGE.len() + 1)),
        ("byte_length", json!(12 * 1024 * 1024 + 1)),
    ] {
        let mut record = complete(1, 100, "image-a");
        record["frame"][field] = value;
        assert!(
            tracker(assets.path())
                .ingest(record, assets.path(), ORIGIN_MS + 100)
                .is_err(),
            "{field}"
        );
    }
    let outside = assets.path().join("target.png");
    fs::write(&outside, IMAGE).unwrap();
    std::os::unix::fs::symlink(&outside, assets.path().join("link.png")).unwrap();
    let mut link = complete(1, 100, "image-a");
    link["frame"]["png_file"] = json!("link.png");
    assert!(
        tracker(assets.path())
            .ingest(link, assets.path(), ORIGIN_MS + 100)
            .is_err()
    );

    let report = tracker(assets.path())
        .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
        .unwrap();
    assert_eq!(
        report.frame_meta.unwrap().checksum,
        format!("{:x}", Sha256::digest(IMAGE))
    );
}

#[test]
fn idle_cannot_supply_new_bytes_and_nonimage_statuses_revoke_existing_pixels() {
    let assets = assets();
    for field in ["byte_length", "png_file"] {
        let mut record = idle(1, 100, None);
        record["frame"][field] = if field == "byte_length" {
            json!(1)
        } else {
            json!("capture.png")
        };
        assert!(
            tracker(assets.path())
                .ingest(record, assets.path(), ORIGIN_MS + 100)
                .is_err()
        );
    }
    for status in ["blank", "suspended", "started", "stopped"] {
        let mut tracker = tracker(assets.path());
        tracker
            .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
            .unwrap();
        let report = tracker
            .ingest(
                record("stream-a", 2, 200, frame(status, Some("image-a"), 200)),
                assets.path(),
                ORIGIN_MS + 200,
            )
            .unwrap();
        assert!(
            report
                .frame_meta
                .unwrap()
                .stream_info()
                .unwrap()
                .clone()
                .image_frame_id
                .is_none(),
            "{status}"
        );
        assert_eq!(report.health[0].state, SourceState::Unavailable, "{status}");
    }
}

#[test]
fn health_uses_the_native_callback_clock_and_identity_instead_of_arrival_time() {
    let assets = assets();
    let report = tracker(assets.path())
        .ingest(
            complete(1, 100, "image-a"),
            assets.path(),
            ORIGIN_MS + 1_500,
        )
        .unwrap();
    let health = &report.health[0];
    assert_eq!(health.source, SourceKind::Screenshot);
    assert_eq!(health.at_ms, 100);
    let stamp = health.provenance.as_ref().unwrap();
    assert_eq!(stamp.session_epoch, 7);
    assert_eq!(stamp.stream_id, "stream-a");
    assert_eq!(stamp.source_sequence, 1);
    assert_eq!(
        report
            .frame_meta
            .unwrap()
            .stream_info()
            .unwrap()
            .clone()
            .callback_ms,
        100
    );
}

#[test]
fn clock_rollback_failure_uses_the_maximum_accepted_callback_without_refreshing_pixels() {
    let assets = assets();
    let mut tracker = tracker(assets.path());
    tracker
        .ingest(complete(1, 100, "image-a"), assets.path(), ORIGIN_MS + 100)
        .unwrap();

    let mut observation = record("stream-a", 2, 200, Value::Null);
    observation["kind"] = json!("observation");
    observation["permissions"] = json!({"accessibility":true,"screen_capture":true});
    observation["structure"] = json!({
        "app":{"bundle_id":"test.app","name":"Test","pid":42},
        "identity_boundary":{"namespace":"11111111-1111-4111-8111-111111111111","generation":1},
        "windows":[], "active_layer":null, "complete":true,
        "incomplete_reason":null, "objects":[],
        "observer_coverage":{"state":"available","covered_objects":0,
            "read_scoped_objects":0,"failed_registrations":0,"failures":[]},
        "menu_anchors":[], "menu_context":null,
    });
    observation["structure_started_uptime_ns"] = json!(UPTIME_NS + 175_000_000);
    observation["structure_finished_uptime_ns"] = json!(UPTIME_NS + 200_000_000);
    observation["frame_ref"] = json!("image-a");
    observation["tree_revision"] = json!(1);
    observation["observer_revision"] = json!(1);
    observation["observer_available"] = json!(true);
    observation["observer_reason"] = Value::Null;
    observation["ocr"] = json!({"complete":true,"reason":null,"blocks":[]});
    observation["errors"] = json!([]);
    let ax = tracker
        .ingest(observation, assets.path(), ORIGIN_MS + 250)
        .unwrap();
    assert!(ax.health.iter().all(|health| health.at_ms == 200));

    let meta = tracker
        .ingest(
            idle(3, 150, Some("image-a")),
            assets.path(),
            ORIGIN_MS + 250,
        )
        .unwrap()
        .frame_meta
        .unwrap();
    assert_eq!(meta.source_ms, 90);
    assert_eq!(meta.stream_info().unwrap().callback_ms, 150);
    let original_complete = tracker.last_complete.clone();

    for now_unix_ms in [ORIGIN_MS + 50, ORIGIN_MS - 1] {
        let fault = tracker.failure_report("native wall clock mapping changed", now_unix_ms);
        assert_eq!(fault.stream_id, "stream-a");
        assert_eq!(fault.sequence, 4);
        let stopped = fault.frame_meta.as_ref().unwrap();
        assert_eq!(stopped.status, FrameStatus::Stopped);
        assert_eq!(stopped.source_sequence, 4);
        assert_eq!(stopped.source_ms, meta.source_ms);
        assert_eq!(stopped.checksum, meta.checksum);
        assert_eq!(stopped.byte_length, 0);
        assert_eq!(stopped.geometry_revision, meta.geometry_revision);
        assert_eq!(stopped.width_px, meta.width_px);
        assert_eq!(stopped.height_px, meta.height_px);
        let stopped_stream = stopped.stream_info().unwrap();
        let original_stream = meta.stream_info().unwrap();
        assert!(stopped_stream.image_frame_id.is_none());
        assert_eq!(stopped_stream.callback_ms, 150);
        assert_eq!(
            stopped_stream.received_unix_ms,
            original_stream.received_unix_ms
        );
        assert_eq!(
            stopped_stream.received_uptime_ns,
            original_stream.received_uptime_ns
        );
        assert_eq!(
            stopped_stream.display_time_ns,
            original_stream.display_time_ns
        );
        assert_eq!(
            stopped_stream.display_time_ticks,
            original_stream.display_time_ticks
        );
        assert!(
            fault.snapshot.is_none(),
            "failure invents no AX observation"
        );
        assert_eq!(fault.health.len(), 4);
        for health in &fault.health {
            assert_eq!(health.state, SourceState::Unavailable);
            assert_eq!(
                health.at_ms, 200,
                "the accepted AX callback remains the time floor"
            );
            let stamp = health.provenance.as_ref().unwrap();
            assert_eq!(stamp.session_epoch, 7);
            assert_eq!(stamp.stream_id, "stream-a");
            assert_eq!(stamp.source_sequence, 4);
        }
        assert_eq!(tracker.sequence(), 3);
        assert_eq!(tracker.last_meta.as_ref(), Some(&meta));
        assert_eq!(tracker.last_complete, original_complete);
    }
}

#[test]
fn owned_document_sidecar_maps_its_own_clock_without_upgrading_generic_health() {
    let assets = assets();
    let mut tracker = owned_tracker(assets.path());
    let report = tracker
        .ingest(owned_record(1, 1_000, 3), assets.path(), ORIGIN_MS + 1_010)
        .unwrap();
    let snapshot = report.snapshot.unwrap();
    let evidence = snapshot.owned_document_evidence.as_ref().unwrap();
    assert!(!snapshot.complete);
    assert!(snapshot.identity_boundary.is_none());
    assert_eq!(snapshot.observer_coverage.state, SourceState::Unavailable);
    assert_eq!(snapshot.observed_ms, 975);
    assert_eq!(evidence.provenance.clock_domain, "macos/7/wall");
    assert_eq!(evidence.provenance.snapshot_id.as_str(), "stream-a-tree-1");
    assert_eq!(evidence.provenance.source_sequence, 1);
    assert_eq!(evidence.provenance.observed_ms, 975);
    assert_eq!(evidence.document_binding.before.observed_ms, 980);
    assert_eq!(evidence.document_binding.after.observed_ms, 995);
    assert_eq!(evidence.marked_range_before.observed_ms, 983);
    assert_eq!(evidence.marked_range_after.observed_ms, 990);
    assert!(evidence.value_readback.is_none());
    assert_eq!(report.health[0].state, SourceState::Degraded);
    assert_eq!(
        report
            .health
            .iter()
            .find(|health| health.source == SourceKind::AxObserver)
            .unwrap()
            .state,
        SourceState::Unavailable,
        "private owned scope does not upgrade generic observer health"
    );
}

#[test]
fn owned_value_readback_maps_from_native_time_and_stays_optional() {
    let assets = assets();
    let mut tracker = owned_tracker(assets.path());
    let mut record = owned_record(1, 1_000, 3);
    record["structure"]["owned_document_evidence"]["value_readback"] =
        owned_value_readback(ORIGIN_MS + 993);
    let report = tracker
        .ingest(record, assets.path(), ORIGIN_MS + 1_010)
        .unwrap();
    let snapshot = report.snapshot.unwrap();
    let evidence = snapshot.owned_document_evidence.as_ref().unwrap();
    let readback = evidence.value_readback.as_ref().unwrap();
    assert_eq!(readback.observed_ms, 993);
    assert_eq!(evidence.provenance.clock_domain, "macos/7/wall");
    assert_eq!(readback.utf8_byte_count, 7);
    assert_eq!(readback.sha256.len(), 64);
    assert!(!snapshot.complete);
    assert_eq!(report.health[0].state, SourceState::Degraded);
}

#[test]
fn owned_value_readback_rejects_out_of_scope_times_and_invalid_receiver_digest_or_size() {
    for mutation in [
        "before_start",
        "after_finish",
        "after_receive",
        "wrong_receiver",
        "wrong_cf",
        "bad_hash",
        "oversized",
    ] {
        let assets = assets();
        let mut tracker = owned_tracker(assets.path());
        let mut record = owned_record(1, 1_000, 3);
        let readback = match mutation {
            // Keep the value read inside provenance validity so rejection
            // specifically exercises the structure read window.
            "before_start" => {
                record["structure"]["owned_document_evidence"]["provenance"]["observed_ms"] =
                    json!(ORIGIN_MS + 970);
                owned_value_readback(ORIGIN_MS + 974)
            }
            // Extend the receipt wall stamp by 10ms (within the clock-jump
            // tolerance) so +1001 is not merely rejected as future.
            "after_finish" => {
                record["received_unix_ms"] = json!(ORIGIN_MS + 1_010);
                owned_value_readback(ORIGIN_MS + 1_001)
            }
            "after_receive" => owned_value_readback(ORIGIN_MS + 1_011),
            "wrong_receiver" => {
                let mut value = owned_value_readback(ORIGIN_MS + 993);
                value["receiver_object_ref"] = json!("other-receiver");
                value
            }
            "wrong_cf" => {
                let mut value = owned_value_readback(ORIGIN_MS + 993);
                value["receiver_same_cf_as_actual_object_ref"] = json!(false);
                value
            }
            "bad_hash" => {
                let mut value = owned_value_readback(ORIGIN_MS + 993);
                value["sha256"] = json!("A".repeat(64));
                value
            }
            "oversized" => {
                let mut value = owned_value_readback(ORIGIN_MS + 993);
                value["utf8_byte_count"] = json!(2_049);
                value
            }
            _ => unreachable!(),
        };
        record["structure"]["owned_document_evidence"]["value_readback"] = readback;
        assert!(
            tracker
                .ingest(record, assets.path(), ORIGIN_MS + 1_010)
                .is_err(),
            "{mutation}"
        );
    }
}

#[test]
fn owned_document_sidecar_rejects_unregistered_mismatched_and_stale_records() {
    let unregistered_assets = assets();
    let mut unregistered = config(unregistered_assets.path());
    unregistered.bundle_id = "com.apple.TextEdit".into();
    let mut tracker = WatchTracker::new(unregistered, 7, "macos/7/wall".into(), ORIGIN_MS, 100);
    assert!(
        tracker
            .ingest(
                owned_record(1, 1_000, 3),
                unregistered_assets.path(),
                ORIGIN_MS + 1_010,
            )
            .is_err()
    );

    for mutation in [
        "registration",
        "process",
        "snapshot",
        "clock",
        "expiry",
        "read_after_finish",
    ] {
        let assets = assets();
        let mut tracker = owned_tracker(assets.path());
        let mut value = owned_record(1, 1_000, 3);
        match mutation {
            "registration" => {
                value["structure"]["owned_document_evidence"]["registration_id"] =
                    json!("33333333-3333-4333-8333-333333333333")
            }
            "process" => {
                value["structure"]["owned_document_evidence"]["process"]["start_micros"] =
                    json!(201)
            }
            "snapshot" => {
                value["structure"]["owned_document_evidence"]["provenance"]["snapshot_id"] =
                    json!("stream-a-tree-9")
            }
            "clock" => {
                value["structure"]["owned_document_evidence"]["provenance"]["clock_domain"] =
                    json!("sim/7/monotonic")
            }
            "expiry" => {
                value["structure"]["owned_document_evidence"]["provenance"]["valid_until_ms"] =
                    json!(ORIGIN_MS + 1_000)
            }
            "read_after_finish" => {
                value["structure"]["owned_document_evidence"]["document_binding"]["after"]["observed_ms"] =
                    json!(ORIGIN_MS + 1_001)
            }
            _ => unreachable!(),
        }
        assert!(
            tracker
                .ingest(value, assets.path(), ORIGIN_MS + 1_010)
                .is_err(),
            "{mutation}"
        );
    }
}

#[test]
fn owned_document_private_identity_boundary_is_fixed_and_generation_monotonic() {
    let assets = assets();
    let mut tracker = owned_tracker(assets.path());
    tracker
        .ingest(owned_record(1, 1_000, 3), assets.path(), ORIGIN_MS + 1_010)
        .unwrap();
    tracker
        .ingest(owned_record(2, 1_100, 4), assets.path(), ORIGIN_MS + 1_110)
        .unwrap();
    let backwards = owned_record(3, 1_200, 3);
    assert!(
        tracker
            .ingest(backwards.clone(), assets.path(), ORIGIN_MS + 1_210)
            .unwrap_err()
            .contains("identity boundary changed or moved backwards")
    );
    let mut changed_namespace = owned_record(4, 1_300, 5);
    changed_namespace["structure"]["owned_document_evidence"]["provenance"]["identity_boundary"]
        ["namespace"] = json!("44444444-4444-4444-8444-444444444444");
    assert!(
        tracker
            .ingest(changed_namespace, assets.path(), ORIGIN_MS + 1_310)
            .unwrap_err()
            .contains("identity boundary changed or moved backwards")
    );
}

#[test]
fn first_save_control_requires_the_initial_pin_and_only_admits_the_next_stage() {
    let assets = tempfile::tempdir().unwrap();
    let registration = untitled_registration(assets.path());
    let scope = first_save_scope(&registration);
    let mut tracker = first_save_tracker(assets.path(), registration.clone(), scope.clone());
    let command =
        interaction_contracts::desktop::source::SourceCommand::ObserveOwnedFirstSaveStage {
            scope: Box::new(scope.clone()),
            stage: OwnedFirstSaveStage::EditReceiver,
        };

    assert!(tracker.owned_first_save_control_record(&command).is_err());
    let first = untitled_evidence(&registration, "untitled-source-session", 1, ORIGIN_MS + 75);
    let (_, initial) = untitled_observation_value(1, 100, first);
    tracker
        .ingest(initial, assets.path(), ORIGIN_MS + 120)
        .unwrap();

    let record = tracker.owned_first_save_control_record(&command).unwrap();
    assert_eq!(record["command"], "observe_owned_first_save_stage");
    assert_eq!(record["scope"], serde_json::to_value(&scope).unwrap());
    assert_eq!(record["stage"], "edit_receiver");
    assert!(
        tracker.owned_first_save_control_record(&command).is_err(),
        "a second stage cannot enter while the current read is outstanding"
    );

    let proof = first_save_source_proof(&registration, &scope, 2, ORIGIN_MS + 175);
    let event = OwnedFirstSaveSourceEvent::Stage(Box::new(proof));
    tracker.accept_owned_first_save_event(&event).unwrap();
    assert!(
        tracker.accept_owned_first_save_event(&event).is_err(),
        "the same completed read cannot be replayed without a new request"
    );
    assert!(
        tracker
            .owned_first_save_control_record(
            &interaction_contracts::desktop::source::SourceCommand::ObserveOwnedFirstSaveSavedDocument {
                scope: Box::new(scope.clone()),
            },
            )
            .is_err()
    );
    let out_of_order =
        interaction_contracts::desktop::source::SourceCommand::ObserveOwnedFirstSaveStage {
            scope: Box::new(scope.clone()),
            stage: OwnedFirstSaveStage::SetDirectory,
        };
    assert!(
        tracker
            .owned_first_save_control_record(&out_of_order)
            .is_err()
    );
    let next = interaction_contracts::desktop::source::SourceCommand::ObserveOwnedFirstSaveStage {
        scope: Box::new(scope),
        stage: OwnedFirstSaveStage::OpenSavePanel,
    };
    assert_eq!(
        tracker.owned_first_save_control_record(&next).unwrap()["stage"],
        "open_save_panel"
    );
}

#[test]
fn first_save_edit_receiver_installs_scope_only_on_the_existing_untitled_pin() {
    let assets = tempfile::tempdir().unwrap();
    let registration = untitled_registration(assets.path());
    let scope = first_save_scope(&registration);
    let command =
        interaction_contracts::desktop::source::SourceCommand::ObserveOwnedFirstSaveStage {
            scope: Box::new(scope.clone()),
            stage: OwnedFirstSaveStage::EditReceiver,
        };
    let mut tracker = dynamic_first_save_tracker(assets.path(), registration.clone());
    assert!(tracker.owned_first_save_control_record(&command).is_err());
    let initial = untitled_evidence(&registration, "untitled-source-session", 1, ORIGIN_MS + 75);
    let (_, initial) = untitled_observation_value(1, 100, initial);
    tracker.ingest(initial, assets.path(), ORIGIN_MS + 120).unwrap();

    let record = tracker.owned_first_save_control_record(&command).unwrap();
    assert_eq!(record["stage"], "edit_receiver");
    assert_eq!(tracker.config.owned_first_save_scope.as_deref(), Some(&scope));
    let proof = first_save_source_proof(&registration, &scope, 2, ORIGIN_MS + 175);
    tracker
        .ingest(first_save_observation_value(2, 200, &proof), assets.path(), ORIGIN_MS + 250)
        .unwrap();
    assert!(tracker
        .owned_first_save_control_record(&command)
        .is_err());

    let mut wrong_window_tracker = dynamic_first_save_tracker(assets.path(), registration.clone());
    let initial = untitled_evidence(&registration, "untitled-source-session", 1, ORIGIN_MS + 75);
    let (_, initial) = untitled_observation_value(1, 100, initial);
    wrong_window_tracker
        .ingest(initial, assets.path(), ORIGIN_MS + 120)
        .unwrap();
    let mut wrong_window_scope = scope;
    wrong_window_scope.owner_window_id = "window-2".into();
    let wrong_window =
        interaction_contracts::desktop::source::SourceCommand::ObserveOwnedFirstSaveStage {
            scope: Box::new(wrong_window_scope),
            stage: OwnedFirstSaveStage::EditReceiver,
        };
    assert!(wrong_window_tracker
        .owned_first_save_control_record(&wrong_window)
        .is_err());
}

#[test]
fn first_save_proof_is_a_private_event_and_generic_ui_payload_is_rejected() {
    let assets = tempfile::tempdir().unwrap();
    let registration = untitled_registration(assets.path());
    let scope = first_save_scope(&registration);
    let proof = first_save_source_proof(&registration, &scope, 2, ORIGIN_MS + 175);
    let record = first_save_observation_value(2, 200, &proof);
    let mut with_generic_objects = record.clone();
    with_generic_objects["structure"]["objects"] =
        menu_record(2, 200, "untitled-source-session", false, "generic")["structure"]["objects"]
            .clone();
    let observation: super::Observation = serde_json::from_value(with_generic_objects).unwrap();
    assert!(validate_owned_first_save_observation_scope(&observation).is_err());

    let mut tracker = first_save_tracker(assets.path(), registration.clone(), scope.clone());
    let initial = untitled_evidence(&registration, "untitled-source-session", 1, ORIGIN_MS + 75);
    let (_, initial) = untitled_observation_value(1, 100, initial);
    let first_report = tracker
        .ingest(initial, assets.path(), ORIGIN_MS + 120)
        .unwrap();
    assert!(first_report.snapshot.is_some());

    tracker
        .owned_first_save_control_record(
            &interaction_contracts::desktop::source::SourceCommand::ObserveOwnedFirstSaveStage {
                scope: Box::new(scope),
                stage: OwnedFirstSaveStage::EditReceiver,
            },
        )
        .unwrap();
    let report = tracker
        .ingest(record, assets.path(), ORIGIN_MS + 250)
        .unwrap();
    assert!(report.snapshot.is_none());
    let event = report
        .owned_first_save_source_event
        .expect("the stage proof uses the dedicated Source event lane");
    event.validate_at(250).unwrap();
    assert!(matches!(event, OwnedFirstSaveSourceEvent::Stage(_)));
}
