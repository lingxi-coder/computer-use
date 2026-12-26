use super::*;
use crate::environment::pack::AppPack;
use crate::infrastructure::storage::StoreError;
use crate::reaction::store::ReactionStore;
use crate::tasks::runtime::{CreateOutcome, TaskConfig, TaskRuntime};
use crate::tasks::store::TaskStore;
use interaction_contracts::desktop::browser::{
    BrowserObservedBool, BrowserObservedTextInput, BrowserPageNode, BrowserTargetBinding,
    BrowserTargetContext, BrowserTextInputKind, browser_target_context_hash,
    derive_browser_checkbox_binding, derive_browser_text_input_binding,
};
use interaction_contracts::desktop::decision::DecisionSource;
use interaction_contracts::desktop::domain::ExecutionDomain;
use interaction_contracts::desktop::effect::EffectClass;
use interaction_contracts::desktop::ids::DecisionId;
use interaction_contracts::desktop::planning::{GoalDraft, PlanBundle, Subgoal};
use interaction_contracts::desktop::task::{
    AdmitAttempt, AdmitOutcome, AttemptQuota, AttemptState, ExpectedValue, RootBudgetSpec,
    RootState, TargetSpec, TaskScope,
};

const FIXTURE_URL: &str = "file:///tmp/computer-use/fixtures/headless/readonly-page.html";

fn context(epoch: u64) -> BrowserTargetContext {
    BrowserTargetContext {
        browser_session_id: "browser-session".into(),
        browser_context_id: "browser-context".into(),
        page_target_id: "page-target".into(),
        cdp_session_id: "cdp-session".into(),
        frame_id: "main-frame".into(),
        document_loader_id: "document-1".into(),
        fixture_file_url: FIXTURE_URL.into(),
        session_epoch: epoch,
    }
}

fn scope() -> BrowserReadScope {
    BrowserReadScope {
        scope_id: "550e8400-e29b-41d4-a716-446655440000".into(),
        generation: 3,
        context: context(7),
        clock_domain: "headless/7/wall".into(),
        issued_ms: 10,
    }
}

fn snapshot(
    sequence: u64,
    snapshot_id: &str,
    observed_ms: u64,
    read_finished_ms: u64,
    checked: BrowserObservedBool,
) -> BrowserPageSnapshot {
    let context = context(7);
    BrowserPageSnapshot {
        snapshot_id: snapshot_id.into(),
        source_sequence: sequence,
        observed_ms,
        read_finished_ms,
        clock_domain: "headless/7/wall".into(),
        target_context_hash: browser_target_context_hash(&context).unwrap(),
        context,
        root_ax_node_id: "root".into(),
        nodes: vec![
            BrowserPageNode {
                ax_node_id: "root".into(),
                backend_dom_node_id: None,
                parent_ax_node_id: None,
                child_ax_node_ids: vec!["checkbox".into()],
                ignored: false,
                role: Some("RootWebArea".into()),
                name: Some("Fixture".into()),
                disabled: BrowserObservedBool::Unknown,
                checked: BrowserObservedBool::Unknown,
                text_input: None,
            },
            BrowserPageNode {
                ax_node_id: "checkbox".into(),
                backend_dom_node_id: Some(17),
                parent_ax_node_id: Some("root".into()),
                child_ax_node_ids: Vec::new(),
                ignored: false,
                role: Some("checkbox".into()),
                name: Some(BrowserPageProfile::FixtureBackgroundOption.label().into()),
                disabled: BrowserObservedBool::False,
                checked,
                text_input: None,
            },
        ],
    }
}

fn text_input_snapshot(
    sequence: u64,
    snapshot_id: &str,
    observed_ms: u64,
    read_finished_ms: u64,
    value: &str,
) -> BrowserPageSnapshot {
    let mut snapshot = snapshot(
        sequence,
        snapshot_id,
        observed_ms,
        read_finished_ms,
        BrowserObservedBool::False,
    );
    snapshot.nodes[0]
        .child_ax_node_ids
        .push("text-input".into());
    snapshot.nodes.push(BrowserPageNode {
        ax_node_id: "text-input".into(),
        backend_dom_node_id: Some(23),
        parent_ax_node_id: Some("root".into()),
        child_ax_node_ids: Vec::new(),
        ignored: false,
        role: Some("textbox".into()),
        name: Some(BrowserPageProfile::FixtureTextInput.label().into()),
        disabled: BrowserObservedBool::False,
        checked: BrowserObservedBool::Unknown,
        text_input: Some(BrowserObservedTextInput {
            kind: BrowserTextInputKind::InputText,
            value: value.into(),
            read_only: false,
        }),
    });
    snapshot
}

