//! Offline integration of the ordinary Root/Attempt lifecycle with the typed
//! TextEdit first-save transaction. The Source and Main sides below are
//! deterministic contract fixtures; the real Engine and ExecutionCore still
//! own task admission, permits, receipt correlation, and attempt settlement.

use std::collections::VecDeque;
use std::io::Write;
use std::path::{Path, PathBuf};

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

use execution_core::backend::{
    HeldState, HitTestOutcome, HitTestRequest, InputBackend, OwnedFirstSaveSubmitContext,
    ReleaseFailure, SubmitContext, SubmitOutcome,
};
use execution_core::core::{CoreConfig, ExecutionCore};
use interaction_contracts::desktop::device::{
    BackendKind, CapabilityManifest, CapabilityState, CommandAck, DeviceIdentity,
    ExecutionDomainCapability, GrantOutcome, Receipt, ReceiptStatus, SurfaceRef,
};
use interaction_contracts::desktop::domain::{DomainAction, ExecutionDomain};
use interaction_contracts::desktop::effect::EffectClass;
use interaction_contracts::desktop::ids::{ObjectRef, RequestId, RootTaskId, SemanticTargetRef};
use interaction_contracts::desktop::operator::{OperatorCommand, RunMode, UiProjection};
use interaction_contracts::desktop::owned_document::{
    AxPropertyObservation, DocumentBindingEvidence, DocumentBindingRead, DocumentReadStatus,
    MarkedRangeRead, MarkedTextRange, OwnedDocumentAncestor, OwnedDocumentProfile,
    OwnedDocumentReceiverEvidence, OwnedDocumentSourceProvenance, OwnedDocumentValueReadback,
    OwnedScopeObserverState,
};
use interaction_contracts::desktop::owned_first_save::{
    OwnedFirstSaveActionTargetEvidence, OwnedFirstSaveActionTargetRole, OwnedFirstSaveBootstrap,
    OwnedFirstSaveDocumentFormat, OwnedFirstSaveDocumentFormatEvidence,
    OwnedFirstSaveLinkedPanelEvidence, OwnedFirstSavePromotionChallenge,
    OwnedFirstSavePromotionCompletion, OwnedFirstSaveReadIdentity,
    OwnedFirstSaveSavedDocumentProof, OwnedFirstSaveScope, OwnedFirstSaveSourceEvent,
    OwnedFirstSaveSourceFact, OwnedFirstSaveSourceProof, OwnedFirstSaveStage,
    OwnedFirstSaveTargetChild, OwnedFirstSaveValueReadback, requested_content_commitment,
};
use interaction_contracts::desktop::owned_registration::OwnedDocumentRegistration;
use interaction_contracts::desktop::owned_untitled_document::{
    OwnedUntitledDocumentProfile, OwnedUntitledDocumentReceiverEvidence,
    OwnedUntitledDocumentRegistration, UntitledDocumentAttributeEvidence,
    UntitledDocumentAttributeRead, UntitledDocumentAttributeStatus,
};
use interaction_contracts::desktop::planning::{
    GoalDraft, PlanBundle, PlanProposal, PlannerOutput, Subgoal,
};
use interaction_contracts::desktop::primitive::{Primitive, PrimitivePolicy};
use interaction_contracts::desktop::source::{
    AppIdentity, KernelProcessIdentity, ObservationFact, Rect, SourceIdentityBoundary, SourceState,
    StructureSnapshot,
};
use interaction_contracts::desktop::task::{
    AllowedOwnedDocumentScope, ConfirmationScope, ExpectedValue, FrozenTaskProfile, RootState,
    TargetSpec,
};
use interaction_engine::deliberation::accounting::{ModelCompletion, ModelOutcome, ModelUsage};
use interaction_engine::engine::owned_revisit::{
    OwnedRevisitChallenge, OwnedRevisitCompletion, OwnedRevisitFileLineage, OwnedRevisitFileVersion,
};
use interaction_engine::engine::{Engine, EngineConfig, Input, Output, TaskAdmissionOutcome};
use interaction_engine::environment::pack::AppPack;
use interaction_engine::execution::{DeviceCommand, DeviceNotice, DeviceReply};
use interaction_engine::infrastructure::storage::Storage;
use interaction_engine::tasks::TaskConfig;
use std::cell::RefCell;
use std::rc::Rc;

const REQUESTED_TEXT: &str = "Lingxi TextEdit verification TEXTEDIT-01.\nThis is the plain-text content to save and read back.\n";
const OUTPUT_DIRECTORY: &str = "/private/tmp/owned-first-save-flow-01";
const UNIX_NOW_MS: u64 = 1_800_000_000_000;

