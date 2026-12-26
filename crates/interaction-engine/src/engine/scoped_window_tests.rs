use std::collections::BTreeMap;

use crate::environment::pack::AppPack;
use crate::execution::{DeviceCommand, DeviceNotice, DeviceReply};
use crate::infrastructure::storage::Storage;
use crate::tasks::TaskConfig;
use interaction_contracts::desktop::binding::{BindingProofScope, DeviceContextWitness};
use interaction_contracts::desktop::device::{
    BackendKind, CapabilityManifest, CapabilityState, CommandAck, DependencyVersions,
    DeviceIdentity, ExecutionIntent, GrantOutcome, PermitRef, Receipt, ReceiptStatus,
    ReleaseStatus, SourceFreshness, SubmittedAction, SurfaceRef,
};

use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::effect::EffectClass;
use interaction_contracts::desktop::ids::{
    ConfirmationId, ObjectRef, RequestId, SemanticTargetRef,
};
use interaction_contracts::desktop::operator::{OperatorCommand, RunMode};
use interaction_contracts::desktop::planning::{Dependency, GoalDraft, PlanBundle, Subgoal};
use interaction_contracts::desktop::primitive::{Primitive, PrimitivePolicy};
use interaction_contracts::desktop::source::{
    AppIdentity, FrameMeta, FrameProvenance, FrameStatus, FrameStreamInfo, GlobalFocusObservation,
    LayerKind, ObjectIdentityContinuity, ObservationFact, ObserverCoverage, Rect, SourceHealth,
    SourceIdentityBoundary, SourceKind, SourceStamp, SourceState, StructureSnapshot, UiObject,
    WindowInfo,
};
use interaction_contracts::desktop::task::{
    ConfirmationScope, ExpectedValue, RowColumnConditionSpec, RowTableScope, RowTargetSpec,
    TargetSpec,
};

use super::{Engine, EngineConfig, Input, NativeWindowScope, Output};

fn native_action_intent(
    intent: &ExecutionIntent,
) -> &interaction_contracts::desktop::device::ActionIntent {
    intent
        .native()
        .expect("this regression covers a native intent")
}

const APP: &str = "com.lingxi.computer-user.mvp-fixture";
const PID: u32 = 81166;
const WINDOW: &str = "window-23403";
const SYNTHETIC_FIXTURE: &str =
    include_str!("../../../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json");

fn scoped_source() -> StructureSnapshot {
    serde_json::from_str(SYNTHETIC_FIXTURE)
        .expect("the test-only synthetic snapshot fixture is valid")
}

fn complete_source_with_other_window_active() -> StructureSnapshot {
    let target_frame = Rect {
        x: 20.0,
        y: 30.0,
        width: 600.0,
        height: 400.0,
    };
    let other_frame = Rect {
        x: 40.0,
        y: 50.0,
        width: 500.0,
        height: 350.0,
    };
    let windows = vec![
        WindowInfo {
            window_id: WINDOW.into(),
            title: Some("Interaction Fixture".into()),
            frame: target_frame,
            z_index: 1,
            kind: LayerKind::Window,
            modal: false,
            owner_bundle_id: APP.into(),
        },
        WindowInfo {
            window_id: "window-other".into(),
            title: Some("Other Window".into()),
            frame: other_frame,
            z_index: 0,
            kind: LayerKind::Window,
            modal: false,
            owner_bundle_id: APP.into(),
        },
    ];
    let objects = vec![
        UiObject {
            instance_ref: ObjectRef::new("complete-target-window-root").unwrap(),
            parent: None,
            window_id: WINDOW.into(),
            role: "AXWindow".into(),
            subrole: Some("AXStandardWindow".into()),
            title: Some("Interaction Fixture".into()),
            description: None,
            value: None,
            enabled: false,
            focused: false,
            frame: target_frame,
            actions: vec![],
            ax_action_names: None,
            in_view: true,
            group: None,
            secure: false,
            scroll: None,
            identity_continuity: ObjectIdentityContinuity::NotificationCovered,
        },
        UiObject {
            instance_ref: ObjectRef::new("complete-active-window-root").unwrap(),
            parent: None,
            window_id: "window-other".into(),
            role: "AXWindow".into(),
            subrole: Some("AXStandardWindow".into()),
            title: Some("Other Window".into()),
            description: None,
            value: None,
            enabled: false,
            focused: false,
            frame: other_frame,
            actions: vec![],
            ax_action_names: None,
            in_view: true,
            group: None,
            secure: false,
            scroll: None,
            identity_continuity: ObjectIdentityContinuity::NotificationCovered,
        },
    ];
    let snapshot = StructureSnapshot {
        snapshot_id: RequestId::new("complete-inactive-window-read-1").unwrap(),
        session_epoch: 1,
        surface: SurfaceRef {
            id: "main".into(),
            epoch: 1,
        },
        clock_domain: "macos/1/wall".into(),
        identity_boundary: Some(SourceIdentityBoundary {
            namespace: "11111111-1111-4111-8111-111111111111".into(),
            generation: 1,
        }),
        frame_ref: None,
        source_sequence: 1,
        observed_ms: 3_325,
        app: AppIdentity {
            bundle_id: APP.into(),
            name: "Interaction Fixture".into(),
            pid: PID,
        },
        windows,
        global_focus: GlobalFocusObservation {
            app: ObservationFact::Known {
                value: AppIdentity {
                    bundle_id: APP.into(),
                    name: "Interaction Fixture".into(),
                    pid: PID,
                },
            },
            window_id: ObservationFact::Known {
                value: "window-other".into(),
            },
        },
        target_context: None,
        complete: true,
        incomplete_reason: None,
        observer_coverage: ObserverCoverage::for_projected_objects(&objects),
        objects,
        menu_anchors: vec![],
        menu_context: None,
        focus_context: None,
        window_context: None,
        modal_context: None,
        modal_completion_context: None,
        modal_parent_activation_context: None,
        row_revisit: None,
        table_viewports: vec![],
        table_scope_search: None,
        owned_document_evidence: None,
        owned_untitled_document_evidence: None,
    };
    snapshot
        .validate()
        .expect("the complete fixture contains its entire two-window tree");
    snapshot
}

fn source_read_after(snapshot: &StructureSnapshot, observed_ms: u64) -> StructureSnapshot {
    let mut next = snapshot.clone();
    next.snapshot_id = RequestId::new(format!(
        "scoped-window-source-read-{}",
        snapshot.source_sequence + 1
    ))
    .unwrap();
    next.source_sequence += 1;
    next.observed_ms = observed_ms;
    if let Some(context) = next.window_context.as_mut() {
        context.verified_source_sequence = next.source_sequence;
        context.verified_observed_ms = observed_ms;
    }
    next.validate()
        .expect("the follow-up Source DTO has matching current provenance");
    next
}

fn scoped_window_frame(
    snapshot: &StructureSnapshot,
    stream_id: &str,
    sequence: u64,
    source_ms: u64,
    callback_ms: u64,
) -> FrameMeta {
    let window_frame = snapshot
        .windows
        .iter()
        .find(|window| window.window_id == WINDOW)
        .expect("the scoped fixture has its registered normal window")
        .frame;
    let width_px = window_frame.width as u32;
    let height_px = window_frame.height as u32;
    FrameMeta {
        frame_id: format!("scoped-window-frame-{stream_id}-{sequence}"),
        session_epoch: snapshot.session_epoch,
        surface: snapshot.surface.clone(),
        clock_domain: snapshot.clock_domain.clone(),
        source_sequence: sequence,
        source_ms,
        status: FrameStatus::Complete,
        geometry_revision: 1,
        width_px,
        height_px,
        scale_factor: 1.0,
        byte_length: u64::from(width_px) * u64::from(height_px) * 4,
        checksum: format!("sha256:scoped-window-frame-{stream_id}-{sequence}"),
        provenance: Some(FrameProvenance::Stream {
            stream: FrameStreamInfo {
                stream_id: stream_id.into(),
                image_frame_id: Some(format!("scoped-window-image-{stream_id}-{sequence}")),
                display_time_ticks: source_ms.saturating_mul(1_000_000),
                display_time_ns: source_ms.saturating_mul(1_000_000),
                received_uptime_ns: callback_ms.saturating_mul(1_000_000),
                received_unix_ms: 100_000 + callback_ms,
                callback_ms,
                source_clock: "mach_absolute".into(),
                window_id: WINDOW.into(),
                pid: snapshot.app.pid,
                window_frame,
                content_rect: window_frame,
                content_scale: 1.0,
                dirty_rects: Vec::new(),
                dropped_frames: 0,
                capture_interval_ms: 100,
            },
        }),
    }
}