fn submitted_input() -> (Verification, BrowserPageSnapshot, BrowserCurrentUiInput) {
    let original = snapshot(1, "original-read", 20, 30, BrowserObservedBool::False);
    let original_binding = derive_browser_checkbox_binding(
        &original,
        BrowserPageProfile::FixtureBackgroundOption.label(),
    )
    .unwrap();
    let input = BrowserCurrentUiInput {
        root_task_id: RootTaskId::new("browser-root").unwrap(),
        task_revision: 4,
        root_epoch: 2,
        attempt_id: AttemptId::new("browser-attempt").unwrap(),
        intent_id: Some("browser-intent".into()),
        session_epoch: 7,
        browser_page_profile: BrowserPageProfile::FixtureBackgroundOption,
        goal_app: BrowserPageProfile::FixtureBackgroundOption.app().into(),
        scope: scope(),
        original_binding: BrowserTargetBinding::Checkbox(original_binding),
        expected: BrowserCurrentUiExpected::Checkbox(true),
        fence: BrowserCurrentUiFence::Submitted {
            input_span: TimeSpan {
                from_ms: 31,
                to_ms: 32,
            },
        },
        deadline_ms: 500,
    };
    (Verification::default(), original, input)
}

fn readback<'a, T>(
    input: &'a BrowserCurrentUiInput,
    snapshot: &'a BrowserPageSnapshot,
    binding: &T,
    now_ms: u64,
) -> BrowserCurrentUiReadback<'a>
where
    T: Clone + Into<BrowserTargetBinding>,
{
    BrowserCurrentUiReadback {
        root_task_id: &input.root_task_id,
        task_revision: input.task_revision,
        root_epoch: input.root_epoch,
        attempt_id: &input.attempt_id,
        intent_id: input.intent_id.as_deref(),
        session_epoch: input.session_epoch,
        browser_page_profile: input.browser_page_profile,
        goal_app: &input.goal_app,
        scope: &input.scope,
        snapshot,
        binding: binding.clone().into(),
        now_ms,
        max_age_ms: 2_000,
    }
}

fn frozen_goal(input: &BrowserCurrentUiInput) -> GoalSpec {
    let profile = input.browser_page_profile;
    let target = SemanticTargetRef::new(profile.semantic_target()).unwrap();
    let desired = input.expected.goal_value();
    GoalSpec {
        root_task_id: input.root_task_id.clone(),
        task_revision: input.task_revision,
        execution_domain: interaction_contracts::desktop::domain::ExecutionDomain::HeadlessBrowser,
        browser_page_profile: Some(profile),
        user_text: "Set the fixed browser control to its requested value".into(),
        scope: TaskScope {
            app: profile.app().into(),
            account: None,
        },
        allowed_scope: None,
        allowed_row_edit_scope: None,
        allowed_modal_scope: None,
        allowed_owned_document_scope: None,
        scoped_revisit: None,
        scoped_commit: None,
        target: TargetSpec {
            semantic_target: target.clone(),
            label: profile.label().into(),
            group: None,
            role_hint: Some(profile.role().into()),
            row: None,
        },
        desired: desired.clone(),
        confirmation_scope: ConfirmationScope::CurrentUi,
        max_effect_class: interaction_contracts::desktop::effect::EffectClass::ReversibleEdit,
        required: Predicate::And {
            of: vec![
                Predicate::ContextMatches {
                    app: profile.app().into(),
                },
                Predicate::ReadValueEquals {
                    target,
                    expected: desired,
                    observed_after_action: true,
                },
            ],
        },
        budget: RootBudgetSpec {
            deadline_ms: input.deadline_ms,
            max_attempts: 1,
            max_observations: 4,
            max_recoveries: 0,
            max_replans: 0,
        },
    }
}

fn make_submitted_text_proof(
    root_task_id: &RootTaskId,
    task_revision: u64,
    root_epoch: u64,
    attempt_id: &AttemptId,
    deadline_ms: u64,
) -> BrowserCurrentUiProof {
    let profile = BrowserPageProfile::FixtureTextInput;
    let original = text_input_snapshot(1, "original-text-read", 20, 30, "");
    let original_binding = derive_browser_text_input_binding(&original, profile.label()).unwrap();
    let input = BrowserCurrentUiInput {
        root_task_id: root_task_id.clone(),
        task_revision,
        root_epoch,
        attempt_id: attempt_id.clone(),
        intent_id: Some("browser-intent".into()),
        session_epoch: 7,
        browser_page_profile: profile,
        goal_app: profile.app().into(),
        scope: scope(),
        original_binding: BrowserTargetBinding::TextInput(original_binding),
        expected: BrowserCurrentUiExpected::Text("Hello".into()),
        fence: BrowserCurrentUiFence::Submitted {
            input_span: TimeSpan {
                from_ms: 31,
                to_ms: 32,
            },
        },
        deadline_ms,
    };
    let mut verification = Verification::default();
    verification
        .register_browser_current_ui_input(input.clone())
        .unwrap();
    let fresh = text_input_snapshot(2, "fresh-text-read", 33, 35, "Hello");
    let binding = derive_browser_text_input_binding(&fresh, profile.label()).unwrap();
    verification
        .verify_browser_current_ui(readback(&input, &fresh, &binding, 40))
        .unwrap()
}

