//! End-to-end Engine regression for the typed LIST-01 away/home transaction.

use std::collections::BTreeMap;

use interaction_contracts::desktop::binding::BindingProofScope;
use interaction_contracts::desktop::device::{
    BackendKind, CapabilityManifest, CapabilityState, CommandAck, DependencyVersions,
    DeviceIdentity, GrantOutcome, PermitRef, Receipt, ReceiptStatus, ReleaseStatus,
    SubmittedAction, SurfaceRef,
};
use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::effect::EffectClass;
use interaction_contracts::desktop::ids::SemanticTargetRef;
use interaction_contracts::desktop::operator::{OperatorCommand, RunMode};
use interaction_contracts::desktop::planning::{Dependency, GoalDraft, PlanBundle, Subgoal};
use interaction_contracts::desktop::row_revisit::{
    RowRevisitNavigationCensus, RowRevisitPage, RowRevisitReadIdentity, RowRevisitScope,
    RowRevisitSourceProjection, RowRevisitTransition,
};
use interaction_contracts::desktop::source::{
    FrameMeta, FrameProvenance, FrameStatus, FrameStreamInfo, SourceHealth, SourceKind,
    SourceStamp, SourceState, StructureSnapshot,
};
use interaction_contracts::desktop::task::{
    AllowedRowScope, ConfirmationScope, ExpectedValue, FrozenTaskProfile, RowColumnConditionSpec,
    RowContainerRole, RowContainerScope, RowTableScope, RowTargetSpec, TargetSpec,
};

use crate::environment::pack::AppPack;
use crate::execution::{DeviceCommand, DeviceReply, DeviceView};
use crate::infrastructure::storage::Storage;
use crate::tasks::{CreateOutcome, QueuedTask, TaskConfig};

use super::{Engine, EngineConfig, Input, Output};

const APP: &str = "com.lingxi.computer-user.mvp-fixture";
const SOURCE_FIXTURE: &str =
    include_str!("../../../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json");

fn row_scope() -> AllowedRowScope {
    AllowedRowScope {
        application: "Interaction Fixture".into(),
        target: RowTargetSpec {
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
        },
        no_unrelated_rows: true,
    }
}

fn frozen_profile(task_id: &str) -> FrozenTaskProfile {
    FrozenTaskProfile {
        catalog_id: "a".repeat(64),
        selector: "b".repeat(64),
        source_freeze_sha256: "c".repeat(64),
        source_request_sha256: "d".repeat(64),
        goals_sha256: "e".repeat(64),
        suite: "fixture".into(),
        task_id: task_id.into(),
        seed: 1,
    }
}

fn row_plan() -> PlanBundle {
    let target = SemanticTargetRef::new("saved-view-row").unwrap();
    PlanBundle {
        subgoals: vec![
            Subgoal {
                id: "select".into(),
                description: "Select the requested saved view".into(),
                skill: "ui.select_row".into(),
                target: Some(target.clone()),
                expects: vec![],
                scroll: None,
                select: None,
            },
            Subgoal {
                id: "revisit".into(),
                description: "Leave and return to the saved views page".into(),
                skill: "ui.revisit".into(),
                target: Some(target),
                expects: vec![],
                scroll: None,
                select: None,
            },
        ],
        dependencies: vec![Dependency {
            before: "select".into(),
            after: "revisit".into(),
        }],
        required_observations: vec![],
        expected_effects: vec![],
        recovery_branches: vec![],
        termination: vec![],
    }
}

fn native_device() -> DeviceView {
    let mut view = DeviceView::new();
    view.install_manifest(CapabilityManifest {
        identity: DeviceIdentity {
            session_epoch: 1,
            surface: SurfaceRef {
                id: "main".into(),
                epoch: 1,
            },
            clock_domain: "macos/1/wall".into(),
            dependencies: BTreeMap::from([
                ("authorization".into(), 1),
                ("binding".into(), 1),
                ("focus".into(), 1),
                ("geometry".into(), 1),
                ("layer".into(), 1),
            ]),
        },
        backend: BackendKind::Macos,
        execution_domain: ExecutionDomain::ForegroundNative,
        policy: interaction_contracts::desktop::primitive::PrimitivePolicy::AtomicOnly,
        human_input: CapabilityState::Available,
        hit_test: CapabilityState::Available,
        input: CapabilityState::Available,
        domains: crate::testkit::domain_capabilities_for_test_profile(
            ExecutionDomain::ForegroundNative,
        ),
        max_uninterruptible_ms: 100,
    });
    view.note_lease(true);
    view
}

