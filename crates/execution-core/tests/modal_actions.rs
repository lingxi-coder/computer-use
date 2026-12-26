//! Frozen MODAL action lifecycle tests. These consume the public compiler
//! fixture proofs through the same Observation -> Grant -> Submit API used by
//! the host. SimBackend records synthetic actions only; it does not assert
//! native Accessibility behavior.

use execution_core::core::{CoreConfig, ExecutionCore};
use execution_core::sim_backend::SimBackend;
use interaction_contracts::desktop::binding::BindingProof;
use interaction_contracts::desktop::device::{
    ActionIntent, CoordinateSpace, GrantPermit, Observation, ObservationPurpose, PermitRef,
    Receipt, ReceiptStatus, RootGrant, ScheduledPrimitive, SimFault, SourceFreshness, SubmitIntent,
};
use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::primitive::{AxActionKind, Primitive};
use serde_json::Value;
use std::collections::BTreeMap;

type Core = ExecutionCore<SimBackend>;

const FIXTURES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../contracts/desktop-v1/native-binding/modal-fixtures.json"
);

#[derive(Clone)]
struct ModalFixture {
    task_id: String,
    stage: String,
    purpose: ObservationPurpose,
    target_ref: String,
    source_sequence: u64,
    source_observed_ms: u64,
    deadline_ms: Option<u64>,
    proof: BindingProof,
}

fn modal_fixtures() -> Vec<ModalFixture> {
    serde_json::from_str::<Vec<Value>>(&std::fs::read_to_string(FIXTURES).unwrap())
        .unwrap()
        .into_iter()
        .map(|value| ModalFixture {
            task_id: value["profile"]["task_id"].as_str().unwrap().to_owned(),
            stage: value["stage"].as_str().unwrap().to_owned(),
            purpose: serde_json::from_value(value["purpose"].clone()).unwrap(),
            target_ref: value["target_ref"].as_str().unwrap().to_owned(),
            source_sequence: value["source_sequence"].as_u64().unwrap(),
            source_observed_ms: value["source_observed_ms"].as_u64().unwrap(),
            deadline_ms: value["deadline_ms"].as_u64(),
            proof: serde_json::from_value(value["proof"].clone()).unwrap(),
        })
        .collect()
}

fn production(task_id: &str) -> Core {
    let mut core = ExecutionCore::new(CoreConfig::production("modal-test"), SimBackend::new());
    // The frozen Source fixtures use session epoch 2. Start a clean device
    // session at that epoch so their process/window provenance stays intact.
    assert_eq!(core.reconnect(), 2);
    core.renew_lease(5_000);
    core.register_root(&RootGrant {
        root_id: task_id.into(),
        revision: 1,
        root_epoch: 1,
        deadline_ms: 4_000,
    })
    .unwrap();
    core.advance_to(100).unwrap();
    core
}

fn dependencies(core: &Core, purpose: ObservationPurpose) -> BTreeMap<String, u64> {
    let all = core.dependency_versions();
    let names: &[&str] = if purpose == ObservationPurpose::ModalCategoryChoice {
        &[
            "authorization",
            "binding",
            "focus",
            "geometry",
            "layer",
            "menu",
        ]
    } else {
        &["authorization", "binding", "focus", "geometry", "layer"]
    };
    names
        .iter()
        .map(|name| ((*name).to_owned(), all[*name]))
        .collect()
}

fn observation(core: &Core, fixture: &ModalFixture, id: &str) -> Observation {
    let valid_until_ms = match fixture.deadline_ms {
        Some(deadline) => deadline - 100,
        None => 1_000,
    };
    Observation {
        observation_id: id.into(),
        session_epoch: core.session_epoch(),
        surface: core.surface(),
        target_ref: fixture.target_ref.clone(),
        clock_domain: core.clock_domain(),
        source_sequence: fixture.source_sequence,
        observed_ms: fixture.source_observed_ms,
        valid_until_ms,
        freshness: SourceFreshness::Verified,
        execution_domain: ExecutionDomain::ForegroundNative,
        purpose: fixture.purpose,
        binding_proof: Some(fixture.proof.clone()),
        owned_document_proof: None,
        dependencies: dependencies(core, fixture.purpose),
    }
}

