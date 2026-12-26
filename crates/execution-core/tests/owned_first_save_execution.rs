//! Core gates for the typed, attempt-bound TextEdit first-save submission.

use std::collections::BTreeMap;

use execution_core::backend::{
    HeldState, HitTestOutcome, HitTestRequest, InputBackend, OwnedFirstSaveSubmitContext,
    ReleaseFailure, SubmitCompletion, SubmitContext, SubmitOutcome,
};
use execution_core::core::{CoreConfig, ExecutionCore};
use interaction_contracts::desktop::device::{
    ActionIntent, CoordinateSpace, ExecutionObservation, GrantPermit, ReceiptStatus, RootGrant,
    ScheduledPrimitive, StopCommand, StopDisposition, StopScope, StopSource,
};
use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::ids::{AttemptId, ObjectRef, RequestId, RootTaskId};
use interaction_contracts::desktop::owned_first_save::{
    OwnedFirstSaveActionTargetEvidence, OwnedFirstSaveActionTargetRole, OwnedFirstSaveBootstrap,
    OwnedFirstSaveDeviceAuthorization, OwnedFirstSaveDocumentFormat,
    OwnedFirstSaveDocumentFormatEvidence, OwnedFirstSaveExecutionRequest,
    OwnedFirstSaveOneShotGrant, OwnedFirstSaveReadIdentity, OwnedFirstSaveScope,
    OwnedFirstSaveSourceFact, OwnedFirstSaveSourceProof, OwnedFirstSaveStage,
    OwnedFirstSaveTargetChild, directory_commitment, requested_content_commitment,
    target_path_commitment_for_untitled,
};
use interaction_contracts::desktop::owned_untitled_document::{
    OwnedUntitledDocumentReceiverEvidence, OwnedUntitledDocumentRegistration,
};
use interaction_contracts::desktop::primitive::{AxActionKind, Primitive};
use interaction_contracts::desktop::source::{Rect, SourceIdentityBoundary};

const NOW: u64 = 1_000;
const READ_AT: u64 = 980;
const CONTENT: &str = "First-save Core gate fixture for TEXTEDIT-01.\n";

struct FirstSaveBackend {
    outcome: SubmitOutcome,
    first_save_calls: usize,
    generic_calls: usize,
    completion: Option<SubmitCompletion>,
}

impl FirstSaveBackend {
    fn new(outcome: SubmitOutcome) -> Self {
        Self {
            outcome,
            first_save_calls: 0,
            generic_calls: 0,
            completion: None,
        }
    }
}

impl InputBackend for FirstSaveBackend {
    fn submit(&mut self, _: u64, _: &Primitive, _: &SubmitContext<'_>) -> SubmitOutcome {
        self.generic_calls += 1;
        SubmitOutcome::Rejected
    }

    fn submit_owned_first_save(
        &mut self,
        at_ms: u64,
        _: &Primitive,
        context: &OwnedFirstSaveSubmitContext<'_>,
    ) -> SubmitOutcome {
        self.first_save_calls += 1;
        if let SubmitOutcome::Pending {
            sequence,
            reply_deadline_ms: _,
        } = self.outcome
        {
            self.completion = Some(SubmitCompletion {
                sequence,
                session_epoch: context.intent.session_epoch,
                intent_id: context.intent.intent_id.clone(),
                outcome: SubmitOutcome::Unknown,
                submitted_at_ms: Some(at_ms),
                input_end_ms: None,
                failure_code: Some(
                    interaction_contracts::desktop::error::FailureCode::EffectUnknown,
                ),
            });
        }
        self.outcome
    }

    fn poll_completion(&mut self) -> Option<SubmitCompletion> {
        self.completion.take()
    }

    fn release(&mut self, _: u64, _: &Primitive) -> Result<(), ReleaseFailure> {
        Ok(())
    }

    fn held(&self, _: &str) -> HeldState {
        HeldState::NotHeld
    }

    fn hit_test(&mut self, _: &HitTestRequest<'_>) -> HitTestOutcome {
        HitTestOutcome::Unresolved
    }
}

type Core = ExecutionCore<FirstSaveBackend>;

struct Fixture {
    observation: ExecutionObservation,
    grant: Box<OwnedFirstSaveOneShotGrant>,
    authorization: OwnedFirstSaveDeviceAuthorization,
}