fn engine_with_frozen_list01() -> Engine {
    engine_with_frozen_profile("LIST-01")
}

fn engine_with_frozen_profile(task_id: &str) -> Engine {
    let pack = AppPack::registered_native(APP).unwrap();
    let mut config = EngineConfig::new(TaskConfig::new(vec![pack]));
    config.initial_mode = RunMode::Execute;
    let mut engine = Engine::new(config, Storage::open_in_memory().unwrap());
    engine.device = native_device();
    engine.state.set_session(1);
    assert!(
        engine
            .state
            .set_identity(engine.device.identity().unwrap(), true)
    );

    let allowed = row_scope();
    let profile = frozen_profile(task_id);
    let created = engine
        .tasks
        .create_root_from_request(
            &mut engine.storage,
            100,
            QueuedTask {
                text: "打开所请求的已保存视图".into(),
                allowed_scope: None,
                allowed_scope_app: None,
                allowed_row_scope: Some(allowed.clone()),
                allowed_row_edit_scope: None,
                allowed_modal_scope: None,
                allowed_owned_document_scope: None,
                frozen_profile: Some(profile),
            },
        )
        .unwrap();
    assert!(matches!(created, CreateOutcome::Started(_)));

    let draft = GoalDraft {
        app: APP.into(),
        account: None,
        target: TargetSpec {
            semantic_target: SemanticTargetRef::new("saved-view-row").unwrap(),
            label: "季度回顾 01".into(),
            group: None,
            role_hint: Some("AXRow".into()),
            row: Some(allowed.target.clone()),
        },
        desired: ExpectedValue::Bool { value: true },
        confirmation_scope: ConfirmationScope::UiRevisit,
        max_effect_class: EffectClass::Navigation,
    };
    let confirmation = engine
        .tasks
        .accept_draft(
            &mut engine.storage,
            100,
            &draft,
            ExecutionDomain::ForegroundNative,
            &row_plan(),
        )
        .expect("the exact frozen LIST-01 goal and plan compile");
    let outputs = engine.handle(
        100,
        Input::operator(OperatorCommand::ConfirmGoal {
            confirmation_id: confirmation.confirmation_id,
            approved: true,
        }),
    );
    let (register_corr, _) = find_device_command(&outputs, |command| {
        matches!(command, DeviceCommand::RegisterRoot(_))
    })
    .expect("the confirmed frozen root is registered with Device");
    let registration_outputs = engine.handle(
        101,
        Input::Device {
            corr: register_corr,
            reply: DeviceReply::Ack(CommandAck::ok()),
        },
    );
    acknowledge_source_refreshes(&mut engine, &registration_outputs, 102);
    engine
}

fn engine_waiting_for_revisit(profile_task_id: &str) -> Engine {
    let mut engine = engine_with_frozen_profile(profile_task_id);
    engine.now_ms = 4_000;
    engine.run.as_mut().unwrap().done.insert("select".into());
    let pack = AppPack::registered_native(APP).unwrap();
    let snapshot = source_snapshot(6, 4_000, RowRevisitPage::Home);
    for source in [SourceKind::Ax, SourceKind::Screenshot] {
        engine
            .state
            .note_health(source_health(&snapshot, source), 4_000)
            .unwrap();
    }
    engine
        .state
        .admit_frame(frame_for(&snapshot), 4_000, 2_000)
        .unwrap();
    engine
        .state
        .admit(snapshot, 4_000, &pack)
        .expect("the current synthetic Home source can enter StateCore");
    if profile_task_id == "LIST-01" {
        let env = engine.state.latest().unwrap().clone();
        let target = engine.run.as_ref().unwrap().goal.target.clone();
        engine
            .bindings
            .bind_row(&env, &target, 4_000, 2_000)
            .expect("the same-read Home table census binds its selected row");
    }
    engine
}