fn action_for(purpose: ObservationPurpose) -> AxActionKind {
    match purpose {
        ObservationPurpose::ModalCategoryOpen => AxActionKind::ShowMenu,
        ObservationPurpose::ModalButton | ObservationPurpose::ModalCategoryChoice => {
            AxActionKind::Press
        }
        _ => panic!("not a MODAL purpose: {purpose:?}"),
    }
}

fn intent_for(
    core: &Core,
    fixture: &ModalFixture,
    evidence: &Observation,
    permit: PermitRef,
    intent_id: &str,
    attempt_id: &str,
    primitive: Option<Primitive>,
) -> ActionIntent {
    let proof = fixture.proof.clone();
    ActionIntent {
        intent_id: intent_id.into(),
        attempt_id: Some(attempt_id.into()),
        task_id: fixture.task_id.clone(),
        task_revision: 1,
        root_epoch: 1,
        session_epoch: core.session_epoch(),
        execution_domain: ExecutionDomain::ForegroundNative,
        permit,
        surface: core.surface(),
        target_ref: fixture.target_ref.clone(),
        binding_fingerprint: Some(proof.fingerprint.digest()),
        owned_document_proof: None,
        binding_proof: Some(proof),
        coordinate_space: CoordinateSpace::DisplayPoints,
        dependencies: evidence.dependencies.clone(),
        evidence_id: evidence.observation_id.clone(),
        latest_start_ms: evidence.valid_until_ms - 10,
        duration_ms: 1,
        steps: vec![ScheduledPrimitive {
            offset_ms: 0,
            primitive: primitive.unwrap_or_else(|| Primitive::AxAction {
                action: action_for(fixture.purpose),
            }),
        }],
    }
}

fn admit_fixture(
    core: &mut Core,
    fixture: &ModalFixture,
    evidence_id: &str,
    intent_id: &str,
    attempt_id: &str,
    primitive: Option<Primitive>,
) -> (Observation, PermitRef, ActionIntent, Receipt) {
    let evidence = observation(core, fixture, evidence_id);
    core.observe(evidence.clone()).unwrap();
    let permit = core
        .grant_permit(&GrantPermit {
            acked_stop_seq: 0,
            task_id: fixture.task_id.clone(),
            target_ref: fixture.target_ref.clone(),
            evidence_id: evidence_id.into(),
            valid_until_ms: evidence.valid_until_ms,
        })
        .unwrap();
    let intent = intent_for(
        core,
        fixture,
        &evidence,
        permit.clone(),
        intent_id,
        attempt_id,
        primitive,
    );
    let receipt = core.submit(SubmitIntent {
        acked_stop_seq: 0,
        intent: intent.clone().into(),
    });
    (evidence, permit, intent, receipt)
}

fn dispatch_to_completion(core: &mut Core, intent_id: &str) -> Receipt {
    let started = core.now_ms();
    let dispatched = core
        .dispatch_next()
        .expect("the admitted MODAL intent dispatches");
    assert_eq!(dispatched.intent_id, intent_id);
    core.advance_to(started + 1).unwrap();
    core.query_receipt(core.session_epoch(), intent_id).unwrap()
}