fn make_already_satisfied_text_proof(
    root_task_id: &RootTaskId,
    task_revision: u64,
    root_epoch: u64,
    attempt_id: &AttemptId,
    deadline_ms: u64,
) -> BrowserCurrentUiProof {
    let profile = BrowserPageProfile::FixtureTextInput;
    let original = text_input_snapshot(1, "original-text-read", 20, 30, "Hello");
    let original_binding = derive_browser_text_input_binding(&original, profile.label()).unwrap();
    let input = BrowserCurrentUiInput {
        root_task_id: root_task_id.clone(),
        task_revision,
        root_epoch,
        attempt_id: attempt_id.clone(),
        intent_id: None,
        session_epoch: 7,
        browser_page_profile: profile,
        goal_app: profile.app().into(),
        scope: scope(),
        original_binding: BrowserTargetBinding::TextInput(original_binding),
        expected: BrowserCurrentUiExpected::Text("Hello".into()),
        fence: BrowserCurrentUiFence::NoInputNeeded { fence_ms: 32 },
        deadline_ms,
    };
    let mut verification = Verification::default();
    verification
        .register_browser_current_ui_input(input.clone())
        .unwrap();
    let fresh = text_input_snapshot(2, "fresh-text-read", 33, 35, "Hello");
    let binding = derive_browser_text_input_binding(&fresh, profile.label()).unwrap();
    verification
        .verify_browser_current_ui(readback(&input, &fresh, &binding, 40))
        .unwrap()
}

fn browser_text_runtime_with_attempt(
    storage: &mut Storage,
    intent_id: Option<&str>,
) -> (TaskRuntime, RootTaskId, AttemptId, u64, u64, u64) {
    let profile = BrowserPageProfile::FixtureTextInput;
    let target = TargetSpec {
        semantic_target: SemanticTargetRef::new(profile.semantic_target()).unwrap(),
        label: profile.label().into(),
        group: None,
        role_hint: Some(profile.role().into()),
        row: None,
    };
    let draft = GoalDraft {
        app: profile.app().into(),
        account: None,
        target: target.clone(),
        desired: ExpectedValue::Text {
            value: "Hello".into(),
        },
        confirmation_scope: ConfirmationScope::CurrentUi,
        max_effect_class: EffectClass::ReversibleEdit,
    };
    let bundle = PlanBundle {
        subgoals: vec![Subgoal {
            id: "ensure-text".into(),
            description: "Set the registered fixture text input".into(),
            skill: "ui.ensure_value".into(),
            target: Some(target.semantic_target.clone()),
            expects: Vec::new(),
            scroll: None,
            select: None,
        }],
        dependencies: Vec::new(),
        required_observations: Vec::new(),
        expected_effects: Vec::new(),
        recovery_branches: Vec::new(),
        termination: Vec::new(),
    };

    let mut runtime = TaskRuntime::new(TaskConfig::new(vec![AppPack::browser_fixture()]));
    let CreateOutcome::Started(root_task_id) = runtime
        .create_root(storage, 1, "Set the browser fixture text entry to Hello")
        .unwrap()
    else {
        panic!("the test root should start immediately")
    };
    let confirmation = runtime
        .accept_draft_with_profile(
            storage,
            2,
            &draft,
            ExecutionDomain::HeadlessBrowser,
            Some(profile),
            &bundle,
        )
        .unwrap();
    runtime
        .answer_confirmation(storage, 3, &confirmation.confirmation_id, true)
        .unwrap();
    runtime.admission_passed(storage, 4).unwrap();

    let active = runtime.active().unwrap();
    let task_revision = active.row.task_revision;
    let root_epoch = active.row.root_epoch;
    let deadline_ms = active.row.deadline_ms.unwrap();
    let attempt_id = AttemptId::new("browser-attempt").unwrap();
    let decision_id = DecisionId::new("browser-decision").unwrap();
    storage
        .transaction::<_, StoreError>(|tx| {
            ReactionStore::open_decision(tx, &decision_id, &root_task_id, 1, 4)
        })
        .unwrap();
    let AdmitOutcome::Activated { activation } = runtime
        .admit_attempt(
            storage,
            &ReactionStore,
            &AdmitAttempt {
                attempt_id: attempt_id.clone(),
                decision_id,
                generation: 1,
                root_task_id: root_task_id.clone(),
                root_epoch,
                task_revision,
                plan_revision: 1,
                subgoal: "ensure-text".into(),
                skill: "ui.ensure_value".into(),
                quota: AttemptQuota {
                    actions: 1,
                    observations: 4,
                },
                deadline_ms,
                effect_class: EffectClass::ReversibleEdit,
                source: DecisionSource::Plan,
            },
            4,
            "{}",
        )
        .unwrap()
    else {
        panic!("the browser attempt should be admitted through TaskRuntime")
    };
    let admitted_attempt = TaskStore::load_attempt(storage.read(), attempt_id.as_str())
        .unwrap()
        .unwrap();
    assert_eq!(admitted_attempt.activation_seq, activation.activation_seq);
    assert_eq!(
        runtime.active().unwrap().row.activation_seq,
        activation.activation_seq,
    );
    if let Some(intent_id) = intent_id {
        runtime
            .attempt_dispatched(storage, &attempt_id, intent_id)
            .unwrap();
    }
    // Attempt admission advances only the durable activation fence. These
    // ordinary root transitions used to save the stale in-memory value (0)
    // over the authoritative sequence (1), which made a later completion
    // reject the correctly admitted attempt.
    runtime.await_evidence(storage, 5).unwrap();
    runtime.evidence_arrived(storage, 6).unwrap();
    // A caller with an older root snapshot must not be able to roll the
    // durable admission sequence back even after the active runtime is fixed.
    let mut stale_root = runtime.active().unwrap().row.clone();
    stale_root.activation_seq = 0;
    storage
        .transaction::<_, StoreError>(|tx| TaskStore::save_root(tx, &stale_root))
        .unwrap();
    let durable_root = TaskStore::load_root(storage.read(), root_task_id.as_str())
        .unwrap()
        .unwrap();
    assert_eq!(durable_root.activation_seq, activation.activation_seq);
    assert_eq!(
        TaskStore::load_attempt(storage.read(), attempt_id.as_str())
            .unwrap()
            .unwrap()
            .activation_seq,
        durable_root.activation_seq,
    );
    (
        runtime,
        root_task_id,
        attempt_id,
        task_revision,
        root_epoch,
        deadline_ms,
    )
}