fn fixture_scope(snapshot: &StructureSnapshot) -> RowTableScope {
    snapshot
        .table_scope_search
        .as_ref()
        .expect("fixture provides a same-read table census")
        .requested_scope
        .clone()
}

fn app_pack() -> AppPack {
    AppPack::registered_native(APP).expect("the interaction fixture pack is registered")
}

fn goal_and_plan(row_scope: Option<RowTableScope>) -> (GoalDraft, PlanBundle) {
    let target = SemanticTargetRef::new("archive-row").unwrap();
    let row_goal = row_scope.is_some();
    let draft = GoalDraft {
        app: APP.into(),
        account: None,
        target: TargetSpec {
            row: row_scope.map(|table_scope| RowTargetSpec {
                conditions: vec![RowColumnConditionSpec {
                    column_name: table_scope.column_headers[0].clone(),
                    value: ExpectedValue::Text {
                        value: "已归档项目 1".into(),
                    },
                }],
                table_scope,
            }),
            semantic_target: target.clone(),
            label: "已归档项目 1".into(),
            group: None,
            role_hint: Some("AXRow".into()),
        },
        desired: if row_goal {
            ExpectedValue::Bool { value: true }
        } else {
            ExpectedValue::Text {
                value: "a value to inspect".into(),
            }
        },
        confirmation_scope: ConfirmationScope::UiRevisit,
        max_effect_class: EffectClass::Navigation,
    };
    let first_skill = if row_goal {
        "ui.select_row"
    } else {
        "ui.read_value"
    };
    let bundle = PlanBundle {
        subgoals: vec![
            Subgoal {
                id: "inspect-target".into(),
                description: "Inspect the requested target".into(),
                skill: first_skill.into(),
                target: Some(target.clone()),
                expects: vec![],
                scroll: None,
                select: None,
            },
            Subgoal {
                id: "revisit-target".into(),
                description: "Revisit the requested target".into(),
                skill: "ui.revisit".into(),
                target: Some(target),
                expects: vec![],
                scroll: None,
                select: None,
            },
        ],
        dependencies: vec![Dependency {
            before: "inspect-target".into(),
            after: "revisit-target".into(),
        }],
        required_observations: vec![],
        expected_effects: vec![],
        recovery_branches: vec![],
        termination: vec![],
    };
    (draft, bundle)
}

fn new_root(row_scope: Option<RowTableScope>) -> (Engine, ConfirmationId) {
    let pack = app_pack();
    let mut config = EngineConfig::new(TaskConfig::new(vec![pack]));
    config.initial_mode = RunMode::Execute;
    config.native_window_scope = Some(NativeWindowScope {
        app: APP.into(),
        pid: PID,
        window: WINDOW.into(),
    });
    let mut engine = Engine::new(config, Storage::open_in_memory().unwrap());
    engine
        .tasks
        .create_root(&mut engine.storage, 100, "Select the archived item")
        .unwrap();
    let (draft, bundle) = goal_and_plan(row_scope);
    let confirmation = engine
        .tasks
        .accept_draft(
            &mut engine.storage,
            100,
            &draft,
            ExecutionDomain::ForegroundNative,
            &bundle,
        )
        .unwrap();
    // Install the foreground-native device and establish its lease before
    // confirming. A running root is not allowed to start under an unknown
    // execution-domain profile.
    let ready = engine.handle(
        100,
        Input::DeviceNotice(DeviceNotice::Manifest(Box::new(manifest()))),
    );
    let lease = command_corr(&ready, |command| {
        matches!(command, DeviceCommand::RenewLease(_))
    })
    .expect("the device manifest requests its lease before root confirmation");
    engine.handle(
        100,
        Input::Device {
            corr: lease,
            reply: DeviceReply::Ack(CommandAck::ok()),
        },
    );
    (engine, confirmation.confirmation_id)
}

fn manifest() -> CapabilityManifest {
    CapabilityManifest {
        identity: DeviceIdentity {
            session_epoch: 1,
            surface: SurfaceRef {
                id: "main".into(),
                epoch: 1,
            },
            clock_domain: "macos/1/wall".into(),
            dependencies: BTreeMap::from([
                ("authorization".into(), 1),
                ("focus".into(), 2),
                ("window".into(), 3),
            ]),
        },
        backend: BackendKind::Macos,
        execution_domain: ExecutionDomain::ForegroundNative,
        policy: PrimitivePolicy::AtomicOnly,
        human_input: CapabilityState::Available,
        hit_test: CapabilityState::Available,
        input: CapabilityState::Available,
        domains: crate::testkit::domain_capabilities_for_test_profile(
            ExecutionDomain::ForegroundNative,
        ),
        max_uninterruptible_ms: 100,
    }
}

fn command_corr(outputs: &[Output], predicate: impl Fn(&DeviceCommand) -> bool) -> Option<u64> {
    outputs.iter().rev().find_map(|output| match output {
        Output::Device { corr, command } if predicate(command) => Some(*corr),
        _ => None,
    })
}

fn acknowledge_dependency_updates_since(
    engine: &mut Engine,
    outputs: &mut Vec<Output>,
    start: usize,
    now_ms: u64,
) {
    for offset in 0..4 {
        let Some(corr) = outputs
            .iter()
            .skip(start)
            .rev()
            .find_map(|output| match output {
                Output::Device { corr, command }
                    if matches!(command.as_ref(), DeviceCommand::UpdateDependency(_)) =>
                {
                    Some(*corr)
                }
                _ => None,
            })
        else {
            break;
        };
        let mut versions = engine.device.dependencies().clone();
        if let Some(name) = outputs
            .iter()
            .skip(start)
            .rev()
            .find_map(|output| match output {
                Output::Device {
                    corr: found,
                    command,
                } if *found == corr => match command.as_ref() {
                    DeviceCommand::UpdateDependency(update) => Some(update.name.clone()),
                    _ => None,
                },
                _ => None,
            })
        {
            let next = versions.get(&name).copied().unwrap_or_default() + 1;
            versions.insert(name, next);
        }
        outputs.extend(engine.handle(
            now_ms + offset,
            Input::Device {
                corr,
                reply: DeviceReply::Dependencies(DependencyVersions { versions }),
            },
        ));
        if let Some(position) =
            outputs
                .iter()
                .enumerate()
                .skip(start)
                .find_map(|(index, output)| {
                    matches!(output, Output::Device { corr: found, command }
                if *found == corr && matches!(command.as_ref(), DeviceCommand::UpdateDependency(_)))
                    .then_some(index)
                })
        {
            outputs.remove(position);
        }
    }
}

fn source_refresh(outputs: &[Output]) -> Option<(u64, Option<RowTableScope>)> {
    outputs.iter().rev().find_map(|output| match output {
        Output::Source {
            generation,
            command:
                interaction_contracts::desktop::source::SourceCommand::RefreshNow { table_scope },
        } => Some((*generation, table_scope.clone())),
        _ => None,
    })
}

fn source_refresh_count(outputs: &[Output]) -> usize {
    outputs
        .iter()
        .filter(|output| {
            matches!(
                output,
                Output::Source {
                    command: interaction_contracts::desktop::source::SourceCommand::RefreshNow { .. },
                    ..
                }
            )
        })
        .count()
}

fn source_refresh_scopes(outputs: &[Output]) -> Vec<Option<RowTableScope>> {
    outputs
        .iter()
        .filter_map(|output| match output {
            Output::Source {
                command:
                    interaction_contracts::desktop::source::SourceCommand::RefreshNow {
                        table_scope,
                    },
                ..
            } => Some(table_scope.clone()),
            _ => None,
        })
        .collect()
}

fn submit_count(outputs: &[Output]) -> usize {
    outputs
        .iter()
        .filter(|output| {
            matches!(
                output,
                Output::Device { command, .. }
                    if matches!(command.as_ref(), DeviceCommand::Submit(_))
            )
        })
        .count()
}