#[test]
fn all_eight_frozen_modal_stages_observe_grant_submit_and_complete() {
    let fixtures = modal_fixtures();
    assert_eq!(fixtures.len(), 8);
    let expected = [
        ("MODAL-01", "button", ObservationPurpose::ModalButton),
        ("MODAL-01", "button", ObservationPurpose::ModalButton),
        (
            "MODAL-02",
            "category_open",
            ObservationPurpose::ModalCategoryOpen,
        ),
        (
            "MODAL-02",
            "category_choice",
            ObservationPurpose::ModalCategoryChoice,
        ),
        (
            "MODAL-02",
            "category_open",
            ObservationPurpose::ModalCategoryOpen,
        ),
        (
            "MODAL-02",
            "category_choice",
            ObservationPurpose::ModalCategoryChoice,
        ),
        ("MODAL-03", "button", ObservationPurpose::ModalButton),
        ("MODAL-03", "button", ObservationPurpose::ModalButton),
    ];
    for (fixture, (task_id, stage, purpose)) in fixtures.iter().zip(expected) {
        assert_eq!(fixture.task_id, task_id);
        assert_eq!(fixture.stage, stage);
        assert_eq!(fixture.purpose, purpose);
    }

    for index in [0, 1, 6, 7] {
        let fixture = &fixtures[index];
        let mut core = production(&fixture.task_id);
        let (evidence, _, intent, admitted) = admit_fixture(
            &mut core,
            fixture,
            &format!("modal-evidence-{index}"),
            &format!("modal-intent-{index}"),
            "modal-attempt-1",
            None,
        );
        assert_eq!(evidence.purpose, fixture.purpose);
        assert_eq!(admitted.status, ReceiptStatus::Accepted, "fixture {index}");
        let completed = dispatch_to_completion(&mut core, &intent.intent_id);
        assert_eq!(
            completed.status,
            ReceiptStatus::Completed,
            "fixture {index}"
        );
        assert_eq!(core.backend().events().len(), 1, "fixture {index}");
        assert_eq!(
            core.backend().events()[0].primitive,
            Primitive::AxAction {
                action: action_for(fixture.purpose)
            }
        );
    }

    for (open_index, choice_index) in [(2, 3), (4, 5)] {
        let opener = &fixtures[open_index];
        let choice = &fixtures[choice_index];
        let mut core = production(&opener.task_id);
        let (_, _, open_intent, open_receipt) = admit_fixture(
            &mut core,
            opener,
            &format!("modal-open-evidence-{open_index}"),
            "modal-open-intent-1",
            "modal-attempt-1",
            None,
        );
        assert_eq!(open_receipt.status, ReceiptStatus::Accepted);
        assert_eq!(
            dispatch_to_completion(&mut core, &open_intent.intent_id).status,
            ReceiptStatus::Completed
        );

        core.advance_to(choice.source_observed_ms).unwrap();
        let (_, _, choice_intent, choice_receipt) = admit_fixture(
            &mut core,
            choice,
            &format!("modal-choice-evidence-{choice_index}"),
            &format!("modal-choice-intent-{choice_index}"),
            "modal-attempt-1",
            None,
        );
        assert_eq!(
            choice_receipt.status,
            ReceiptStatus::Accepted,
            "fixture {choice_index}"
        );
        assert_eq!(
            dispatch_to_completion(&mut core, &choice_intent.intent_id).status,
            ReceiptStatus::Completed,
            "fixture {choice_index}"
        );
        assert_eq!(core.backend().events().len(), 2);
        assert_eq!(
            core.backend().events()[0].primitive,
            Primitive::AxAction {
                action: AxActionKind::ShowMenu
            }
        );
        assert_eq!(
            core.backend().events()[1].primitive,
            Primitive::AxAction {
                action: AxActionKind::Press
            }
        );
    }
}

#[test]
fn modal_proofs_cannot_be_smuggled_through_generic_purpose_or_wrong_stage() {
    let fixture = &modal_fixtures()[0];
    let mut core = production(&fixture.task_id);
    let mut generic = observation(&core, fixture, "modal-smuggled-generic");
    generic.purpose = ObservationPurpose::TargetInput;
    assert!(core.observe(generic).is_err());

    let opener = &modal_fixtures()[2];
    let mut core = production(&opener.task_id);
    let (evidence, _, _, admitted) = admit_fixture(
        &mut core,
        opener,
        "modal-wrong-primitive-evidence",
        "modal-wrong-primitive",
        "modal-attempt-1",
        Some(Primitive::AxAction {
            action: AxActionKind::Press,
        }),
    );
    assert_eq!(evidence.purpose, ObservationPurpose::ModalCategoryOpen);
    assert_eq!(admitted.status, ReceiptStatus::Rejected);
    assert!(core.backend().events().is_empty());

    let mut wrong_stage = opener.clone();
    wrong_stage.purpose = ObservationPurpose::ModalCategoryChoice;
    let mut core = production(&wrong_stage.task_id);
    assert!(
        core.observe(observation(&core, &wrong_stage, "modal-wrong-stage"))
            .is_err()
    );
}