#[test]
fn browser_text_proof_attempt_and_root_completion_commit_atomically() {
    let directory = tempfile::tempdir().unwrap();
    let database = directory.path().join("browser-completion.sqlite");
    let mut storage = Storage::open(&database).unwrap();
    let (mut runtime, root_task_id, attempt_id, task_revision, root_epoch, deadline_ms) =
        browser_text_runtime_with_attempt(&mut storage, Some("browser-intent"));

    storage
        .transaction::<_, StoreError>(|tx| {
            tx.execute_batch(
                "CREATE TRIGGER reject_browser_completion BEFORE UPDATE OF state ON root_tasks
                 WHEN NEW.state = 'completed'
                 BEGIN SELECT RAISE(ABORT, 'forced root completion failure'); END;",
            )?;
            Ok(())
        })
        .unwrap();
    let failed = runtime.complete_browser_current_ui(
        &mut storage,
        40,
        &attempt_id,
        false,
        make_submitted_text_proof(
            &root_task_id,
            task_revision,
            root_epoch,
            &attempt_id,
            deadline_ms,
        ),
    );
    assert!(failed.is_err());
    assert_eq!(runtime.active_state(), Some(RootState::Running));
    assert_eq!(
        TaskStore::load_root(storage.read(), root_task_id.as_str())
            .unwrap()
            .unwrap()
            .state,
        RootState::Running,
    );
    assert_eq!(
        TaskStore::load_attempt(storage.read(), attempt_id.as_str())
            .unwrap()
            .unwrap()
            .state,
        AttemptState::Dispatched,
    );
    assert!(
        VerificationStore::history(storage.read(), root_task_id.as_str())
            .unwrap()
            .is_empty()
    );
    assert_eq!(runtime.active().unwrap().budget.unwrap().attempts_used, 1);

    storage
        .transaction::<_, StoreError>(|tx| {
            tx.execute_batch("DROP TRIGGER reject_browser_completion;")?;
            Ok(())
        })
        .unwrap();
    assert_eq!(
        runtime
            .complete_browser_current_ui(
                &mut storage,
                41,
                &attempt_id,
                false,
                make_submitted_text_proof(
                    &root_task_id,
                    task_revision,
                    root_epoch,
                    &attempt_id,
                    deadline_ms,
                ),
            )
            .unwrap(),
        RootState::Completed,
    );
    assert_eq!(runtime.active_state(), None);
    assert_eq!(runtime.last_finished().unwrap().state, RootState::Completed);
    let attempt = TaskStore::load_attempt(storage.read(), attempt_id.as_str())
        .unwrap()
        .unwrap();
    assert_eq!(attempt.state, AttemptState::Settled);
    assert_eq!(attempt.intent_id.as_deref(), Some("browser-intent"));
    let history = VerificationStore::history(storage.read(), root_task_id.as_str()).unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].predicate, "browser.text_value@1");
    assert_eq!(history[1].predicate, "goal.required@1");

    drop(storage);
    let reopened = Storage::open(&database).unwrap();
    assert_eq!(
        TaskStore::load_root(reopened.read(), root_task_id.as_str())
            .unwrap()
            .unwrap()
            .state,
        RootState::Completed,
    );
    assert_eq!(
        TaskStore::load_attempt(reopened.read(), attempt_id.as_str())
            .unwrap()
            .unwrap()
            .state,
        AttemptState::Settled,
    );
    assert_eq!(
        VerificationStore::history(reopened.read(), root_task_id.as_str())
            .unwrap()
            .len(),
        2,
    );
}