fn source_snapshot(sequence: u64, observed_ms: u64, page: RowRevisitPage) -> StructureSnapshot {
    let mut wire: serde_json::Value = serde_json::from_str(SOURCE_FIXTURE).unwrap();
    wire["table_scope_search"]["requested_scope"]["scroll_path"][1]["label"] = "已保存视图".into();
    wire["table_scope_search"]["requested_scope"]["column_headers"] = serde_json::json!(["条目"]);
    wire["table_scope_search"]["candidates"][0]["scroll_path"][1]["label"] = "已保存视图".into();
    wire["table_scope_search"]["candidates"][0]["column_headers"] = serde_json::json!(["条目"]);
    for object in wire["objects"].as_array_mut().unwrap() {
        if object["role"] == "AXScrollArea" && object["description"] == "归档" {
            object["description"] = "已保存视图".into();
        }
        if object["role"] == "AXRadioButton" {
            match object["title"].as_str().unwrap_or_default() {
                "设置" => object["value"]["value"] = (page == RowRevisitPage::Home).into(),
                "概览" => object["value"]["value"] = (page == RowRevisitPage::Away).into(),
                _ => {}
            }
        }
    }
    let viewport = &mut wire["table_viewports"][0];
    viewport["columns"][0]["header"] = "条目".into();
    for (index, row) in viewport["visible_rows"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .enumerate()
    {
        row["selected"] = (index == 0).into();
        for cell in row["cells"].as_array_mut().unwrap() {
            cell["column_header"] = "条目".into();
            if index == 0 {
                cell["value"] = serde_json::json!({ "type": "text", "value": "季度回顾 01" });
            }
        }
    }
    wire["snapshot_id"] = format!("list01-engine-read-{sequence}").into();
    wire["frame_ref"] = format!("frame-list01-engine-read-{sequence}").into();
    wire["source_sequence"] = sequence.into();
    wire["observed_ms"] = observed_ms.into();
    wire["window_context"]["verified_source_sequence"] = sequence.into();
    wire["window_context"]["verified_observed_ms"] = observed_ms.into();
    let mut snapshot: StructureSnapshot = serde_json::from_value(wire).unwrap();
    let scope = RowRevisitScope::list01_saved_views_zh(row_scope().target).unwrap();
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
    let root_ref = home.parent.as_ref().unwrap();
    let scanned_nodes = snapshot
        .objects
        .iter()
        .filter(|object| object.parent.as_ref() == Some(root_ref))
        .count();
    snapshot.row_revisit = Some(RowRevisitSourceProjection {
        profile_id: scope.profile_id,
        target: scope.target,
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
            scanned_nodes: scanned_nodes.try_into().unwrap(),
            matching_home: 1,
            matching_away: 1,
            radio_controls: 2,
            secure_nodes: 0,
        },
        home_instance_ref: home.instance_ref.clone(),
        away_instance_ref: away.instance_ref.clone(),
        current_page: page,
    });
    snapshot
        .validate()
        .expect("the synthetic LIST-01 Source read has a coherent page pair and row census");
    snapshot
}

fn frame_for(snapshot: &StructureSnapshot) -> FrameMeta {
    let projection = snapshot.row_revisit.as_ref().unwrap();
    let window = &projection.read.window;
    let window_frame = window.origin_window_frame;
    let source_ms = snapshot.observed_ms.saturating_sub(2);
    let callback_ms = snapshot.observed_ms.saturating_sub(1);
    let image_frame_id = snapshot.frame_ref.clone();
    FrameMeta {
        frame_id: format!("list01-engine-frame-{}", snapshot.source_sequence),
        session_epoch: snapshot.session_epoch,
        surface: snapshot.surface.clone(),
        clock_domain: snapshot.clock_domain.clone(),
        source_sequence: snapshot.source_sequence,
        source_ms,
        status: FrameStatus::Complete,
        geometry_revision: 1,
        width_px: window_frame.width.round() as u32,
        height_px: window_frame.height.round() as u32,
        scale_factor: 1.0,
        byte_length: (window_frame.width.round() as u64)
            .saturating_mul(window_frame.height.round() as u64)
            .saturating_mul(4),
        checksum: format!("sha256:list01-engine-frame-{}", snapshot.source_sequence),
        provenance: Some(FrameProvenance::Stream {
            stream: FrameStreamInfo {
                stream_id: window.source_session_id.clone(),
                image_frame_id,
                display_time_ticks: source_ms.saturating_mul(1_000_000),
                display_time_ns: source_ms.saturating_mul(1_000_000),
                received_uptime_ns: callback_ms.saturating_mul(1_000_000),
                received_unix_ms: 100_000_u64.saturating_add(callback_ms),
                callback_ms,
                source_clock: "mach_absolute".into(),
                window_id: window.origin_window_id.clone(),
                pid: window.process.pid,
                window_frame,
                content_rect: window_frame,
                content_scale: 1.0,
                dirty_rects: Vec::new(),
                dropped_frames: 0,
                capture_interval_ms: 250,
            },
        }),
    }
}