fn row_selection_observe_count(outputs: &[Output]) -> usize {
    outputs
        .iter()
        .filter(|output| {
            matches!(output, Output::Device { command, .. }
                if matches!(command.as_ref(), DeviceCommand::Observe(observation)
                    if observation.native().is_some_and(|native|
                        native.purpose == interaction_contracts::desktop::device::ObservationPurpose::RowSelection)))
        })
        .count()
}

fn dependency_update_is(output: &Output, name: &str, valid: Option<bool>) -> bool {
    matches!(output, Output::Device { command, .. }
        if matches!(command.as_ref(), DeviceCommand::UpdateDependency(update)
            if update.name == name && update.valid == valid))
}

fn diagnostic_frame_state(engine: &Engine) -> Option<String> {
    engine
        .state
        .observation_view(engine.now_ms)?
        .frame
        .map(|frame| {
            format!(
                "stream={} status={:?} healthy={} pixel_age_ms={:?} confirmation_age_ms={:?}",
                frame.stream_id,
                frame.status,
                frame.healthy,
                frame.pixel_age_ms,
                frame.confirmation_age_ms,
            )
        })
}

fn activate_from_source(
    snapshot: StructureSnapshot,
    frozen_scope: Option<RowTableScope>,
) -> (Engine, Vec<Output>) {
    let (mut engine, confirmation_id) = new_root(frozen_scope.clone());
    let mut outputs = engine.handle(
        100,
        Input::operator(OperatorCommand::ConfirmGoal {
            confirmation_id,
            approved: true,
        }),
    );
    let registration = command_corr(&outputs, |command| {
        matches!(command, DeviceCommand::RegisterRoot(_))
    })
    .expect("the confirmed root is registered through Engine");
    outputs.extend(engine.handle(
        101,
        Input::Device {
            corr: registration,
            reply: DeviceReply::Ack(CommandAck::ok()),
        },
    ));
    let (refresh, requested_scope) = source_refresh(&outputs).expect("the root requests Source");
    assert_eq!(requested_scope, frozen_scope);
    outputs.extend(engine.handle(
        102,
        Input::SourceRefreshStarted {
            generation: refresh,
            accepted: true,
        },
    ));
    let arrival = snapshot.observed_ms + 1;
    outputs.extend(engine.handle(arrival, Input::Structure(Box::new(snapshot))));

    // The window dependency is updated from the admitted Source witness. The
    // device's acknowledgement then lets the ordinary attempt pump continue.
    for _ in 0..4 {
        let Some(corr) = command_corr(&outputs, |command| {
            matches!(command, DeviceCommand::UpdateDependency(_))
        }) else {
            break;
        };
        let mut versions = engine.device.dependencies().clone();
        if let Some(DeviceCommand::UpdateDependency(update)) =
            outputs.iter().rev().find_map(|output| match output {
                Output::Device {
                    corr: found,
                    command,
                } if *found == corr => Some(command.as_ref()),
                _ => None,
            })
        {
            let next = versions.get(&update.name).copied().unwrap_or_default() + 1;
            versions.insert(update.name.clone(), next);
        }
        outputs.extend(engine.handle(
            arrival + 1,
            Input::Device {
                corr,
                reply: DeviceReply::Dependencies(DependencyVersions { versions }),
            },
        ));
        // A correlation is consumed by the reply. Removing its output prevents
        // this small deterministic driver from acknowledging it twice.
        if let Some(position) = outputs.iter().position(|output| {
            matches!(output, Output::Device { corr: found, command } if *found == corr && matches!(command.as_ref(), DeviceCommand::UpdateDependency(_)))
        }) {
            outputs.remove(position);
        }
    }
    // Native AX evidence has a configured quiet interval before Engine grants
    // activation authority. Let the ordinary Tick pump cross that boundary.
    let settled_at = arrival + engine.cfg.native_evidence_quiet_ms + 1;
    outputs.extend(engine.handle(settled_at, Input::Tick));
    (engine, outputs)
}

fn observe_command(
    outputs: &[Output],
) -> Option<(u64, interaction_contracts::desktop::device::Observation)> {
    outputs.iter().rev().find_map(|output| match output {
        Output::Device { corr, command } => match command.as_ref() {
            DeviceCommand::Observe(observation) => Some((
                *corr,
                observation
                    .native()
                    .expect("native window scenario uses native evidence")
                    .clone(),
            )),
            _ => None,
        },
        _ => None,
    })
}

fn submit_window_activation(
    engine: &mut Engine,
    outputs: &mut Vec<Output>,
    now_ms: u64,
) -> (u64, interaction_contracts::desktop::device::SubmitIntent) {
    let (observe_corr, _) = observe_command(outputs).expect("activation is observed first");
    outputs.extend(engine.handle(
        now_ms,
        Input::Device {
            corr: observe_corr,
            reply: DeviceReply::Ack(CommandAck::ok()),
        },
    ));
    let grant_corr = command_corr(outputs, |command| {
        matches!(command, DeviceCommand::GrantPermit(_))
    })
    .expect("accepted activation evidence asks for a permit");
    outputs.extend(engine.handle(
        now_ms + 1,
        Input::Device {
            corr: grant_corr,
            reply: DeviceReply::Grant(GrantOutcome::Granted {
                permit: PermitRef {
                    id: "window-activation-permit".into(),
                    generation: 1,
                },
            }),
        },
    ));
    let submit_corr = command_corr(outputs, |command| {
        matches!(command, DeviceCommand::Submit(_))
    })
    .expect("the authorized activation reaches one bounded Submit");
    let submit = outputs
        .iter()
        .find_map(|output| match output {
            Output::Device { corr, command } if *corr == submit_corr => match command.as_ref() {
                DeviceCommand::Submit(submit) => Some(submit.clone()),
                _ => None,
            },
            _ => None,
        })
        .unwrap();
    (submit_corr, submit)
}

fn activation_receipt(
    submit: &interaction_contracts::desktop::device::SubmitIntent,
    status: ReceiptStatus,
) -> Receipt {
    let native = native_action_intent(&submit.intent);
    let at_ms = submit.intent.latest_start_ms().saturating_add(5);
    let completed = status == ReceiptStatus::Completed;
    Receipt {
        intent_id: submit.intent.intent_id().to_owned(),
        attempt_id: submit.intent.attempt_id().map(str::to_owned),
        session_epoch: submit.intent.session_epoch(),
        status,
        reason_code: None,
        reason: None,
        submitted: if completed {
            vec![SubmittedAction::Native {
                at_ms: submit.intent.latest_start_ms(),
                primitive: native.steps[0].primitive.clone(),
                cleanup: false,
            }]
        } else {
            vec![]
        },
        release_status: ReleaseStatus::NotNeeded,
        command_end_ms: completed.then_some(at_ms + 1),
        input_end_ms: completed.then_some(at_ms),
        at_ms: at_ms + 1,
    }
}

#[test]
fn partial_frozen_row_admits_one_registered_window_activation_observation() {
    let snapshot = scoped_source();
    let scope = fixture_scope(&snapshot);
    let (engine, outputs) = activate_from_source(snapshot, Some(scope.clone()));
    let (corr, observation) = observe_command(&outputs)
        .expect("the unique registered activation candidate advances to Observe");

    assert_eq!(
        engine.root_state(),
        Some(interaction_contracts::desktop::task::RootState::Running)
    );
    assert!(engine.window_attempt());
    assert_eq!(
        engine
            .run
            .as_ref()
            .and_then(|run| run.attempt.as_ref())
            .map(|attempt| attempt.skill.skill()),
        Some(crate::reaction::skills::Skill::ActivateWindow)
    );
    assert_eq!(
        outputs
            .iter()
            .filter(|output| matches!(output, Output::Device { command, .. } if matches!(command.as_ref(), DeviceCommand::Observe(_))))
            .count(),
        1,
        "the exact frozen table scope produces one activation candidate"
    );
    assert_eq!(
        observation.purpose,
        interaction_contracts::desktop::device::ObservationPurpose::WindowActivation
    );
    assert_eq!(observation.freshness, SourceFreshness::Verified);
    assert_eq!(
        observation.dependencies,
        BTreeMap::from([("authorization".into(), 1), ("window".into(), 4)])
    );
    let proof = observation
        .binding_proof
        .expect("activation is bound to the Source root");
    assert_eq!(
        proof.continuity.scope,
        BindingProofScope::WindowRoot { table_scope: scope }
    );
    assert!(matches!(
        proof.device_context,
        DeviceContextWitness::WindowRootV1 { .. }
    ));
    assert!(outputs.iter().any(|output| matches!(output,
        Output::Device { corr: observed, command }
            if *observed == corr && matches!(command.as_ref(), DeviceCommand::Observe(_))
    )));
}