#[derive(Debug, Clone, PartialEq, Eq)]
struct SubmittedStage {
    stage: OwnedFirstSaveStage,
    attempt_id: String,
    intent_id: String,
    primitive: Primitive,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AuditBarrier {
    stage: OwnedFirstSaveStage,
    event_count: i64,
    source_reads: u64,
    submissions: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReceiptProgress {
    intent_id: String,
    status: ReceiptStatus,
    submitted_count: usize,
    command_end_ms: Option<u64>,
    input_end_ms: Option<u64>,
    receipt_at_ms: u64,
}

#[derive(Default)]
struct BackendLog {
    submissions: Vec<SubmittedStage>,
    unknown_stage: Option<OwnedFirstSaveStage>,
}

struct FirstSaveBackend(Rc<RefCell<BackendLog>>);

impl InputBackend for FirstSaveBackend {
    fn submit(
        &mut self,
        _at_ms: u64,
        _primitive: &Primitive,
        _context: &SubmitContext<'_>,
    ) -> SubmitOutcome {
        SubmitOutcome::Rejected
    }

    fn submit_owned_first_save(
        &mut self,
        _at_ms: u64,
        primitive: &Primitive,
        context: &OwnedFirstSaveSubmitContext<'_>,
    ) -> SubmitOutcome {
        let mut log = self.0.borrow_mut();
        log.submissions.push(SubmittedStage {
            stage: context.grant.stage,
            attempt_id: context.grant.scope.attempt_id.as_str().to_owned(),
            intent_id: context.intent.intent_id.clone(),
            primitive: primitive.clone(),
        });
        if log.unknown_stage == Some(context.grant.stage) {
            SubmitOutcome::Unknown
        } else {
            SubmitOutcome::Applied
        }
    }

    fn release(&mut self, _at_ms: u64, _release: &Primitive) -> Result<(), ReleaseFailure> {
        Ok(())
    }

    fn held(&self, _token: &str) -> HeldState {
        HeldState::NotHeld
    }

    fn hit_test(&mut self, _request: &HitTestRequest<'_>) -> HitTestOutcome {
        HitTestOutcome::Unresolved
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SourceFault {
    None,
    StaleFirstStage,
    HoldFirstStage,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReopenedSourceFault {
    None,
    OldSession,
    OldClockDomain,
    WrongContent,
}

#[derive(Clone, Copy)]
enum RevisitCompletionFault {
    Content,
    Lineage,
    Registration,
}

struct PendingStageRead {
    generation: u64,
    scope: OwnedFirstSaveScope,
    stage: OwnedFirstSaveStage,
}

struct HeldDependencyReply {
    corr: u64,
    held_at_ms: u64,
    reply: DeviceReply,
}

struct Flow {
    engine: Engine,
    core: ExecutionCore<FirstSaveBackend>,
    backend_log: Rc<RefCell<BackendLog>>,
    bootstrap: OwnedFirstSaveBootstrap,
    untitled_registration: OwnedUntitledDocumentRegistration,
    file_registration: OwnedDocumentRegistration,
    source_template: StructureSnapshot,
    ui: Option<UiProjection>,
    device_commands: Vec<String>,
    owned_receipt_replies: usize,
    stage_reads: u64,
    source_fault: SourceFault,
    pending_stage_read: Option<PendingStageRead>,
    now_ms: u64,
    next_source_sequence: u64,
    promotion_challenges: Vec<OwnedFirstSavePromotionChallenge>,
    allow_revisit: bool,
    revisit_challenges: Vec<OwnedRevisitChallenge>,
    reopened_registration: Option<OwnedDocumentRegistration>,
    reopened_device_session_epoch: Option<u64>,
    reopened_clock_domain: Option<String>,
    reopened_source_namespace: Option<String>,
    reopened_source_session_id: Option<String>,
    reopened_source_reads: usize,
    last_reopened_source_epoch: Option<u64>,
    last_reopened_source_namespace: Option<String>,
    last_reopened_source_clock_domain: Option<String>,
    last_reopened_source_process: Option<KernelProcessIdentity>,
    reopened_source_fault: ReopenedSourceFault,
    audit_barriers: Vec<AuditBarrier>,
    main_control_failure_after_audit: bool,
    main_control_failure_before_late_receipt: bool,
    suppress_device_reply_corr: Option<u64>,
    hold_post_promotion_dependencies: bool,
    held_dependency_replies: Vec<HeldDependencyReply>,
    promoted: bool,
    post_promotion_source_reads: usize,
    promoted_snapshot: Option<StructureSnapshot>,
    late_receipt: Option<(RootTaskId, Receipt)>,
    last_receipt: Option<ReceiptProgress>,
    last_file_source_summary: Option<String>,
    file_session_epoch: u64,
    output_directory: String,
    materialize_target_file: bool,
    file_source_namespace: String,
    file_source_session_id: String,
    file_source_sequence: u64,
    file_clock_domain: String,
    source_session_id: String,
    reopened_source_sequence: u64,
    clock_domain: String,
}

impl Flow {
    fn new(unknown_stage: Option<OwnedFirstSaveStage>, source_fault: SourceFault) -> Self {
        Self::with_engine_timing(unknown_stage, source_fault, None)
    }

    fn new_with_timing(
        unknown_stage: Option<OwnedFirstSaveStage>,
        source_fault: SourceFault,
        attempt_window_ms: u64,
        command_timeout_ms: u64,
    ) -> Self {
        Self::with_engine_timing(
            unknown_stage,
            source_fault,
            Some((attempt_window_ms, command_timeout_ms)),
        )
    }

    fn with_engine_timing(
        unknown_stage: Option<OwnedFirstSaveStage>,
        source_fault: SourceFault,
        timing: Option<(u64, u64)>,
    ) -> Self {
        Self::with_engine_timing_and_storage(
            unknown_stage,
            source_fault,
            timing,
            Storage::open_in_memory().unwrap(),
            None,
        )
    }

    fn with_engine_timing_and_storage(
        unknown_stage: Option<OwnedFirstSaveStage>,
        source_fault: SourceFault,
        timing: Option<(u64, u64)>,
        storage: Storage,
        output_directory: Option<&Path>,
    ) -> Self {
        let materialize_target_file = output_directory.is_some();
        let output_directory = output_directory
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_else(|| OUTPUT_DIRECTORY.into());
        let (mut initial_snapshot, mut untitled_registration) =
            untitled_source_snapshot(&output_directory);
        untitled_registration.output_directory = output_directory.clone();
        untitled_registration.document_name = "cu-mvp-textedit-01.txt".into();
        if materialize_target_file {
            let metadata = std::fs::metadata(&output_directory)
                .expect("the isolated test document directory exists");
            #[cfg(unix)]
            {
                untitled_registration.directory_dev = metadata.dev();
                untitled_registration.directory_ino = metadata.ino();
            }
        } else {
            untitled_registration.directory_dev = 18;
            untitled_registration.directory_ino = 42;
        }
        untitled_registration.issued_unix_ms = UNIX_NOW_MS;
        let bootstrap = OwnedFirstSaveBootstrap {
            registration: Box::new(untitled_registration.clone()),
            requested_contents: REQUESTED_TEXT.into(),
        };
        let file_registration = file_registration(&untitled_registration, REQUESTED_TEXT);

        let backend_log = Rc::new(RefCell::new(BackendLog {
            submissions: Vec::new(),
            unknown_stage,
        }));
        let mut core_config = CoreConfig::owned_first_save("macos");
        core_config.clock_domain_kind = "wall".into();
        core_config.require_lease = true;
        let mut core = ExecutionCore::new(core_config, FirstSaveBackend(backend_log.clone()));
        core.renew_lease(120_000);
        let identity = core.identity();

        // Native macOS Source and Core use the same wall-clock domain for a
        // session. Keep both the envelope and nested untitled provenance
        // aligned with that production identity before the first read.
        initial_snapshot.session_epoch = identity.session_epoch;
        initial_snapshot.surface = identity.surface.clone();
        initial_snapshot.clock_domain = identity.clock_domain.clone();
        if let Some(context) = initial_snapshot.window_context.as_mut() {
            context.session_epoch = identity.session_epoch;
        }
        if let Some(evidence) = initial_snapshot.owned_untitled_document_evidence.as_mut() {
            evidence.provenance.clock_domain = identity.clock_domain.clone();
        }
        initial_snapshot.validate().unwrap();

        let mut engine_config = EngineConfig::new(TaskConfig::new(vec![
            AppPack::registered_native("com.apple.TextEdit").unwrap(),
        ]));
        if let Some((attempt_window_ms, command_timeout_ms)) = timing {
            engine_config.attempt_window_ms = attempt_window_ms;
            engine_config.command_timeout_ms = command_timeout_ms;
        }
        engine_config.initial_mode = RunMode::Execute;
        engine_config.owned_untitled_document_registration =
            Some(Box::new(untitled_registration.clone()));
        engine_config.owned_first_save_bootstrap = Some(Box::new(bootstrap.clone()));
        let engine = Engine::new(engine_config, storage);

        let now_ms = initial_snapshot.observed_ms;
        core.advance_to(now_ms).unwrap();
        let file_session_epoch = identity.session_epoch.saturating_add(1);
        let mut flow = Self {
            engine,
            core,
            backend_log,
            bootstrap,
            untitled_registration,
            file_registration,
            source_template: initial_snapshot.clone(),
            ui: None,
            device_commands: Vec::new(),
            owned_receipt_replies: 0,
            stage_reads: 0,
            source_fault,
            pending_stage_read: None,
            now_ms,
            next_source_sequence: initial_snapshot.source_sequence.saturating_add(1),
            promotion_challenges: Vec::new(),
            allow_revisit: false,
            revisit_challenges: Vec::new(),
            reopened_registration: None,
            reopened_device_session_epoch: None,
            reopened_clock_domain: None,
            reopened_source_namespace: None,
            reopened_source_session_id: None,
            reopened_source_reads: 0,
            last_reopened_source_epoch: None,
            last_reopened_source_namespace: None,
            last_reopened_source_clock_domain: None,
            last_reopened_source_process: None,
            reopened_source_fault: ReopenedSourceFault::None,
            audit_barriers: Vec::new(),
            main_control_failure_after_audit: false,
            main_control_failure_before_late_receipt: false,
            suppress_device_reply_corr: None,
            hold_post_promotion_dependencies: false,
            held_dependency_replies: Vec::new(),
            promoted: false,
            post_promotion_source_reads: 0,
            promoted_snapshot: None,
            late_receipt: None,
            last_receipt: None,
            last_file_source_summary: None,
            file_session_epoch,
            output_directory,
            materialize_target_file,
            file_source_namespace: "c7e864a7-34f4-4e6f-a213-228067b91b7c".into(),
            file_source_session_id: format!("textedit-promoted-session-{file_session_epoch}"),
            file_source_sequence: 1,
            file_clock_domain: format!("macos/{file_session_epoch}/wall"),
            source_session_id: initial_snapshot
                .window_context
                .as_ref()
                .unwrap()
                .source_session_id
                .clone(),
            reopened_source_sequence: 1,
            clock_domain: initial_snapshot.clock_domain.clone(),
        };
        flow.feed(Input::DeviceNotice(DeviceNotice::Manifest(Box::new(
            capability_manifest(identity, true),
        ))));
        flow.feed(Input::Structure(Box::new(initial_snapshot)));
        flow
    }

    fn start(&mut self) {
        let profile = textedit_profile();
        let scope =
            AllowedOwnedDocumentScope::for_profile(&profile, &self.output_directory).unwrap();
        let objective = if self.materialize_target_file {
            format!(
                "In TextEdit, save a plain-text file at “{}” with exactly this content:\n{REQUESTED_TEXT}",
                self.file_registration.document_path
            )
        } else {
            format!("Create a plain text document with this exact content: {REQUESTED_TEXT}")
        };
        let admission = self.engine.admit_task(
            self.now_ms,
            OperatorCommand::CreateFrozenOwnedDocumentTask {
                objective,
                allowed_owned_document_scope: scope,
                profile,
            },
        );
        assert!(matches!(
            admission.outcome,
            TaskAdmissionOutcome::Accepted(_)
        ));
        self.drain(admission.outputs);
        let request = self
            .ui
            .as_ref()
            .and_then(|ui| ui.pending_confirmation.as_ref())
            .expect("the GoalDraft requires explicit confirmation")
            .clone();
        self.feed(Input::operator(OperatorCommand::ConfirmGoal {
            confirmation_id: request.confirmation_id,
            approved: true,
        }));
        assert!(
            self.stage_reads > 0,
            "confirming the frozen GoalDraft must start the typed first-save Attempt; {}",
            self.diagnostic_state()
        );
    }

    fn feed(&mut self, input: Input) {
        let outputs = self.engine.handle(self.now_ms, input);
        self.drain(outputs);
    }

    fn drain(&mut self, outputs: Vec<Output>) {
        let mut queue: VecDeque<Output> = outputs.into();
        let mut steps = 0usize;
        while let Some(output) = queue.pop_front() {
            steps += 1;
            assert!(steps < 10_000, "first-save flow failed to settle");
            match output {
                Output::Device { corr, command } => {
                    let is_first_save = matches!(&*command, DeviceCommand::OwnedFirstSave(_));
                    let hold_dependency_reply = self.hold_post_promotion_dependencies
                        && self.promoted
                        && matches!(&*command, DeviceCommand::UpdateDependency(_));
                    let reply = self.device_command(corr, *command);
                    if self.suppress_device_reply_corr == Some(corr) {
                        self.suppress_device_reply_corr = None;
                        continue;
                    }
                    if hold_dependency_reply {
                        self.held_dependency_replies.push(HeldDependencyReply {
                            corr,
                            held_at_ms: self.now_ms,
                            reply,
                        });
                        continue;
                    }
                    if is_first_save && matches!(&reply, DeviceReply::Receipt(_)) {
                        self.owned_receipt_replies += 1;
                    }
                    queue.extend(
                        self.engine
                            .handle(self.now_ms, Input::Device { corr, reply }),
                    );
                }
                Output::Plan(request) => {
                    let proposal =
                        first_save_plan(&request.context.user_text, &self.output_directory);
                    if self.materialize_target_file {
                        self.engine
                            .model_call_started(
                                self.now_ms,
                                &request,
                                "open_ai_compatible:openai-chatgpt",
                                "gpt-6-luna",
                            )
                            .expect(
                                "the deterministic local proposal has an admitted Engine request",
                            );
                        self.engine
                            .model_call_finished(&ModelCompletion {
                                root: request.root_task_id.clone(),
                                request: request.request_id.clone(),
                                generation: request.generation,
                                at_ms: self.now_ms,
                                outcome: ModelOutcome::Proposal,
                                usage: ModelUsage::default(),
                            })
                            .expect("finish the same deterministic local Engine request");
                    }
                    queue.extend(self.engine.handle(
                        self.now_ms,
                        Input::Planner {
                            request_id: request.request_id.clone(),
                            generation: request.generation,
                            output: Box::new(PlannerOutput::Plan {
                                proposal: Box::new(proposal),
                            }),
                        },
                    ));
                }
                Output::Source {
                    generation,
                    command,
                } => {
                    self.source_command(generation, command, &mut queue);
                }
                Output::Ui(ui) => self.ui = Some(*ui),
                Output::OwnedFirstSavePromotionChallenge(challenge) => {
                    self.promotion_challenges.push(*challenge.clone());
                    let completion = self.mock_main_promotion(&challenge);
                    queue.extend(self.engine.handle(
                        self.now_ms,
                        Input::OwnedFirstSavePromotionCompletion {
                            completion: Box::new(completion),
                            now_unix_ms: UNIX_NOW_MS + 10,
                        },
                    ));
                }
                Output::OwnedFirstSaveWatchHandoff(_registration) => {
                    self.promoted = true;
                    let epoch = self.file_session_epoch;
                    let identity = DeviceIdentity {
                        session_epoch: epoch,
                        surface: SurfaceRef {
                            id: "main".into(),
                            epoch,
                        },
                        clock_domain: self.file_clock_domain.clone(),
                        dependencies: self.core.dependency_versions(),
                    };
                    let manifest = capability_manifest(identity, false);
                    queue.extend(self.engine.handle(
                        self.now_ms,
                        Input::OwnedFirstSaveHandoffReady(Box::new(manifest)),
                    ));
                }
                Output::OwnedFirstSaveRevisitChallenge(challenge) => {
                    let challenge = *challenge;
                    self.revisit_challenges.push(challenge.clone());
                    if self.allow_revisit {
                        assert!(matches!(
                            self.engine.root_state(),
                            Some(RootState::Running) | Some(RootState::WaitingEvidence)
                        ));
                        assert_eq!(
                            self.engine
                                .storage()
                                .read()
                                .query_row("SELECT MAX(state) FROM attempts", [], |row| {
                                    row.get::<_, String>(0)
                                })
                                .unwrap(),
                            "settled",
                            "the first-save Attempt settles before Main starts close/reopen"
                        );
                        let (completion, manifest) = self.mock_main_reopen(&challenge);
                        queue.extend(self.engine.handle(
                            self.now_ms,
                            Input::OwnedFirstSaveRevisitReady {
                                completion: Box::new(completion),
                                manifest: Box::new(manifest),
                            },
                        ));
                    }
                }
                Output::CancelPlan(_)
                | Output::CancelDecision(_)
                | Output::BrowserRefresh(_)
                | Output::Computer(_) => {}
                Output::Decision(_) => panic!("first-save plan unexpectedly requested a decision"),
            }
        }
    }

    fn device_command(&mut self, corr: u64, command: DeviceCommand) -> DeviceReply {
        self.core.advance_to(self.now_ms).unwrap();
        match command {
            DeviceCommand::RegisterRoot(grant) => {
                self.device_commands.push("register_root".into());
                DeviceReply::Ack(match self.core.register_root(&grant) {
                    Ok(()) => CommandAck::ok(),
                    Err(reason) => CommandAck::rejected(None, reason),
                })
            }
            DeviceCommand::RenewLease(lease) => {
                self.device_commands.push("renew_lease".into());
                self.core.renew_lease(lease.valid_for_ms);
                DeviceReply::Ack(CommandAck::ok())
            }
            DeviceCommand::Observe(observation) => {
                self.device_commands.push("observe".into());
                DeviceReply::Ack(match self.core.observe(observation) {
                    Ok(()) => CommandAck::ok(),
                    Err(reason) => CommandAck::rejected(None, reason),
                })
            }
            DeviceCommand::GrantPermit(request) => {
                self.device_commands.push("grant_permit".into());
                DeviceReply::Grant(match self.core.grant_permit(&request) {
                    Ok(permit) => GrantOutcome::Granted { permit },
                    Err(denial) => GrantOutcome::Denied {
                        code: denial.code,
                        reason: denial.reason,
                    },
                })
            }
            DeviceCommand::OwnedFirstSave(request) => {
                self.device_commands.push("owned_first_save".into());
                let root_task_id = request.grant.scope.root_task_id.clone();
                let stage = request.grant.stage;
                let authorization = self.bootstrap.authorization(&request.grant).unwrap();
                let submitted = self
                    .core
                    .submit_owned_first_save(*request, Some(&authorization));
                self.core.dispatch_next();
                let final_receipt = self
                    .core
                    .query_receipt(submitted.session_epoch, &submitted.intent_id)
                    .expect("typed first-save submit produced a retained receipt");
                if self.materialize_target_file && stage == OwnedFirstSaveStage::CommitSave {
                    assert_eq!(final_receipt.status, ReceiptStatus::Completed);
                    self.materialize_test_file_after_commit();
                }
                self.last_receipt = Some(ReceiptProgress {
                    intent_id: final_receipt.intent_id.clone(),
                    status: final_receipt.status,
                    submitted_count: final_receipt.submitted.len(),
                    command_end_ms: final_receipt.command_end_ms,
                    input_end_ms: final_receipt.input_end_ms,
                    receipt_at_ms: final_receipt.at_ms,
                });
                if self.main_control_failure_before_late_receipt {
                    self.late_receipt = Some((root_task_id, final_receipt));
                    self.suppress_device_reply_corr = Some(corr);
                    self.feed(Input::OwnedFirstSaveControlFailed {
                        reason: "synthetic Main receipt acknowledgement timed out".into(),
                    });
                    return DeviceReply::Receipt(None);
                }
                let audit_outputs = self.engine.handle(
                    self.now_ms,
                    Input::OwnedFirstSaveReceiptAudit {
                        root_task_id,
                        receipt: Box::new(final_receipt.clone()),
                    },
                );
                assert!(
                    !audit_outputs.iter().any(|output| matches!(
                        output,
                        Output::Device { .. } | Output::Source { .. }
                    )),
                    "the redacted audit must not advance or reissue the first-save reducer"
                );
                let event_count = self
                    .engine
                    .storage()
                    .read()
                    .query_row(
                        "SELECT COUNT(*) FROM event_log WHERE kind = 'owned_first_save_receipt_audit'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                self.audit_barriers.push(AuditBarrier {
                    stage,
                    event_count,
                    source_reads: self.stage_reads,
                    submissions: self.backend_log.borrow().submissions.len(),
                });
                self.drain(audit_outputs);
                if self.main_control_failure_after_audit {
                    self.suppress_device_reply_corr = Some(corr);
                    self.feed(Input::OwnedFirstSaveControlFailed {
                        reason: "synthetic Main receipt acknowledgement rejection".into(),
                    });
                    return DeviceReply::Receipt(None);
                }
                DeviceReply::Receipt(Some(Box::new(final_receipt)))
            }
            DeviceCommand::Stop(stop) => {
                self.device_commands.push("stop".into());
                DeviceReply::Stopped(self.core.stop(&stop))
            }
            DeviceCommand::Revoke(request) => {
                self.device_commands.push("revoke".into());
                DeviceReply::Ack(match self.core.revoke(request) {
                    Ok(()) => CommandAck::ok(),
                    Err(reason) => CommandAck::rejected(None, reason),
                })
            }
            DeviceCommand::UpdateDependency(update) => {
                self.device_commands.push("update_dependency".into());
                self.core.update_dependency(&update.name, update.valid);
                DeviceReply::Dependencies(
                    interaction_contracts::desktop::device::DependencyVersions {
                        versions: self.core.dependency_versions(),
                    },
                )
            }
            DeviceCommand::Submit(_)
            | DeviceCommand::QueryReceipt(_)
            | DeviceCommand::Resume(_) => {
                panic!("first-save flow reached a generic Device operation")
            }
        }
    }

    fn materialize_test_file_after_commit(&mut self) {
        assert!(self.materialize_target_file);
        #[cfg(unix)]
        {
            let path = PathBuf::from(&self.file_registration.document_path);
            assert_eq!(path.parent(), Some(Path::new(&self.output_directory)));
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true).mode(0o600);
            let mut file = options
                .open(&path)
                .expect("fake Native backend creates only its test-owned target after CommitSave");
            file.write_all(REQUESTED_TEXT.as_bytes())
                .expect("write the committed test document");
            file.sync_all().expect("sync the committed test document");
            drop(file);

            let file_metadata =
                std::fs::metadata(&path).expect("read committed test document identity");
            let directory_metadata = std::fs::metadata(&self.output_directory)
                .expect("read private target directory identity");
            assert_eq!(file_metadata.len(), REQUESTED_TEXT.len() as u64);
            self.untitled_registration.directory_dev = directory_metadata.dev();
            self.untitled_registration.directory_ino = directory_metadata.ino();
            self.file_registration.document_dev = file_metadata.dev();
            self.file_registration.document_ino = file_metadata.ino();
            self.file_registration.directory_dev = directory_metadata.dev();
            self.file_registration.directory_ino = directory_metadata.ino();
        }
        #[cfg(not(unix))]
        panic!("the local TextEdit audit fixture requires Unix file identities");
    }

    fn source_command(
        &mut self,
        generation: u64,
        command: interaction_contracts::desktop::source::SourceCommand,
        queue: &mut VecDeque<Output>,
    ) {
        use interaction_contracts::desktop::source::SourceCommand;
        match command {
            SourceCommand::ObserveOwnedFirstSaveStage { scope, stage } => {
                self.stage_reads += 1;
                if self.source_fault == SourceFault::HoldFirstStage
                    && stage == OwnedFirstSaveStage::EditReceiver
                {
                    self.pending_stage_read = Some(PendingStageRead {
                        generation,
                        scope: *scope,
                        stage,
                    });
                    return;
                }
                self.ack_source_read(generation, queue);
                self.advance(50);
                let mut proof = self.stage_proof(&scope, stage);
                if self.source_fault == SourceFault::StaleFirstStage
                    && stage == OwnedFirstSaveStage::EditReceiver
                {
                    proof.read.valid_until_ms = self.now_ms.saturating_sub(1);
                }
                queue.extend(self.engine.handle(
                    self.now_ms,
                    Input::OwnedFirstSaveSourceEvent(Box::new(OwnedFirstSaveSourceEvent::Stage(
                        Box::new(proof),
                    ))),
                ));
            }
            SourceCommand::ObserveOwnedFirstSaveSavedDocument { scope } => {
                self.ack_source_read(generation, queue);
                self.advance(50);
                let proof = self.saved_document_proof(&scope);
                queue.extend(self.engine.handle(
                    self.now_ms,
                    Input::OwnedFirstSaveSourceEvent(Box::new(
                        OwnedFirstSaveSourceEvent::SavedDocument(Box::new(proof)),
                    )),
                ));
            }
            SourceCommand::RefreshNow { .. } => {
                if self.reopened_registration.is_some()
                    && self.reopened_source_fault != ReopenedSourceFault::None
                    && self.reopened_source_reads > 0
                {
                    // Leave any retry pending after the single deliberately
                    // bad reopened read. The test can then assert that the
                    // rejected proof itself did not settle the Root.
                    return;
                }
                self.ack_source_read(generation, queue);
                self.advance(50);
                let snapshot = if self.reopened_registration.is_some() {
                    self.reopened_source_reads += 1;
                    self.reopened_file_backed_snapshot()
                } else if self.promoted {
                    self.post_promotion_source_reads += 1;
                    self.file_backed_snapshot()
                } else {
                    self.untitled_refresh_snapshot()
                };
                queue.extend(
                    self.engine
                        .handle(self.now_ms, Input::Structure(Box::new(snapshot))),
                );
            }
            other => panic!("unexpected Source command in first-save flow: {other:?}"),
        }
    }

    fn ack_source_read(&mut self, generation: u64, queue: &mut VecDeque<Output>) {
        queue.extend(self.engine.handle(
            self.now_ms,
            Input::SourceRefreshStarted {
                generation,
                accepted: true,
            },
        ));
    }

    fn advance(&mut self, amount_ms: u64) {
        self.now_ms = self.now_ms.saturating_add(amount_ms);
        self.core.advance_to(self.now_ms).unwrap();
    }

    fn tick_to(&mut self, target_ms: u64) {
        assert!(target_ms >= self.now_ms);
        self.now_ms = target_ms;
        self.core.advance_to(self.now_ms).unwrap();
        self.feed(Input::Tick);
    }

    fn first_save_attempt_deadlines(&self) -> (u64, u64) {
        let connection = self.engine.storage().read();
        let (attempt_deadline, root_deadline): (i64, Option<i64>) = connection
            .query_row(
                "SELECT attempts.deadline_ms, root_tasks.deadline_ms
                 FROM attempts JOIN root_tasks ON root_tasks.root_id = attempts.root_id
                 WHERE attempts.skill = 'ui.owned_first_save' AND attempts.subgoal = 'first-save'
                 ORDER BY attempts.activation_seq DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        (
            attempt_deadline as u64,
            root_deadline.expect("the confirmed Root has a deadline") as u64,
        )
    }

    fn first_save_attempt_state(&self) -> String {
        self.engine
            .storage()
            .read()
            .query_row(
                "SELECT state FROM attempts
                 WHERE skill = 'ui.owned_first_save' AND subgoal = 'first-save'
                 ORDER BY activation_seq DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn release_held_dependency_replies(&mut self) {
        for held in std::mem::take(&mut self.held_dependency_replies) {
            self.feed(Input::Device {
                corr: held.corr,
                reply: held.reply,
            });
        }
    }

    fn stage_proof(
        &mut self,
        scope: &OwnedFirstSaveScope,
        stage: OwnedFirstSaveStage,
    ) -> OwnedFirstSaveSourceProof {
        let sequence = self.next_source_sequence;
        self.next_source_sequence += 1;
        let observed_ms = self.now_ms.saturating_sub(25).max(1);
        stage_proof(
            scope,
            stage,
            sequence,
            observed_ms,
            &self.source_session_id,
            &self.clock_domain,
        )
    }

    fn saved_document_proof(
        &mut self,
        scope: &OwnedFirstSaveScope,
    ) -> OwnedFirstSaveSavedDocumentProof {
        let sequence = self.next_source_sequence;
        self.next_source_sequence += 1;
        let observed_ms = self.now_ms.saturating_sub(25).max(1);
        saved_document_proof(
            scope,
            sequence,
            observed_ms,
            &self.source_session_id,
            &self.clock_domain,
        )
    }

    fn mock_main_promotion(
        &self,
        challenge: &OwnedFirstSavePromotionChallenge,
    ) -> OwnedFirstSavePromotionCompletion {
        let completion = OwnedFirstSavePromotionCompletion {
            scope: challenge.scope.clone(),
            challenge_id: challenge.challenge_id.clone(),
            receipt_chain_sha256: challenge.receipt_chain_sha256.clone(),
            registration: Box::new(self.file_registration.clone()),
            file_byte_count: challenge.scope.requested_content_byte_count,
        };
        completion
            .validate_for_challenge(
                challenge,
                &self.untitled_registration,
                self.now_ms,
                UNIX_NOW_MS + 10,
            )
            .unwrap();
        completion
    }

    fn mock_main_reopen(
        &mut self,
        challenge: &OwnedRevisitChallenge,
    ) -> (OwnedRevisitCompletion, CapabilityManifest) {
        // Model Main closing the saved document and opening the same stable
        // file in a new TextEdit process. Device input is disabled for the
        // resulting session; only the new Source proof can finish the Root.
        self.advance(10);
        let mut registration = self.file_registration.clone();
        registration.registration_id = "33333333-3333-4333-8333-333333333333".into();
        registration.pid = self.file_registration.pid.saturating_add(1);
        registration.start_seconds = self.file_registration.start_seconds.saturating_add(1);
        registration.issued_unix_ms = UNIX_NOW_MS.saturating_add(2);
        registration.validate_identity().unwrap();

        let version = if self.materialize_target_file {
            test_file_version(
                Path::new(&registration.document_path),
                &challenge.expected_sha256,
            )
        } else {
            OwnedRevisitFileVersion {
                dev: registration.document_dev,
                ino: registration.document_ino,
                size: challenge.expected_byte_length,
                sha256: challenge.expected_sha256.clone(),
                mtime_ns: "1800000000000000000".into(),
                ctime_ns: "1800000000000000001".into(),
            }
        };
        let completion = OwnedRevisitCompletion {
            version: 1,
            transition_id: challenge.transition_id.clone(),
            root_task_id: challenge.root_task_id.clone(),
            task_revision: challenge.task_revision,
            root_epoch: challenge.root_epoch,
            new_registration: registration.clone(),
            file_lineage: OwnedRevisitFileLineage {
                directory_dev: registration.directory_dev,
                directory_ino: registration.directory_ino,
                before_close: version.clone(),
                after_close: version.clone(),
                after_reopen: version,
            },
            new_device_session_epoch: challenge.expected_device_session_epoch,
            reopen_boundary_ms: self.now_ms,
            clock_domain: challenge.clock_domain.clone(),
        };
        assert_eq!(completion.clock_domain, challenge.clock_domain);
        let reopened_clock_domain =
            format!("macos/{}/wall", challenge.expected_device_session_epoch);
        let identity = DeviceIdentity {
            session_epoch: challenge.expected_device_session_epoch,
            surface: SurfaceRef {
                id: "main".into(),
                epoch: challenge.expected_device_session_epoch,
            },
            clock_domain: reopened_clock_domain.clone(),
            dependencies: self.core.dependency_versions(),
        };
        self.reopened_registration = Some(registration);
        self.reopened_device_session_epoch = Some(challenge.expected_device_session_epoch);
        self.reopened_clock_domain = Some(reopened_clock_domain);
        self.reopened_source_namespace = Some("e7bbf8c1-117c-451a-a86d-0dcbe327a184".into());
        self.reopened_source_session_id = Some(format!(
            "textedit-reopened-session-{}",
            challenge.expected_device_session_epoch
        ));
        (completion, capability_manifest(identity, false))
    }

    fn file_backed_snapshot(&mut self) -> StructureSnapshot {
        let sequence = self.file_source_sequence;
        self.file_source_sequence += 1;
        let mut snapshot = self.source_template.clone();
        snapshot.snapshot_id = RequestId::new(format!("first-save-promoted-{sequence}")).unwrap();
        snapshot.session_epoch = self.file_session_epoch;
        snapshot.surface = SurfaceRef {
            id: "main".into(),
            epoch: self.file_session_epoch,
        };
        snapshot.clock_domain = self.file_clock_domain.clone();
        snapshot.source_sequence = sequence;
        // Leave room for the value/path reads that the typed file-backed
        // evidence samples after the enclosing StructureSnapshot read.
        snapshot.observed_ms = self.now_ms.saturating_sub(10).max(1);
        let boundary = snapshot.identity_boundary.as_mut().unwrap();
        boundary.namespace = self.file_source_namespace.clone();
        boundary.generation = sequence;
        let process = self.file_registration.process_identity();
        snapshot.app = AppIdentity {
            bundle_id: "com.apple.TextEdit".into(),
            name: "TextEdit".into(),
            pid: process.pid,
        };
        for window in &mut snapshot.windows {
            window.owner_bundle_id = "com.apple.TextEdit".into();
        }
        snapshot.global_focus.app = ObservationFact::Known {
            value: snapshot.app.clone(),
        };
        if let Some(context) = snapshot.window_context.as_mut() {
            context.session_epoch = snapshot.session_epoch;
            context.process = process.clone();
            context.verified_source_sequence = sequence;
            context.verified_observed_ms = snapshot.observed_ms;
            context.source_session_id = self.file_source_session_id.clone();
        }
        snapshot.owned_untitled_document_evidence = None;
        let evidence =
            file_backed_evidence(&self.file_registration, &snapshot, snapshot.observed_ms);
        snapshot.owned_document_evidence = Some(Box::new(evidence));
        sanitize_owned_document_only_snapshot(&mut snapshot);
        snapshot.validate().unwrap();
        self.promoted_snapshot = Some(snapshot.clone());
        self.last_file_source_summary = Some(file_backed_snapshot_summary(&snapshot));
        snapshot
    }

    fn reopened_file_backed_snapshot(&mut self) -> StructureSnapshot {
        if self.reopened_source_fault == ReopenedSourceFault::OldSession {
            let snapshot = self
                .promoted_snapshot
                .clone()
                .expect("the stale-source fixture replays the exact prior promotion read");
            self.last_reopened_source_epoch = Some(snapshot.session_epoch);
            self.last_reopened_source_namespace = snapshot
                .owned_document_evidence
                .as_deref()
                .map(|evidence| evidence.provenance.identity_boundary.namespace.clone());
            self.last_reopened_source_clock_domain = Some(snapshot.clock_domain.clone());
            self.last_reopened_source_process = snapshot
                .owned_document_evidence
                .as_deref()
                .map(|evidence| evidence.process.clone());
            self.last_file_source_summary = Some(file_backed_snapshot_summary(&snapshot));
            return snapshot;
        }
        let registration = self
            .reopened_registration
            .clone()
            .expect("Main completion installs a reopened registration");
        let expected_epoch = self
            .reopened_device_session_epoch
            .expect("Main completion pins the reopened Device session");
        let clock_domain = self
            .reopened_clock_domain
            .clone()
            .expect("Main completion pins the reopened clock domain");
        let sequence = self.reopened_source_sequence;
        self.reopened_source_sequence += 1;
        let mut snapshot = self.source_template.clone();
        snapshot.snapshot_id = RequestId::new(format!("first-save-reopened-{sequence}")).unwrap();
        snapshot.session_epoch = expected_epoch;
        snapshot.surface = SurfaceRef {
            id: "main".into(),
            epoch: snapshot.session_epoch,
        };
        snapshot.clock_domain = clock_domain;
        if self.reopened_source_fault == ReopenedSourceFault::OldClockDomain {
            // Keep the new session, process, and namespace, but replay the
            // promoted session's clock as a deliberate stale-clock proof.
            snapshot.clock_domain = self.file_clock_domain.clone();
        }
        snapshot.source_sequence = sequence;
        snapshot.observed_ms = self.now_ms.saturating_sub(10).max(1);
        let boundary = snapshot.identity_boundary.as_mut().unwrap();
        boundary.namespace = self
            .reopened_source_namespace
            .clone()
            .expect("Main completion creates a distinct Source namespace");
        boundary.generation = sequence;
        snapshot.app = AppIdentity {
            bundle_id: "com.apple.TextEdit".into(),
            name: "TextEdit".into(),
            pid: registration.pid,
        };
        for window in &mut snapshot.windows {
            window.owner_bundle_id = "com.apple.TextEdit".into();
        }
        snapshot.global_focus.app = ObservationFact::Known {
            value: snapshot.app.clone(),
        };
        if let Some(context) = snapshot.window_context.as_mut() {
            context.session_epoch = snapshot.session_epoch;
            context.process = registration.process_identity();
            context.verified_source_sequence = sequence;
            context.verified_observed_ms = snapshot.observed_ms;
            context.source_session_id = self
                .reopened_source_session_id
                .clone()
                .expect("Main completion creates a distinct Source session");
        }
        snapshot.owned_untitled_document_evidence = None;
        let mut evidence = file_backed_evidence(&registration, &snapshot, snapshot.observed_ms);
        if self.reopened_source_fault == ReopenedSourceFault::WrongContent
            && let Some(readback) = evidence.value_readback.as_mut()
        {
            readback.sha256 = "f".repeat(64);
        }
        snapshot.owned_document_evidence = Some(Box::new(evidence));
        sanitize_owned_document_only_snapshot(&mut snapshot);
        snapshot.validate().unwrap();
        self.last_reopened_source_epoch = Some(snapshot.session_epoch);
        self.last_reopened_source_namespace = snapshot
            .owned_document_evidence
            .as_deref()
            .map(|evidence| evidence.provenance.identity_boundary.namespace.clone());
        self.last_reopened_source_clock_domain = Some(snapshot.clock_domain.clone());
        self.last_reopened_source_process = snapshot
            .owned_document_evidence
            .as_deref()
            .map(|evidence| evidence.process.clone());
        self.last_file_source_summary = Some(file_backed_snapshot_summary(&snapshot));
        snapshot
    }

    fn untitled_refresh_snapshot(&mut self) -> StructureSnapshot {
        let sequence = self.next_source_sequence;
        self.next_source_sequence += 1;
        let mut snapshot = self.source_template.clone();
        snapshot.snapshot_id = RequestId::new(format!("first-save-untitled-{sequence}")).unwrap();
        snapshot.source_sequence = sequence;
        snapshot.observed_ms = self.now_ms.saturating_sub(25).max(1);
        if let Some(context) = snapshot.window_context.as_mut() {
            context.session_epoch = snapshot.session_epoch;
            context.verified_source_sequence = sequence;
            context.verified_observed_ms = snapshot.observed_ms;
        }
        let snapshot_id = snapshot.snapshot_id.clone();
        let observed_ms = snapshot.observed_ms;
        let identity_boundary = snapshot.identity_boundary.clone().unwrap();
        let clock_domain = snapshot.clock_domain.clone();
        let evidence = snapshot
            .owned_untitled_document_evidence
            .as_mut()
            .expect("pre-promotion Source refresh retains the registered untitled receiver");
        evidence.provenance.snapshot_id = snapshot_id;
        evidence.provenance.source_sequence = sequence;
        evidence.provenance.observed_ms = observed_ms;
        evidence.provenance.valid_until_ms = observed_ms.saturating_add(5_000);
        evidence.provenance.identity_boundary = identity_boundary;
        evidence.provenance.clock_domain = clock_domain;
        evidence.ax_document.before.observed_ms = observed_ms.saturating_add(5);
        evidence.ax_document.after.observed_ms = observed_ms.saturating_add(10);
        evidence.marked_range_before.observed_ms = observed_ms.saturating_add(15);
        evidence.marked_range_after.observed_ms = observed_ms.saturating_add(20);
        snapshot.validate().unwrap();
        snapshot
    }

    fn diagnostic_state(&self) -> String {
        let attempt_summary = {
            let connection = self.engine.storage().read();
            let mut statement = connection
                .prepare(
                    "SELECT attempt_id, skill, subgoal, state, root_epoch, task_revision, plan_revision, quota_actions, quota_observations, intent_id FROM attempts ORDER BY activation_seq",
                )
                .unwrap();
            let rows = statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, i64>(7)?,
                        row.get::<_, i64>(8)?,
                        row.get::<_, Option<String>>(9)?,
                    ))
                })
                .unwrap();
            rows.map(|row| format!("{:?}", row.unwrap()))
                .collect::<Vec<_>>()
        };
        format!(
            "root_state={:?}; last_finished={:?}; root_view={:#?}; ui_projection={:#?}; timeline={:#?}; attempts={:?}; source_template=(snapshot={}, session_epoch={}, source_sequence={}, clock_domain={}, identity_boundary={:?}, window_context={:#?}); promoted_source_contract=(session_id={}, namespace={}, clock_domain={}, epoch={}); reopened_source_contract=(session_id={:?}, namespace={:?}, clock_domain={:?}, epoch={:?}); stage_reads={}; submissions={:?}; device_commands={:?}; held_dependency_replies={}; audits={:?}; last_receipt={:?}; post_promotion_source_reads={}; reopened_source_reads={}; last_file_source_summary={:#?}; promotion_count={}; revisit_count={}",
            self.engine.root_state(),
            self.engine.last_finished(),
            self.engine.view(),
            self.ui,
            self.engine.timeline().collect::<Vec<_>>(),
            attempt_summary,
            self.source_template.snapshot_id,
            self.source_template.session_epoch,
            self.source_template.source_sequence,
            self.source_template.clock_domain,
            self.source_template.identity_boundary,
            self.source_template.window_context,
            self.file_source_session_id,
            self.file_source_namespace,
            self.file_clock_domain,
            self.file_session_epoch,
            self.reopened_source_session_id,
            self.reopened_source_namespace,
            self.reopened_clock_domain,
            self.reopened_device_session_epoch,
            self.stage_reads,
            self.backend_log
                .borrow()
                .submissions
                .iter()
                .map(|row| row.stage)
                .collect::<Vec<_>>(),
            self.device_commands,
            self.held_dependency_replies.len(),
            self.audit_barriers,
            self.last_receipt,
            self.post_promotion_source_reads,
            self.reopened_source_reads,
            self.last_file_source_summary,
            self.promotion_challenges.len(),
            self.revisit_challenges.len(),
        )
    }

    fn root_completed(&self) -> bool {
        self.engine
            .view()
            .is_some_and(|view| view.state == RootState::Completed)
            || self.engine.last_finished() == Some(RootState::Completed)
    }

    fn release_held_stage_read(&mut self) {
        let pending = self
            .pending_stage_read
            .take()
            .expect("the test held the first typed Source read");
        let mut queue = VecDeque::new();
        self.ack_source_read(pending.generation, &mut queue);
        self.advance(50);
        let proof = self.stage_proof(&pending.scope, pending.stage);
        queue.extend(self.engine.handle(
            self.now_ms,
            Input::OwnedFirstSaveSourceEvent(Box::new(OwnedFirstSaveSourceEvent::Stage(Box::new(
                proof,
            )))),
        ));
        self.drain(queue.into());
    }

    fn audit_late_receipt(&mut self) {
        let (root_task_id, receipt) = self
            .late_receipt
            .take()
            .expect("Main failure left one actual Device receipt for a late audit");
        self.submit_receipt_audit(root_task_id, receipt);
    }

    fn submit_receipt_audit(&mut self, root_task_id: RootTaskId, receipt: Receipt) {
        let outputs = self.engine.handle(
            self.now_ms,
            Input::OwnedFirstSaveReceiptAudit {
                root_task_id,
                receipt: Box::new(receipt),
            },
        );
        assert!(
            !outputs
                .iter()
                .any(|output| matches!(output, Output::Device { .. } | Output::Source { .. }))
        );
        self.drain(outputs);
    }

    fn deliver_revisit_ready(
        &mut self,
        completion: OwnedRevisitCompletion,
        manifest: CapabilityManifest,
    ) {
        let outputs = self.engine.handle(
            self.now_ms,
            Input::OwnedFirstSaveRevisitReady {
                completion: Box::new(completion),
                manifest: Box::new(manifest),
            },
        );
        self.drain(outputs);
    }

    fn fail_revisit_control(&mut self) {
        self.feed(Input::OwnedFirstSaveControlFailed {
            reason: "synthetic Main close/reopen failed".into(),
        });
    }
}

fn textedit_profile() -> FrozenTaskProfile {
    FrozenTaskProfile {
        catalog_id: "1".repeat(64),
        selector: "2".repeat(64),
        source_freeze_sha256: "3".repeat(64),
        source_request_sha256: "4".repeat(64),
        goals_sha256: "5".repeat(64),
        suite: "textedit".into(),
        task_id: "TEXTEDIT-01".into(),
        seed: 1,
    }
}

fn first_save_plan(user_text: &str, output_directory: &str) -> PlanProposal {
    let scope =
        AllowedOwnedDocumentScope::for_profile(&textedit_profile(), output_directory).unwrap();
    let target = TargetSpec {
        semantic_target: SemanticTargetRef::new("owned-textedit-document").unwrap(),
        label: scope.file_name,
        group: None,
        role_hint: Some("AXTextArea".into()),
        row: None,
    };
    let requested = user_text
        .split_once("Create a plain text document with this exact content: ")
        .map(|(_, content)| content)
        .unwrap_or(REQUESTED_TEXT);
    PlanProposal {
        goal_draft: Some(GoalDraft {
            app: "com.apple.TextEdit".into(),
            account: None,
            target: target.clone(),
            desired: ExpectedValue::Text {
                value: requested.to_owned(),
            },
            confirmation_scope: ConfirmationScope::UiRevisit,
            max_effect_class: EffectClass::ReversibleEdit,
        }),
        bundle: PlanBundle {
            subgoals: vec![Subgoal {
                id: "first-save".into(),
                description: "Create the new TextEdit document through typed Save As".into(),
                skill: "ui.owned_first_save".into(),
                target: Some(target.semantic_target),
                expects: vec!["owned_first_save".into()],
                scroll: None,
                select: None,
            }],
            dependencies: vec![],
            required_observations: vec![],
            expected_effects: vec!["owned_first_save".into()],
            recovery_branches: vec![],
            termination: vec!["goal.required".into()],
        },
    }
}

fn untitled_source_snapshot(
    output_directory: &str,
) -> (StructureSnapshot, OwnedUntitledDocumentRegistration) {
    let mut snapshot: StructureSnapshot = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../contracts/desktop-v1/native-binding/scoped-window-synthetic.json"
    )))
    .unwrap();
    snapshot.app.bundle_id = "com.apple.TextEdit".into();
    snapshot.app.name = "TextEdit".into();
    snapshot.global_focus.app = ObservationFact::Known {
        value: snapshot.app.clone(),
    };
    for window in &mut snapshot.windows {
        window.owner_bundle_id = "com.apple.TextEdit".into();
    }
    let context = snapshot.window_context.as_mut().unwrap();
    context.session_epoch = snapshot.session_epoch;
    context.verified_source_sequence = snapshot.source_sequence;
    context.verified_observed_ms = snapshot.observed_ms;
    let process = context.process.clone();
    let window_id = context.origin_window_id.clone();
    let window = snapshot
        .windows
        .iter()
        .find(|window| window.window_id == window_id)
        .unwrap()
        .clone();
    let window_ref = snapshot
        .objects
        .iter()
        .find(|object| object.role == "AXWindow" && object.window_id == window_id)
        .map(|object| object.instance_ref.clone())
        .unwrap_or_else(|| ObjectRef::new("textedit-window-object").unwrap());
    let identity_boundary = snapshot.identity_boundary.clone().unwrap();
    let registration = OwnedUntitledDocumentRegistration {
        kind: "untitled_textedit_v1".into(),
        version: 1,
        registration_id: "11111111-1111-4111-8111-111111111111".into(),
        task_id: "TEXTEDIT-01".into(),
        pid: process.pid,
        start_seconds: process.start_seconds,
        start_micros: process.start_micros,
        executable_path: "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit".into(),
        bundle_id: "com.apple.TextEdit".into(),
        output_directory: output_directory.into(),
        document_name: "cu-mvp-textedit-01.txt".into(),
        directory_dev: 18,
        directory_ino: 42,
        target_file_absent: true,
        issued_unix_ms: UNIX_NOW_MS,
    };
    let receiver_ref = ObjectRef::new("textedit-receiver-object").unwrap();
    let scroll_ref = ObjectRef::new("textedit-scroll-object").unwrap();
    let receiver_frame = Rect {
        x: window.frame.x + 20.0,
        y: window.frame.y + 30.0,
        width: (window.frame.width - 40.0).max(1.0),
        height: (window.frame.height - 60.0).max(1.0),
    };
    let observed_ms = snapshot.observed_ms.saturating_sub(25).max(1);
    let valid_until_ms = snapshot.observed_ms.saturating_add(5_000);
    let receiver = OwnedUntitledDocumentReceiverEvidence {
        registration_id: registration.registration_id.clone(),
        task_id: registration.task_id.clone(),
        profile: OwnedUntitledDocumentProfile::OwnedUntitledTextEditReceiverV1,
        provenance: OwnedDocumentSourceProvenance {
            identity_boundary,
            snapshot_id: snapshot.snapshot_id.clone(),
            source_sequence: snapshot.source_sequence,
            observed_ms,
            valid_until_ms,
            clock_domain: snapshot.clock_domain.clone(),
        },
        process,
        window_id: window_id.clone(),
        window_object_ref: window_ref.clone(),
        window_frame: window.frame,
        actual_object_ref: receiver_ref.clone(),
        receiver_frame,
        application_focused_object_ref: receiver_ref.clone(),
        system_focused_object_ref: receiver_ref.clone(),
        ancestry: vec![
            OwnedDocumentAncestor {
                object_ref: scroll_ref,
                role: "AXScrollArea".into(),
            },
            OwnedDocumentAncestor {
                object_ref: window_ref,
                role: "AXWindow".into(),
            },
        ],
        owned_window_count: 1,
        eligible_receiver_count: 1,
        scope_complete: true,
        profile_eligible: true,
        marked_range_stable_unmarked: true,
        observer_state: OwnedScopeObserverState::Continuous,
        secure: false,
        ax_document: UntitledDocumentAttributeEvidence {
            before: UntitledDocumentAttributeRead {
                status: UntitledDocumentAttributeStatus::NoValue { code: -25212 },
                observed_ms: observed_ms + 5,
                timely: true,
            },
            after: UntitledDocumentAttributeRead {
                status: UntitledDocumentAttributeStatus::Unsupported { code: -25205 },
                observed_ms: observed_ms + 10,
                timely: true,
            },
        },
        role: AxPropertyObservation::Value {
            value: "AXTextArea".into(),
        },
        subrole: AxPropertyObservation::Value {
            value: String::new(),
        },
        enabled: AxPropertyObservation::Value { value: true },
        focused: AxPropertyObservation::Value { value: true },
        value_settable: AxPropertyObservation::Value { value: true },
        marked_range_before: MarkedRangeRead {
            receiver_object_ref: receiver_ref.clone(),
            receiver_same_cf_as_actual_object_ref: true,
            observed_ms: observed_ms + 15,
            observation: AxPropertyObservation::Value {
                value: MarkedTextRange {
                    location: 0,
                    length: 0,
                },
            },
        },
        marked_range_after: MarkedRangeRead {
            receiver_object_ref: receiver_ref,
            receiver_same_cf_as_actual_object_ref: true,
            observed_ms: observed_ms + 20,
            observation: AxPropertyObservation::Value {
                value: MarkedTextRange {
                    location: 0,
                    length: 0,
                },
            },
        },
    };
    registration.validate_identity().unwrap();
    snapshot.owned_untitled_document_evidence = Some(Box::new(receiver));
    snapshot.validate().unwrap();
    (snapshot, registration)
}

