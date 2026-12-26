//! Execution-core boundary regressions for LIST-03's dedicated local viewport
//! scroll path. The Source fixture is real DTO data; SimBackend records only
//! the synthetic primitive and makes no claim about a native viewport.

use execution_core::core::{CoreConfig, ExecutionCore};
use execution_core::sim_backend::SimBackend;
use interaction_contracts::desktop::binding::{
    BindingProof, derive_row_viewport_scroll_binding_evidence, instance_fingerprint,
};
use interaction_contracts::desktop::device::{
    ActionIntent, CoordinateSpace, GrantPermit, Observation, ObservationPurpose, PermitRef,
    ReceiptStatus, RootGrant, ScheduledPrimitive, SimFault, SourceFreshness, SubmitIntent,
};
use interaction_contracts::desktop::ids::{BindingRef, RequestId};
use interaction_contracts::desktop::primitive::Primitive;
use interaction_contracts::desktop::source::{
    AppIdentity, GlobalFocusObservation, ObservationFact, StructureSnapshot,
};
use interaction_contracts::desktop::task::{ExpectedValue, RowColumnConditionSpec, RowTargetSpec};

type Core = ExecutionCore<SimBackend>;

const SCROLL_TARGET: &str = "scroll-archive-zh";
const ATTEMPT: &str = "list03-search-attempt";

fn production() -> Core {
    let mut core = ExecutionCore::new(CoreConfig::production("test"), SimBackend::new());
    core.renew_lease(5_000);
    core.register_root(&RootGrant {
        root_id: "list03-root".into(),
        revision: 1,
        root_epoch: 1,
        deadline_ms: 10_000,
    })
    .unwrap();
    core
}

fn scroll_observation(core: &Core, observation_id: &str, source_sequence: u64) -> Observation {
    let mut snapshot: StructureSnapshot = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
    )))
    .expect("LIST-03 Source fixture is valid contract data");
    let observed_ms = core.now_ms();
    snapshot.snapshot_id = RequestId::new(format!("archive-scroll-read-{source_sequence}"))
        .expect("fixture snapshot ID is valid");
    snapshot.session_epoch = core.session_epoch();
    snapshot.surface = core.surface();
    snapshot.clock_domain = core.clock_domain();
    snapshot.source_sequence = source_sequence;
    snapshot.observed_ms = observed_ms;

    let window_id = snapshot
        .window_context
        .as_ref()
        .expect("fixture has a verified window context")
        .origin_window_id
        .clone();
    let app = AppIdentity {
        bundle_id: snapshot.app.bundle_id.clone(),
        name: snapshot.app.name.clone(),
        pid: snapshot.app.pid,
    };
    snapshot.global_focus = GlobalFocusObservation {
        app: ObservationFact::Known { value: app },
        window_id: ObservationFact::Known { value: window_id },
    };
    let window_context = snapshot.window_context.as_mut().unwrap();
    window_context.session_epoch = core.session_epoch();
    window_context.verified_source_sequence = source_sequence;
    window_context.verified_observed_ms = observed_ms;

    let row_target = RowTargetSpec {
        table_scope: snapshot
            .table_scope_search
            .as_ref()
            .expect("fixture has the complete Archive scope census")
            .requested_scope
            .clone(),
        conditions: vec![RowColumnConditionSpec {
            column_name: "归档项目".into(),
            value: ExpectedValue::Text {
                value: "已归档项目 101".into(),
            },
        }],
    };
    let scroll_container_ref = snapshot
        .table_scope_search
        .as_ref()
        .unwrap()
        .unique_candidate()
        .expect("fixture has one exact Archive table")
        .scroll_container_instance_ref
        .clone();
    let scroll_container = snapshot
        .objects
        .iter()
        .find(|object| object.instance_ref == scroll_container_ref)
        .expect("fixture includes the exact active scroll container");
    let evidence = derive_row_viewport_scroll_binding_evidence(
        &snapshot,
        &row_target,
        &scroll_container_ref,
        observed_ms,
        5_000,
    )
    .expect("same-read complete local table census derives a scroll-only proof");
    let proof = BindingProof {
        binding: BindingRef::new(SCROLL_TARGET).unwrap(),
        instance: scroll_container_ref,
        snapshot_id: snapshot.snapshot_id.clone(),
        environment_revision: 1,
        layer_revision: 1,
        fingerprint: instance_fingerprint(&snapshot, scroll_container),
        display_frame: scroll_container.frame,
        continuity: evidence.continuity,
        device_context: evidence.device_context,
        menu_scope: None,
        focus_scope: None,
        row_popup_scope: None,
        modal_scope: None,
    };
    proof.validate().unwrap();

    Observation {
        observation_id: observation_id.into(),
        session_epoch: core.session_epoch(),
        surface: core.surface(),
        target_ref: SCROLL_TARGET.into(),
        clock_domain: core.clock_domain(),
        source_sequence,
        observed_ms,
        valid_until_ms: observed_ms + 1_000,
        freshness: SourceFreshness::Verified,
        execution_domain: core.config().execution_domain,
        purpose: ObservationPurpose::RowViewportScroll,
        binding_proof: Some(proof),
        owned_document_proof: None,
        dependencies: core.dependency_versions(),
    }
}