fn source_health(snapshot: &StructureSnapshot, source: SourceKind) -> SourceHealth {
    let projection = snapshot.row_revisit.as_ref().unwrap();
    let ax_row_omission = source == SourceKind::Ax;
    SourceHealth {
        source,
        state: if ax_row_omission {
            SourceState::Degraded
        } else {
            SourceState::Available
        },
        reason: ax_row_omission.then(|| "AX table row subtree omitted for scoped census".into()),
        at_ms: snapshot.observed_ms.saturating_sub(1),
        provenance: Some(SourceStamp {
            session_epoch: snapshot.session_epoch,
            stream_id: projection.read.window.source_session_id.clone(),
            source_sequence: snapshot.source_sequence,
        }),
    }
}

fn admit_source_read(engine: &mut Engine, snapshot: StructureSnapshot) -> Vec<Output> {
    let callback_ms = snapshot.observed_ms.saturating_sub(1);
    let health_ms = snapshot.observed_ms.saturating_sub(3);
    let mut outputs = Vec::new();
    if engine.state.latest().is_none() {
        let mut warm = frame_for(&snapshot);
        warm.frame_id = format!("warm-{}", warm.frame_id);
        warm.checksum = format!("sha256:{}", warm.frame_id);
        warm.source_sequence = warm.source_sequence.saturating_sub(1);
        warm.source_ms = snapshot.observed_ms.saturating_sub(6);
        if let Some(FrameProvenance::Stream { stream }) = warm.provenance.as_mut() {
            stream.image_frame_id = Some(format!("warm-{}", snapshot.snapshot_id));
            stream.callback_ms = snapshot.observed_ms.saturating_sub(5);
            stream.display_time_ns = warm.source_ms * 1_000_000;
            stream.display_time_ticks = stream.display_time_ns;
            stream.received_uptime_ns = stream.callback_ms * 1_000_000;
            stream.received_unix_ms = 100_000 + stream.callback_ms;
        }
        outputs.extend(engine.handle(
            snapshot.observed_ms.saturating_sub(5),
            Input::Frame(Box::new(warm)),
        ));
    }
    let mut ax_health = source_health(&snapshot, SourceKind::Ax);
    ax_health.at_ms = health_ms;
    let mut screenshot_health = source_health(&snapshot, SourceKind::Screenshot);
    screenshot_health.at_ms = health_ms;
    outputs.extend(engine.handle(health_ms, Input::SourceHealth(ax_health)));
    outputs.extend(engine.handle(health_ms, Input::SourceHealth(screenshot_health)));
    outputs.extend(engine.handle(callback_ms, Input::Frame(Box::new(frame_for(&snapshot)))));
    outputs.extend(engine.handle(
        snapshot.observed_ms.saturating_add(1),
        Input::Structure(Box::new(snapshot)),
    ));
    outputs
}

fn find_device_command(
    outputs: &[Output],
    matches: impl Fn(&DeviceCommand) -> bool,
) -> Option<(u64, DeviceCommand)> {
    outputs.iter().find_map(|output| match output {
        Output::Device { corr, command } if matches(command) => {
            Some((*corr, command.as_ref().clone()))
        }
        _ => None,
    })
}

fn acknowledge_source_refreshes(
    engine: &mut Engine,
    outputs: &[Output],
    now_ms: u64,
) -> Vec<Output> {
    let generation = outputs.iter().rev().find_map(|output| match output {
        Output::Source {
            generation,
            command: interaction_contracts::desktop::source::SourceCommand::RefreshNow { .. },
        } => Some(*generation),
        _ => None,
    });
    generation.map_or_else(Vec::new, |generation| {
        engine.handle(
            now_ms,
            Input::SourceRefreshStarted {
                generation,
                accepted: true,
            },
        )
    })
}

fn acknowledge_dependency_updates(
    engine: &mut Engine,
    outputs: &[Output],
    now_ms: u64,
) -> Vec<Output> {
    let updates = outputs
        .iter()
        .filter_map(|output| match output {
            Output::Device { corr, command } => match command.as_ref() {
                DeviceCommand::UpdateDependency(update)
                    if engine.device.expected_reply(*corr).is_some() =>
                {
                    Some((*corr, update.name.clone()))
                }
                _ => None,
            },
            _ => None,
        })
        .collect::<Vec<_>>();
    let mut replies = Vec::new();
    for (index, (corr, name)) in updates.into_iter().enumerate() {
        let mut versions = engine.device.dependencies().clone();
        let next = versions
            .get(&name)
            .copied()
            .unwrap_or_default()
            .saturating_add(1);
        versions.insert(name, next);
        replies.extend(engine.handle(
            now_ms.saturating_add(index as u64),
            Input::Device {
                corr,
                reply: DeviceReply::Dependencies(DependencyVersions { versions }),
            },
        ));
    }
    replies
}