#[test]
fn already_satisfied_browser_text_completion_refunds_the_attempt_once() {
    let mut storage = Storage::open_in_memory().unwrap();
    let (mut runtime, root_task_id, attempt_id, task_revision, root_epoch, deadline_ms) =
        browser_text_runtime_with_attempt(&mut storage, None);
    assert_eq!(runtime.active().unwrap().budget.unwrap().attempts_used, 1);

    storage
        .transaction::<_, StoreError>(|tx| {
            tx.execute_batch(
                "CREATE TRIGGER reject_browser_completion BEFORE UPDATE OF state ON root_tasks
                 WHEN NEW.state = 'completed'
                 BEGIN SELECT RAISE(ABORT, 'forced root completion failure'); END;",
            )?;
            Ok(())
        })
        .unwrap();
    assert!(
        runtime
            .complete_browser_current_ui(
                &mut storage,
                41,
                &attempt_id,
                true,
                make_already_satisfied_text_proof(
                    &root_task_id,
                    task_revision,
                    root_epoch,
                    &attempt_id,
                    deadline_ms,
                ),
            )
            .is_err()
    );
    let attempt = TaskStore::load_attempt(storage.read(), attempt_id.as_str())
        .unwrap()
        .unwrap();
    assert_eq!(attempt.state, AttemptState::Active);
    assert!(!attempt.refunded);
    assert_eq!(runtime.active().unwrap().budget.unwrap().attempts_used, 1);
    assert!(
        VerificationStore::history(storage.read(), root_task_id.as_str())
            .unwrap()
            .is_empty()
    );
    let attempts_used: i64 = storage
        .read()
        .query_row(
            "SELECT attempts_used FROM budget_ledger WHERE root_id = ?1",
            [root_task_id.as_str()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(attempts_used, 1);

    storage
        .transaction::<_, StoreError>(|tx| {
            tx.execute_batch("DROP TRIGGER reject_browser_completion;")?;
            Ok(())
        })
        .unwrap();

    runtime
        .complete_browser_current_ui(
            &mut storage,
            41,
            &attempt_id,
            true,
            make_already_satisfied_text_proof(
                &root_task_id,
                task_revision,
                root_epoch,
                &attempt_id,
                deadline_ms,
            ),
        )
        .unwrap();
    assert_eq!(runtime.last_finished().unwrap().state, RootState::Completed);
    assert_eq!(runtime.view().unwrap().attempts_used, 0);
    let attempt = TaskStore::load_attempt(storage.read(), attempt_id.as_str())
        .unwrap()
        .unwrap();
    assert_eq!(attempt.state, AttemptState::Settled);
    assert!(attempt.refunded);
    let attempts_used: i64 = storage
        .read()
        .query_row(
            "SELECT attempts_used FROM budget_ledger WHERE root_id = ?1",
            [root_task_id.as_str()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(attempts_used, 0);
    assert_eq!(
        VerificationStore::history(storage.read(), root_task_id.as_str())
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn submitted_receipt_requires_a_later_same_checkbox_read_and_persists_current_ui_effect() {
    let (mut verification, _original, input) = submitted_input();
    verification
        .register_browser_current_ui_input(input.clone())
        .unwrap();
    let fresh = snapshot(2, "fresh-read", 33, 35, BrowserObservedBool::True);
    let binding =
        derive_browser_checkbox_binding(&fresh, input.browser_page_profile.label()).unwrap();
    let readback = readback(&input, &fresh, &binding, 40);

    let proof = verification.verify_browser_current_ui(readback).unwrap();
    let BrowserCurrentUiWitness::Checkbox(witness) = proof.witness() else {
        panic!("checkbox readback must retain its typed witness")
    };
    assert!(witness.observed_checked);
    assert_eq!(witness.backend_dom_node_id, 17);
    let result = proof.result.clone();
    assert_eq!(result.root_task_id, input.root_task_id);
    assert_eq!(result.attempt_id, Some(input.attempt_id.clone()));
    assert_eq!(result.intent_id.as_deref(), Some("browser-intent"));
    assert_eq!(result.predicate, "browser.checkbox_state@1");
    assert_eq!(
        result.target.as_ref().unwrap().as_str(),
        "browser.fixture.background_option"
    );
    assert_eq!(result.status, EffectStatus::Satisfied);
    assert_eq!(
        result.input_span,
        Some(TimeSpan {
            from_ms: 31,
            to_ms: 32
        })
    );
    assert_eq!(result.observed_ms, 33);
    assert_eq!(result.causality, Causality::Unknown);

    let mut storage = Storage::open_in_memory().unwrap();
    assert!(conclude_current_ui(&mut storage, result.clone()).is_err());
    let goal = frozen_goal(&input);
    let goal_result = conclude_browser_current_ui(
        &mut storage,
        &goal,
        &input.root_task_id,
        input.task_revision,
        input.root_epoch,
        proof,
    )
    .unwrap();
    assert_eq!(goal_result.predicate, "goal.required@1");
    let history = VerificationStore::history(storage.read(), input.root_task_id.as_str()).unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0], result);
    assert_eq!(history[1], goal_result);
    assert!(history[1].revision > history[0].revision);
}

#[test]
fn already_satisfied_uses_a_no_input_fence_without_synthetic_receipt_or_span() {
    let original = snapshot(1, "original-read", 20, 30, BrowserObservedBool::True);
    let input = BrowserCurrentUiInput {
        root_task_id: RootTaskId::new("browser-root").unwrap(),
        task_revision: 4,
        root_epoch: 2,
        attempt_id: AttemptId::new("already-satisfied-attempt").unwrap(),
        intent_id: None,
        session_epoch: 7,
        browser_page_profile: BrowserPageProfile::FixtureBackgroundOption,
        goal_app: BrowserPageProfile::FixtureBackgroundOption.app().into(),
        scope: scope(),
        original_binding: BrowserTargetBinding::Checkbox(
            derive_browser_checkbox_binding(
                &original,
                BrowserPageProfile::FixtureBackgroundOption.label(),
            )
            .unwrap(),
        ),
        expected: BrowserCurrentUiExpected::Checkbox(true),
        fence: BrowserCurrentUiFence::NoInputNeeded { fence_ms: 40 },
        deadline_ms: 500,
    };
    let mut verification = Verification::default();
    verification
        .register_browser_current_ui_input(input.clone())
        .unwrap();
    let fresh = snapshot(2, "fresh-after-step", 41, 43, BrowserObservedBool::True);
    let binding =
        derive_browser_checkbox_binding(&fresh, input.browser_page_profile.label()).unwrap();
    let proof = verification
        .verify_browser_current_ui(readback(&input, &fresh, &binding, 45))
        .unwrap();
    let result = proof.result.clone();
    assert_eq!(result.intent_id, None);
    assert_eq!(result.attempt_id, Some(input.attempt_id.clone()));
    assert_eq!(result.input_span, None);
    assert_eq!(result.causality, Causality::NotApplicable);
    assert_eq!(result.observed_ms, 41);

    let goal = frozen_goal(&input);
    let mut storage = Storage::open_in_memory().unwrap();
    let goal_result = conclude_browser_current_ui(
        &mut storage,
        &goal,
        &input.root_task_id,
        input.task_revision,
        input.root_epoch,
        proof,
    )
    .unwrap();
    assert_eq!(goal_result.predicate, "goal.required@1");
    let history = VerificationStore::history(storage.read(), input.root_task_id.as_str()).unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0], result);
    assert_eq!(history[1], goal_result);
}

#[test]
fn read_start_must_be_strictly_after_the_real_input_end() {
    let (mut verification, _, input) = submitted_input();
    verification
        .register_browser_current_ui_input(input.clone())
        .unwrap();
    let at_input_end = snapshot(2, "overlapping-read", 32, 35, BrowserObservedBool::True);
    let binding =
        derive_browser_checkbox_binding(&at_input_end, input.browser_page_profile.label()).unwrap();
    assert_eq!(
        verification
            .verify_browser_current_ui(readback(&input, &at_input_end, &binding, 40))
            .unwrap_err(),
        BrowserCurrentUiRejection::SnapshotBeforeFence
    );
}

#[test]
fn text_receipt_only_fences_a_newer_exact_text_input_readback() {
    let original = text_input_snapshot(1, "text-original-read", 20, 30, "");
    let original_binding =
        derive_browser_text_input_binding(&original, BrowserPageProfile::FixtureTextInput.label())
            .unwrap();
    let input = BrowserCurrentUiInput {
        root_task_id: RootTaskId::new("text-browser-root").unwrap(),
        task_revision: 4,
        root_epoch: 2,
        attempt_id: AttemptId::new("text-browser-attempt").unwrap(),
        intent_id: Some("text-browser-intent".into()),
        session_epoch: 7,
        browser_page_profile: BrowserPageProfile::FixtureTextInput,
        goal_app: BrowserPageProfile::FixtureTextInput.app().into(),
        scope: scope(),
        original_binding: BrowserTargetBinding::TextInput(original_binding),
        expected: BrowserCurrentUiExpected::Text("Hello".into()),
        fence: BrowserCurrentUiFence::Submitted {
            input_span: TimeSpan {
                from_ms: 31,
                to_ms: 32,
            },
        },
        deadline_ms: 500,
    };
    let mut wrong_expected_type = input.clone();
    wrong_expected_type.expected = BrowserCurrentUiExpected::Checkbox(true);
    assert_eq!(
        Verification::default()
            .register_browser_current_ui_input(wrong_expected_type)
            .unwrap_err(),
        BrowserCurrentUiRejection::InvalidInput
    );
    let mut oversized_expected = input.clone();
    oversized_expected.expected = BrowserCurrentUiExpected::Text("界".repeat(683));
    assert_eq!(
        Verification::default()
            .register_browser_current_ui_input(oversized_expected)
            .unwrap_err(),
        BrowserCurrentUiRejection::InvalidInput
    );
    let mut verification = Verification::default();
    verification
        .register_browser_current_ui_input(input.clone())
        .unwrap();

    let at_fence = text_input_snapshot(2, "text-at-fence", 32, 35, "Hello");
    let at_fence_binding =
        derive_browser_text_input_binding(&at_fence, BrowserPageProfile::FixtureTextInput.label())
            .unwrap();
    assert_eq!(
        verification
            .verify_browser_current_ui(readback(&input, &at_fence, &at_fence_binding, 40))
            .unwrap_err(),
        BrowserCurrentUiRejection::SnapshotBeforeFence
    );

    let wrong_value = text_input_snapshot(2, "text-wrong-value", 33, 35, "Other");
    let wrong_value_binding = derive_browser_text_input_binding(
        &wrong_value,
        BrowserPageProfile::FixtureTextInput.label(),
    )
    .unwrap();
    assert_eq!(
        verification
            .verify_browser_current_ui(readback(&input, &wrong_value, &wrong_value_binding, 40,))
            .unwrap_err(),
        BrowserCurrentUiRejection::ValueMismatch
    );

    let fresh = text_input_snapshot(3, "text-fresh-read", 36, 38, "Hello");
    let binding =
        derive_browser_text_input_binding(&fresh, BrowserPageProfile::FixtureTextInput.label())
            .unwrap();
    let proof = verification
        .verify_browser_current_ui(readback(&input, &fresh, &binding, 40))
        .unwrap();
    let BrowserCurrentUiWitness::TextInput(witness) = proof.witness() else {
        panic!("text readback must retain its typed witness")
    };
    assert_eq!(witness.source_sequence, 3);
    assert_eq!(witness.backend_dom_node_id, 23);
    assert_eq!(witness.text_input.value, "Hello");
    let result = proof.result.clone();
    assert_eq!(result.predicate, "browser.text_value@1");
    assert_eq!(result.status, EffectStatus::Satisfied);
    assert_eq!(result.confirmation_scope, ConfirmationScope::CurrentUi);
    assert_eq!(result.causality, Causality::Unknown);
    assert_eq!(
        result.input_span,
        Some(TimeSpan {
            from_ms: 31,
            to_ms: 32,
        })
    );

    let goal = frozen_goal(&input);
    let mut wrong_goal = goal.clone();
    wrong_goal.desired = ExpectedValue::Text {
        value: "Different".into(),
    };
    wrong_goal.required = Predicate::And {
        of: vec![
            Predicate::ContextMatches {
                app: wrong_goal.scope.app.clone(),
            },
            Predicate::ReadValueEquals {
                target: wrong_goal.target.semantic_target.clone(),
                expected: wrong_goal.desired.clone(),
                observed_after_action: true,
            },
        ],
    };
    assert!(wrong_goal.validate().is_ok());
    let mut mismatch_storage = Storage::open_in_memory().unwrap();
    assert!(
        conclude_browser_current_ui(
            &mut mismatch_storage,
            &wrong_goal,
            &input.root_task_id,
            input.task_revision,
            input.root_epoch,
            proof.clone(),
        )
        .is_err()
    );
    assert!(
        VerificationStore::history(mismatch_storage.read(), input.root_task_id.as_str())
            .unwrap()
            .is_empty()
    );

    let mut rollback_storage = Storage::open_in_memory().unwrap();
    rollback_storage
        .transaction::<_, StoreError>(|tx| {
            tx.execute_batch(
                "CREATE TRIGGER reject_browser_goal_alias BEFORE INSERT ON effect_results
                 WHEN NEW.result_id LIKE 'effect-%'
                 BEGIN SELECT RAISE(ABORT, 'forced alias failure'); END;",
            )?;
            Ok(())
        })
        .unwrap();
    assert!(
        conclude_browser_current_ui(
            &mut rollback_storage,
            &goal,
            &input.root_task_id,
            input.task_revision,
            input.root_epoch,
            proof.clone(),
        )
        .is_err()
    );
    assert!(
        VerificationStore::history(rollback_storage.read(), input.root_task_id.as_str())
            .unwrap()
            .is_empty()
    );

    let mut storage = Storage::open_in_memory().unwrap();
    assert!(conclude_current_ui(&mut storage, result.clone()).is_err());
    let goal_result = conclude_browser_current_ui(
        &mut storage,
        &goal,
        &input.root_task_id,
        input.task_revision,
        input.root_epoch,
        proof,
    )
    .unwrap();
    assert_eq!(goal_result.predicate, "goal.required@1");
    assert_eq!(
        VerificationStore::latest(storage.read(), input.root_task_id.as_str()).unwrap(),
        Some(goal_result.clone())
    );
    let history = VerificationStore::history(storage.read(), input.root_task_id.as_str()).unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0], result);
    assert_eq!(history[1], goal_result);
}