fn prepare_observation(core: &Core, observation_id: &str, source_sequence: u64) -> Observation {
    let mut observation = scroll_observation(core, observation_id, source_sequence);
    observation.purpose = ObservationPurpose::RowViewportScrollPrepare;
    observation
}

fn grant_after_stop(core: &mut Core, observation: &Observation, acked_stop_seq: u64) -> PermitRef {
    core.grant_permit(&GrantPermit {
        acked_stop_seq,
        task_id: "list03-root".into(),
        target_ref: SCROLL_TARGET.into(),
        evidence_id: observation.observation_id.clone(),
        valid_until_ms: observation.valid_until_ms,
    })
    .expect("fresh exact Source read can issue one scroll permit")
}

fn grant(core: &mut Core, observation: &Observation) -> PermitRef {
    grant_after_stop(core, observation, 0)
}

fn scroll_intent(
    core: &Core,
    permit: &PermitRef,
    observation: &Observation,
    intent_id: &str,
    attempt_id: &str,
) -> ActionIntent {
    let proof = observation.binding_proof.clone().unwrap();
    ActionIntent {
        intent_id: intent_id.into(),
        attempt_id: Some(attempt_id.into()),
        task_id: "list03-root".into(),
        task_revision: 1,
        root_epoch: 1,
        session_epoch: core.session_epoch(),
        execution_domain: observation.execution_domain,
        permit: permit.clone(),
        surface: core.surface(),
        target_ref: SCROLL_TARGET.into(),
        binding_fingerprint: Some(proof.fingerprint.digest()),
        owned_document_proof: None,
        binding_proof: Some(proof),
        coordinate_space: CoordinateSpace::DisplayPoints,
        dependencies: observation.dependencies.clone(),
        evidence_id: observation.observation_id.clone(),
        latest_start_ms: core.now_ms() + 500,
        duration_ms: 100,
        steps: vec![ScheduledPrimitive {
            offset_ms: 0,
            primitive: Primitive::Scroll { dx: 0, dy: -120 },
        }],
    }
}

fn prepare_intent(
    core: &Core,
    permit: &PermitRef,
    observation: &Observation,
    intent_id: &str,
    attempt_id: &str,
) -> ActionIntent {
    let proof = observation.binding_proof.clone().unwrap();
    let (x, y) = proof.row_viewport_scroll_prepare_point().unwrap();
    ActionIntent {
        intent_id: intent_id.into(),
        attempt_id: Some(attempt_id.into()),
        task_id: "list03-root".into(),
        task_revision: 1,
        root_epoch: 1,
        session_epoch: core.session_epoch(),
        execution_domain: observation.execution_domain,
        permit: permit.clone(),
        surface: core.surface(),
        target_ref: SCROLL_TARGET.into(),
        binding_fingerprint: Some(proof.fingerprint.digest()),
        owned_document_proof: None,
        binding_proof: Some(proof),
        coordinate_space: CoordinateSpace::DisplayPoints,
        dependencies: observation.dependencies.clone(),
        evidence_id: observation.observation_id.clone(),
        latest_start_ms: core.now_ms() + 500,
        duration_ms: 100,
        steps: vec![ScheduledPrimitive {
            offset_ms: 0,
            primitive: Primitive::PointerPosition { x, y },
        }],
    }
}

fn submit_scroll(
    core: &mut Core,
    observation: &Observation,
    permit: &PermitRef,
    intent_id: &str,
    attempt_id: &str,
) -> ReceiptStatus {
    let intent = scroll_intent(core, permit, observation, intent_id, attempt_id);
    core.submit(SubmitIntent {
        acked_stop_seq: 0,
        intent: intent.into(),
    })
    .status
}

