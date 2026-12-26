//! Compiler-derived partial Source proofs through the real permit lifecycle.
//! SimBackend records synthetic presses; these are not native GUI results.
use execution_core::core::{CoreConfig, ExecutionCore};
use execution_core::sim_backend::SimBackend;
use interaction_contracts::desktop::binding::{
    BindingProof, RowRevisitNavigationBindingScope, derive_row_revisit_navigation_binding_evidence,
};
use interaction_contracts::desktop::device::*;
use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::primitive::{AxActionKind, Primitive};
use interaction_contracts::desktop::row_revisit::*;
use interaction_contracts::desktop::source::StructureSnapshot;
use interaction_contracts::desktop::task::RowTargetSpec;
use serde_json::{Value, json};

type Core = ExecutionCore<SimBackend>;

fn core() -> Core {
    let mut c = ExecutionCore::new(
        CoreConfig::production("row-revisit-test"),
        SimBackend::new(),
    );
    c.renew_lease(5_000);
    c.register_root(&RootGrant {
        root_id: "root-row".into(),
        revision: 1,
        root_epoch: 1,
        deadline_ms: 4_000,
    })
    .unwrap();
    c.advance_to(100).unwrap();
    c
}

fn proof(
    core: &Core,
    page: RowRevisitPage,
    seq: u64,
    at: u64,
    foreign_watch: bool,
) -> BindingProof {
    let mut wire: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
    )))
    .unwrap();
    wire["snapshot_id"] = json!(format!("row-revisit-tree-{seq}"));
    wire["source_sequence"] = json!(seq);
    wire["observed_ms"] = json!(at);
    wire["clock_domain"] = json!(core.clock_domain());
    wire["session_epoch"] = json!(core.session_epoch());
    wire["surface"] = json!(core.surface());
    wire["table_scope_search"]["requested_scope"]["scroll_path"][1]["label"] = json!("已保存视图");
    wire["table_scope_search"]["requested_scope"]["column_headers"] = json!(["条目"]);
    wire["table_scope_search"]["candidates"][0]["scroll_path"][1]["label"] = json!("已保存视图");
    wire["table_scope_search"]["candidates"][0]["column_headers"] = json!(["条目"]);
    for object in wire["objects"].as_array_mut().unwrap() {
        if object["role"] == "AXScrollArea" && object["description"] == "归档" {
            object["description"] = json!("已保存视图");
        }
        if object["role"] == "AXRadioButton" {
            let is_home = object["title"] == "设置";
            object["value"] =
                json!({"type":"bool", "value": is_home == (page == RowRevisitPage::Home)});
        }
    }
    let viewport = &mut wire["table_viewports"][0];
    viewport["columns"][0]["header"] = json!("条目");
    for (index, row) in viewport["visible_rows"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .enumerate()
    {
        row["selected"] = json!(index == 0);
        for cell in row["cells"].as_array_mut().unwrap() {
            cell["column_header"] = json!("条目");
            if index == 0 {
                cell["value"] = json!({"type":"text", "value":"季度回顾 01"});
            }
        }
    }
    let target: RowTargetSpec = serde_json::from_value(json!({
        "table_scope": {"scroll_path":[{"role":"ax_scroll_area","label":"偏好设置内容"},
            {"role":"ax_scroll_area","label":"已保存视图"}], "column_headers":["条目"]},
        "conditions":[{"column_name":"条目","value":{"type":"text","value":"季度回顾 01"}}]
    }))
    .unwrap();
    let scope = RowRevisitScope::list01_saved_views_zh(target).unwrap();
    let mut snapshot: StructureSnapshot = serde_json::from_value(wire).unwrap();
    let mut window = snapshot.window_context.clone().unwrap();
    window.session_epoch = core.session_epoch();
    window.verified_source_sequence = seq;
    window.verified_observed_ms = at;
    if foreign_watch {
        window.source_session_id = "another-source-watch".into();
    }
    snapshot.window_context = Some(window.clone());
    let home = snapshot
        .objects
        .iter()
        .find(|o| o.title.as_deref() == Some("设置"))
        .unwrap();
    let away = snapshot
        .objects
        .iter()
        .find(|o| o.title.as_deref() == Some("概览"))
        .unwrap();
    let parent = home.parent.clone().unwrap();
    let projection = RowRevisitSourceProjection {
        profile_id: scope.profile_id.clone(),
        target: scope.target.clone(),
        read: RowRevisitReadIdentity {
            snapshot_id: snapshot.snapshot_id.clone(),
            session_epoch: snapshot.session_epoch,
            surface: snapshot.surface.clone(),
            clock_domain: snapshot.clock_domain.clone(),
            source_sequence: seq,
            observed_ms: at,
            identity_boundary: snapshot.identity_boundary.clone().unwrap(),
            window,
        },
        navigation_census: RowRevisitNavigationCensus {
            complete: true,
            scanned_nodes: snapshot
                .objects
                .iter()
                .filter(|o| o.parent.as_ref() == Some(&parent))
                .count()
                .try_into()
                .unwrap(),
            matching_home: 1,
            matching_away: 1,
            radio_controls: 2,
            secure_nodes: 0,
        },
        home_instance_ref: home.instance_ref.clone(),
        away_instance_ref: away.instance_ref.clone(),
        current_page: page,
    };
    if page == RowRevisitPage::Away {
        snapshot.table_scope_search = None;
        snapshot.table_viewports.clear();
        snapshot.window_context = None;
    }
    snapshot.row_revisit = Some(projection.clone());
    let navigation = projection
        .transition_for_current_page(&scope, &snapshot)
        .unwrap();
    let static_scope =
        RowRevisitNavigationBindingScope::from_navigation_proof(&navigation).unwrap();
    derive_row_revisit_navigation_binding_evidence(
        &snapshot,
        &projection,
        &navigation,
        &static_scope,
        at,
        2_000,
    )
    .unwrap()
    .to_binding_proof(seq, 1)
    .unwrap()
}