#[test]
fn exact_attempt_scope_and_node_identity_are_required() {
    let (mut verification, _, input) = submitted_input();
    verification
        .register_browser_current_ui_input(input.clone())
        .unwrap();
    let fresh = snapshot(2, "fresh-read", 33, 35, BrowserObservedBool::True);
    let binding =
        derive_browser_checkbox_binding(&fresh, input.browser_page_profile.label()).unwrap();

    let mut wrong_attempt = readback(&input, &fresh, &binding, 40);
    let another_attempt = AttemptId::new("other-attempt").unwrap();
    wrong_attempt.attempt_id = &another_attempt;
    assert_eq!(
        verification
            .verify_browser_current_ui(wrong_attempt)
            .unwrap_err(),
        BrowserCurrentUiRejection::AttemptMismatch
    );

    let mut other_scope = input.scope.clone();
    other_scope.generation += 1;
    let mut wrong_scope = readback(&input, &fresh, &binding, 40);
    wrong_scope.scope = &other_scope;
    assert_eq!(
        verification
            .verify_browser_current_ui(wrong_scope)
            .unwrap_err(),
        BrowserCurrentUiRejection::ScopeMismatch
    );

    let mut changed_node = fresh.clone();
    changed_node.nodes[1].backend_dom_node_id = Some(18);
    let changed_binding =
        derive_browser_checkbox_binding(&changed_node, input.browser_page_profile.label()).unwrap();
    let wrong_node = readback(&input, &changed_node, &changed_binding, 40);
    assert_eq!(
        verification
            .verify_browser_current_ui(wrong_node)
            .unwrap_err(),
        BrowserCurrentUiRejection::BindingMismatch
    );

    let mut foreign_document = fresh.clone();
    foreign_document.context.document_loader_id = "document-2".into();
    foreign_document.target_context_hash =
        browser_target_context_hash(&foreign_document.context).unwrap();
    let foreign_binding =
        derive_browser_checkbox_binding(&foreign_document, input.browser_page_profile.label())
            .unwrap();
    assert_eq!(
        verification
            .verify_browser_current_ui(readback(&input, &foreign_document, &foreign_binding, 40))
            .unwrap_err(),
        BrowserCurrentUiRejection::ScopeMismatch
    );
}