fn next_source_sequence(engine: &Engine) -> u64 {
    engine
        .state()
        .latest()
        .map_or(1, |env| env.snapshot.source_sequence.saturating_add(1))
}

fn ensure_observation(
    engine: &mut Engine,
    outputs: &mut Vec<Output>,
    expected_transition: RowRevisitTransition,
    mut now_ms: u64,
) {
    let mut accepted_refresh = None;
    for _ in 0..8 {
        if find_device_command(outputs, |command| {
            matches!(command, DeviceCommand::Observe(_))
        })
        .is_some()
        {
            return;
        }
        now_ms = now_ms.max(engine.now_ms);
        let pending_refresh = outputs.iter().rev().find_map(|output| match output {
            Output::Source {
                generation,
                command: interaction_contracts::desktop::source::SourceCommand::RefreshNow { .. },
            } if accepted_refresh != Some(*generation) => Some(*generation),
            _ => None,
        });
        if let Some(generation) = pending_refresh {
            outputs.extend(engine.handle(
                now_ms.saturating_add(1),
                Input::SourceRefreshStarted {
                    generation,
                    accepted: true,
                },
            ));
            accepted_refresh = Some(generation);
            let source_ms = engine.now_ms.saturating_add(10);
            let page = match expected_transition {
                RowRevisitTransition::HomeToAway => RowRevisitPage::Home,
                RowRevisitTransition::AwayToHome => RowRevisitPage::Away,
            };
            let refreshed = source_snapshot(next_source_sequence(engine), source_ms, page);
            outputs.extend(admit_source_read(engine, refreshed));
            let dependency_now_ms = engine.now_ms.saturating_add(1);
            let dependency_outputs =
                acknowledge_dependency_updates(engine, outputs, dependency_now_ms);
            outputs.extend(dependency_outputs);
            now_ms = engine.now_ms;
            continue;
        }
        let dependency_outputs = acknowledge_dependency_updates(engine, outputs, now_ms);
        outputs.extend(dependency_outputs);
        if find_device_command(outputs, |command| {
            matches!(command, DeviceCommand::Observe(_))
        })
        .is_some()
        {
            return;
        }
        now_ms = engine.now_ms.saturating_add(101);
        outputs.extend(engine.handle(now_ms, Input::Tick));
    }
    panic!(
        "the frozen LIST-01 attempt did not emit its typed navigation observation: {outputs:#?}"
    );
}

fn navigation_submit(
    engine: &mut Engine,
    mut outputs: Vec<Output>,
    now_ms: u64,
    expected_transition: RowRevisitTransition,
) -> (
    u64,
    interaction_contracts::desktop::device::SubmitIntent,
    Vec<Output>,
) {
    ensure_observation(engine, &mut outputs, expected_transition, now_ms);
    let (observe_corr, observe_command) = find_device_command(&outputs, |command| {
        matches!(command, DeviceCommand::Observe(_))
    })
    .unwrap();
    let DeviceCommand::Observe(execution_observation) = observe_command else {
        unreachable!()
    };
    let native = execution_observation
        .native()
        .expect("LIST-01 navigation uses a Native observation");
    assert_eq!(
        native.purpose,
        interaction_contracts::desktop::device::ObservationPurpose::RowRevisitNavigation
    );
    let proof = native.binding_proof.as_ref().unwrap();
    let BindingProofScope::RowRevisitNavigationV1 { scope } = &proof.continuity.scope else {
        panic!("LIST-01 uses its dedicated navigation proof scope");
    };
    assert_eq!(scope.transition, expected_transition);
    assert_eq!(
        proof.row_revisit_navigation_target_semantic(),
        Some(match expected_transition {
            RowRevisitTransition::HomeToAway => "page-overview-zh",
            RowRevisitTransition::AwayToHome => "page-settings-zh",
        })
    );
    assert!(proof.supports_row_revisit_navigation());

    outputs.extend(engine.handle(
        now_ms.saturating_add(1),
        Input::Device {
            corr: observe_corr,
            reply: DeviceReply::Ack(CommandAck::ok()),
        },
    ));
    let (grant_corr, _) = find_device_command(&outputs, |command| {
        matches!(command, DeviceCommand::GrantPermit(_))
    })
    .expect("the exact current navigation proof reaches the permit boundary");
    outputs.extend(engine.handle(
        now_ms.saturating_add(2),
        Input::Device {
            corr: grant_corr,
            reply: DeviceReply::Grant(GrantOutcome::Granted {
                permit: PermitRef {
                    id: format!("row-revisit-permit-{now_ms}"),
                    generation: 1,
                },
            }),
        },
    ));
    let (submit_corr, submit_command) = find_device_command(&outputs, |command| {
        matches!(command, DeviceCommand::Submit(_))
    })
    .expect("the exact typed page-radio AXPress reaches Submit");
    let DeviceCommand::Submit(submit) = submit_command else {
        unreachable!()
    };
    let native = submit.intent.native().unwrap();
    assert_eq!(native.steps.len(), 1);
    assert!(matches!(
        &native.steps[0].primitive,
        interaction_contracts::desktop::primitive::Primitive::AxAction {
            action: interaction_contracts::desktop::primitive::AxActionKind::Press
        }
    ));
    assert_eq!(submit.intent.target_ref(), proof.binding.as_str());
    (submit_corr, submit, outputs)
}