fn observe(c: &mut Core, proof: BindingProof, name: &str, at: u64) -> Observation {
    c.advance_to(at.max(c.now_ms())).unwrap();
    let dependencies = c
        .dependency_versions()
        .into_iter()
        .filter(|(name, _)| {
            ["authorization", "binding", "focus", "geometry", "layer"].contains(&name.as_str())
        })
        .collect();
    let observation = Observation {
        observation_id: name.into(),
        session_epoch: c.session_epoch(),
        surface: c.surface(),
        target_ref: proof
            .row_revisit_navigation_target_semantic()
            .unwrap()
            .into(),
        clock_domain: c.clock_domain(),
        source_sequence: proof.continuity.source_sequence,
        observed_ms: at,
        valid_until_ms: at + 1_000,
        freshness: SourceFreshness::Verified,
        execution_domain: ExecutionDomain::ForegroundNative,
        purpose: ObservationPurpose::RowRevisitNavigation,
        binding_proof: Some(proof),
        owned_document_proof: None,
        dependencies,
    };
    c.observe(observation.clone()).unwrap();
    observation
}

fn intent(c: &mut Core, o: &Observation, id: &str, attempt: &str) -> ActionIntent {
    let permit = c
        .grant_permit(&GrantPermit {
            acked_stop_seq: 0,
            task_id: "root-row".into(),
            target_ref: o.target_ref.clone(),
            evidence_id: o.observation_id.clone(),
            valid_until_ms: o.valid_until_ms,
        })
        .unwrap();
    let proof = o.binding_proof.clone().unwrap();
    ActionIntent {
        intent_id: id.into(),
        attempt_id: Some(attempt.into()),
        task_id: "root-row".into(),
        task_revision: 1,
        root_epoch: 1,
        session_epoch: c.session_epoch(),
        execution_domain: ExecutionDomain::ForegroundNative,
        permit,
        surface: c.surface(),
        target_ref: o.target_ref.clone(),
        binding_fingerprint: Some(proof.fingerprint.digest()),
        binding_proof: Some(proof),
        owned_document_proof: None,
        coordinate_space: CoordinateSpace::DisplayPoints,
        dependencies: o.dependencies.clone(),
        evidence_id: o.observation_id.clone(),
        latest_start_ms: o.valid_until_ms - 10,
        duration_ms: 1,
        steps: vec![ScheduledPrimitive {
            offset_ms: 0,
            primitive: Primitive::AxAction {
                action: AxActionKind::Press,
            },
        }],
    }
}

fn submit(c: &mut Core, i: ActionIntent) -> Receipt {
    c.submit(SubmitIntent {
        acked_stop_seq: 0,
        intent: i.into(),
    })
}
fn complete(c: &mut Core) -> Receipt {
    let start = c.now_ms();
    let first = c.dispatch_next().unwrap();
    c.advance_to(start + 1).unwrap();
    c.query_receipt(c.session_epoch(), &first.intent_id)
        .unwrap()
}

#[test]
fn return_needs_the_completed_away_input_and_a_new_same_watch_read() {
    let mut c = core();
    let p = proof(&c, RowRevisitPage::Home, 1, 100, false);
    let away = observe(&mut c, p, "away-read", 100);
    let i = intent(&mut c, &away, "away", "attempt-1");
    assert_eq!(submit(&mut c, i).status, ReceiptStatus::Accepted);
    assert_eq!(complete(&mut c).status, ReceiptStatus::Completed);
    let p = proof(&c, RowRevisitPage::Away, 2, 103, false);
    let home = observe(&mut c, p, "home-read", 103);
    let i = intent(&mut c, &home, "home", "attempt-1");
    assert_eq!(submit(&mut c, i).status, ReceiptStatus::Accepted);
    assert_eq!(complete(&mut c).status, ReceiptStatus::Completed);
}

#[test]
fn an_away_page_without_its_same_attempt_input_does_not_authorize_return() {
    let mut c = core();
    let p = proof(&c, RowRevisitPage::Away, 1, 100, false);
    let o = observe(&mut c, p, "unearned-away", 100);
    let i = intent(&mut c, &o, "return", "new-attempt");
    assert_eq!(submit(&mut c, i).status, ReceiptStatus::Rejected);
    assert!(c.dispatch_next().is_none());
}