#[test]
fn unknown_disabled_checked_and_unmatched_state_never_become_success() {
    let (mut verification, _, input) = submitted_input();
    verification
        .register_browser_current_ui_input(input.clone())
        .unwrap();

    let unknown_checked = snapshot(2, "unknown-checked", 33, 35, BrowserObservedBool::Unknown);
    assert_eq!(
        verification
            .verify_browser_current_ui(readback(
                &input,
                &unknown_checked,
                &input.original_binding,
                40,
            ))
            .unwrap_err(),
        BrowserCurrentUiRejection::BindingMismatch
    );

    let mut disabled = snapshot(2, "disabled", 33, 35, BrowserObservedBool::True);
    disabled.nodes[1].disabled = BrowserObservedBool::True;
    assert_eq!(
        verification
            .verify_browser_current_ui(readback(&input, &disabled, &input.original_binding, 40,))
            .unwrap_err(),
        BrowserCurrentUiRejection::BindingMismatch
    );

    let mut unknown_disabled = snapshot(2, "unknown-disabled", 33, 35, BrowserObservedBool::True);
    unknown_disabled.nodes[1].disabled = BrowserObservedBool::Unknown;
    assert_eq!(
        verification
            .verify_browser_current_ui(readback(
                &input,
                &unknown_disabled,
                &input.original_binding,
                40,
            ))
            .unwrap_err(),
        BrowserCurrentUiRejection::BindingMismatch
    );

    let unchanged = snapshot(2, "unchanged", 33, 35, BrowserObservedBool::False);
    let unchanged_binding =
        derive_browser_checkbox_binding(&unchanged, input.browser_page_profile.label()).unwrap();
    assert_eq!(
        verification
            .verify_browser_current_ui(readback(&input, &unchanged, &unchanged_binding, 40))
            .unwrap_err(),
        BrowserCurrentUiRejection::ValueMismatch
    );
}