fn submit_prepare(
    core: &mut Core,
    observation: &Observation,
    permit: &PermitRef,
    intent_id: &str,
    attempt_id: &str,
) -> ReceiptStatus {
    let intent = prepare_intent(core, permit, observation, intent_id, attempt_id);
    core.submit(SubmitIntent {
        acked_stop_seq: 0,
        intent: intent.into(),
    })
    .status
}

#[test]
fn a_wheel_cannot_skip_the_one_time_center_preparation() {
    let mut core = production();
    let observation = scroll_observation(&core, "scroll-without-prepare", 1);
    core.observe(observation.clone()).unwrap();
    let permit = grant(&mut core, &observation);

    assert_eq!(
        submit_scroll(&mut core, &observation, &permit, "skip-prepare", ATTEMPT),
        ReceiptStatus::Rejected
    );
    assert!(core.backend().events().is_empty());
}

#[test]
fn an_attempt_gets_one_prepare_then_wheels_require_a_new_read_after_return() {
    let mut core = production();
    let prepare = prepare_observation(&core, "prepare-read-one", 1);
    core.observe(prepare.clone()).unwrap();
    let prepare_permit = grant(&mut core, &prepare);
    assert_eq!(
        submit_prepare(&mut core, &prepare, &prepare_permit, "prepare-one", ATTEMPT),
        ReceiptStatus::Accepted
    );
    assert_eq!(
        core.dispatch_next().unwrap().status,
        ReceiptStatus::Completed
    );
    assert!(matches!(
        &core.backend().events()[0].primitive,
        Primitive::PointerPosition { x, y } if (*x, *y) == (614, 526)
    ));
    core.advance_to(1).unwrap();

    let second_prepare = prepare_observation(&core, "prepare-read-two", 2);
    core.observe(second_prepare.clone()).unwrap();
    let second_prepare_permit = grant(&mut core, &second_prepare);
    assert_eq!(
        submit_prepare(
            &mut core,
            &second_prepare,
            &second_prepare_permit,
            "prepare-two",
            ATTEMPT,
        ),
        ReceiptStatus::Rejected,
        "a completed preparation cannot be repeated under another evidence ID"
    );
    assert_eq!(core.backend().events().len(), 1);

    let wheel = scroll_observation(&core, "scroll-read-three", 3);
    core.observe(wheel.clone()).unwrap();
    let wheel_permit = grant(&mut core, &wheel);
    assert_eq!(
        submit_scroll(
            &mut core,
            &wheel,
            &wheel_permit,
            "wheel-after-prepare",
            ATTEMPT
        ),
        ReceiptStatus::Accepted
    );
    assert_eq!(
        core.dispatch_next().unwrap().status,
        ReceiptStatus::Completed
    );
    assert_eq!(core.backend().events().len(), 2);
}

#[test]
fn a_new_source_read_invalidates_the_old_scoped_scroll_permit() {
    let mut core = production();
    let prepare = prepare_observation(&core, "prepare-read-one", 1);
    core.observe(prepare.clone()).unwrap();
    let prepare_permit = grant(&mut core, &prepare);
    assert_eq!(
        submit_prepare(&mut core, &prepare, &prepare_permit, "prepare-one", ATTEMPT),
        ReceiptStatus::Accepted
    );
    assert_eq!(
        core.dispatch_next().unwrap().status,
        ReceiptStatus::Completed
    );
    core.advance_to(1).unwrap();

    let original = scroll_observation(&core, "scroll-read-two", 2);
    core.observe(original.clone()).unwrap();
    let permit = grant(&mut core, &original);

    let next = scroll_observation(&core, "scroll-read-three", 3);
    core.observe(next).unwrap();

    assert_eq!(
        submit_scroll(&mut core, &original, &permit, "stale-scroll", ATTEMPT),
        ReceiptStatus::Rejected
    );
    assert_eq!(core.backend().events().len(), 1, "only preparation ran");
}