fn receipt_for(
    submit: &interaction_contracts::desktop::device::SubmitIntent,
    status: ReceiptStatus,
) -> Receipt {
    let start_ms = submit.intent.latest_start_ms();
    let completed = status == ReceiptStatus::Completed;
    let native = submit.intent.native().unwrap();
    Receipt {
        intent_id: submit.intent.intent_id().to_owned(),
        attempt_id: submit.intent.attempt_id().map(str::to_owned),
        session_epoch: submit.intent.session_epoch(),
        status,
        reason_code: None,
        reason: None,
        submitted: if completed {
            vec![SubmittedAction::Native {
                at_ms: start_ms,
                primitive: native.steps[0].primitive.clone(),
                cleanup: false,
            }]
        } else {
            vec![]
        },
        release_status: ReleaseStatus::NotNeeded,
        command_end_ms: Some(start_ms.saturating_add(2)),
        input_end_ms: completed.then_some(start_ms.saturating_add(1)),
        at_ms: start_ms.saturating_add(3),
    }
}

fn complete_submit(
    engine: &mut Engine,
    submit_corr: u64,
    submit: &interaction_contracts::desktop::device::SubmitIntent,
    status: ReceiptStatus,
) -> Vec<Output> {
    let receipt = receipt_for(submit, status);
    engine.handle(
        receipt.at_ms,
        Input::Device {
            corr: submit_corr,
            reply: DeviceReply::Receipt(Some(Box::new(receipt))),
        },
    )
}