#[test]
fn a_partial_source_cannot_activate_for_a_different_scope_or_a_goal_without_a_row() {
    let snapshot = scoped_source();
    let mut wrong_scope = fixture_scope(&snapshot);
    wrong_scope.scroll_path[0].label = "Preferences content".into();
    wrong_scope.scroll_path[1].label = "Archive".into();
    wrong_scope.column_headers[0] = "Archive item".into();
    let (engine, outputs) = activate_from_source(snapshot.clone(), Some(wrong_scope));
    assert!(!engine.window_evidence_usable());
    assert!(observe_command(&outputs).is_none());

    let (engine, outputs) = activate_from_source(snapshot, None);
    assert!(!engine.window_evidence_usable());
    assert!(observe_command(&outputs).is_none());
}

#[test]
fn a_complete_source_uses_the_whole_structure_window_proof() {
    let snapshot = complete_source_with_other_window_active();
    let (engine, outputs) = activate_from_source(snapshot, Some(fixture_scope(&scoped_source())));
    assert!(engine.window_attempt());
    let (_, observation) = observe_command(&outputs).expect("complete source still activates");
    let proof = observation
        .binding_proof
        .expect("complete root binding proof");
    assert_eq!(proof.continuity.scope, BindingProofScope::WholeStructure);
    assert!(matches!(
        proof.device_context,
        DeviceContextWitness::WholeStructureV1 { .. }
    ));
}

#[test]
fn ax_metadata_floor_revokes_a_pre_floor_partial_window_root() {
    let snapshot = scoped_source();
    let scope = fixture_scope(&snapshot);
    let (mut engine, outputs) = activate_from_source(snapshot.clone(), Some(scope));
    assert!(observe_command(&outputs).is_some());
    let floor = snapshot.observed_ms + 2;
    engine.handle(
        floor,
        Input::SourceHealth(SourceHealth {
            source: SourceKind::Ax,
            state: SourceState::Degraded,
            reason: Some("AX metadata read degraded".into()),
            at_ms: floor,
            provenance: Some(SourceStamp {
                session_epoch: snapshot.session_epoch,
                stream_id: "scoped-window-test-ax".into(),
                source_sequence: snapshot.source_sequence + 1,
            }),
        }),
    );
    assert!(!engine.window_evidence_usable());
}

#[test]
fn completed_activation_waits_for_a_new_source_and_unknown_is_never_replayed() {
    let snapshot = scoped_source();
    let scope = fixture_scope(&snapshot);
    let (mut engine, mut outputs) = activate_from_source(snapshot.clone(), Some(scope));
    let refreshes_before_input = source_refresh_count(&outputs);
    let (submit_corr, submit) = submit_window_activation(&mut engine, &mut outputs, 3_400);
    assert!(matches!(
        &native_action_intent(&submit.intent).steps[0].primitive,
        Primitive::ActivateWindow { .. }
    ));
    let receipt = activation_receipt(&submit, ReceiptStatus::Completed);
    let receipt_at = receipt.at_ms;
    outputs.extend(engine.handle(
        receipt_at,
        Input::Device {
            corr: submit_corr,
            reply: DeviceReply::Receipt(Some(Box::new(receipt))),
        },
    ));
    assert!(engine.window_attempt());
    assert!(!engine.run.as_ref().unwrap().window_activated);
    assert_eq!(
        source_refresh_count(&outputs),
        refreshes_before_input,
        "verification waits on the original Source watch instead of replacing it"
    );
    outputs.extend(engine.handle(receipt_at + 2, Input::Structure(Box::new(snapshot.clone()))));
    assert!(engine.window_attempt());
    assert!(!engine.run.as_ref().unwrap().window_activated);
    assert_eq!(
        engine.state.latest().unwrap().snapshot.source_sequence,
        snapshot.source_sequence,
        "the replayed pre-input Source does not replace the current read"
    );
    assert_eq!(
        submit_count(&outputs),
        1,
        "the old partial Source cannot repeat a completed activation"
    );

    let fresh = source_read_after(&snapshot, receipt_at + 3);
    let arrival = fresh.observed_ms + 1;
    outputs.extend(engine.handle(arrival, Input::Structure(Box::new(fresh))));
    outputs.extend(engine.handle(
        arrival + engine.cfg.native_evidence_quiet_ms + 1,
        Input::Tick,
    ));
    assert!(engine.run.as_ref().unwrap().window_activated);
    assert!(!engine.window_attempt());
    assert_eq!(
        submit_count(&outputs),
        1,
        "fresh same-root evidence verifies the completed activation without replay"
    );

    let (mut unknown_engine, mut unknown_outputs) =
        activate_from_source(scoped_source(), Some(fixture_scope(&scoped_source())));
    let (unknown_corr, unknown_submit) =
        submit_window_activation(&mut unknown_engine, &mut unknown_outputs, 3_400);
    let unknown = activation_receipt(&unknown_submit, ReceiptStatus::Unknown);
    let unknown_at = unknown.at_ms;
    unknown_outputs.extend(unknown_engine.handle(
        unknown_at,
        Input::Device {
            corr: unknown_corr,
            reply: DeviceReply::Receipt(Some(Box::new(unknown))),
        },
    ));
    let fresh = source_read_after(&scoped_source(), unknown_at + 3);
    let arrival = fresh.observed_ms + 1;
    unknown_outputs.extend(unknown_engine.handle(arrival, Input::Structure(Box::new(fresh))));
    unknown_outputs.extend(unknown_engine.handle(
        arrival + unknown_engine.cfg.native_evidence_quiet_ms + 1,
        Input::Tick,
    ));
    assert_eq!(
        submit_count(&unknown_outputs),
        1,
        "an unknown activation outcome is terminal and is not replayed"
    );
    assert!(!unknown_engine.run.as_ref().unwrap().window_activated);
    assert!(unknown_engine.root_state().is_some());
}

