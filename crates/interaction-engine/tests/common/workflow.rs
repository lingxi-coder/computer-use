//! Native workflow fixtures. Each harness owns its faults, event ordering and clock.

use execution_core::backend::InputBackend;
use execution_core::core::{CoreEvent, ExecutionCore};
use interaction_contracts::desktop::device::{
    BackendKind, CapabilityManifest, CapabilityState, CommandAck, DependencyVersions, DeviceEvent,
    DeviceEventKind, DeviceIdentity, GrantOutcome,
};
use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::operator::{OperatorCommand, UiProjection};
use interaction_contracts::desktop::planning::{PlanProposal, PlannerOutput, PlanningReason};
use interaction_contracts::desktop::primitive::{
    Modifiers, MouseButton, Primitive, PrimitivePolicy,
};
use interaction_contracts::desktop::source::{
    FrameMeta, FrameProvenance, FrameStatus, FrameStreamInfo, Rect, StructureSnapshot,
};
use interaction_engine::engine::{Input, Output};
use interaction_engine::execution::{DeviceCommand, DeviceNotice, DeviceReply};
use sim_world::policy::ScriptedTeacher;

use crate::common;

pub fn manifest(identity: DeviceIdentity) -> CapabilityManifest {
    CapabilityManifest {
        identity,
        backend: BackendKind::Macos,
        execution_domain: ExecutionDomain::ForegroundNative,
        policy: PrimitivePolicy::AtomicOnly,
        human_input: CapabilityState::Available,
        hit_test: CapabilityState::Available,
        input: CapabilityState::Available,
        domains: common::domain_capabilities_for_test_profile(ExecutionDomain::ForegroundNative),
        max_uninterruptible_ms: 100,
    }
}

/// Pair each synthetic foreground Source tree with pixels from that exact
/// focused window. Native foreground manifests require screenshot evidence;
/// these workflow fixtures therefore model the normal AX + frame bundle.
pub fn frame_for_snapshot(prefix: &str, snapshot: &StructureSnapshot) -> Option<FrameMeta> {
    let window_id = snapshot
        .global_focus
        .known_window_for_app(&snapshot.app)?
        .to_owned();
    let window_frame = snapshot
        .windows
        .iter()
        .find(|window| window.window_id == window_id)?
        .frame;
    let display_time_ns = snapshot
        .observed_ms
        .checked_mul(1_000_000)?
        .checked_add(snapshot.source_sequence)?;
    let width_px = window_frame.width.round();
    let height_px = window_frame.height.round();
    if display_time_ns == 0
        || !width_px.is_finite()
        || !height_px.is_finite()
        || width_px < 1.0
        || height_px < 1.0
        || width_px > 8192.0
        || height_px > 8192.0
    {
        return None;
    }
    Some(FrameMeta {
        frame_id: format!("{prefix}-image-{}", snapshot.source_sequence),
        session_epoch: snapshot.session_epoch,
        surface: snapshot.surface.clone(),
        clock_domain: snapshot.clock_domain.clone(),
        source_sequence: snapshot.source_sequence,
        source_ms: snapshot.observed_ms,
        status: FrameStatus::Complete,
        geometry_revision: 1,
        width_px: width_px as u32,
        height_px: height_px as u32,
        scale_factor: 1.0,
        byte_length: 100,
        checksum: format!("sha256:{prefix}-image-{}", snapshot.source_sequence),
        provenance: Some(FrameProvenance::Stream {
            stream: FrameStreamInfo {
                stream_id: format!("{prefix}-workflow-screen"),
                image_frame_id: Some(format!("{prefix}-image-{}", snapshot.source_sequence)),
                display_time_ticks: display_time_ns,
                display_time_ns,
                received_uptime_ns: display_time_ns,
                received_unix_ms: 100_000_u64.saturating_add(snapshot.observed_ms),
                callback_ms: snapshot.observed_ms,
                source_clock: "mach_absolute".into(),
                window_id,
                pid: snapshot.app.pid,
                window_frame,
                content_rect: Rect {
                    x: 0.0,
                    y: 0.0,
                    width: window_frame.width,
                    height: window_frame.height,
                },
                content_scale: 1.0,
                dirty_rects: vec![],
                dropped_frames: 0,
                capture_interval_ms: 100,
            },
        }),
    })
}

pub fn click_at(x: i32, y: i32) -> Primitive {
    Primitive::Click {
        button: MouseButton::Left,
        x,
        y,
        modifiers: Modifiers::default(),
    }
}