fn new_core(outcome: SubmitOutcome, root_revision: u64) -> Core {
    let mut config = CoreConfig::owned_first_save("first-save-test");
    config.clock_domain_kind = "wall".into();
    let mut core = ExecutionCore::new(config, FirstSaveBackend::new(outcome));
    core.advance_to(NOW).unwrap();
    core.renew_lease(5_000);
    core.register_root(&RootGrant {
        root_id: "root-first-save-1".into(),
        revision: root_revision,
        root_epoch: 1,
        deadline_ms: NOW + 4_000,
    })
    .unwrap();
    core
}

fn fixture(core: &Core) -> Fixture {
    let registration = OwnedUntitledDocumentRegistration {
        kind: "untitled_textedit_v1".into(),
        version: 1,
        registration_id: "11111111-1111-4111-8111-111111111111".into(),
        task_id: "TEXTEDIT-01".into(),
        pid: 42,
        start_seconds: 1_700_000_000,
        start_micros: 123_456,
        executable_path: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit".into(),
        bundle_id: "com.apple.TextEdit".into(),
        output_directory: "/private/tmp/owned-first-save-test".into(),
        document_name: "cu-mvp-textedit-01.txt".into(),
        directory_dev: 1,
        directory_ino: 2,
        target_file_absent: true,
        issued_unix_ms: 1,
    };
    let (requested_content_sha256, requested_content_byte_count) =
        requested_content_commitment(CONTENT).unwrap();
    let process = registration.process_identity();
    let scope = OwnedFirstSaveScope {
        root_task_id: RootTaskId::new("root-first-save-1").unwrap(),
        task_revision: 1,
        root_epoch: 1,
        attempt_id: AttemptId::new("attempt-first-save-1").unwrap(),
        session_epoch: core.session_epoch(),
        task_id: registration.task_id.clone(),
        untitled_registration_id: registration.registration_id.clone(),
        owner_process: process.clone(),
        owner_window_id: "window-textedit-42".into(),
        target_path_sha256: target_path_commitment_for_untitled(&registration).unwrap(),
        target_directory_sha256: directory_commitment(&registration.output_directory).unwrap(),
        requested_content_sha256,
        requested_content_byte_count,
    };
    let boundary = SourceIdentityBoundary {
        namespace: "22222222-2222-4222-8222-222222222222".into(),
        generation: 1,
    };
    let read = OwnedFirstSaveReadIdentity {
        source_session_id: "source-session-first-save".into(),
        session_epoch: core.session_epoch(),
        snapshot_id: RequestId::new("snapshot-first-save-1").unwrap(),
        clock_domain: core.clock_domain(),
        identity_boundary: boundary.clone(),
        source_sequence: 1,
        observed_ms: READ_AT,
        valid_until_ms: NOW + 2_000,
    };
    let receiver_ref = ObjectRef::new("receiver-42").unwrap();
    let receiver_frame = Rect {
        x: 10.0,
        y: 10.0,
        width: 780.0,
        height: 500.0,
    };
    let mut receiver: OwnedUntitledDocumentReceiverEvidence = serde_json::from_value(
        serde_json::json!({
            "registration_id": registration.registration_id,
            "task_id": registration.task_id,
            "profile": "owned_untitled_text_edit_receiver_v1",
            "provenance": {
                "identity_boundary": {"namespace": boundary.namespace, "generation": boundary.generation},
                "snapshot_id": read.snapshot_id,
                "source_sequence": read.source_sequence,
                "observed_ms": read.observed_ms,
                "valid_until_ms": read.valid_until_ms,
                "clock_domain": read.clock_domain,
            },
            "process": {"pid": process.pid, "start_seconds": process.start_seconds, "start_micros": process.start_micros},
            "window_id": scope.owner_window_id,
            "window_object_ref": "window-object-42",
            "window_frame": {"x":0.0,"y":0.0,"width":800.0,"height":600.0},
            "actual_object_ref": receiver_ref,
            "receiver_frame": receiver_frame,
            "application_focused_object_ref": receiver_ref,
            "system_focused_object_ref": receiver_ref,
            "ancestry": [
                {"object_ref":"scroll-42","role":"AXScrollArea"},
                {"object_ref":"window-object-42","role":"AXWindow"}
            ],
            "owned_window_count":1,"eligible_receiver_count":1,"scope_complete":true,
            "profile_eligible":true,"marked_range_stable_unmarked":true,"observer_state":"continuous","secure":false,
            "ax_document": {
                "before":{"status":{"status":"no_value","code":-25212},"observed_ms":READ_AT + 5,"timely":true},
                "after":{"status":{"status":"unsupported","code":-25205},"observed_ms":READ_AT + 10,"timely":true}
            },
            "role":{"status":"value","value":"AXTextArea"},"subrole":{"status":"value","value":""},
            "enabled":{"status":"value","value":true},"focused":{"status":"value","value":true},"value_settable":{"status":"value","value":true},
            "marked_range_before":{"receiver_object_ref":receiver_ref,"receiver_same_cf_as_actual_object_ref":true,"observed_ms":READ_AT + 12,"observation":{"status":"value","value":{"location":0,"length":0}}},
            "marked_range_after":{"receiver_object_ref":receiver_ref,"receiver_same_cf_as_actual_object_ref":true,"observed_ms":READ_AT + 15,"observation":{"status":"value","value":{"location":0,"length":0}}}
        }),
    )
    .unwrap();
    receiver.provenance.snapshot_id = read.snapshot_id.clone();
    receiver.provenance.identity_boundary = read.identity_boundary.clone();

    let target_ref = OwnedFirstSaveStage::EditReceiver.target_ref().to_string();
    let child = OwnedFirstSaveTargetChild {
        object_ref: receiver.actual_object_ref.clone(),
        role: "AXTextArea".into(),
        identifier: None,
        label: None,
        frame: receiver.receiver_frame,
    };
    let source_proof = OwnedFirstSaveSourceProof {
        scope: scope.clone(),
        stage: OwnedFirstSaveStage::EditReceiver,
        read,
        target_ref,
        document_format: OwnedFirstSaveDocumentFormatEvidence {
            document_format: OwnedFirstSaveDocumentFormat::PlainText,
            format_menu_census_complete: true,
            enabled_make_rich_text_item_count: 1,
            make_plain_text_item_count: 0,
        },
        action_target: OwnedFirstSaveActionTargetEvidence {
            object_ref: receiver.actual_object_ref.clone(),
            parent_object_ref: receiver.ancestry[0].object_ref.clone(),
            containing_window_id: scope.owner_window_id.clone(),
            parent_role: "AXScrollArea".into(),
            role: OwnedFirstSaveActionTargetRole::TextReceiver,
            identifier: None,
            label: None,
            frame: receiver.receiver_frame,
            parent_children: vec![child],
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
    source_proof.validate().unwrap();
    let issued_ms = READ_AT + 16;
    let grant = Box::new(OwnedFirstSaveOneShotGrant {
        scope: scope.clone(),
        stage: OwnedFirstSaveStage::EditReceiver,
        grant_id: "grant-first-save-1".into(),
        intent_id: "intent-first-save-1".into(),
        source_proof: Box::new(source_proof),
        issued_ms,
        expires_ms: issued_ms + 500,
    });
    grant.validate_at(NOW).unwrap();
    let bootstrap = OwnedFirstSaveBootstrap {
        registration: Box::new(registration),
        requested_contents: CONTENT.into(),
    };
    let authorization = bootstrap.authorization(&grant).unwrap();
    let dependencies = core
        .dependency_versions()
        .into_iter()
        .filter(|(name, _)| {
            ["authorization", "focus", "window", "owned_scope"].contains(&name.as_str())
        })
        .collect();
    let observation = ExecutionObservation::OwnedFirstSave {
        grant: grant.clone(),
        surface: core.surface(),
        dependencies,
    };
    Fixture {
        observation,
        grant,
        authorization,
    }
}

fn permit_and_request(core: &mut Core, fixture: &Fixture) -> OwnedFirstSaveExecutionRequest {
    core.observe(fixture.observation.clone()).unwrap();
    let grant = &fixture.grant;
    let dependencies = core
        .dependency_versions()
        .into_iter()
        .filter(|(name, _)| {
            ["authorization", "focus", "window", "owned_scope"].contains(&name.as_str())
        })
        .collect::<BTreeMap<_, _>>();
    let permit = core
        .grant_permit(&GrantPermit {
            acked_stop_seq: 0,
            task_id: grant.scope.root_task_id.to_string(),
            target_ref: grant.source_proof.target_ref.clone(),
            evidence_id: grant.source_proof.read.snapshot_id.to_string(),
            valid_until_ms: grant.expires_ms - 50,
        })
        .unwrap();
    OwnedFirstSaveExecutionRequest {
        grant: grant.clone(),
        intent: Box::new(ActionIntent {
            intent_id: grant.intent_id.clone(),
            attempt_id: Some(grant.scope.attempt_id.to_string()),
            task_id: grant.scope.root_task_id.to_string(),
            task_revision: grant.scope.task_revision,
            root_epoch: grant.scope.root_epoch,
            session_epoch: grant.scope.session_epoch,
            execution_domain: ExecutionDomain::ForegroundNative,
            permit,
            surface: core.surface(),
            target_ref: grant.source_proof.target_ref.clone(),
            binding_fingerprint: None,
            binding_proof: None,
            owned_document_proof: None,
            coordinate_space: CoordinateSpace::DisplayPoints,
            dependencies,
            evidence_id: grant.source_proof.read.snapshot_id.to_string(),
            latest_start_ms: grant.issued_ms + 50,
            duration_ms: 100,
            steps: vec![ScheduledPrimitive {
                offset_ms: 0,
                primitive: Primitive::AxAction {
                    action: AxActionKind::SetValue {
                        value: CONTENT.into(),
                    },
                },
            }],
        }),
        acked_stop_seq: 0,
    }
}

#[test]
fn accepted_first_save_uses_root_permit_and_dedicated_backend_once_on_replay() {
    let mut core = new_core(SubmitOutcome::Applied, 1);
    let fixture = fixture(&core);
    let request = permit_and_request(&mut core, &fixture);
    let accepted = core.submit_owned_first_save(request.clone(), Some(&fixture.authorization));
    assert_eq!(accepted.status, ReceiptStatus::Accepted);
    let dispatch_receipt = core.dispatch_next().unwrap();
    assert_eq!(dispatch_receipt.status, ReceiptStatus::Completed);
    core.advance_to(NOW + request.intent.duration_ms).unwrap();
    let completed = core
        .query_receipt(request.intent.session_epoch, &request.intent.intent_id)
        .unwrap();
    assert_eq!(completed.status, ReceiptStatus::Completed);
    let replay = core.submit_owned_first_save(request, Some(&fixture.authorization));
    assert_eq!(replay, completed);
    assert_eq!(core.backend().first_save_calls, 1);
    assert_eq!(core.backend().generic_calls, 0);
}

#[test]
fn stop_after_permit_rejects_first_save_before_backend_submission() {
    let mut core = new_core(SubmitOutcome::Applied, 1);
    let fixture = fixture(&core);
    let request = permit_and_request(&mut core, &fixture);
    core.stop(&StopCommand {
        scope: StopScope::All,
        disposition: StopDisposition::Pause,
        source: StopSource::OperatorButton,
        reason: "test stop before first-save submit".into(),
    });
    let receipt = core.submit_owned_first_save(request, Some(&fixture.authorization));
    assert_eq!(receipt.status, ReceiptStatus::Rejected);
    assert_eq!(core.backend().first_save_calls, 0);
}

#[test]
fn unknown_first_save_is_terminal_and_never_replayed() {
    let mut core = new_core(
        SubmitOutcome::Pending {
            sequence: 7,
            reply_deadline_ms: NOW + 400,
        },
        1,
    );
    let fixture = fixture(&core);
    let request = permit_and_request(&mut core, &fixture);
    let accepted = core.submit_owned_first_save(request.clone(), Some(&fixture.authorization));
    assert_eq!(accepted.status, ReceiptStatus::Accepted);
    let pending = core.dispatch_next().unwrap();
    assert_eq!(pending.status, ReceiptStatus::Running);
    core.advance_to(NOW + 1).unwrap();
    let unknown = core
        .query_receipt(request.intent.session_epoch, &request.intent.intent_id)
        .unwrap();
    assert_eq!(unknown.status, ReceiptStatus::Unknown);
    assert!(core.is_isolated());
    let replay = core.submit_owned_first_save(request, Some(&fixture.authorization));
    assert_eq!(replay, unknown);
    assert_eq!(core.backend().first_save_calls, 1);
    assert_eq!(core.backend().generic_calls, 0);
}

#[test]
fn first_save_source_grant_requires_the_exact_active_root_revision() {
    let mut core = new_core(SubmitOutcome::Applied, 2);
    let fixture = fixture(&core);
    assert!(core.observe(fixture.observation).is_err());
    assert_eq!(core.backend().first_save_calls, 0);
}