#[test]
fn row_selection_waits_on_same_watch_then_aborts_stale_preinput_observation() {
    let snapshot = scoped_source();
    let scope = fixture_scope(&snapshot);
    let (mut engine, mut outputs) = activate_from_source(snapshot.clone(), Some(scope.clone()));

    // Establish a healthy captured window before activating it. The first
    // frame is a baseline; the later stream transition is the one that
    // advances the row-structure floor.
    let baseline_at = engine.now_ms + 1;
    let baseline_output_start = outputs.len();
    outputs.extend(engine.handle(
        baseline_at,
        Input::Frame(Box::new(scoped_window_frame(
            &snapshot,
            "row-wait-baseline",
            1,
            baseline_at - 1,
            baseline_at,
        ))),
    ));
    acknowledge_dependency_updates_since(
        &mut engine,
        &mut outputs,
        baseline_output_start,
        baseline_at + 1,
    );
    // Refresh AX after the baseline frame so the activation Observe and later
    // row selection both start from a read that is beyond the initial frame
    // floor. The second stream transition below then creates the isolated gap.
    let after_baseline = source_read_after(&snapshot, baseline_at + 2);
    let after_baseline_arrival = after_baseline.observed_ms + 1;
    let after_baseline_output_start = outputs.len();
    outputs.extend(engine.handle(
        after_baseline_arrival,
        Input::Structure(Box::new(after_baseline.clone())),
    ));
    acknowledge_dependency_updates_since(
        &mut engine,
        &mut outputs,
        after_baseline_output_start,
        after_baseline_arrival + 1,
    );
    assert!(
        engine.state.current_watch_frame(engine.now_ms).is_some(),
        "the post-baseline Source read must match a live frame: {:?}",
        diagnostic_frame_state(&engine),
    );
    let baseline_settled_at = engine.now_ms + engine.cfg.native_evidence_quiet_ms + 1;
    outputs.extend(engine.handle(baseline_settled_at, Input::Tick));

    let activation_start_at = engine.now_ms.saturating_add(10);
    let (activation_corr, activation_submit) =
        submit_window_activation(&mut engine, &mut outputs, activation_start_at);
    let activation_receipt = activation_receipt(&activation_submit, ReceiptStatus::Completed);
    let activation_receipt_at = activation_receipt.at_ms;
    outputs.extend(engine.handle(
        activation_receipt_at,
        Input::Device {
            corr: activation_corr,
            reply: DeviceReply::Receipt(Some(Box::new(activation_receipt))),
        },
    ));

    // Keep the matching pixel lease live while the completed WindowRoot
    // action is verified. This is a fresh frame on the existing stream and
    // geometry, so it does not create the later context transition under test.
    let activation_frame_at = activation_receipt_at + 2;
    outputs.extend(engine.handle(
        activation_frame_at,
        Input::Frame(Box::new(scoped_window_frame(
            &snapshot,
            "row-wait-baseline",
            2,
            activation_frame_at - 1,
            activation_frame_at,
        ))),
    ));

    // A new row-scoped Source read verifies the completed WindowRoot action.
    let after_activation = source_read_after(&after_baseline, activation_receipt_at + 3);
    let after_activation_arrival = after_activation.observed_ms + 1;
    let activation_read_output_start = outputs.len();
    outputs.extend(engine.handle(
        after_activation_arrival,
        Input::Structure(Box::new(after_activation.clone())),
    ));
    acknowledge_dependency_updates_since(
        &mut engine,
        &mut outputs,
        activation_read_output_start,
        after_activation_arrival + 1,
    );
    assert!(
        engine.state.current_watch_frame(engine.now_ms).is_some(),
        "the post-activation Source read must match the renewed live frame: {:?}",
        diagnostic_frame_state(&engine),
    );
    let submits_before_activation_restore = submit_count(&outputs);
    let grants_before_activation_restore = outputs
        .iter()
        .filter(|output| {
            matches!(output, Output::Device { command, .. }
            if matches!(command.as_ref(), DeviceCommand::GrantPermit(_)))
        })
        .count();
    let row_observes_before_activation_restore = row_selection_observe_count(&outputs);
    assert_eq!(
        row_observes_before_activation_restore, 0,
        "window activation does not emit a RowSelection Observe"
    );
    let settled_at = engine.now_ms + engine.cfg.native_evidence_quiet_ms + 1;
    let settled_output_start = outputs.len();
    outputs.extend(engine.handle(settled_at, Input::Tick));
    for dependency in ["binding", "geometry"] {
        assert!(
            outputs
                .iter()
                .skip(settled_output_start)
                .any(|output| dependency_update_is(output, dependency, Some(true))),
            "verified window activation restores the {dependency} dependency before row selection"
        );
    }
    assert!(
        engine
            .device
            .is_waiting(|expect| matches!(expect, crate::execution::Expect::Dependency)),
        "the restored binding/geometry dependencies remain unacknowledged at this point"
    );
    assert_eq!(
        row_selection_observe_count(&outputs),
        row_observes_before_activation_restore,
        "RowSelection Observe waits for binding and geometry acknowledgements"
    );
    assert_eq!(
        submit_count(&outputs),
        submits_before_activation_restore,
        "no input is submitted before the restored dependencies are acknowledged"
    );
    assert_eq!(
        outputs
            .iter()
            .filter(|output| matches!(output, Output::Device { command, .. }
                if matches!(command.as_ref(), DeviceCommand::GrantPermit(_))))
            .count(),
        grants_before_activation_restore,
        "no permit is granted before the restored dependencies are acknowledged"
    );
    // Crossing the activation quiet interval can emit a fresh device
    // dependency update while the newly unlocked SelectRow attempt is being
    // pumped. Acknowledge that update, then let the ordinary pump settle once
    // more before asserting the row dispatch.
    acknowledge_dependency_updates_since(
        &mut engine,
        &mut outputs,
        settled_output_start,
        settled_at + 1,
    );
    assert!(
        !engine
            .device
            .is_waiting(|expect| matches!(expect, crate::execution::Expect::Dependency)),
        "the dependency acknowledgement clears the gate before RowSelection Observe"
    );
    let row_dispatch_settled_at = engine.now_ms + engine.cfg.native_evidence_quiet_ms + 1;
    outputs.extend(engine.handle(row_dispatch_settled_at, Input::Tick));
    assert!(
        engine.state.current_watch_frame(engine.now_ms).is_some(),
        "the dependency acknowledgement and quiet tick preserve the healthy watch frame: {:?}",
        diagnostic_frame_state(&engine),
    );
    assert!(engine.run.as_ref().unwrap().window_activated);
    assert!(!engine.window_attempt());
    assert!(
        row_selection_observe_count(&outputs) > row_observes_before_activation_restore,
        "RowSelection Observe proceeds only after restored dependencies are acknowledged"
    );
    let refresh_count_before_wait_read = source_refresh_count(&outputs);
    let wait_read_output_start = outputs.len();
    if let Some(wait_floor) = engine
        .run
        .as_ref()
        .and_then(|run| run.wait.as_ref().map(|wait| wait.floor_ms))
    {
        // Older activation paths can leave SelectRow waiting for a Source
        // read. Supply a genuinely newer read only in that case; the normal
        // path already has the evidence needed to dispatch.
        let previous_row_source = engine.state.latest().unwrap().snapshot.source_sequence;
        let post_wait_observed_ms = wait_floor.max(engine.now_ms.saturating_add(2));
        assert!(
            engine.state.latest().unwrap().snapshot.observed_ms < post_wait_observed_ms,
            "the next row Source read must be genuinely newer than the pre-dispatch snapshot"
        );
        let refreshed_frame_at = post_wait_observed_ms - 1;
        outputs.extend(engine.handle(
            refreshed_frame_at,
            Input::Frame(Box::new(scoped_window_frame(
                &snapshot,
                "row-wait-baseline",
                3,
                refreshed_frame_at - 1,
                refreshed_frame_at,
            ))),
        ));
        let post_wait_row_source = source_read_after(&after_activation, post_wait_observed_ms);
        assert!(post_wait_row_source.observed_ms >= wait_floor);
        assert!(post_wait_row_source.source_sequence > previous_row_source);
        let post_wait_arrival = post_wait_row_source.observed_ms + 1;
        outputs.extend(engine.handle(
            post_wait_arrival,
            Input::Structure(Box::new(post_wait_row_source)),
        ));
        acknowledge_dependency_updates_since(
            &mut engine,
            &mut outputs,
            wait_read_output_start,
            post_wait_arrival + 1,
        );
        let post_wait_settled_at = engine.now_ms + engine.cfg.native_evidence_quiet_ms + 1;
        let post_wait_settle_output_start = outputs.len();
        outputs.extend(engine.handle(post_wait_settled_at, Input::Tick));
        acknowledge_dependency_updates_since(
            &mut engine,
            &mut outputs,
            post_wait_settle_output_start,
            post_wait_settled_at + 1,
        );
        let post_wait_quiet_tick = engine.now_ms + engine.cfg.native_evidence_quiet_ms + 1;
        outputs.extend(engine.handle(post_wait_quiet_tick, Input::Tick));
        assert_eq!(
            source_refresh_count(&outputs),
            refresh_count_before_wait_read
        );
    }
    assert!(engine.run.as_ref().unwrap().wait.is_none());
    assert_eq!(
        engine
            .state
            .current_watch_frame(engine.now_ms)
            .and_then(|frame| frame.watch_id()),
        Some("row-wait-baseline"),
        "the row dispatch stays on the activation watch"
    );
    let row_target = engine
        .run
        .as_ref()
        .unwrap()
        .goal
        .target
        .semantic_target
        .clone();
    let row_attempt = engine
        .run
        .as_ref()
        .and_then(|run| run.attempt.as_ref())
        .unwrap_or_else(|| {
            let run = engine.run.as_ref();
            let run_state = run.map(|run| {
                format!(
                    "activated={} done={:?} wait={:?} attempt_present={} stalls={} registered={}",
                    run.window_activated,
                    run.done,
                    run.wait,
                    run.attempt.is_some(),
                    run.stalls,
                    run.registered,
                )
            });
            let task_state = engine.tasks.active().map(|active| {
                format!(
                    "state={:?} has_plan={} subgoals={} failure_present={}",
                    active.row.state,
                    active.row.plan.is_some(),
                    active
                        .row
                        .plan
                        .as_ref()
                        .map_or(0, |plan| plan.subgoals.len()),
                    active.row.failure.is_some(),
                )
            });
            let row_binding_state = engine.bindings.current_row(&row_target).map(|binding| {
                format!(
                    "selected={:?} settable={:?} has_hit_point={} has_device_context={} has_continuity={}",
                    binding.source.selected,
                    binding.source.ax_selected_settable,
                    binding.hit_point.is_some(),
                    binding.device_context.is_some(),
                    binding.continuity.is_some(),
                )
            });
            let row_rebind = engine.state.latest().cloned().map(|env| {
                let mut bindings = crate::environment::binding::BindingReducer::default();
                match bindings.bind_row(
                    &env,
                    &engine.run.as_ref().expect("the active row run remains present").goal.target,
                    engine.now_ms,
                    engine.cfg.evidence_max_age_ms,
                ) {
                    Ok(binding) => format!(
                        "ok selected={:?} settable={:?} has_hit_point={} has_device_context={} has_continuity={}",
                        binding.source.selected,
                        binding.source.ax_selected_settable,
                        binding.hit_point.is_some(),
                        binding.device_context.is_some(),
                        binding.continuity.is_some(),
                    ),
                    Err(reason) => format!("error={reason}"),
                }
            });
            let recent_outputs = outputs
                .iter()
                .skip(activation_read_output_start)
                .map(|output| match output {
                    Output::Device { command, .. } => match command.as_ref() {
                        DeviceCommand::Observe(_) => "Device.Observe",
                        DeviceCommand::UpdateDependency(_) => "Device.UpdateDependency",
                        DeviceCommand::GrantPermit(_) => "Device.GrantPermit",
                        DeviceCommand::Submit(_) => "Device.Submit",
                        _ => "Device.Other",
                    },
                    Output::Source { command, .. } => match command {
                        interaction_contracts::desktop::source::SourceCommand::RefreshNow { .. } => {
                            "Source.RefreshNow"
                        }
                        _ => "Source.Other",
                    },
                    Output::Plan(_) => "Plan",
                    Output::Decision(_) => "Decision",
                    Output::BrowserRefresh(_) => "BrowserRefresh",
                    Output::CancelDecision(_) => "CancelDecision",
                    Output::CancelPlan(_) => "CancelPlan",
                    Output::Ui(_) => "Ui",
                    Output::Computer(_) => "Computer",
                    Output::OwnedFirstSavePromotionChallenge(_)
                    | Output::OwnedFirstSaveWatchHandoff(_)
                    | Output::OwnedFirstSaveRevisitChallenge(_) => "OwnedFirstSave",
                })
                .collect::<Vec<_>>();
            panic!(
                "no SelectRow attempt after activation verification: task={task_state:?}; run={run_state:?}; row_binding={row_binding_state:?}; row_rebind={row_rebind:?}; frame={:?}; current_watch_frame={}; root_state={:?}; latest_source_sequence={:?}; latest_source_observed_ms={:?}; row_scope_usable={}; row_frame_deadline={:?}; frame_deadline={:?}; state_usable={}; goal_evidence_usable={}; row_root_evidence_usable={}; window_evidence_usable={}; row_wait_required={}; faulted={}; output_kinds={recent_outputs:?}",
                diagnostic_frame_state(&engine),
                engine.state.current_watch_frame(engine.now_ms).is_some(),
                engine.root_state(),
                engine.state.latest().map(|env| env.snapshot.source_sequence),
                engine.state.latest().map(|env| env.snapshot.observed_ms),
                engine.state.row_scope_usable(
                    &scope,
                    engine.now_ms,
                    engine.cfg.evidence_max_age_ms,
                ),
                engine.state.row_scope_frame_deadline(
                    &scope,
                    engine.now_ms,
                    engine.cfg.evidence_max_age_ms,
                ),
                engine
                    .state
                    .frame_deadline(engine.now_ms, engine.cfg.evidence_max_age_ms),
                engine.state.usable(engine.now_ms, engine.cfg.evidence_max_age_ms),
                engine.goal_evidence_usable(),
                engine.row_root_evidence_usable(),
                engine.window_evidence_usable(),
                engine.row_selection_same_watch_required(),
                engine.faulted.is_some(),
            )
        });
    assert_eq!(
        row_attempt.skill.skill(),
        crate::reaction::skills::Skill::SelectRow
    );
    assert!(!row_attempt.input_reached);
    let row_dispatch_ready = row_attempt.dispatch.as_ref().is_some_and(|dispatch| {
        matches!(
            dispatch.stage,
            crate::execution::Stage::Observing | crate::execution::Stage::Granting
        ) && matches!(
            &dispatch.plan,
            crate::execution::DispatchPlan::RowSelection(_)
        )
    });
    let resume_output_kinds = outputs
        .iter()
        .skip(wait_read_output_start)
        .map(|output| match output {
            Output::Device { command, .. } => match command.as_ref() {
                DeviceCommand::UpdateDependency(_) => "Device.UpdateDependency",
                DeviceCommand::Observe(_) => "Device.Observe",
                DeviceCommand::GrantPermit(_) => "Device.GrantPermit",
                DeviceCommand::Submit(_) => "Device.Submit",
                _ => "Device.Other",
            },
            Output::Source { .. } => "Source",
            Output::Plan(_) => "Plan",
            Output::Decision(_) => "Decision",
            Output::BrowserRefresh(_) => "BrowserRefresh",
            Output::CancelDecision(_) => "CancelDecision",
            Output::CancelPlan(_) => "CancelPlan",
            Output::Ui(_) => "Ui",
            Output::Computer(_) => "Computer",
            Output::OwnedFirstSavePromotionChallenge(_)
            | Output::OwnedFirstSaveWatchHandoff(_)
            | Output::OwnedFirstSaveRevisitChallenge(_) => "OwnedFirstSave",
        })
        .collect::<Vec<_>>();
    assert!(
        row_dispatch_ready,
        "SelectRow dispatch did not reach Observe/Grant: stage={:?}; pending_dependency={}; dependencies={:?}; evidence_usable={}; row_scope_usable={}; native_context_settling={}; wait={:?}; watch_frame={}; resume_outputs={resume_output_kinds:?}",
        row_attempt
            .dispatch
            .as_ref()
            .map(|dispatch| format!("{:?}", dispatch.stage)),
        engine
            .device
            .is_waiting(|expect| matches!(expect, crate::execution::Expect::Dependency)),
        engine.device.dependencies(),
        engine.attempt_evidence_usable(),
        engine
            .state
            .row_scope_usable(&scope, engine.now_ms, engine.cfg.evidence_max_age_ms),
        engine.native_context_settling(),
        engine
            .run
            .as_ref()
            .and_then(|run| run.wait.as_ref().map(|wait| wait.floor_ms)),
        engine.state.current_watch_frame(engine.now_ms).is_some(),
    );
    assert!(engine.bindings.current_row(&row_target).is_some());

    // A new healthy screenshot stream with the same fixed-window geometry
    // creates the real frame-before-AX gap: pixels are current, but the only
    // available row census predates the frame transition.
    let stale_row_attempt_id = row_attempt.id.clone();
    let submits_before_frame = submit_count(&outputs);
    let grants_before_frame = outputs
        .iter()
        .filter(|output| {
            matches!(output, Output::Device { command, .. }
                if matches!(command.as_ref(), DeviceCommand::GrantPermit(_)))
        })
        .count();
    let refreshes_before_frame = source_refresh_count(&outputs);
    let frame_output_start = outputs.len();
    let transition_at = engine.now_ms + 1;
    outputs.extend(engine.handle(
        transition_at,
        Input::Frame(Box::new(scoped_window_frame(
            &snapshot,
            "row-wait-recovered-stream",
            1,
            transition_at - 1,
            transition_at,
        ))),
    ));
    assert_eq!(
        engine
            .state
            .current_watch_frame(engine.now_ms)
            .and_then(|frame| frame.watch_id()),
        Some("row-wait-recovered-stream"),
        "the Engine admitted the frame from a genuinely different stream"
    );
    assert!(
        engine.state.current_watch_frame(engine.now_ms).is_some(),
        "the post-transition pixels are healthy and still match the fixed window"
    );
    assert!(
        engine.state.latest().unwrap().snapshot.observed_ms < transition_at,
        "the current AX census genuinely predates the new frame stream"
    );
    assert!(
        !engine
            .state
            .row_scope_usable(&scope, engine.now_ms, engine.cfg.evidence_max_age_ms),
        "pre-frame row evidence cannot authorize the row input"
    );
    assert!(
        !engine.attempt_evidence_usable(),
        "the pre-frame census cannot authorize the current SelectRow attempt"
    );
    assert_eq!(
        submit_count(&outputs),
        submits_before_frame,
        "the frame transition does not submit another device action"
    );
    assert_eq!(
        outputs
            .iter()
            .filter(|output| {
                matches!(output, Output::Device { command, .. }
                    if matches!(command.as_ref(), DeviceCommand::GrantPermit(_)))
            })
            .count(),
        grants_before_frame,
        "the frame transition does not grant another device action"
    );
    assert!(
        engine.row_selection_same_watch_required(),
        "the already-activated frozen row task recognizes the post-frame AX gap"
    );
    assert!(
        engine.run.as_ref().is_none_or(|run| run.attempt.is_none()),
        "the frame transition retires the stale pre-input attempt before the wait is observed"
    );
    let cancelled = crate::tasks::store::TaskStore::load_attempt(
        engine.storage.read(),
        stale_row_attempt_id.as_str(),
    )
    .unwrap()
    .expect("the admitted row attempt remains in the durable ledger");
    assert_eq!(
        cancelled.state,
        interaction_contracts::desktop::task::AttemptState::Cancelled,
        "the frame change cancels stale pre-input authority"
    );
    assert!(
        cancelled.intent_id.is_none(),
        "no stale input was submitted"
    );
    assert_eq!(
        engine.root_state(),
        Some(interaction_contracts::desktop::task::RootState::WaitingEvidence),
        "retiring the pre-input dispatch leaves the frozen root waiting for evidence"
    );
    assert!(
        engine.run.as_ref().and_then(|run| run.wait).is_some(),
        "the frame-time abort already installed the Source wait"
    );
    let frame_refreshes =
        outputs
            .iter()
            .skip(frame_output_start)
            .filter_map(|output| match output {
                Output::Source {
                    generation,
                    command:
                        interaction_contracts::desktop::source::SourceCommand::RefreshNow {
                            table_scope,
                        },
                } => Some((*generation, table_scope.clone())),
                _ => None,
            })
            .collect::<Vec<_>>();
    assert!(
        frame_refreshes.len() <= 1,
        "frame-time retirement emits at most one bounded refresh"
    );
    assert!(
        source_refresh_count(&outputs) <= refreshes_before_frame + 1,
        "the frame-time abort does not create a refresh storm"
    );
    assert_eq!(
        submit_count(&outputs),
        submits_before_frame,
        "frame-time retirement does not submit input"
    );
    assert_eq!(
        outputs
            .iter()
            .filter(|output| {
                matches!(output, Output::Device { command, .. }
                    if matches!(command.as_ref(), DeviceCommand::GrantPermit(_)))
            })
            .count(),
        grants_before_frame,
        "frame-time retirement does not grant another device action"
    );
    assert!(
        engine.row_selection_same_watch_required(),
        "a retired pre-input attempt may wait for fresh AX on the original watch"
    );

    // If frame-time retirement requested a bounded refresh, acknowledge that
    // existing request before delivering a strictly newer scoped read.
    // Otherwise the same healthy watch supplies the awaited read directly.
    let recovery_generation = frame_refreshes.first().map(|(generation, table_scope)| {
        assert_eq!(table_scope.as_ref(), Some(&scope));
        *generation
    });
    if let Some(generation) = recovery_generation {
        assert!(engine.state.refresh_pending());
        let refresh_ack_at = engine.now_ms + 1;
        outputs.extend(engine.handle(
            refresh_ack_at,
            Input::SourceRefreshStarted {
                generation,
                accepted: true,
            },
        ));
        assert!(!engine.state.refresh_pending());
    } else {
        assert!(!engine.state.refresh_pending());
    }

    let previous_recovery_snapshot = engine
        .state
        .latest()
        .expect("the previous partial Source snapshot remains available")
        .snapshot
        .clone();
    let recovery_floor = engine
        .run
        .as_ref()
        .and_then(|run| run.wait)
        .expect("the frame-time abort left the root waiting for evidence")
        .floor_ms;
    let recovery_observed_ms = recovery_floor
        .max(engine.now_ms.saturating_add(2))
        .max(previous_recovery_snapshot.observed_ms.saturating_add(1));
    let recovery_snapshot = source_read_after(&previous_recovery_snapshot, recovery_observed_ms);
    let recovery_arrival = recovery_snapshot.observed_ms + 1;
    engine.now_ms = recovery_arrival;
    engine
        .on_structure(recovery_snapshot)
        .expect("the fresh scoped Source read after frame-time retirement is admitted");
    assert_eq!(
        source_refresh_count(&outputs),
        refreshes_before_frame + frame_refreshes.len(),
        "the scoped recovery read does not trigger another Source refresh"
    );

    assert_eq!(
        engine.tasks.active_state(),
        Some(interaction_contracts::desktop::task::RootState::WaitingEvidence)
    );
    assert!(engine.run.as_ref().is_some_and(|run| {
        run.attempt.is_none()
            && run.wait.is_some()
            && run.stop_wait_since.is_none()
            && !run.effect_verification_only
            && run.window_activated
    }));
    assert_eq!(
        engine.next_subgoal().map(|step| step.skill),
        Some("ui.select_row".into()),
        "the frozen next step remains SelectRow"
    );
    assert!(!engine.state.refresh_pending());
    assert!(
        engine
            .state
            .latest()
            .is_some_and(|env| !env.snapshot.complete)
    );
    assert!(
        !engine
            .state
            .usable(engine.now_ms, engine.cfg.evidence_max_age_ms),
        "the globally partial Source snapshot remains unusable"
    );
    assert!(
        engine
            .state
            .row_scope_usable(&scope, engine.now_ms, engine.cfg.evidence_max_age_ms),
        "the exact frozen row census is fresh after the frame-time wait"
    );
    assert!(engine.state.current_watch_frame(engine.now_ms).is_some());
    assert!(engine.window_evidence_usable());
    assert!(engine.row_root_evidence_usable());
    assert!(engine.attempt_evidence_usable());
    assert_eq!(
        submit_count(&outputs),
        submits_before_frame,
        "recovery evidence does not itself submit input"
    );
    assert_eq!(
        outputs
            .iter()
            .filter(|output| {
                matches!(output, Output::Device { command, .. }
                    if matches!(command.as_ref(), DeviceCommand::GrantPermit(_)))
            })
            .count(),
        grants_before_frame,
        "recovery evidence does not itself grant a permit"
    );

    // The exceptional gate cannot bless a different frozen row scope.
    let original_target_row = engine
        .run
        .as_ref()
        .unwrap()
        .goal
        .target
        .row
        .clone()
        .expect("the active goal contains its frozen row");
    engine
        .run
        .as_mut()
        .unwrap()
        .goal
        .target
        .row
        .as_mut()
        .unwrap()
        .table_scope
        .scroll_path[1]
        .label = "Other records".into();
    assert!(!engine.row_root_evidence_usable());
    assert!(!engine.attempt_evidence_usable());
    engine.run.as_mut().unwrap().goal.target.row = Some(original_target_row);

    // A live but expired row census cannot make the waiting step usable.
    let fresh_now_ms = engine.now_ms;
    let observed_ms = engine.state.latest().unwrap().snapshot.observed_ms;
    engine.now_ms = observed_ms.saturating_add(engine.cfg.evidence_max_age_ms);
    assert!(!engine.row_root_evidence_usable());
    assert!(!engine.attempt_evidence_usable());
    engine.now_ms = fresh_now_ms;

    // A Stop wait is an independent fence even while the Source proof is fresh.
    engine.run.as_mut().unwrap().stop_wait_since = Some(engine.now_ms);
    assert!(!engine.attempt_evidence_usable());
    engine.run.as_mut().unwrap().stop_wait_since = None;

    // The frozen row goal cannot use this exception after its next planned
    // operation changes to the non-row revisit subgoal.
    assert!(
        engine
            .run
            .as_mut()
            .unwrap()
            .done
            .insert("inspect-target".into())
    );
    assert_eq!(
        engine.next_subgoal().map(|step| step.skill),
        Some("ui.revisit".into())
    );
    assert!(!engine.row_root_evidence_usable());
    assert!(!engine.attempt_evidence_usable());
    engine.run.as_mut().unwrap().done.remove("inspect-target");

    // An outstanding refresh also closes the exceptional gate while the
    // active row scope and wait record remain otherwise unchanged.
    let pending_refresh = engine
        .state
        .begin_refresh()
        .expect("the refresh generation remains available");
    assert!(engine.state.refresh_pending());
    assert!(
        !engine
            .state
            .row_scope_usable(&scope, engine.now_ms, engine.cfg.evidence_max_age_ms)
    );
    assert!(!engine.attempt_evidence_usable());
    assert!(pending_refresh > recovery_generation.unwrap_or(0));

    // Only a matching refresh acknowledgement followed by a newer Source
    // snapshot restores the row scope after that negative case.
    let pending_refresh_ack_at = engine.now_ms + 1;
    outputs.extend(engine.handle(
        pending_refresh_ack_at,
        Input::SourceRefreshStarted {
            generation: pending_refresh,
            accepted: true,
        },
    ));
    let latest_after_pending_refresh = engine
        .state
        .latest()
        .expect("the prior Source read remains available for sequence fencing")
        .snapshot
        .clone();
    let pending_recovery_observed_ms = engine
        .run
        .as_ref()
        .and_then(|run| run.wait)
        .expect("the root remains waiting for evidence")
        .floor_ms
        .max(engine.now_ms.saturating_add(2))
        .max(latest_after_pending_refresh.observed_ms.saturating_add(1));
    let pending_recovery =
        source_read_after(&latest_after_pending_refresh, pending_recovery_observed_ms);
    engine.now_ms = pending_recovery.observed_ms + 1;
    engine
        .on_structure(pending_recovery)
        .expect("fresh Source after refresh clears the acknowledgement floor");
    assert!(
        engine
            .state
            .row_scope_usable(&scope, engine.now_ms, engine.cfg.evidence_max_age_ms)
    );
    assert!(engine.row_root_evidence_usable());
    assert!(engine.attempt_evidence_usable());

    // Unknown completion moves the root to Unverified; fresh scoped facts do
    // not revive an action path after that terminal uncertainty.
    engine
        .tasks
        .evidence_arrived(&mut engine.storage, engine.now_ms)
        .expect("the fresh waited-for evidence returns the root to Running");
    assert_eq!(
        engine
            .tasks
            .input_ended_unverified(&mut engine.storage, engine.now_ms, "unknown input result")
            .expect("unknown input transitions to Unverified"),
        interaction_contracts::desktop::task::RootState::Unverified
    );
    assert!(
        engine
            .state
            .row_scope_usable(&scope, engine.now_ms, engine.cfg.evidence_max_age_ms)
    );
    assert!(!engine.row_root_evidence_usable());
    assert!(!engine.attempt_evidence_usable());
}