fn file_registration(
    registration: &OwnedUntitledDocumentRegistration,
    contents: &str,
) -> OwnedDocumentRegistration {
    let (document_sha256, _) = requested_content_commitment(contents).unwrap();
    OwnedDocumentRegistration {
        version: 1,
        registration_id: "22222222-2222-4222-8222-222222222222".into(),
        pid: registration.pid,
        start_seconds: registration.start_seconds,
        start_micros: registration.start_micros,
        executable_path: registration.executable_path.clone(),
        bundle_id: registration.bundle_id.clone(),
        document_path: format!(
            "{}/{}",
            registration.output_directory, registration.document_name
        ),
        document_sha256,
        document_dev: registration.directory_dev,
        document_ino: registration.directory_ino + 1,
        directory_dev: registration.directory_dev,
        directory_ino: registration.directory_ino,
        issued_unix_ms: UNIX_NOW_MS + 1,
    }
}

fn test_file_version(path: &Path, expected_sha256: &str) -> OwnedRevisitFileVersion {
    #[cfg(unix)]
    {
        let contents = std::fs::read(path).expect("the committed local fixture file exists");
        let contents = std::str::from_utf8(&contents).expect("the local fixture file is UTF-8");
        let (sha256, byte_length) = requested_content_commitment(contents).unwrap();
        assert_eq!(
            sha256, expected_sha256,
            "the fixture file has the committed content"
        );
        let metadata = std::fs::metadata(path).expect("read local fixture file lineage");
        let timestamp_ns = |seconds: i64, nanoseconds: i64| {
            let value = i128::from(seconds) * 1_000_000_000 + i128::from(nanoseconds);
            assert!(value >= 0, "fixture timestamps must be post-epoch");
            value.to_string()
        };
        OwnedRevisitFileVersion {
            dev: metadata.dev(),
            ino: metadata.ino(),
            size: byte_length,
            sha256,
            mtime_ns: timestamp_ns(metadata.mtime(), metadata.mtime_nsec()),
            ctime_ns: timestamp_ns(metadata.ctime(), metadata.ctime_nsec()),
        }
    }
    #[cfg(not(unix))]
    panic!("the local TextEdit audit fixture requires Unix file identities")
}