#[test]
fn stopping_a_queued_prepare_fences_the_attempt_after_explicit_resume() {
    let mut core = production();
    let observation = prepare_observation(&core, "prepare-read-one", 1);
    core.observe(observation.clone()).unwrap();
    let permit = grant(&mut core, &observation);
    assert_eq!(
        submit_prepare(
            &mut core,
            &observation,
            &permit,
            "prepare-before-stop",
            ATTEMPT
        ),
        ReceiptStatus::Accepted
    );

    let stop = core.stop(&interaction_contracts::desktop::device::StopCommand {
        scope: interaction_contracts::desktop::device::StopScope::Root {
            root_id: "list03-root".into(),
        },
        disposition: interaction_contracts::desktop::device::StopDisposition::Pause,
        source: interaction_contracts::desktop::device::StopSource::OperatorButton,
        reason: "pause before preparation dispatch".into(),
    });
    assert_eq!(core.backend().events().len(), 0);
    assert_eq!(
        core.query_receipt(core.session_epoch(), "prepare-before-stop")
            .unwrap()
            .status,
        ReceiptStatus::Cancelled
    );
    assert!(
        core.resume(&interaction_contracts::desktop::device::ResumeCommand {
            scope: interaction_contracts::desktop::device::StopScope::Root {
                root_id: "list03-root".into(),
            },
        })
        .resumed
    );

    let fresh = prepare_observation(&core, "prepare-read-two", 2);
    core.observe(fresh.clone()).unwrap();
    let fresh_permit = grant_after_stop(&mut core, &fresh, stop.stop_floor);
    let intent = prepare_intent(&core, &fresh_permit, &fresh, "prepare-after-stop", ATTEMPT);
    assert_eq!(
        core.submit(SubmitIntent {
            acked_stop_seq: stop.stop_floor,
            intent: intent.into(),
        })
        .status,
        ReceiptStatus::Rejected
    );
    assert_eq!(core.backend().events().len(), 0);
}

#[test]
fn unknown_prepare_fences_the_attempt_across_recovery_and_reconnect() {
    let mut core = production();
    core.backend_mut()
        .fail_submission_on(1, SimFault::UnknownApplied);
    let prepare = prepare_observation(&core, "prepare-unknown-read", 1);
    core.observe(prepare.clone()).unwrap();
    let permit = grant(&mut core, &prepare);
    assert_eq!(
        submit_prepare(&mut core, &prepare, &permit, "prepare-unknown", ATTEMPT),
        ReceiptStatus::Accepted
    );
    assert_eq!(core.dispatch_next().unwrap().status, ReceiptStatus::Unknown);
    assert_eq!(core.backend().events().len(), 1);
    core.recover_channel().unwrap();

    core.reconnect();
    core.renew_lease(5_000);
    core.register_root(&RootGrant {
        root_id: "list03-root".into(),
        revision: 1,
        root_epoch: 1,
        deadline_ms: 10_000,
    })
    .unwrap();
    let fresh = prepare_observation(&core, "prepare-after-reconnect", 1);
    core.observe(fresh.clone()).unwrap();
    let fresh_permit = grant(&mut core, &fresh);
    assert_eq!(
        submit_prepare(
            &mut core,
            &fresh,
            &fresh_permit,
            "prepare-retry-after-unknown",
            ATTEMPT,
        ),
        ReceiptStatus::Rejected
    );
    assert_eq!(
        core.backend().events().len(),
        1,
        "an unknown center position cannot be replayed after reconnect"
    );
}

#[test]
fn one_source_read_grants_one_scroll_permit_and_intent_must_use_its_exact_evidence() {
    let mut core = production();
    let prepare = prepare_observation(&core, "prepare-read-one", 1);
    core.observe(prepare.clone()).unwrap();
    let prepare_permit = grant(&mut core, &prepare);
    assert_eq!(
        submit_prepare(&mut core, &prepare, &prepare_permit, "prepare-one", ATTEMPT),
        ReceiptStatus::Accepted
    );
    assert_eq!(
        core.dispatch_next().unwrap().status,
        ReceiptStatus::Completed
    );
    core.advance_to(1).unwrap();

    let observation = scroll_observation(&core, "scroll-read-two", 2);
    core.observe(observation.clone()).unwrap();
    let permit = grant(&mut core, &observation);

    let mut alias = observation.clone();
    alias.observation_id = "scroll-read-one-alias".into();
    core.observe(alias.clone())
        .expect("same exact Source read may be aliased under a new evidence ID");
    assert!(
        core.grant_permit(&GrantPermit {
            acked_stop_seq: 0,
            task_id: "list03-root".into(),
            target_ref: SCROLL_TARGET.into(),
            evidence_id: alias.observation_id.clone(),
            valid_until_ms: alias.valid_until_ms,
        })
        .is_err()
    );

    let intent = scroll_intent(&core, &permit, &alias, "alias-evidence-scroll", ATTEMPT);
    assert_eq!(
        core.submit(SubmitIntent {
            acked_stop_seq: 0,
            intent: intent.clone().into(),
        })
        .status,
        ReceiptStatus::Rejected,
        "the issue evidence ID must equal the permit's evidence ID"
    );
    assert_eq!(core.backend().events().len(), 1, "only preparation ran");

    let intent = scroll_intent(
        &core,
        &permit,
        &observation,
        "exact-evidence-scroll",
        ATTEMPT,
    );
    assert_eq!(
        core.submit(SubmitIntent {
            acked_stop_seq: 0,
            intent: intent.into(),
        })
        .status,
        ReceiptStatus::Accepted
    );
    assert_eq!(
        core.dispatch_next().unwrap().status,
        ReceiptStatus::Completed
    );
    assert_eq!(core.backend().events().len(), 2);
    assert!(matches!(
        &core.backend().events()[0].primitive,
        Primitive::PointerPosition { x, y } if (*x, *y) == (614, 526)
    ));
    assert!(matches!(
        &core.backend().events()[1].primitive,
        Primitive::Scroll { dx, dy } if (*dx, *dy) == (0, -120)
    ));
}