#[test]
fn completed_scoped_activation_rejects_a_changed_window_root_on_the_same_watch() {
    let snapshot = scoped_source();
    let scope = fixture_scope(&snapshot);
    let (mut engine, mut outputs) = activate_from_source(snapshot.clone(), Some(scope));
    let refreshes_before_input = source_refresh_count(&outputs);
    let (submit_corr, submit) = submit_window_activation(&mut engine, &mut outputs, 3_400);
    let receipt = activation_receipt(&submit, ReceiptStatus::Completed);
    let receipt_at = receipt.at_ms;
    outputs.extend(engine.handle(
        receipt_at,
        Input::Device {
            corr: submit_corr,
            reply: DeviceReply::Receipt(Some(Box::new(receipt))),
        },
    ));
    assert_eq!(
        source_refresh_count(&outputs),
        refreshes_before_input,
        "pending activation verification keeps the original Source watch"
    );

    let mut fresh = source_read_after(&snapshot, receipt_at + 3);
    let old_root = fresh
        .objects
        .iter()
        .find(|object| object.window_id == WINDOW && object.role == "AXWindow")
        .expect("the current read contains its scoped window root")
        .instance_ref
        .clone();
    let new_root = ObjectRef::new("scoped-window-replaced-root-g2-e900").unwrap();
    for object in &mut fresh.objects {
        if object.instance_ref == old_root {
            object.instance_ref = new_root.clone();
        }
        if object.parent.as_ref() == Some(&old_root) {
            object.parent = Some(new_root.clone());
        }
    }
    fresh
        .validate()
        .expect("the changed-root read retains a valid same-watch structure");
    let arrival = fresh.observed_ms + 1;
    outputs.extend(engine.handle(arrival, Input::Structure(Box::new(fresh))));
    outputs.extend(engine.handle(
        arrival + engine.cfg.native_evidence_quiet_ms + 1,
        Input::Tick,
    ));

    let observed_root = engine
        .state
        .latest()
        .and_then(|env| {
            env.snapshot
                .objects
                .iter()
                .find(|object| object.window_id == WINDOW && object.role == "AXWindow")
        })
        .map(|object| object.instance_ref.clone());
    assert_eq!(
        observed_root,
        Some(new_root),
        "the new same-watch Source read really contains the replacement root"
    );
    assert_eq!(
        submit_count(&outputs),
        1,
        "activation input is never replayed"
    );
    assert!(
        !engine.window_attempt(),
        "the old activation attempt has failed before any later recovery read"
    );
    assert!(!engine.run.as_ref().is_some_and(|run| run.window_activated));
    assert_ne!(
        engine.root_state(),
        Some(interaction_contracts::desktop::task::RootState::Completed),
        "the new root identity cannot verify the old activation"
    );
}