#[test]
fn modal_intent_must_use_the_exact_permit_read_and_dependency_versions() {
    let fixture = &modal_fixtures()[0];
    let mut core = production(&fixture.task_id);
    let evidence = observation(&core, fixture, "modal-permit-read");
    core.observe(evidence.clone()).unwrap();
    let permit = core
        .grant_permit(&GrantPermit {
            acked_stop_seq: 0,
            task_id: fixture.task_id.clone(),
            target_ref: fixture.target_ref.clone(),
            evidence_id: evidence.observation_id.clone(),
            valid_until_ms: evidence.valid_until_ms,
        })
        .unwrap();
    let mut changed_read = intent_for(
        &core,
        fixture,
        &evidence,
        permit.clone(),
        "modal-changed-read",
        "modal-attempt-1",
        None,
    );
    changed_read.evidence_id = "different-modal-read".into();
    let changed_read_receipt = core.submit(SubmitIntent {
        acked_stop_seq: 0,
        intent: changed_read.into(),
    });
    assert_eq!(changed_read_receipt.status, ReceiptStatus::Rejected);

    // The failed attempt above does not consume the permit. A distinct intent
    // with the same exact read is still rejected if it changes dependency
    // revisions, then the original immutable observation remains unsubmitted.
    let mut changed_dependencies = intent_for(
        &core,
        fixture,
        &evidence,
        permit,
        "modal-changed-dependencies",
        "modal-attempt-1",
        None,
    );
    changed_dependencies.dependencies.insert("menu".into(), 999);
    let dependencies_receipt = core.submit(SubmitIntent {
        acked_stop_seq: 0,
        intent: changed_dependencies.into(),
    });
    assert_eq!(dependencies_receipt.status, ReceiptStatus::Rejected);
    assert!(core.backend().events().is_empty());
}

#[test]
fn one_modal_source_read_cannot_mint_permits_for_two_attempts() {
    let fixture = &modal_fixtures()[0];
    let mut core = production(&fixture.task_id);
    let evidence = observation(&core, fixture, "modal-one-read-many-attempts");
    core.observe(evidence.clone()).unwrap();
    let grant = GrantPermit {
        acked_stop_seq: 0,
        task_id: fixture.task_id.clone(),
        target_ref: fixture.target_ref.clone(),
        evidence_id: evidence.observation_id,
        valid_until_ms: evidence.valid_until_ms,
    };
    core.grant_permit(&grant)
        .expect("the first modal permit consumes the read");
    assert!(
        core.grant_permit(&grant).is_err(),
        "the same modal Source read must not authorize another attempt"
    );
}

#[test]
fn unknown_modal_opener_cannot_be_replayed_or_unlock_a_choice() {
    let fixtures = modal_fixtures();
    let opener = &fixtures[2];
    let choice = &fixtures[3];
    let mut core = production(&opener.task_id);
    core.backend_mut()
        .fail_submission_on(1, SimFault::UnknownApplied);
    let (_, _, open_intent, admitted) = admit_fixture(
        &mut core,
        opener,
        "modal-unknown-open-evidence",
        "modal-open-intent-1",
        "modal-attempt-1",
        None,
    );
    assert_eq!(admitted.status, ReceiptStatus::Accepted);
    let unknown = dispatch_to_completion(&mut core, &open_intent.intent_id);
    assert_eq!(unknown.status, ReceiptStatus::Unknown);
    assert_eq!(core.backend().events().len(), 1);

    let replay = core.submit(SubmitIntent {
        acked_stop_seq: 0,
        intent: open_intent.clone().into(),
    });
    assert_eq!(replay.status, ReceiptStatus::Unknown);
    assert_eq!(core.backend().events().len(), 1);

    core.recover_channel().unwrap();
    core.renew_lease(5_000);
    core.advance_to(choice.source_observed_ms).unwrap();
    let (_, _, _, choice_receipt) = admit_fixture(
        &mut core,
        choice,
        "modal-after-unknown-choice-evidence",
        "modal-after-unknown-choice",
        "modal-attempt-1",
        None,
    );
    assert_eq!(choice_receipt.status, ReceiptStatus::Rejected);
    assert_eq!(core.backend().events().len(), 1);
}