fn capability_manifest(identity: DeviceIdentity, available: bool) -> CapabilityManifest {
    let domains = ExecutionDomain::ALL
        .into_iter()
        .map(|domain| {
            let actions = if available && domain == ExecutionDomain::ForegroundNative {
                vec![
                    DomainAction::NativePointer,
                    DomainAction::NativeKeyboard,
                    DomainAction::NativeScroll,
                    DomainAction::WindowActivation,
                    DomainAction::ForegroundAx,
                ]
            } else {
                Vec::new()
            };
            ExecutionDomainCapability {
                domain,
                state: if actions.is_empty() {
                    CapabilityState::Unavailable
                } else {
                    CapabilityState::Available
                },
                actions,
            }
        })
        .collect();
    CapabilityManifest {
        identity,
        backend: BackendKind::Macos,
        execution_domain: ExecutionDomain::ForegroundNative,
        policy: PrimitivePolicy::AtomicOnly,
        human_input: if available {
            CapabilityState::Available
        } else {
            CapabilityState::Unavailable
        },
        hit_test: if available {
            CapabilityState::Available
        } else {
            CapabilityState::Unavailable
        },
        input: if available {
            CapabilityState::Available
        } else {
            CapabilityState::Unavailable
        },
        domains,
        max_uninterruptible_ms: if available { 100 } else { 0 },
    }
}