#[test]
fn a_completed_away_cannot_be_replayed_or_unlock_a_foreign_watch() {
    for foreign_watch in [false, true] {
        let mut c = core();
        let p = proof(&c, RowRevisitPage::Home, 1, 100, false);
        let o = observe(&mut c, p, "away", 100);
        let i = intent(&mut c, &o, "first", "attempt-1");
        assert_eq!(submit(&mut c, i).status, ReceiptStatus::Accepted);
        complete(&mut c);
        let page = if foreign_watch {
            RowRevisitPage::Away
        } else {
            RowRevisitPage::Home
        };
        let p = proof(&c, page, 2, 103, foreign_watch);
        let o = observe(&mut c, p, "second", 103);
        let i = intent(&mut c, &o, "second", "attempt-1");
        assert_eq!(submit(&mut c, i).status, ReceiptStatus::Rejected);
    }
}

#[test]
fn one_source_read_and_permit_cannot_authorize_multiple_navigation_intents() {
    let mut c = core();
    let p = proof(&c, RowRevisitPage::Home, 1, 100, false);
    let o = observe(&mut c, p, "away", 100);
    let i = intent(&mut c, &o, "first", "attempt-1");
    let mut second = i.clone();
    second.intent_id = "second".into();
    second.attempt_id = Some("attempt-2".into());
    assert_eq!(submit(&mut c, i).status, ReceiptStatus::Accepted);
    assert_eq!(submit(&mut c, second).status, ReceiptStatus::Rejected);
    assert!(
        c.grant_permit(&GrantPermit {
            acked_stop_seq: 0,
            task_id: "root-row".into(),
            target_ref: o.target_ref,
            evidence_id: o.observation_id,
            valid_until_ms: o.valid_until_ms
        })
        .is_err()
    );
}

#[test]
fn unknown_away_input_stays_fenced_after_channel_recovery() {
    let mut c = core();
    c.backend_mut().fail_submission_on(1, SimFault::UnknownApplied);
    let p = proof(&c, RowRevisitPage::Home, 1, 100, false);
    let o = observe(&mut c, p, "unknown-away", 100);
    let i = intent(&mut c, &o, "unknown-away", "attempt-1");
    assert_eq!(submit(&mut c, i.clone()).status, ReceiptStatus::Accepted);
    assert_eq!(complete(&mut c).status, ReceiptStatus::Unknown);
    assert_eq!(submit(&mut c, i).status, ReceiptStatus::Unknown);
    c.recover_channel().unwrap();
    c.renew_lease(5_000);
    for (seq, at, page) in [(2, 103, RowRevisitPage::Home), (3, 106, RowRevisitPage::Away)] {
        let p = proof(&c, page, seq, at, false);
        let o = observe(&mut c, p, &format!("after-unknown-{seq}"), at);
        let i = intent(&mut c, &o, &format!("after-unknown-{seq}"), "attempt-1");
        assert_eq!(submit(&mut c, i).status, ReceiptStatus::Rejected);
    }
    assert_eq!(c.backend().events().len(), 1);
}

#[test]
fn a_new_sequence_at_the_input_end_boundary_is_not_a_post_input_read() {
    let mut c = core();
    let p = proof(&c, RowRevisitPage::Home, 1, 100, false);
    let o = observe(&mut c, p, "away", 100);
    let i = intent(&mut c, &o, "away", "attempt-1");
    assert_eq!(submit(&mut c, i).status, ReceiptStatus::Accepted);
    let ended = complete(&mut c).input_end_ms.unwrap();
    let p = proof(&c, RowRevisitPage::Away, 2, ended, false);
    let o = observe(&mut c, p, "too-early-return", ended);
    let i = intent(&mut c, &o, "too-early-return", "attempt-1");
    assert_eq!(submit(&mut c, i).status, ReceiptStatus::Rejected);
}

#[test]
fn reconnect_does_not_replay_an_away_with_the_same_intent_id() {
    let mut c = core();
    let p = proof(&c, RowRevisitPage::Home, 1, 100, false);
    let o = observe(&mut c, p, "first-read", 100);
    let i = intent(&mut c, &o, "same-intent-id", "attempt-1");
    assert_eq!(submit(&mut c, i).status, ReceiptStatus::Accepted);
    assert_eq!(complete(&mut c).status, ReceiptStatus::Completed);
    c.reconnect();
    c.renew_lease(5_000);
    c.register_root(&RootGrant {
        root_id: "root-row".into(), revision: 1, root_epoch: 1, deadline_ms: 4_000,
    }).unwrap();
    let p = proof(&c, RowRevisitPage::Home, 2, 103, false);
    let o = observe(&mut c, p, "new-session-read", 103);
    let i = intent(&mut c, &o, "same-intent-id", "attempt-1");
    assert_eq!(submit(&mut c, i).status, ReceiptStatus::Rejected);
    assert_eq!(c.backend().events().len(), 1);
}