#[test]
fn complete_read_must_be_fresh_and_inside_its_deadline() {
    let (mut verification, _, mut input) = submitted_input();
    input.deadline_ms = 5_000;
    verification
        .register_browser_current_ui_input(input.clone())
        .unwrap();
    let fresh = snapshot(2, "fresh-read", 33, 35, BrowserObservedBool::True);
    let binding =
        derive_browser_checkbox_binding(&fresh, input.browser_page_profile.label()).unwrap();
    let future_finish = readback(&input, &fresh, &binding, 34);
    assert_eq!(
        verification
            .verify_browser_current_ui(future_finish)
            .unwrap_err(),
        BrowserCurrentUiRejection::SnapshotNotFresh
    );
    assert!(
        verification
            .verify_browser_current_ui(readback(&input, &fresh, &binding, 500))
            .is_ok()
    );
    let stale_read = readback(&input, &fresh, &binding, 2_034);
    assert_eq!(
        verification
            .verify_browser_current_ui(stale_read)
            .unwrap_err(),
        BrowserCurrentUiRejection::SnapshotExpired
    );
    let at_deadline = snapshot(
        3,
        "read-at-deadline",
        4_990,
        4_995,
        BrowserObservedBool::True,
    );
    let at_deadline_binding =
        derive_browser_checkbox_binding(&at_deadline, input.browser_page_profile.label()).unwrap();
    assert_eq!(
        verification
            .verify_browser_current_ui(readback(&input, &at_deadline, &at_deadline_binding, 5_000))
            .unwrap_err(),
        BrowserCurrentUiRejection::SnapshotExpired
    );
}

#[test]
fn register_rejects_synthetic_submitted_input_and_conflicting_same_attempt() {
    let (mut verification, _, mut input) = submitted_input();
    input.intent_id = None;
    assert_eq!(
        verification
            .register_browser_current_ui_input(input)
            .unwrap_err(),
        BrowserCurrentUiRejection::InputBeforeBinding
    );

    let (mut verification, _, input) = submitted_input();
    verification
        .register_browser_current_ui_input(input.clone())
        .unwrap();
    let mut conflict = input.clone();
    conflict.deadline_ms += 1;
    assert_eq!(
        verification
            .register_browser_current_ui_input(conflict)
            .unwrap_err(),
        BrowserCurrentUiRejection::ConflictingAttempt
    );
}