fn source_read(
    scope: &OwnedFirstSaveScope,
    sequence: u64,
    observed_ms: u64,
    source_session_id: &str,
    clock_domain: &str,
    boundary: &SourceIdentityBoundary,
) -> OwnedFirstSaveReadIdentity {
    OwnedFirstSaveReadIdentity {
        source_session_id: source_session_id.into(),
        session_epoch: scope.session_epoch,
        snapshot_id: RequestId::new(format!("first-save-source-{sequence}")).unwrap(),
        clock_domain: clock_domain.into(),
        identity_boundary: boundary.clone(),
        source_sequence: sequence,
        observed_ms,
        valid_until_ms: observed_ms.saturating_add(5_000),
    }
}

fn first_save_format() -> OwnedFirstSaveDocumentFormatEvidence {
    OwnedFirstSaveDocumentFormatEvidence {
        document_format: OwnedFirstSaveDocumentFormat::PlainText,
        format_menu_census_complete: true,
        enabled_make_rich_text_item_count: 1,
        make_plain_text_item_count: 0,
    }
}

fn first_save_receiver(
    scope: &OwnedFirstSaveScope,
    read: &OwnedFirstSaveReadIdentity,
) -> OwnedUntitledDocumentReceiverEvidence {
    let receiver_ref = ObjectRef::new("first-save-receiver").unwrap();
    let window_ref = ObjectRef::new("first-save-window").unwrap();
    let scroll_ref = ObjectRef::new("first-save-scroll").unwrap();
    let observed_ms = read.observed_ms;
    OwnedUntitledDocumentReceiverEvidence {
        registration_id: scope.untitled_registration_id.clone(),
        task_id: scope.task_id.clone(),
        profile: OwnedUntitledDocumentProfile::OwnedUntitledTextEditReceiverV1,
        provenance: OwnedDocumentSourceProvenance {
            identity_boundary: read.identity_boundary.clone(),
            snapshot_id: read.snapshot_id.clone(),
            source_sequence: read.source_sequence,
            observed_ms,
            valid_until_ms: read.valid_until_ms,
            clock_domain: read.clock_domain.clone(),
        },
        process: scope.owner_process.clone(),
        window_id: scope.owner_window_id.clone(),
        window_object_ref: window_ref.clone(),
        window_frame: Rect {
            x: 0.0,
            y: 0.0,
            width: 800.0,
            height: 600.0,
        },
        actual_object_ref: receiver_ref.clone(),
        receiver_frame: Rect {
            x: 10.0,
            y: 10.0,
            width: 780.0,
            height: 500.0,
        },
        application_focused_object_ref: receiver_ref.clone(),
        system_focused_object_ref: receiver_ref.clone(),
        ancestry: vec![
            OwnedDocumentAncestor {
                object_ref: scroll_ref,
                role: "AXScrollArea".into(),
            },
            OwnedDocumentAncestor {
                object_ref: window_ref,
                role: "AXWindow".into(),
            },
        ],
        owned_window_count: 1,
        eligible_receiver_count: 1,
        scope_complete: true,
        profile_eligible: true,
        marked_range_stable_unmarked: true,
        observer_state: OwnedScopeObserverState::Continuous,
        secure: false,
        ax_document: UntitledDocumentAttributeEvidence {
            before: UntitledDocumentAttributeRead {
                status: UntitledDocumentAttributeStatus::NoValue { code: -25212 },
                observed_ms: observed_ms + 5,
                timely: true,
            },
            after: UntitledDocumentAttributeRead {
                status: UntitledDocumentAttributeStatus::Unsupported { code: -25205 },
                observed_ms: observed_ms + 10,
                timely: true,
            },
        },
        role: AxPropertyObservation::Value {
            value: "AXTextArea".into(),
        },
        subrole: AxPropertyObservation::Value {
            value: String::new(),
        },
        enabled: AxPropertyObservation::Value { value: true },
        focused: AxPropertyObservation::Value { value: true },
        value_settable: AxPropertyObservation::Value { value: true },
        marked_range_before: MarkedRangeRead {
            receiver_object_ref: receiver_ref.clone(),
            receiver_same_cf_as_actual_object_ref: true,
            observed_ms: observed_ms + 15,
            observation: AxPropertyObservation::Value {
                value: MarkedTextRange {
                    location: 0,
                    length: 0,
                },
            },
        },
        marked_range_after: MarkedRangeRead {
            receiver_object_ref: receiver_ref,
            receiver_same_cf_as_actual_object_ref: true,
            observed_ms: observed_ms + 20,
            observation: AxPropertyObservation::Value {
                value: MarkedTextRange {
                    location: 0,
                    length: 0,
                },
            },
        },
    }
}

fn linked_panel(scope: &OwnedFirstSaveScope) -> OwnedFirstSaveLinkedPanelEvidence {
    OwnedFirstSaveLinkedPanelEvidence {
        owner_process: scope.owner_process.clone(),
        owner_window_id: scope.owner_window_id.clone(),
        panel_process: KernelProcessIdentity {
            pid: 99,
            start_seconds: 1_700_000_001,
            start_micros: 123_456,
        },
        panel_window_id: "save-panel-99".into(),
        panel_parent_window_id: scope.owner_window_id.clone(),
        owner_sheet_window_ids: vec!["save-panel-99".into()],
        application_focused_window_id: "save-panel-99".into(),
        system_focused_window_id: "save-panel-99".into(),
        census_complete: true,
        plain_text: true,
    }
}

fn stage_target(
    scope: &OwnedFirstSaveScope,
    stage: OwnedFirstSaveStage,
    sequence: u64,
) -> OwnedFirstSaveActionTargetEvidence {
    let (role, ax_role, identifier, label, value_settable, press_action, parent_role) = match stage
    {
        OwnedFirstSaveStage::EditReceiver => (
            OwnedFirstSaveActionTargetRole::TextReceiver,
            "AXTextArea",
            None,
            None,
            true,
            false,
            "AXScrollArea",
        ),
        OwnedFirstSaveStage::OpenSavePanel => (
            OwnedFirstSaveActionTargetRole::SaveAsMenuItem,
            "AXMenuItem",
            Some("save-as-menu-item".into()),
            Some("Save As…".into()),
            false,
            true,
            "AXMenu",
        ),
        OwnedFirstSaveStage::SetDirectory => (
            OwnedFirstSaveActionTargetRole::SavePanelDirectoryField,
            "AXTextField",
            Some("save-panel.directory".into()),
            Some("Where".into()),
            true,
            false,
            "AXSheet",
        ),
        OwnedFirstSaveStage::SetFilename => (
            OwnedFirstSaveActionTargetRole::SavePanelFilenameField,
            "AXTextField",
            Some("save-panel.filename".into()),
            Some("Save As".into()),
            true,
            false,
            "AXSheet",
        ),
        OwnedFirstSaveStage::CommitSave => (
            OwnedFirstSaveActionTargetRole::SavePanelSaveButton,
            "AXButton",
            Some("save-panel.save".into()),
            Some("Save".into()),
            false,
            true,
            "AXSheet",
        ),
    };
    let target_ref = if stage == OwnedFirstSaveStage::EditReceiver {
        ObjectRef::new("first-save-receiver").unwrap()
    } else {
        ObjectRef::new(format!("first-save-target-{sequence}")).unwrap()
    };
    let parent_ref = if stage == OwnedFirstSaveStage::EditReceiver {
        ObjectRef::new("first-save-scroll").unwrap()
    } else {
        ObjectRef::new(format!("first-save-parent-{sequence}")).unwrap()
    };
    let frame = if stage == OwnedFirstSaveStage::EditReceiver {
        Rect {
            x: 10.0,
            y: 10.0,
            width: 780.0,
            height: 500.0,
        }
    } else {
        Rect {
            x: 10.0,
            y: 10.0,
            width: 120.0,
            height: 24.0,
        }
    };
    let child = OwnedFirstSaveTargetChild {
        object_ref: target_ref.clone(),
        role: ax_role.into(),
        identifier: identifier.clone(),
        label: label.clone(),
        frame,
    };
    OwnedFirstSaveActionTargetEvidence {
        object_ref: target_ref,
        parent_object_ref: parent_ref,
        containing_window_id: if matches!(
            stage,
            OwnedFirstSaveStage::SetDirectory
                | OwnedFirstSaveStage::SetFilename
                | OwnedFirstSaveStage::CommitSave
        ) {
            "save-panel-99".into()
        } else {
            scope.owner_window_id.clone()
        },
        parent_role: parent_role.into(),
        role,
        identifier,
        label,
        frame,
        parent_children: vec![child],
        target_child_index: 0,
        parent_census_complete: true,
        enabled: true,
        secure: false,
        value_settable,
        press_action,
    }
}

fn stage_proof(
    scope: &OwnedFirstSaveScope,
    stage: OwnedFirstSaveStage,
    sequence: u64,
    observed_ms: u64,
    source_session_id: &str,
    clock_domain: &str,
) -> OwnedFirstSaveSourceProof {
    let boundary = SourceIdentityBoundary {
        namespace: "d80e35d2-2873-4baa-992a-8c8fb113d042".into(),
        generation: 2,
    };
    let read = source_read(
        scope,
        sequence,
        observed_ms,
        source_session_id,
        clock_domain,
        &boundary,
    );
    let fact = match stage {
        OwnedFirstSaveStage::EditReceiver => OwnedFirstSaveSourceFact::UntitledReceiver {
            receiver: Box::new(first_save_receiver(scope, &read)),
            plain_text: true,
        },
        OwnedFirstSaveStage::OpenSavePanel => {
            let receiver = first_save_receiver(scope, &read);
            OwnedFirstSaveSourceFact::EditedReceiver {
                value_readback: OwnedFirstSaveValueReadback {
                    receiver_object_ref: receiver.actual_object_ref.clone(),
                    receiver_same_cf_as_actual_object_ref: true,
                    value_sha256: scope.requested_content_sha256.clone(),
                    value_byte_count: scope.requested_content_byte_count,
                    observed_ms: observed_ms + 20,
                },
                receiver: Box::new(receiver),
                plain_text: true,
            }
        }
        OwnedFirstSaveStage::SetDirectory => OwnedFirstSaveSourceFact::SavePanel {
            panel: Box::new(linked_panel(scope)),
        },
        OwnedFirstSaveStage::SetFilename => OwnedFirstSaveSourceFact::DirectorySelected {
            panel: Box::new(linked_panel(scope)),
            observed_directory_sha256: scope.target_directory_sha256.clone(),
            plain_text: true,
        },
        OwnedFirstSaveStage::CommitSave => OwnedFirstSaveSourceFact::TargetSelected {
            panel: Box::new(linked_panel(scope)),
            observed_target_path_sha256: scope.target_path_sha256.clone(),
            plain_text: true,
        },
    };
    OwnedFirstSaveSourceProof {
        scope: scope.clone(),
        stage,
        read,
        target_ref: stage.target_ref().into(),
        document_format: first_save_format(),
        action_target: stage_target(scope, stage, sequence),
        fact,
    }
}

fn saved_document_proof(
    scope: &OwnedFirstSaveScope,
    sequence: u64,
    observed_ms: u64,
    source_session_id: &str,
    clock_domain: &str,
) -> OwnedFirstSaveSavedDocumentProof {
    let boundary = SourceIdentityBoundary {
        namespace: "d80e35d2-2873-4baa-992a-8c8fb113d042".into(),
        generation: 2,
    };
    let receiver_ref = ObjectRef::new("first-save-receiver").unwrap();
    OwnedFirstSaveSavedDocumentProof {
        scope: scope.clone(),
        source_session_id: source_session_id.into(),
        session_epoch: scope.session_epoch,
        snapshot_id: RequestId::new(format!("first-save-source-{sequence}")).unwrap(),
        clock_domain: clock_domain.into(),
        identity_boundary: boundary,
        source_sequence: sequence,
        observed_ms,
        valid_until_ms: observed_ms.saturating_add(5_000),
        owner_process: scope.owner_process.clone(),
        owner_window_id: scope.owner_window_id.clone(),
        document_format: first_save_format(),
        no_active_save_panel: true,
        receiver_object_ref: receiver_ref.clone(),
        ax_document_path_sha256_before: scope.target_path_sha256.clone(),
        ax_document_path_sha256_after: scope.target_path_sha256.clone(),
        ax_document_read_before_ms: observed_ms + 1,
        ax_document_read_after_ms: observed_ms + 4,
        value_sha256: scope.requested_content_sha256.clone(),
        value_byte_count: scope.requested_content_byte_count,
        value_observed_ms: observed_ms + 2,
        application_focused_object_ref: receiver_ref.clone(),
        system_focused_object_ref: receiver_ref,
        scope_complete: true,
        observer_state: OwnedScopeObserverState::Continuous,
        secure: false,
    }
}