#[test]
fn completed_scoped_activation_stops_unverified_at_its_attempt_deadline() {
    let snapshot = scoped_source();
    let scope = fixture_scope(&snapshot);
    let (mut engine, mut outputs) = activate_from_source(snapshot, Some(scope));
    let refreshes_before_input = source_refresh_count(&outputs);
    let (submit_corr, submit) = submit_window_activation(&mut engine, &mut outputs, 3_400);
    let receipt = activation_receipt(&submit, ReceiptStatus::Completed);
    let receipt_at = receipt.at_ms;
    outputs.extend(engine.handle(
        receipt_at,
        Input::Device {
            corr: submit_corr,
            reply: DeviceReply::Receipt(Some(Box::new(receipt))),
        },
    ));
    assert_eq!(
        source_refresh_count(&outputs),
        refreshes_before_input,
        "pending activation verification keeps the original Source watch"
    );
    let attempt_deadline = engine
        .run
        .as_ref()
        .and_then(|run| run.attempt.as_ref())
        .expect("the completed activation remains pending its Source witness")
        .deadline_ms;
    assert!(attempt_deadline > engine.now_ms);

    outputs.extend(engine.handle(attempt_deadline, Input::Tick));

    assert!(
        source_refresh_scopes(&outputs)
            .into_iter()
            .skip(refreshes_before_input)
            .all(|scope| scope.is_none()),
        "terminal cleanup may clear the old table scope but cannot start a scoped replacement watch"
    );
    assert_eq!(
        submit_count(&outputs),
        1,
        "deadline expiry does not replay input"
    );
    assert!(
        engine.run.as_ref().is_none_or(|run| run.attempt.is_none()),
        "the terminal or retained run no longer has an active attempt"
    );
    assert_ne!(
        engine.root_state(),
        Some(interaction_contracts::desktop::task::RootState::Completed),
        "a completed device receipt alone cannot complete the root"
    );
}