pub fn confirm_goal(ui: &UiProjection) -> Input {
    let confirmation_id = ui
        .pending_confirmation
        .as_ref()
        .unwrap()
        .confirmation_id
        .clone();
    Input::operator(OperatorCommand::ConfirmGoal {
        confirmation_id,
        approved: true,
    })
}

pub fn device_reply<B: InputBackend>(
    core: &mut ExecutionCore<B>,
    command: DeviceCommand,
) -> DeviceReply {
    let ack = |result: Result<(), String>| {
        DeviceReply::Ack(match result {
            Ok(()) => CommandAck::ok(),
            Err(reason) => CommandAck::rejected(None, reason),
        })
    };
    match command {
        DeviceCommand::RegisterRoot(grant) => ack(core.register_root(&grant)),
        DeviceCommand::Observe(observation) => ack(core.observe(observation)),
        DeviceCommand::GrantPermit(request) => {
            DeviceReply::Grant(match core.grant_permit(&request) {
                Ok(permit) => GrantOutcome::Granted { permit },
                Err(denial) => GrantOutcome::Denied {
                    code: denial.code,
                    reason: denial.reason,
                },
            })
        }
        DeviceCommand::Submit(request) => {
            let receipt = core.submit(request);
            core.dispatch_next();
            DeviceReply::Receipt(Some(Box::new(receipt)))
        }
        DeviceCommand::QueryReceipt(query) => DeviceReply::Receipt(
            core.query_receipt(query.session_epoch, &query.intent_id)
                .map(Box::new),
        ),
        DeviceCommand::Revoke(request) => ack(core.revoke(request)),
        DeviceCommand::RenewLease(lease) => {
            core.renew_lease(lease.valid_for_ms);
            DeviceReply::Ack(CommandAck::ok())
        }
        DeviceCommand::Stop(stop) => DeviceReply::Stopped(core.stop(&stop)),
        DeviceCommand::Resume(resume) => DeviceReply::Resumed(core.resume(&resume)),
        DeviceCommand::UpdateDependency(update) => {
            core.update_dependency(&update.name, update.valid);
            DeviceReply::Dependencies(DependencyVersions {
                versions: core.dependency_versions(),
            })
        }
        DeviceCommand::OwnedFirstSave(_) => {
            panic!("private first-save execution requires the dedicated integration harness")
        }
    }
}

pub fn device_notice(event: CoreEvent, now: u64) -> Input {
    let notice = match event {
        CoreEvent::ReceiptChanged(r) => DeviceNotice::Receipt(Box::new(r)),
        event => DeviceNotice::Event(DeviceEvent {
            seq: 0,
            at_ms: now,
            event: match event {
                CoreEvent::PermitRevoked { permit, reason } => {
                    DeviceEventKind::PermitRevoked { permit, reason }
                }
                CoreEvent::Isolated { reason } => DeviceEventKind::ChannelIsolated { reason },
                CoreEvent::Recovered => DeviceEventKind::ChannelRecovered,
                CoreEvent::Stopped(ack) => DeviceEventKind::Stopped { ack },
                CoreEvent::Resumed { scope } => DeviceEventKind::Resumed { scope },
                CoreEvent::LeaseLost => DeviceEventKind::LeaseLost,
                CoreEvent::ReceiptChanged(_) => unreachable!(),
            },
        }),
    };
    Input::DeviceNotice(notice)
}

/// Native harnesses supply their own Source sequencing and device faults.
pub fn scripted_reply(output: Output, plan: impl FnOnce() -> PlanProposal) -> Option<Input> {
    match output {
        Output::Plan(request) if request.reason == PlanningReason::GoalCompile => {
            Some(Input::Planner {
                request_id: request.request_id,
                generation: request.generation,
                output: Box::new(PlannerOutput::Plan {
                    proposal: Box::new(plan()),
                }),
            })
        }
        Output::Decision(request) => Some(Input::Decision(Box::new(
            ScriptedTeacher::default().decide(&request),
        ))),
        Output::BrowserRefresh(_)
        | Output::Plan(_)
        | Output::CancelDecision(_)
        | Output::CancelPlan(_) => None,
        Output::OwnedFirstSavePromotionChallenge(_)
        | Output::OwnedFirstSaveWatchHandoff(_)
        | Output::OwnedFirstSaveRevisitChallenge(_) => {
            panic!("private first-save controls require the dedicated integration harness")
        }
        Output::Computer(_) => panic!("computer proposals must remain disabled in this fixture"),
        Output::Source { .. } | Output::Ui(_) | Output::Device { .. } => {
            unreachable!("handled by the native workflow")
        }
    }
}