fn file_backed_evidence(
    registration: &OwnedDocumentRegistration,
    snapshot: &StructureSnapshot,
    observed_ms: u64,
) -> OwnedDocumentReceiverEvidence {
    let process = registration.process_identity();
    let window_context = snapshot.window_context.as_ref().unwrap();
    let window = snapshot
        .windows
        .iter()
        .find(|window| window.window_id == window_context.origin_window_id)
        .unwrap();
    let window_ref = snapshot
        .objects
        .iter()
        .find(|object| object.role == "AXWindow" && object.window_id == window.window_id)
        .map(|object| object.instance_ref.clone())
        .unwrap_or_else(|| ObjectRef::new("promoted-document-window").unwrap());
    let receiver_ref = ObjectRef::new("promoted-document-receiver").unwrap();
    let scroll_ref = ObjectRef::new("promoted-document-scroll").unwrap();
    let receiver_frame = Rect {
        x: window.frame.x + 20.0,
        y: window.frame.y + 30.0,
        width: (window.frame.width - 40.0).max(1.0),
        height: (window.frame.height - 60.0).max(1.0),
    };
    let valid_until_ms = observed_ms.saturating_add(5_000);
    let provenance = OwnedDocumentSourceProvenance {
        identity_boundary: snapshot.identity_boundary.clone().unwrap(),
        snapshot_id: snapshot.snapshot_id.clone(),
        source_sequence: snapshot.source_sequence,
        observed_ms,
        valid_until_ms,
        clock_domain: snapshot.clock_domain.clone(),
    };
    let read = |at_ms| DocumentBindingRead {
        status: DocumentReadStatus::Value,
        api_code: Some(0),
        cf_type_id: Some(1),
        observed_ms: at_ms,
        timely: true,
        registered_path_matches: true,
    };
    OwnedDocumentReceiverEvidence {
        registration_id: registration.registration_id.clone(),
        profile: OwnedDocumentProfile::OwnedPlainTextValueSetterV1,
        provenance,
        process,
        window_id: window.window_id.clone(),
        window_object_ref: window_ref.clone(),
        window_frame: window.frame,
        actual_object_ref: receiver_ref.clone(),
        receiver_frame,
        application_focused_object_ref: receiver_ref.clone(),
        system_focused_object_ref: receiver_ref.clone(),
        ancestry: vec![
            OwnedDocumentAncestor {
                object_ref: scroll_ref,
                role: "AXScrollArea".into(),
            },
            OwnedDocumentAncestor {
                object_ref: window_ref,
                role: "AXWindow".into(),
            },
        ],
        scope_complete: true,
        profile_eligible: true,
        marked_range_stable_unmarked: true,
        observer_state: OwnedScopeObserverState::Continuous,
        secure: false,
        document_binding_verified: true,
        document_binding: DocumentBindingEvidence {
            before: read(observed_ms + 1),
            after: read(observed_ms + 2),
        },
        title: AxPropertyObservation::Value {
            value: registration
                .document_path
                .rsplit('/')
                .next()
                .unwrap()
                .to_owned(),
        },
        role: AxPropertyObservation::Value {
            value: "AXTextArea".into(),
        },
        subrole: AxPropertyObservation::Value {
            value: String::new(),
        },
        enabled: AxPropertyObservation::Value { value: true },
        focused: AxPropertyObservation::Value { value: true },
        value_settable: AxPropertyObservation::Value { value: true },
        description: AxPropertyObservation::Unsupported { code: -25205 },
        marked_range_before: MarkedRangeRead {
            receiver_object_ref: receiver_ref.clone(),
            receiver_same_cf_as_actual_object_ref: true,
            observed_ms: observed_ms + 3,
            observation: AxPropertyObservation::Value {
                value: MarkedTextRange {
                    location: 0,
                    length: 0,
                },
            },
        },
        marked_range_after: MarkedRangeRead {
            receiver_object_ref: receiver_ref.clone(),
            receiver_same_cf_as_actual_object_ref: true,
            observed_ms: observed_ms + 4,
            observation: AxPropertyObservation::Value {
                value: MarkedTextRange {
                    location: 0,
                    length: 0,
                },
            },
        },
        value_readback: Some(OwnedDocumentValueReadback {
            receiver_object_ref: receiver_ref,
            receiver_same_cf_as_actual_object_ref: true,
            observed_ms: observed_ms + 5,
            sha256: registration.document_sha256.clone(),
            utf8_byte_count: REQUESTED_TEXT.len() as u32,
        }),
    }
}

fn sanitize_owned_document_only_snapshot(snapshot: &mut StructureSnapshot) {
    // The typed TextEdit receiver sidecar is the only useful evidence in this
    // read. Do not carry generic window facts from the unrelated synthetic AX
    // fixture, which would require its table-scope census and claim a broader
    // observation than this owned-document read actually made.
    snapshot.complete = false;
    snapshot.incomplete_reason = Some("unrelated generic AX content omitted".into());
    snapshot.frame_ref = None;
    snapshot.identity_boundary = None;
    snapshot.windows.clear();
    snapshot.objects.clear();
    snapshot.target_context = None;
    snapshot.menu_anchors.clear();
    snapshot.menu_context = None;
    snapshot.focus_context = None;
    snapshot.window_context = None;
    snapshot.modal_context = None;
    snapshot.modal_completion_context = None;
    snapshot.modal_parent_activation_context = None;
    snapshot.table_viewports.clear();
    snapshot.table_scope_search = None;
    snapshot.row_revisit = None;
    snapshot.global_focus.window_id = ObservationFact::Absent;
    snapshot.observer_coverage.state = SourceState::Unavailable;
    snapshot.observer_coverage.covered_objects = 0;
    snapshot.observer_coverage.read_scoped_objects = 0;
    snapshot.observer_coverage.failed_registrations = 0;
    snapshot.observer_coverage.failures.clear();
}

fn file_backed_snapshot_summary(snapshot: &StructureSnapshot) -> String {
    let owned_document = snapshot
        .owned_document_evidence
        .as_deref()
        .map(|evidence| {
            format!(
                "registration_id={}; profile={:?}; provenance={:?}; process={:?}; window_id={}; scope_complete={}; profile_eligible={}; marked_range_stable_unmarked={}; observer_state={:?}; secure={}; document_binding_verified={}; binding_before={:?}; binding_after={:?}; value_readback={:?}",
                evidence.registration_id,
                evidence.profile,
                evidence.provenance,
                evidence.process,
                evidence.window_id,
                evidence.scope_complete,
                evidence.profile_eligible,
                evidence.marked_range_stable_unmarked,
                evidence.observer_state,
                evidence.secure,
                evidence.document_binding_verified,
                evidence.document_binding.before,
                evidence.document_binding.after,
                evidence.value_readback.as_ref().map(|readback| (
                    readback.sha256.as_str(),
                    readback.utf8_byte_count,
                    readback.observed_ms,
                )),
            )
        })
        .unwrap_or_else(|| "missing".into());
    format!(
        "snapshot_id={}; session_epoch={}; surface={:?}; clock_domain={}; source_sequence={}; observed_ms={}; identity_boundary={:?}; app={:?}; window_context={:#?}; complete={}; observer_state={:?}; owned_document={}",
        snapshot.snapshot_id,
        snapshot.session_epoch,
        snapshot.surface,
        snapshot.clock_domain,
        snapshot.source_sequence,
        snapshot.observed_ms,
        snapshot.identity_boundary,
        snapshot.app,
        snapshot.window_context,
        snapshot.complete,
        snapshot.observer_coverage.state,
        owned_document,
    )
}

#[test]
fn ordinary_frozen_task_runs_typed_first_save_then_waits_for_fresh_file_backed_evidence() {
    let mut flow = Flow::new(None, SourceFault::None);
    flow.start();

    let submissions = flow.backend_log.borrow().submissions.clone();
    assert_eq!(
        submissions
            .iter()
            .map(|submission| submission.stage)
            .collect::<Vec<_>>(),
        OwnedFirstSaveStage::ORDERED,
        "the ordinary Attempt must execute each typed stage once and in contract order; {}",
        flow.diagnostic_state()
    );
    assert!(flow.promotion_challenges.len() == 1);
    assert_eq!(
        flow.revisit_challenges.len(),
        1,
        "the settled first-save milestone exposes one private reopen continuation; {}",
        flow.diagnostic_state()
    );
    assert!(
        matches!(
            flow.engine.root_state(),
            Some(RootState::Running) | Some(RootState::WaitingEvidence)
        ),
        "the first-save Attempt is one Root subgoal; the wider task must stay open; {}",
        flow.diagnostic_state()
    );
    assert!(flow.promoted);
    assert_eq!(
        flow.post_promotion_source_reads, 1,
        "promotion requires one fresh file-backed Source read before settling the Attempt"
    );
    let promoted_snapshot = flow
        .promoted_snapshot
        .as_ref()
        .expect("Main promotion starts a new file-backed Source session");
    assert_eq!(promoted_snapshot.session_epoch, flow.file_session_epoch);
    assert_eq!(promoted_snapshot.clock_domain, flow.file_clock_domain);
    assert_ne!(
        promoted_snapshot
            .owned_document_evidence
            .as_deref()
            .map(|evidence| evidence.provenance.identity_boundary.namespace.as_str()),
        flow.source_template
            .identity_boundary
            .as_ref()
            .map(|boundary| boundary.namespace.as_str())
    );
    assert!(promoted_snapshot.window_context.is_none());
    assert_ne!(
        Some(flow.file_source_session_id.as_str()),
        flow.source_template
            .window_context
            .as_ref()
            .map(|context| context.source_session_id.as_str())
    );
    assert_eq!(
        flow.engine.storage().read().query_row(
            "SELECT COUNT(*), MAX(skill), MAX(state), MAX(quota_actions), MAX(quota_observations) FROM attempts",
            [],
            |row| Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
            )),
        ).unwrap(),
        (1, "ui.owned_first_save".to_owned(), "settled".to_owned(), 5, 7),
        "the first-save Attempt settles only after Main promotion and a fresh file-backed read; {}",
        flow.diagnostic_state()
    );
    assert_eq!(
        flow.device_commands
            .iter()
            .filter(|command| command.as_str() == "owned_first_save")
            .count(),
        5
    );
    assert_eq!(flow.owned_receipt_replies, 5);
    assert!(
        flow.device_commands
            .iter()
            .all(|command| command != "submit"),
        "the typed flow never routes through generic Device Submit"
    );
    assert_eq!(
        flow.audit_barriers,
        OwnedFirstSaveStage::ORDERED
            .into_iter()
            .enumerate()
            .map(|(index, stage)| AuditBarrier {
                stage,
                event_count: index as i64 + 1,
                source_reads: index as u64 + 1,
                submissions: index + 1,
            })
            .collect::<Vec<_>>(),
        "each redacted terminal receipt is stored before the next stage is read or submitted"
    );
    let audit_details = audit_details(&flow.engine);
    assert_eq!(audit_details.len(), 5);
    for detail in &audit_details {
        assert_eq!(detail["status"], "Completed");
        assert!(detail.get("release_status").is_some());
        assert!(detail.get("receipt_at_ms").is_some());
        assert!(detail.get("input_end_ms").is_some());
        assert!(detail.get("command_end_ms").is_some());
        assert_eq!(detail["submitted_sha256"].as_str().unwrap().len(), 64);
        let encoded = detail.to_string();
        assert!(!encoded.contains(REQUESTED_TEXT));
        assert!(!encoded.contains(OUTPUT_DIRECTORY));
        assert!(!encoded.contains("cu-mvp-textedit-01.txt"));
    }
    assert!(!flow.root_completed());
    assert!(flow.engine.last_finished().is_none());
}