#[test]
fn list01_revisit_runs_two_typed_dispatches_on_one_attempt_and_unknown_away_never_replays() {
    let mut engine = engine_with_frozen_list01();
    let initial = source_snapshot(6, 4_000, RowRevisitPage::Home);
    let outputs = admit_source_read(&mut engine, initial);
    let (away_corr, away_submit, mut outputs) = navigation_submit(
        &mut engine,
        outputs,
        4_000,
        RowRevisitTransition::HomeToAway,
    );
    let attempt_id = away_submit.intent.attempt_id().unwrap().to_owned();
    let away_receipt_ms = receipt_for(&away_submit, ReceiptStatus::Completed).at_ms;
    outputs.extend(complete_submit(
        &mut engine,
        away_corr,
        &away_submit,
        ReceiptStatus::Completed,
    ));
    let refresh_outputs =
        acknowledge_source_refreshes(&mut engine, &outputs, away_receipt_ms.saturating_add(1));
    outputs.extend(refresh_outputs);

    let away_source_ms = away_receipt_ms.saturating_add(50);
    let away_sequence = next_source_sequence(&engine);
    let away_read = source_snapshot(away_sequence, away_source_ms, RowRevisitPage::Away);
    let away_outputs = admit_source_read(&mut engine, away_read);
    let (home_corr, home_submit, mut home_outputs) = navigation_submit(
        &mut engine,
        away_outputs,
        away_source_ms.saturating_add(1),
        RowRevisitTransition::AwayToHome,
    );
    assert_eq!(home_submit.intent.attempt_id(), Some(attempt_id.as_str()));
    assert_ne!(
        home_submit.intent.intent_id(),
        away_submit.intent.intent_id()
    );

    let home_receipt_ms = receipt_for(&home_submit, ReceiptStatus::Completed).at_ms;
    home_outputs.extend(complete_submit(
        &mut engine,
        home_corr,
        &home_submit,
        ReceiptStatus::Completed,
    ));
    let refresh_outputs = acknowledge_source_refreshes(
        &mut engine,
        &home_outputs,
        home_receipt_ms.saturating_add(1),
    );
    home_outputs.extend(refresh_outputs);
    let home_source_ms = home_receipt_ms.saturating_add(50);
    let final_home_sequence = next_source_sequence(&engine);
    let mut final_outputs = admit_source_read(
        &mut engine,
        source_snapshot(final_home_sequence, home_source_ms, RowRevisitPage::Home),
    );
    // Host schedules a decision tick after the Source callback; a single
    // callback may only release the evidence wait, not settle the skill.
    final_outputs.extend(engine.handle(home_source_ms.saturating_add(101), Input::Tick));
    assert!(
        find_device_command(&final_outputs, |command| {
            matches!(command, DeviceCommand::Submit(_))
        })
        .is_none(),
        "the completed Away/Home pair ends after fresh Home evidence"
    );
    let revisit_recorded =
        engine.last_finished() == Some(interaction_contracts::desktop::task::RootState::Completed)
            || engine.run.as_ref().is_some_and(|run| {
                run.done.contains("revisit") && run.verification.visits.satisfied()
            });
    assert!(
        revisit_recorded,
        "fresh Home rebind records the Revisited result: finished={:?}, timeline={:?}",
        engine.last_finished(),
        engine
            .timeline()
            .map(|entry| &entry.text)
            .collect::<Vec<_>>()
    );
    let rebound = engine
        .bindings
        .current_row(&SemanticTargetRef::new("saved-view-row").unwrap())
        .expect("the fresh Home read binds the selected frozen row");
    assert_eq!(
        rebound.snapshot_id.as_str(),
        format!("list01-engine-read-{final_home_sequence}")
    );
    assert_eq!(rebound.source.selected, Some(true));

    let mut unknown_engine = engine_with_frozen_list01();
    let unknown_home = source_snapshot(6, 4_000, RowRevisitPage::Home);
    let unknown_outputs = admit_source_read(&mut unknown_engine, unknown_home);
    let (unknown_corr, unknown_submit, mut unknown_outputs) = navigation_submit(
        &mut unknown_engine,
        unknown_outputs,
        4_000,
        RowRevisitTransition::HomeToAway,
    );
    let unknown_attempt = unknown_submit.intent.attempt_id().unwrap().to_owned();
    unknown_outputs.extend(complete_submit(
        &mut unknown_engine,
        unknown_corr,
        &unknown_submit,
        ReceiptStatus::Unknown,
    ));
    let refresh_outputs = acknowledge_source_refreshes(
        &mut unknown_engine,
        &unknown_outputs,
        unknown_submit.intent.latest_start_ms().saturating_add(10),
    );
    unknown_outputs.extend(refresh_outputs);
    let unknown_source_ms = unknown_submit.intent.latest_start_ms().saturating_add(50);
    let unknown_sequence = next_source_sequence(&unknown_engine);
    unknown_outputs.extend(admit_source_read(
        &mut unknown_engine,
        source_snapshot(unknown_sequence, unknown_source_ms, RowRevisitPage::Away),
    ));
    unknown_outputs.extend(unknown_engine.handle(unknown_source_ms + 101, Input::Tick));
    let submitted_intents = unknown_outputs
        .iter()
        .filter_map(|output| match output {
            Output::Device { command, .. } => match command.as_ref() {
                DeviceCommand::Submit(submit) => Some(submit.intent.intent_id()),
                _ => None,
            },
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(
        submitted_intents,
        vec![unknown_submit.intent.intent_id()],
        "an Unknown Away receipt is terminal and never produces a replay or return"
    );
    assert_eq!(
        unknown_outputs
            .iter()
            .filter(|output| matches!(
                output,
                Output::Device { command, .. } if matches!(command.as_ref(), DeviceCommand::Observe(_))
            ))
            .count(),
        1,
        "Unknown cannot request a second typed navigation observation"
    );
    assert!(
        unknown_engine
            .run
            .as_ref()
            .is_none_or(|run| run.attempt.is_none()),
        "the uncertain attempt settles instead of being reused"
    );
    assert_eq!(
        unknown_submit.intent.attempt_id(),
        Some(unknown_attempt.as_str())
    );
}

#[test]
fn list01_revisit_root_gate_uses_fresh_partial_home_and_rejects_wrong_profile_stale_or_changed_identity()
 {
    let semantic = SemanticTargetRef::new("saved-view-row").unwrap();
    let table_scope = row_scope().target.table_scope;
    let revisit_scope = RowRevisitScope::list01_saved_views_zh(row_scope().target).unwrap();
    let pack = AppPack::registered_native(APP).unwrap();

    let mut fresh = engine_waiting_for_revisit("LIST-01");
    assert!(!fresh.state.latest().unwrap().snapshot.complete);
    assert!(fresh.row_revisit_root_evidence_usable());
    let previous_binding = fresh.bindings.current_row(&semantic).unwrap().clone();
    fresh
        .state
        .admit(
            source_snapshot(7, 4_100, RowRevisitPage::Home),
            4_100,
            &pack,
        )
        .expect("a fresh same-identity partial Home read is admitted");
    fresh.now_ms = 4_101;
    assert_eq!(
        fresh.bindings.current_row(&semantic).unwrap().snapshot_id,
        previous_binding.snapshot_id,
        "the prior row binding remains read-scoped and is not promoted to the new read"
    );
    assert!(fresh.row_revisit_root_evidence_usable());

    let wrong_profile = engine_waiting_for_revisit("LIST-01");
    assert!(wrong_profile.state.row_scope_usable(
        &table_scope,
        wrong_profile.now_ms,
        wrong_profile.cfg.evidence_max_age_ms
    ));
    assert!(wrong_profile.state.row_revisit_usable(
        &revisit_scope,
        wrong_profile.now_ms,
        wrong_profile.cfg.evidence_max_age_ms
    ));
    let mut wrong_active = wrong_profile.tasks.active().unwrap().clone();
    wrong_active.row.frozen_profile.as_mut().unwrap().task_id = "LIST-02".into();
    let run = wrong_profile.run.as_ref().unwrap();
    assert!(
        super::row_revisit::frozen_list01_row_revisit_scope(&wrong_active, &run.goal, &run.pack,)
            .is_none()
    );

    let mut stale = engine_waiting_for_revisit("LIST-01");
    stale.now_ms = 6_000;
    assert!(!stale.row_revisit_root_evidence_usable());

    let mut source_gated = engine_waiting_for_revisit("LIST-01");
    source_gated.source_gate_closed = true;
    assert!(!source_gated.row_revisit_root_evidence_usable());

    let mut changed_identity = engine_waiting_for_revisit("LIST-01");
    let old_binding = changed_identity
        .bindings
        .current_row(&semantic)
        .unwrap()
        .clone();
    let mut changed = source_snapshot(7, 4_100, RowRevisitPage::Home);
    let boundary = {
        let boundary = changed.identity_boundary.as_mut().unwrap();
        boundary.generation = boundary.generation.saturating_add(1);
        boundary.clone()
    };
    changed.row_revisit.as_mut().unwrap().read.identity_boundary = boundary;
    changed
        .validate()
        .expect("the changed Source identity still carries a self-consistent current proof");
    changed_identity
        .state
        .admit(changed.clone(), 4_100, &pack)
        .expect("the changed-identity Source read is structurally valid");
    changed_identity.now_ms = 4_101;
    assert!(changed_identity.state.row_revisit_usable(
        &revisit_scope,
        4_100,
        changed_identity.cfg.evidence_max_age_ms
    ));
    assert_eq!(
        changed_identity
            .bindings
            .current_row(&semantic)
            .unwrap()
            .identity_boundary,
        old_binding.identity_boundary
    );
    assert!(!changed_identity.row_revisit_root_evidence_usable());

    let mut engine_boundary_change = engine_waiting_for_revisit("LIST-01");
    let old = engine_boundary_change
        .bindings
        .current_row(&semantic)
        .unwrap()
        .clone();
    let boundary_outputs =
        engine_boundary_change.handle(4_101, Input::Structure(Box::new(changed)));
    assert!(
        !engine_boundary_change
            .bindings
            .contains_binding_ref(&old.binding_ref)
    );
    assert!(boundary_outputs.iter().any(|output| matches!(output,
        Output::Device { command, .. } if matches!(command.as_ref(),
            DeviceCommand::UpdateDependency(update) if update.name == "binding" && update.valid == Some(false)
        )
    )), "a boundary change revokes the old binding authority before any rebind");
    assert!(
        !boundary_outputs.iter().any(|output| matches!(output,
            Output::Device { command, .. } if matches!(command.as_ref(), DeviceCommand::Submit(_))
        )),
        "a fresh Source read alone cannot submit input"
    );
}