#[test]
fn one_attempt_is_limited_to_sixteen_wheels_across_fresh_source_reads() {
    let mut core = production();
    let prepare = prepare_observation(&core, "prepare-read-one", 1);
    core.observe(prepare.clone()).unwrap();
    let prepare_permit = grant(&mut core, &prepare);
    assert_eq!(
        submit_prepare(&mut core, &prepare, &prepare_permit, "prepare-one", ATTEMPT),
        ReceiptStatus::Accepted
    );
    assert_eq!(
        core.dispatch_next().unwrap().status,
        ReceiptStatus::Completed
    );
    core.advance_to(1).unwrap();

    for sequence in 2..=17 {
        let observation = scroll_observation(&core, &format!("scroll-read-{sequence}"), sequence);
        core.observe(observation.clone()).unwrap();
        let permit = grant(&mut core, &observation);
        assert_eq!(
            submit_scroll(
                &mut core,
                &observation,
                &permit,
                &format!("scroll-intent-{sequence}"),
                ATTEMPT,
            ),
            ReceiptStatus::Accepted
        );
        assert_eq!(
            core.dispatch_next().unwrap().status,
            ReceiptStatus::Completed
        );
    }
    assert_eq!(core.backend().events().len(), 17);

    let observation = scroll_observation(&core, "scroll-read-18", 18);
    core.observe(observation.clone()).unwrap();
    let permit = grant(&mut core, &observation);
    assert_eq!(
        submit_scroll(
            &mut core,
            &observation,
            &permit,
            "scroll-intent-18",
            ATTEMPT,
        ),
        ReceiptStatus::Rejected
    );
    assert_eq!(core.backend().events().len(), 17);
}

#[test]
fn unknown_scroll_fences_the_attempt_even_after_channel_recovery_and_reconnect() {
    let mut core = production();
    core.backend_mut()
        .fail_submission_on(2, SimFault::UnknownApplied);
    let prepare = prepare_observation(&core, "prepare-read-one", 1);
    core.observe(prepare.clone()).unwrap();
    let prepare_permit = grant(&mut core, &prepare);
    assert_eq!(
        submit_prepare(&mut core, &prepare, &prepare_permit, "prepare-one", ATTEMPT),
        ReceiptStatus::Accepted
    );
    assert_eq!(
        core.dispatch_next().unwrap().status,
        ReceiptStatus::Completed
    );
    core.advance_to(1).unwrap();

    let observation = scroll_observation(&core, "scroll-unknown-read", 2);
    core.observe(observation.clone()).unwrap();
    let permit = grant(&mut core, &observation);
    assert_eq!(
        submit_scroll(&mut core, &observation, &permit, "scroll-unknown", ATTEMPT),
        ReceiptStatus::Accepted
    );
    assert_eq!(core.dispatch_next().unwrap().status, ReceiptStatus::Unknown);
    assert_eq!(core.backend().events().len(), 2);
    core.recover_channel().unwrap();

    core.reconnect();
    core.renew_lease(5_000);
    core.register_root(&RootGrant {
        root_id: "list03-root".into(),
        revision: 1,
        root_epoch: 1,
        deadline_ms: 10_000,
    })
    .unwrap();
    let fresh = scroll_observation(&core, "scroll-after-reconnect", 1);
    core.observe(fresh.clone()).unwrap();
    let fresh_permit = grant(&mut core, &fresh);
    assert_eq!(
        submit_scroll(
            &mut core,
            &fresh,
            &fresh_permit,
            "scroll-retry-after-unknown",
            ATTEMPT,
        ),
        ReceiptStatus::Rejected
    );
    assert_eq!(
        core.backend().events().len(),
        2,
        "recovery and reconnect must not replay an unknown wheel"
    );
}