#[test]
fn first_save_then_close_reopen_and_fresh_source_completes_the_retained_root() {
    let mut flow = Flow::new(None, SourceFault::None);
    flow.allow_revisit = true;
    flow.start();

    let submissions = flow.backend_log.borrow().submissions.clone();
    assert_eq!(
        submissions
            .iter()
            .map(|submission| submission.stage)
            .collect::<Vec<_>>(),
        OwnedFirstSaveStage::ORDERED,
        "close/reopen must start only after the five successful first-save stages; {}",
        flow.diagnostic_state()
    );
    assert_eq!(flow.promotion_challenges.len(), 1);
    assert_eq!(flow.revisit_challenges.len(), 1);
    assert_eq!(flow.post_promotion_source_reads, 1);
    assert_eq!(flow.reopened_source_reads, 1);
    assert_eq!(
        flow.last_reopened_source_epoch,
        flow.revisit_challenges
            .first()
            .map(|challenge| challenge.expected_device_session_epoch)
    );
    assert_eq!(
        flow.last_reopened_source_namespace.as_deref(),
        flow.reopened_source_namespace.as_deref()
    );
    assert_eq!(
        flow.last_reopened_source_clock_domain.as_deref(),
        flow.reopened_clock_domain.as_deref(),
        "the reopened Source proof uses the new manifest's session clock"
    );
    assert_eq!(flow.owned_receipt_replies, 5);
    assert!(flow.root_completed(), "{}", flow.diagnostic_state());
    assert!(flow.engine.last_finished().is_some());
    assert_eq!(
        flow.engine.storage().read().query_row(
            "SELECT COUNT(*), MAX(skill), MAX(state), MAX(quota_actions), MAX(quota_observations) FROM attempts",
            [],
            |row| Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
            )),
        ).unwrap(),
        (1, "ui.owned_first_save".to_owned(), "settled".to_owned(), 5, 7),
        "the retained Root settles its original five-action Attempt only after reopened Source proof"
    );
    assert_eq!(
        flow.engine
            .storage()
            .read()
            .query_row(
                "SELECT COUNT(*) FROM owned_revisit_transitions WHERE state = 'completed'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        1,
        "Main's close/reopen lineage and Source verification must persist as one completed transition"
    );
    assert_eq!(
        flow.engine.storage().read().query_row(
            "SELECT COUNT(*) FROM effect_results WHERE json_extract(json, '$.predicate') = 'goal.required@1' AND json_extract(json, '$.status') = 'satisfied' AND json_extract(json, '$.confirmation_scope') = 'ui_revisit'",
            [],
            |row| row.get::<_, i64>(0),
        ).unwrap(),
        1,
        "the durable Root effect is satisfied only by the reopened file-backed proof"
    );
    assert_eq!(
        flow.engine.storage().read().query_row(
            "SELECT COUNT(*) FROM event_log WHERE kind = 'root_state' AND detail LIKE '%Completed%'",
            [],
            |row| row.get::<_, i64>(0),
        ).unwrap(),
        1
    );
    let revisit_audits = revisit_audit_details(&flow.engine);
    assert_eq!(
        revisit_audits.len(),
        1,
        "the final reopened proof is durable exactly once"
    );
    let revisit_audit = &revisit_audits[0];
    let audit_keys = revisit_audit
        .as_object()
        .expect("the reopened proof audit is a JSON object")
        .keys()
        .map(String::as_str)
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        audit_keys,
        [
            "version",
            "root_task_id",
            "task_revision",
            "root_epoch",
            "transition_id",
            "save_attempt_id",
            "edit_intent_id",
            "commit_intent_id",
            "effect_result_id",
            "effect_revision",
            "session_epoch",
            "source",
            "value_observed_ms",
            "verified_ms",
            "max_age_ms",
            "reopen_boundary_ms",
            "receiver",
        ]
        .into_iter()
        .collect(),
        "the persisted event uses only its closed audit schema"
    );
    assert_eq!(revisit_audit["version"], 1);
    let revisit_challenge = flow.revisit_challenges.first().unwrap();
    assert_eq!(
        revisit_audit["root_task_id"],
        revisit_challenge.root_task_id.as_str()
    );
    assert_eq!(
        revisit_audit["task_revision"],
        revisit_challenge.task_revision
    );
    assert_eq!(revisit_audit["root_epoch"], revisit_challenge.root_epoch);
    assert_eq!(
        revisit_audit["transition_id"],
        revisit_challenge.transition_id
    );
    assert_eq!(
        revisit_audit["save_attempt_id"],
        revisit_challenge.save_attempt_id.as_str()
    );
    assert_eq!(
        revisit_audit["commit_intent_id"],
        revisit_challenge.save_intent_id
    );
    assert_eq!(
        revisit_audit["session_epoch"],
        flow.last_reopened_source_epoch.unwrap()
    );
    assert_eq!(
        revisit_audit["source"]["source_sequence"],
        flow.reopened_source_sequence.saturating_sub(1)
    );
    assert_eq!(
        revisit_audit["source"]["identity_boundary"]["namespace"],
        flow.last_reopened_source_namespace.as_deref().unwrap()
    );
    assert_ne!(
        revisit_audit["source"]["identity_boundary"]["namespace"],
        flow.source_template
            .identity_boundary
            .as_ref()
            .unwrap()
            .namespace
    );
    let (requested_sha256, requested_byte_length) =
        requested_content_commitment(REQUESTED_TEXT).unwrap();
    assert_eq!(revisit_audit["source"]["value_sha256"], requested_sha256);
    assert_eq!(
        revisit_audit["source"]["value_byte_count"],
        requested_byte_length
    );
    assert!(
        revisit_audit["source"]["observed_ms"].as_u64().unwrap()
            < revisit_audit["value_observed_ms"].as_u64().unwrap()
    );
    assert!(
        revisit_audit["value_observed_ms"].as_u64().unwrap()
            <= revisit_audit["verified_ms"].as_u64().unwrap()
    );
    assert!(revisit_audit["max_age_ms"].as_u64().unwrap() > 0);
    assert!(
        revisit_audit["reopen_boundary_ms"].as_u64().unwrap()
            < revisit_audit["source"]["observed_ms"].as_u64().unwrap()
    );
    let receiver_keys = revisit_audit["receiver"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        receiver_keys,
        [
            "window_id",
            "window_object_ref",
            "actual_object_ref",
            "profile",
            "scope_complete",
            "profile_eligible",
            "marked_range_stable_unmarked",
            "observer_state",
            "secure",
            "document_binding_verified",
            "document_binding",
            "value_readback",
        ]
        .into_iter()
        .collect()
    );
    assert_eq!(
        revisit_audit["value_observed_ms"],
        revisit_audit["receiver"]["value_readback"]["observed_ms"]
    );
    assert_eq!(revisit_audit["receiver"]["scope_complete"], true);
    assert_eq!(revisit_audit["receiver"]["profile_eligible"], true);
    assert_eq!(
        revisit_audit["receiver"]["marked_range_stable_unmarked"],
        true
    );
    assert_eq!(revisit_audit["receiver"]["document_binding_verified"], true);
    assert_eq!(
        revisit_audit["receiver"]["document_binding"]["before"]["registered_path_matches"],
        true
    );
    assert_eq!(
        revisit_audit["receiver"]["document_binding"]["after"]["registered_path_matches"],
        true
    );
    assert_eq!(
        revisit_audit["receiver"]["value_readback"]["receiver_same_cf_as_actual_object_ref"],
        true
    );
    let encoded_revisit_audit = revisit_audit.to_string();
    assert!(encoded_revisit_audit.len() <= 8 * 1024);
    assert!(!encoded_revisit_audit.contains(REQUESTED_TEXT));
    assert!(!encoded_revisit_audit.contains(OUTPUT_DIRECTORY));
    assert!(!encoded_revisit_audit.contains("cu-mvp-textedit-01.txt"));
    assert!(revisit_audit["receiver"].get("title").is_none());
    assert!(revisit_audit["receiver"].get("description").is_none());
    assert!(revisit_audit["receiver"].get("ancestry").is_none());
    let reopened = flow
        .reopened_registration
        .as_ref()
        .expect("Main fixture supplied a reopened registration");
    assert_ne!(
        reopened.registration_id,
        flow.file_registration.registration_id
    );
    assert_ne!(
        reopened.process_identity(),
        flow.file_registration.process_identity()
    );
    assert_ne!(
        flow.reopened_source_namespace.as_deref(),
        flow.source_template
            .identity_boundary
            .as_ref()
            .map(|boundary| boundary.namespace.as_str())
    );
    assert_ne!(
        flow.reopened_source_namespace.as_deref(),
        Some(flow.file_source_namespace.as_str())
    );
    assert_ne!(
        flow.reopened_source_session_id.as_deref(),
        flow.source_template
            .window_context
            .as_ref()
            .map(|context| context.source_session_id.as_str())
    );
    assert_ne!(
        flow.reopened_source_session_id.as_deref(),
        Some(flow.file_source_session_id.as_str())
    );
    let challenge = flow
        .revisit_challenges
        .first()
        .expect("the completed Root retains its reopen challenge");
    assert_eq!(
        challenge.clock_domain, flow.file_clock_domain,
        "the challenge and Main completion remain bound to the promoted session"
    );
    let expected_reopened_clock =
        format!("macos/{}/wall", flow.reopened_device_session_epoch.unwrap());
    assert_eq!(
        flow.reopened_clock_domain.as_deref(),
        Some(expected_reopened_clock.as_str())
    );
    assert!(
        flow.device_commands
            .iter()
            .all(|command| command != "submit"),
        "revisit verification remains read-only and does not replay generic Device input"
    );
    assert_eq!(
        flow.device_commands
            .iter()
            .filter(|command| command.as_str() == "owned_first_save")
            .count(),
        5,
        "close/reopen cannot replay any first-save stage"
    );
}

fn local_chain_fixture_directory() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os("CU_FIRST_SAVE_AUDIT_FIXTURE_DIR")?);
    assert!(
        path.is_absolute(),
        "the local-chain export directory must be absolute"
    );
    assert_eq!(
        std::fs::canonicalize(&path).expect("the local-chain export directory exists"),
        path,
        "the local-chain export directory must be canonical"
    );
    let metadata = std::fs::symlink_metadata(&path).unwrap();
    assert!(
        metadata.file_type().is_dir(),
        "the export destination must be a real directory"
    );
    #[cfg(unix)]
    assert_eq!(
        metadata.mode() & 0o777,
        0o700,
        "the export directory must be private"
    );
    let entries = std::fs::read_dir(&path)
        .expect("the export destination is readable")
        .map(|entry| entry.unwrap().file_name())
        .collect::<Vec<_>>();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].to_string_lossy(), "documents");
    let document_directory = path.join("documents");
    assert_eq!(
        std::fs::canonicalize(&document_directory).unwrap(),
        document_directory,
        "the private document destination must be canonical"
    );
    let document_metadata = std::fs::symlink_metadata(&document_directory).unwrap();
    assert!(document_metadata.file_type().is_dir());
    #[cfg(unix)]
    assert_eq!(document_metadata.mode() & 0o777, 0o700);
    assert!(
        std::fs::read_dir(&document_directory)
            .unwrap()
            .next()
            .is_none()
    );
    Some(path)
}

fn write_new_private_fixture(path: &Path, bytes: &[u8]) {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options
        .open(path)
        .expect("create private local-chain fixture");
    file.write_all(bytes)
        .expect("write private local-chain fixture");
    file.sync_all().expect("sync private local-chain fixture");
}

/// Optional handoff fixture for Node's real Host-ledger exporter and business
/// receipt auditor. It is test-only and emits the live Engine database; it does
/// not set or replace any production receipt or Root state.
#[test]
fn export_completed_local_chain_for_mvp_node_audit() {
    let Some(fixture_directory) = local_chain_fixture_directory() else {
        return;
    };
    let documents_directory = fixture_directory.join("documents");
    let database_path = fixture_directory.join("host.db");
    let storage = Storage::open(&database_path).expect("open file-backed Engine ledger");
    #[cfg(unix)]
    std::fs::set_permissions(&database_path, std::fs::Permissions::from_mode(0o600))
        .expect("restrict Engine ledger permissions");
    let mut flow = Flow::with_engine_timing_and_storage(
        None,
        SourceFault::None,
        None,
        storage,
        Some(&documents_directory),
    );
    flow.allow_revisit = true;
    flow.start();

    assert!(flow.root_completed(), "{}", flow.diagnostic_state());
    assert_eq!(
        flow.backend_log.borrow().submissions.len(),
        OwnedFirstSaveStage::ORDERED.len()
    );
    assert_eq!(
        flow.owned_receipt_replies,
        OwnedFirstSaveStage::ORDERED.len()
    );
    assert_eq!(flow.reopened_source_reads, 1);
    assert_eq!(revisit_audit_details(&flow.engine).len(), 1);
    let target_path = PathBuf::from(&flow.file_registration.document_path);
    assert_eq!(
        std::fs::canonicalize(&target_path).expect("the committed target file exists"),
        target_path,
        "the fixture path used by Source, Main and the local evaluator is canonical"
    );
    assert_eq!(
        std::fs::read(&target_path).unwrap(),
        REQUESTED_TEXT.as_bytes(),
        "the fake backend writes only the exact requested contents at CommitSave"
    );
    let connection = flow.engine.storage().read();
    let root_id: String = connection
        .query_row(
            "SELECT root_id FROM root_tasks WHERE state = 'completed'",
            [],
            |row| row.get(0),
        )
        .expect("read actual completed Engine Root identity");
    let schema_version: i64 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .expect("read Engine ledger schema version");
    assert_eq!(
        schema_version, 13,
        "the Node ledger consumer expects current Host schema 13"
    );
    let fixture = serde_json::json!({
        "version": 1,
        "kind": "first_save_local_chain_test_fixture",
        "identity": { "suite": "textedit", "task_id": "TEXTEDIT-01", "seed": 1 },
        "root_id": root_id,
        "database_file": "host.db",
        "target_path": target_path.to_string_lossy(),
        "expected_text": REQUESTED_TEXT,
        "local_only": true,
        "fake_native_and_main": true,
        "model_execution": "deterministic_local_simulation",
        "actual_network_requests": null,
    });
    let fixture_bytes = serde_json::to_vec(&fixture).unwrap();
    write_new_private_fixture(&fixture_directory.join("fixture.json"), &fixture_bytes);
    assert!(
        !revisit_audit_details(&flow.engine)[0]
            .to_string()
            .contains(&documents_directory.to_string_lossy().to_string()),
        "the redacted Engine audit omits the fixture path"
    );
    drop(flow);

    let checkpoint = rusqlite::Connection::open(&database_path)
        .expect("reopen the completed file-backed Engine ledger");
    let (busy, _, _): (i64, i64, i64) = checkpoint
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .expect("checkpoint the completed ledger before Node reads it");
    assert_eq!(busy, 0, "the completed ledger must be checkpointable");
    drop(checkpoint);
    assert!(database_path.is_file());
    assert!(Path::new(fixture["target_path"].as_str().unwrap()).is_file());
    assert!(!fixture_directory.join("host.db-wal").exists());
    assert!(!fixture_directory.join("host.db-shm").exists());
    #[cfg(unix)]
    {
        let directory_metadata = std::fs::metadata(&fixture_directory).unwrap();
        let database_metadata = std::fs::metadata(&database_path).unwrap();
        assert_eq!(database_metadata.uid(), directory_metadata.uid());
        assert_eq!(database_metadata.mode() & 0o777, 0o600);
        let fixture_metadata = std::fs::metadata(fixture_directory.join("fixture.json")).unwrap();
        assert_eq!(fixture_metadata.uid(), directory_metadata.uid());
        assert_eq!(fixture_metadata.mode() & 0o777, 0o600);
    }
}

#[test]
fn delayed_promoted_dependency_reply_cannot_outlive_first_save_attempt_deadline() {
    const ATTEMPT_WINDOW_MS: u64 = 800;
    const COMMAND_TIMEOUT_MS: u64 = 2_000;

    let mut flow = Flow::new_with_timing(
        None,
        SourceFault::None,
        ATTEMPT_WINDOW_MS,
        COMMAND_TIMEOUT_MS,
    );
    flow.hold_post_promotion_dependencies = true;
    flow.start();

    assert!(
        flow.promoted,
        "Main promotion succeeded; {}",
        flow.diagnostic_state()
    );
    assert_eq!(flow.post_promotion_source_reads, 1);
    assert!(
        !flow.held_dependency_replies.is_empty(),
        "the promoted Source read must trigger a real Device dependency update; {}",
        flow.diagnostic_state()
    );
    assert!(flow.revisit_challenges.is_empty());

    let (attempt_deadline_ms, root_deadline_ms) = flow.first_save_attempt_deadlines();
    assert!(attempt_deadline_ms < root_deadline_ms);
    assert!(
        flow.now_ms < attempt_deadline_ms,
        "the dependency reply is held before the Attempt deadline; {}",
        flow.diagnostic_state()
    );
    assert!(
        flow.held_dependency_replies.iter().all(|held| {
            attempt_deadline_ms < held.held_at_ms.saturating_add(COMMAND_TIMEOUT_MS)
        })
    );

    flow.tick_to(attempt_deadline_ms);
    assert_ne!(flow.first_save_attempt_state(), "settled");
    assert!(flow.revisit_challenges.is_empty());
    assert!(!flow.root_completed());

    // Deliver the genuine Core reply only after the Attempt has expired. The
    // expired correlation must not revive the reducer or settle either flow.
    let submissions_at_deadline = flow.backend_log.borrow().submissions.len();
    flow.release_held_dependency_replies();
    assert_eq!(
        flow.backend_log.borrow().submissions.len(),
        submissions_at_deadline
    );
    assert_ne!(flow.first_save_attempt_state(), "settled");
    assert!(flow.revisit_challenges.is_empty());
    assert!(!flow.root_completed());
}

#[test]
fn held_promoted_dependency_reply_timeout_fails_closed_without_revisit() {
    const ATTEMPT_WINDOW_MS: u64 = 15_000;
    const COMMAND_TIMEOUT_MS: u64 = 2_000;

    let mut flow = Flow::new_with_timing(
        None,
        SourceFault::None,
        ATTEMPT_WINDOW_MS,
        COMMAND_TIMEOUT_MS,
    );
    flow.hold_post_promotion_dependencies = true;
    flow.start();

    assert!(
        flow.promoted,
        "Main promotion succeeded; {}",
        flow.diagnostic_state()
    );
    assert_eq!(flow.post_promotion_source_reads, 1);
    assert!(
        !flow.held_dependency_replies.is_empty(),
        "the promoted Source read must trigger a real Device dependency update; {}",
        flow.diagnostic_state()
    );
    assert!(flow.revisit_challenges.is_empty());

    let (attempt_deadline_ms, root_deadline_ms) = flow.first_save_attempt_deadlines();
    assert!(attempt_deadline_ms < root_deadline_ms);
    let first_held_at_ms = flow
        .held_dependency_replies
        .iter()
        .map(|held| held.held_at_ms)
        .min()
        .unwrap();
    let timeout_at_ms = first_held_at_ms.saturating_add(COMMAND_TIMEOUT_MS + 1);
    assert!(timeout_at_ms < attempt_deadline_ms);

    flow.tick_to(timeout_at_ms);
    assert_ne!(flow.first_save_attempt_state(), "settled");
    assert!(flow.revisit_challenges.is_empty());
    assert!(!flow.root_completed());
    assert_eq!(
        flow.backend_log.borrow().submissions.len(),
        OwnedFirstSaveStage::ORDERED.len(),
        "a timed out dependency check must not replay a first-save stage"
    );

    // The real dependency response is late after the timeout fence. It must
    // remain inert even though Core already performed the synchronous update.
    flow.release_held_dependency_replies();
    assert_ne!(flow.first_save_attempt_state(), "settled");
    assert!(flow.revisit_challenges.is_empty());
    assert!(!flow.root_completed());
}

#[test]
fn main_reopen_failure_and_late_completion_do_not_complete_or_replay() {
    let mut flow = Flow::new(None, SourceFault::None);
    flow.start();
    let challenge = flow
        .revisit_challenges
        .first()
        .expect("first-save handoff emits a private reopen challenge")
        .clone();
    let submissions_before = flow.backend_log.borrow().submissions.len();

    flow.fail_revisit_control();
    let (completion, manifest) = flow.mock_main_reopen(&challenge);
    flow.deliver_revisit_ready(completion, manifest);

    assert!(!flow.root_completed());
    assert_eq!(flow.reopened_source_reads, 0);
    assert_eq!(
        flow.backend_log.borrow().submissions.len(),
        submissions_before
    );
    assert_eq!(flow.stage_reads, 5);
    assert_eq!(flow.owned_receipt_replies, 5);
}

#[test]
fn stop_before_main_completion_rejects_a_late_revisit_ready_event() {
    let mut flow = Flow::new(None, SourceFault::None);
    flow.start();
    let challenge = flow
        .revisit_challenges
        .first()
        .expect("first-save handoff emits a private reopen challenge")
        .clone();
    let (completion, manifest) = flow.mock_main_reopen(&challenge);
    let submissions_before = flow.backend_log.borrow().submissions.len();

    flow.feed(Input::operator(OperatorCommand::StopTask {
        root_task_id: Some(challenge.root_task_id.clone()),
    }));
    flow.deliver_revisit_ready(completion, manifest);

    assert!(!flow.root_completed());
    assert_eq!(flow.reopened_source_reads, 0);
    assert_eq!(
        flow.backend_log.borrow().submissions.len(),
        submissions_before
    );
    assert_eq!(flow.stage_reads, 5);
    assert!(
        revisit_audit_details(&flow.engine).is_empty(),
        "Stop before Main reopen completion cannot create a successful reopened-proof audit"
    );
}

#[test]
fn stale_reopened_session_clock_and_wrong_content_cannot_settle_the_root() {
    for fault in [
        ReopenedSourceFault::OldSession,
        ReopenedSourceFault::OldClockDomain,
        ReopenedSourceFault::WrongContent,
    ] {
        let mut flow = Flow::new(None, SourceFault::None);
        flow.allow_revisit = true;
        flow.reopened_source_fault = fault;
        flow.start();

        assert_eq!(flow.reopened_source_reads, 1);
        assert!(!flow.root_completed());
        assert_eq!(flow.backend_log.borrow().submissions.len(), 5);
        assert_eq!(flow.stage_reads, 5);
        assert_eq!(flow.owned_receipt_replies, 5);
        if fault == ReopenedSourceFault::OldClockDomain {
            let challenge = flow.revisit_challenges.first().unwrap();
            assert_eq!(
                flow.last_reopened_source_epoch,
                Some(challenge.expected_device_session_epoch),
                "the stale-clock fixture keeps the reopened session epoch"
            );
            assert_eq!(
                flow.last_reopened_source_namespace.as_deref(),
                flow.reopened_source_namespace.as_deref(),
                "the stale-clock fixture keeps the reopened Source namespace"
            );
            let reopened_process = flow
                .reopened_registration
                .as_ref()
                .expect("Main installs the reopened registration")
                .process_identity();
            assert_eq!(
                flow.last_reopened_source_process.as_ref(),
                Some(&reopened_process),
                "the stale-clock fixture keeps the reopened process identity"
            );
            assert_eq!(
                flow.last_reopened_source_clock_domain.as_deref(),
                Some(flow.file_clock_domain.as_str()),
                "only the Source clock domain is stale"
            );
        }
    }
}

#[test]
fn mismatched_main_lineage_or_registration_fails_before_reopened_source_read() {
    for fault in [
        RevisitCompletionFault::Content,
        RevisitCompletionFault::Lineage,
        RevisitCompletionFault::Registration,
    ] {
        let mut flow = Flow::new(None, SourceFault::None);
        flow.start();
        let challenge = flow
            .revisit_challenges
            .first()
            .expect("first-save handoff emits a private reopen challenge")
            .clone();
        let (mut completion, manifest) = flow.mock_main_reopen(&challenge);
        match fault {
            RevisitCompletionFault::Content => {
                completion.new_registration.document_sha256 = "f".repeat(64);
            }
            RevisitCompletionFault::Lineage => {
                completion.file_lineage.after_reopen.ino =
                    completion.file_lineage.after_reopen.ino.saturating_add(1);
            }
            RevisitCompletionFault::Registration => {
                completion.new_registration.registration_id = challenge.old_registration_id.clone();
            }
        }
        let submissions_before = flow.backend_log.borrow().submissions.len();
        flow.deliver_revisit_ready(completion, manifest);

        assert!(!flow.root_completed());
        assert_eq!(flow.reopened_source_reads, 0);
        assert_eq!(
            flow.backend_log.borrow().submissions.len(),
            submissions_before
        );
        assert_eq!(flow.stage_reads, 5);
    }
}

#[test]
fn main_rejection_keeps_redacted_receipt_audit_without_advancing_or_promoting() {
    let mut flow = Flow::new(None, SourceFault::None);
    flow.main_control_failure_after_audit = true;
    flow.start();

    assert_eq!(flow.backend_log.borrow().submissions.len(), 1);
    assert_eq!(flow.owned_receipt_replies, 0);
    assert_eq!(flow.stage_reads, 1);
    assert!(flow.promotion_challenges.is_empty());
    assert_eq!(flow.audit_barriers.len(), 1);
    assert_eq!(
        flow.audit_barriers[0].stage,
        OwnedFirstSaveStage::EditReceiver
    );
    assert_eq!(flow.audit_barriers[0].event_count, 1);
    let audit_details = audit_details(&flow.engine);
    assert_eq!(audit_details.len(), 1);
    let detail = &audit_details[0];
    assert_eq!(detail["status"], "Completed");
    assert!(detail.get("release_status").is_some());
    assert!(detail.get("receipt_at_ms").is_some());
    assert!(detail.get("input_end_ms").is_some());
    assert!(detail.get("command_end_ms").is_some());
    assert_eq!(detail["submitted_sha256"].as_str().unwrap().len(), 64);
    let encoded = detail.to_string();
    assert!(!encoded.contains(REQUESTED_TEXT));
    assert!(!encoded.contains(OUTPUT_DIRECTORY));
    assert!(!encoded.contains("cu-mvp-textedit-01.txt"));
    assert_ne!(flow.engine.root_state(), Some(RootState::Completed));
}

#[test]
fn late_terminal_receipt_audit_is_persisted_after_control_failure_without_replay() {
    let mut flow = Flow::new(None, SourceFault::None);
    flow.main_control_failure_before_late_receipt = true;
    flow.start();

    assert_eq!(flow.backend_log.borrow().submissions.len(), 1);
    assert_eq!(flow.owned_receipt_replies, 0);
    assert_eq!(flow.stage_reads, 1);
    assert!(flow.late_receipt.is_some());
    assert!(flow.audit_barriers.is_empty());
    assert!(audit_details(&flow.engine).is_empty());
    assert!(flow.promotion_challenges.is_empty());
    assert_ne!(flow.engine.root_state(), Some(RootState::Completed));

    let (root_task_id, valid_receipt) = flow
        .late_receipt
        .as_ref()
        .map(|(root, receipt)| (root.clone(), receipt.clone()))
        .unwrap();
    let mut wrong_session = valid_receipt.clone();
    wrong_session.session_epoch = wrong_session.session_epoch.saturating_add(1);
    flow.submit_receipt_audit(root_task_id.clone(), wrong_session);
    assert!(audit_details(&flow.engine).is_empty());
    let mut arbitrary_intent = valid_receipt.clone();
    arbitrary_intent.intent_id = "unregistered-first-save-intent".into();
    flow.submit_receipt_audit(root_task_id.clone(), arbitrary_intent);
    assert!(audit_details(&flow.engine).is_empty());

    flow.audit_late_receipt();

    assert_eq!(flow.backend_log.borrow().submissions.len(), 1);
    assert_eq!(flow.owned_receipt_replies, 0);
    assert_eq!(flow.stage_reads, 1);
    assert!(flow.audit_barriers.is_empty());
    assert!(flow.promotion_challenges.is_empty());
    let details = audit_details(&flow.engine);
    assert_eq!(details.len(), 1);
    let detail = &details[0];
    assert_eq!(detail["status"], "Completed");
    assert!(detail.get("release_status").is_some());
    assert!(detail.get("receipt_at_ms").is_some());
    assert!(detail.get("input_end_ms").is_some());
    assert!(detail.get("command_end_ms").is_some());
    assert_eq!(detail["submitted_sha256"].as_str().unwrap().len(), 64);
    let encoded = detail.to_string();
    assert!(!encoded.contains(REQUESTED_TEXT));
    assert!(!encoded.contains(OUTPUT_DIRECTORY));
    assert!(!encoded.contains("cu-mvp-textedit-01.txt"));
    assert_ne!(flow.engine.root_state(), Some(RootState::Completed));
}

#[test]
fn stale_first_save_source_proof_is_rejected_without_device_input_or_replay() {
    let mut flow = Flow::new(None, SourceFault::StaleFirstStage);
    flow.start();

    assert!(flow.backend_log.borrow().submissions.is_empty());
    assert_eq!(flow.stage_reads, 1);
    assert_ne!(flow.engine.root_state(), Some(RootState::Completed));
}

#[test]
fn stop_while_the_first_source_read_is_pending_prevents_late_proof_from_dispatching() {
    let mut flow = Flow::new(None, SourceFault::HoldFirstStage);
    flow.start();
    assert!(flow.pending_stage_read.is_some());
    assert!(flow.backend_log.borrow().submissions.is_empty());

    flow.feed(Input::operator(OperatorCommand::StopTask {
        root_task_id: Some(interaction_contracts::desktop::ids::RootTaskId::new("root-1").unwrap()),
    }));
    flow.release_held_stage_read();

    assert!(flow.backend_log.borrow().submissions.is_empty());
    assert_ne!(flow.engine.root_state(), Some(RootState::Completed));
}

#[test]
fn unknown_device_result_is_terminal_for_the_attempt_and_is_never_replayed() {
    let mut flow = Flow::new(Some(OwnedFirstSaveStage::EditReceiver), SourceFault::None);
    flow.start();

    let submissions = flow.backend_log.borrow().submissions.clone();
    assert_eq!(submissions.len(), 1);
    assert_eq!(submissions[0].stage, OwnedFirstSaveStage::EditReceiver);
    assert_eq!(
        flow.device_commands
            .iter()
            .filter(|command| command.as_str() == "owned_first_save")
            .count(),
        1,
        "an Unknown stage has no retry path"
    );
    assert_ne!(flow.engine.root_state(), Some(RootState::Completed));
    assert!(
        revisit_audit_details(&flow.engine).is_empty(),
        "an Unknown first-save receipt cannot create a successful reopened-proof audit"
    );
}

fn audit_details(engine: &Engine) -> Vec<serde_json::Value> {
    let connection = engine.storage().read();
    let mut statement = connection
        .prepare("SELECT detail FROM event_log WHERE kind = 'owned_first_save_receipt_audit' ORDER BY seq")
        .unwrap();
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap();
    rows.map(|detail| serde_json::from_str(&detail.unwrap()).unwrap())
        .collect()
}

fn revisit_audit_details(engine: &Engine) -> Vec<serde_json::Value> {
    let connection = engine.storage().read();
    let mut statement = connection
        .prepare("SELECT detail FROM event_log WHERE kind = 'owned_first_save_revisit_verified' ORDER BY seq")
        .unwrap();
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap();
    rows.map(|detail| serde_json::from_str(&detail.unwrap()).unwrap())
        .collect()
}
