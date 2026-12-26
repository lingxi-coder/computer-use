import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  auditOwnedFirstSaveEvidence, exportOwnedFirstSaveAuditEvidence,
} from './owned-first-save-audit.mjs';

const HOST_SCHEMA_VERSION = 13;
const PRIVATE_TEXT = 'PRIVATE_TEXT_MUST_NOT_LEAK';
const TARGET_PATH = '/private/tmp/owned-first-save-01/cu-mvp-textedit-01.txt';
const CONTENT = 'Lingxi TextEdit verification TEXTEDIT-01.\n';
const IDENTITY = { suite: 'textedit', task_id: 'TEXTEDIT-01', seed: 1 };
const ROOT_ID = 'root-first-save-1';
const ATTEMPT_ID = 'attempt-first-save-1';
const TRANSITION_ID = 'transition-first-save-1';
const EDIT_INTENT_ID = 'intent-0';
const COMMIT_INTENT_ID = 'intent-4';
const CONTENT_SHA256 = createHash('sha256').update(CONTENT, 'utf8').digest('hex');
const SOURCE_NAMESPACE_1 = '22222222-2222-4222-8222-222222222222';
const SOURCE_NAMESPACE_2 = '33333333-3333-4333-8333-333333333333';
const SOURCE_NAMESPACE_3 = '44444444-4444-4444-8444-444444444444';

// This fixture is emitted by the Rust OwnedFirstSaveReceiptChain test and
// cross-checked against Rust's serde serialization and action commitments.
const RUST_CHAIN_FIXTURE = JSON.parse(readFileSync(new URL(
  '../../contracts/desktop-v1/owned-first-save-chain.json', import.meta.url,
), 'utf8'));
const RUST_CHAIN = RUST_CHAIN_FIXTURE.chain;

const schemaSource = readFileSync(new URL(
  '../../crates/interaction-engine/src/infrastructure/schema.rs', import.meta.url,
), 'utf8');
const migrations = [...schemaSource.matchAll(/^    r#"\n([\s\S]*?)^"#,?/gmu)].map(match => match[1]);
assert.equal(migrations.length, HOST_SCHEMA_VERSION, 'Node fixture follows all current Rust migrations');
const migrationList = schemaSource.slice(schemaSource.indexOf('= &[') + 4, schemaSource.lastIndexOf('];'));
assert.equal(migrationList.replace(/^    r#"\n[\s\S]*?^"#,?/gmu, '').trim(), '',
  'Update the loader if Rust migration literals change format');

function pathCommitment(path, domain = 'computer-use-owned-first-save-target-v1\n') {
  return createHash('sha256').update(domain, 'utf8').update(path, 'utf8').digest('hex');
}

function actionHash(stage, targetPath, text) {
  const { dirname, basename } = awaitlessPath;
  const action = stage === 'edit_receiver'
    ? { kind: 'set_value', value: text }
    : stage === 'set_directory'
      ? { kind: 'set_value', value: dirname(targetPath) }
      : stage === 'set_filename'
        ? { kind: 'set_value', value: basename(targetPath) }
        : { kind: 'press' };
  const primitive = JSON.stringify({ type: 'ax_action', payload: { action } });
  return createHash('sha256')
    .update('computer-use-owned-first-save-action-v1\n', 'utf8')
    .update(primitive, 'utf8')
    .digest('hex');
}

const awaitlessPath = await import('node:path');

function closeJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function projectSourceRead(stageIndex, observedMs) {
  const stage = ['edit_receiver', 'open_save_panel', 'set_directory', 'set_filename', 'commit_save'][stageIndex];
  const targetRef = [
    'owned-first-save:text-receiver', 'owned-first-save:save-as-menu-item',
    'owned-first-save:save-panel:directory', 'owned-first-save:save-panel:filename',
    'owned-first-save:save-panel:save',
  ][stageIndex];
  const read = {
    source_session_id: 'source-session-first-save',
    session_epoch: RUST_CHAIN.scope.session_epoch,
    snapshot_id: `source-read-${stageIndex}`,
    clock_domain: `macos/${RUST_CHAIN.scope.session_epoch}/wall`,
    identity_boundary: { namespace: SOURCE_NAMESPACE_1, generation: 1 },
    source_sequence: stageIndex + 1,
    observed_ms: observedMs,
    valid_until_ms: 1_800_000_009_000,
  };
  const receiver = stageIndex < 2 ? {
    registration_id: RUST_CHAIN.scope.untitled_registration_id,
    process: RUST_CHAIN.scope.owner_process,
    window_id: RUST_CHAIN.scope.owner_window_id,
    object_ref: 'ax-text-view-old',
    plain_text: true,
    value_sha256: stageIndex === 1 ? CONTENT_SHA256 : null,
    value_byte_count: stageIndex === 1 ? Buffer.byteLength(CONTENT) : null,
    value_observed_ms: stageIndex === 1 ? observedMs + 1 : null,
  } : null;
  return { stage, read, target_ref: targetRef, proof_sha256: 'a'.repeat(64), receiver };
}

function savedDocument(scope) {
  return {
    scope: structuredClone(scope),
    source_session_id: 'source-session-first-save',
    session_epoch: scope.session_epoch,
    snapshot_id: 'source-saved-document',
    clock_domain: `macos/${scope.session_epoch}/wall`,
    identity_boundary: { namespace: SOURCE_NAMESPACE_1, generation: 1 },
    source_sequence: 6,
    observed_ms: 1_800_000_005_600,
    valid_until_ms: 1_800_000_009_000,
    owner_process: structuredClone(scope.owner_process),
    owner_window_id: scope.owner_window_id,
    document_format: {
      document_format: 'plain_text', format_menu_census_complete: true,
      enabled_make_rich_text_item_count: 1, make_plain_text_item_count: 0,
    },
    no_active_save_panel: true,
    receiver_object_ref: 'ax-text-view-old',
    ax_document_path_sha256_before: scope.target_path_sha256,
    ax_document_path_sha256_after: scope.target_path_sha256,
    ax_document_read_before_ms: 1_800_000_005_601,
    ax_document_read_after_ms: 1_800_000_005_615,
    value_sha256: CONTENT_SHA256,
    value_byte_count: Buffer.byteLength(CONTENT),
    value_observed_ms: 1_800_000_005_610,
    application_focused_object_ref: 'ax-text-view-old',
    system_focused_object_ref: 'ax-text-view-old',
    scope_complete: true,
    observer_state: 'continuous',
    secure: false,
  };
}

function registration(targetPath, { registrationId = '55555555-5555-4555-8555-555555555555', pid = 43 } = {}) {
  return {
    version: 1,
    registration_id: registrationId,
    pid,
    start_seconds: 1_700_000_100,
    start_micros: 123_457,
    executable_path: '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit',
    bundle_id: 'com.apple.TextEdit',
    document_path: targetPath,
    document_sha256: CONTENT_SHA256,
    document_dev: 9,
    document_ino: 10,
    directory_dev: 1,
    directory_ino: 2,
    issued_unix_ms: 1_800_000_006_000,
  };
}

function buildEvidence({ includeEvent = true } = {}) {
  const scope = structuredClone(RUST_CHAIN.scope);
  const outputDirectory = awaitlessPath.dirname(TARGET_PATH);
  const targetScope = {
    task_id: 'TEXTEDIT-01',
    seed: 1,
    application: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit' },
    output_directory: outputDirectory,
    file_name: awaitlessPath.basename(TARGET_PATH),
    document_format: 'plain_text',
    initial_state: 'absent_untitled_first_save',
    no_other_files: true,
    operations: ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'],
  };
  const rootProfile = {
    catalog_id: 'textedit-catalog-v1',
    selector: 'textedit-first-save-v1',
    source_freeze_sha256: 'b'.repeat(64),
    source_request_sha256: 'c'.repeat(64),
    goals_sha256: 'd'.repeat(64),
    suite: 'textedit',
    task_id: 'TEXTEDIT-01',
    seed: 1,
  };
  const goal = {
    root_task_id: ROOT_ID,
    task_revision: 1,
    execution_domain: 'foreground_native',
    browser_page_profile: null,
    user_text: PRIVATE_TEXT,
    scope: { app: 'com.apple.TextEdit', account: null },
    allowed_owned_document_scope: targetScope,
    target: { semantic_target: 'text-edit-document', label: 'PRIVATE_AX_LABEL', group: null, role_hint: 'AXTextArea', row: null },
    desired: { type: 'text', value: CONTENT },
    confirmation_scope: 'ui_revisit',
    max_effect_class: 'reversible_edit',
    required: { op: 'and', of: [
      { op: 'context_matches', app: 'com.apple.TextEdit' },
      { op: 'read_value_equals', target: 'text-edit-document', expected: { type: 'text', value: CONTENT }, observed_after_action: true },
      { op: 'revisited', target: 'text-edit-document' },
    ] },
    budget: { deadline_ms: 10_000, max_attempts: 2, max_observations: 8, max_recoveries: 0, max_replans: 0 },
  };
  const origin = {
    witness: {
      scope,
      receipt_chain: structuredClone(RUST_CHAIN),
      source_reads: [
        projectSourceRead(0, 1_800_000_000_110),
        projectSourceRead(1, 1_800_000_000_200),
        projectSourceRead(2, 1_800_000_000_300),
        projectSourceRead(3, 1_800_000_000_400),
        projectSourceRead(4, 1_800_000_000_500),
      ],
      saved_document: savedDocument(scope),
    },
    promoted_source: {
      registration_id: '66666666-6666-4666-8666-666666666666',
      process: scope.owner_process,
      identity_boundary: { namespace: SOURCE_NAMESPACE_2, generation: 1 },
      snapshot_id: 'source-promoted-before-reopen',
      source_sequence: 20,
      observed_ms: 1_800_000_005_700,
      valid_until_ms: 1_800_000_009_000,
      clock_domain: `macos/${scope.session_epoch + 1}/wall`,
      value_sha256: CONTENT_SHA256,
      value_byte_count: Buffer.byteLength(CONTENT),
    },
    completed_ms: RUST_CHAIN.receipts[4].receipt_at_ms,
  };
  const challenge = {
    version: 1,
    transition_id: TRANSITION_ID,
    root_task_id: ROOT_ID,
    task_revision: 1,
    root_epoch: 1,
    old_registration_id: origin.promoted_source.registration_id,
    save_attempt_id: ATTEMPT_ID,
    save_intent_id: COMMIT_INTENT_ID,
    save_span: {
      from_ms: RUST_CHAIN.receipts[4].submitted_at_ms,
      to_ms: RUST_CHAIN.receipts[4].input_end_ms,
    },
    expected_sha256: CONTENT_SHA256,
    expected_byte_length: Buffer.byteLength(CONTENT),
    old_device_session_epoch: scope.session_epoch + 1,
    expected_device_session_epoch: scope.session_epoch + 2,
    old_source_namespace: SOURCE_NAMESPACE_2,
    clock_domain: `macos/${scope.session_epoch + 1}/wall`,
    deadline_ms: 1_800_000_009_500,
  };
  const newRegistration = registration(TARGET_PATH);
  const fileVersion = {
    dev: 9,
    ino: 10,
    size: Buffer.byteLength(CONTENT),
    sha256: CONTENT_SHA256,
    mtime_ns: '1800000000600000000',
    ctime_ns: '1800000000600000001',
  };
  const completion = {
    version: 1,
    transition_id: TRANSITION_ID,
    root_task_id: ROOT_ID,
    task_revision: 1,
    root_epoch: 1,
    new_registration: newRegistration,
    file_lineage: {
      directory_dev: 1,
      directory_ino: 2,
      before_close: structuredClone(fileVersion),
      after_close: structuredClone(fileVersion),
      after_reopen: structuredClone(fileVersion),
    },
    new_device_session_epoch: scope.session_epoch + 2,
    reopen_boundary_ms: 1_800_000_006_500,
    clock_domain: challenge.clock_domain,
  };
  const finalSource = {
    registration_id: newRegistration.registration_id,
    process: {
      pid: newRegistration.pid,
      start_seconds: newRegistration.start_seconds,
      start_micros: newRegistration.start_micros,
    },
    identity_boundary: { namespace: SOURCE_NAMESPACE_3, generation: 1 },
    snapshot_id: 'source-reopened-final',
    source_sequence: 24,
    observed_ms: 1_800_000_006_800,
    valid_until_ms: 1_800_000_009_000,
    clock_domain: `macos/${scope.session_epoch + 2}/wall`,
    value_sha256: CONTENT_SHA256,
    value_byte_count: Buffer.byteLength(CONTENT),
  };
  const valueObservedMs = 1_800_000_006_850;
  const event = {
    version: 1,
    root_task_id: ROOT_ID,
    task_revision: 1,
    root_epoch: 1,
    transition_id: TRANSITION_ID,
    save_attempt_id: ATTEMPT_ID,
    edit_intent_id: EDIT_INTENT_ID,
    commit_intent_id: COMMIT_INTENT_ID,
    effect_result_id: `effect-${ROOT_ID}`,
    effect_revision: 1,
    session_epoch: scope.session_epoch + 2,
    source: finalSource,
    value_observed_ms: valueObservedMs,
    verified_ms: 1_800_000_006_900,
    max_age_ms: 2_000,
    reopen_boundary_ms: completion.reopen_boundary_ms,
    receiver: {
      window_id: 'window-textedit-new',
      window_object_ref: 'ax-window-new',
      actual_object_ref: 'ax-text-view-new',
      profile: 'owned_plain_text_value_setter_v1',
      scope_complete: true,
      profile_eligible: true,
      marked_range_stable_unmarked: true,
      observer_state: 'continuous',
      secure: false,
      document_binding_verified: true,
      document_binding: {
        before: {
          status: 'value', api_code: 0, cf_type_id: 1,
          observed_ms: finalSource.observed_ms + 1, timely: true, registered_path_matches: true,
        },
        after: {
          status: 'value', api_code: 0, cf_type_id: 1,
          observed_ms: finalSource.observed_ms + 2, timely: true, registered_path_matches: true,
        },
      },
      value_readback: {
        receiver_object_ref: 'ax-text-view-new',
        receiver_same_cf_as_actual_object_ref: true,
        observed_ms: valueObservedMs,
        sha256: CONTENT_SHA256,
        utf8_byte_count: Buffer.byteLength(CONTENT),
      },
    },
  };
  const effect = {
    result_id: event.effect_result_id,
    revision: 1,
    root_task_id: ROOT_ID,
    attempt_id: ATTEMPT_ID,
    intent_id: EDIT_INTENT_ID,
    predicate: 'goal.required@1',
    target: 'text-edit-document',
    status: 'satisfied',
    evidence_group: [
      origin.witness.source_reads[0].read.snapshot_id,
      origin.witness.source_reads[1].read.snapshot_id,
      origin.witness.saved_document.snapshot_id,
      origin.promoted_source.snapshot_id,
      finalSource.snapshot_id,
      TRANSITION_ID,
    ],
    input_span: {
      from_ms: RUST_CHAIN.receipts[0].submitted_at_ms,
      to_ms: RUST_CHAIN.receipts[0].input_end_ms,
    },
    observed_ms: valueObservedMs,
    confirmation_scope: 'ui_revisit',
    causality: 'unknown',
  };
  return {
    rootId: ROOT_ID,
    targetPath: TARGET_PATH,
    content: CONTENT,
    profile: rootProfile,
    targetScope,
    goal,
    origin,
    challenge,
    completion,
    event,
    effect,
    includeEvent,
  };
}

function withDatabase(seed, run) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'owned-first-save-audit-'));
  chmodSync(directory, 0o700);
  const dbPath = join(directory, 'host.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  try {
    for (const [index, migration] of migrations.entries()) {
      db.exec('BEGIN IMMEDIATE');
      db.exec(migration);
      db.exec(`PRAGMA user_version = ${index + 1}`);
      db.exec('COMMIT');
    }
    seedDatabase(db, seed);
    db.close();
    chmodSync(dbPath, 0o600);
    return run({ dbPath, directory, db: null });
  } finally {
    try { db.close(); } catch { /* already closed */ }
    rmSync(directory, { recursive: true, force: true });
  }
}

function seedDatabase(db, seed) {
  const scope = seed.origin.witness.scope;
  db.prepare(`INSERT INTO root_tasks(
    root_id, seq, user_text, state, state_origin, task_revision, root_epoch,
    goal_json, created_ms, frozen_ms, deadline_ms, allowed_scope_app,
    allowed_owned_document_scope_json, frozen_profile_json
  ) VALUES (?, 1, ?, 'completed', 'running', 1, 1, ?, 10, 11, ?, NULL, ?, ?)`)
    .run(seed.rootId, PRIVATE_TEXT, JSON.stringify(seed.goal), 1_800_000_009_500,
      JSON.stringify(seed.targetScope), JSON.stringify(seed.profile));
  db.prepare(`INSERT INTO decisions(decision_id, root_id, generation, state, source, created_ms, consumed_attempt)
    VALUES ('decision-first-save', ?, 1, 'consumed', 'plan', 12, ?)`)
    .run(seed.rootId, ATTEMPT_ID);
  db.prepare(`INSERT INTO attempts(
    attempt_id, root_id, decision_id, generation, state, skill, subgoal, quota_actions,
    quota_observations, activation_seq, root_epoch, task_revision, plan_revision,
    deadline_ms, effect_class, source, refunded, created_ms, intent_id
  ) VALUES (?, ?, 'decision-first-save', 1, 'settled', 'ui.owned_first_save', 'first-save', 5, 7,
    1, 1, 1, 1, ?, 'reversible_edit', 'plan', 0, 12, ?)`)
    .run(ATTEMPT_ID, seed.rootId, 1_800_000_009_500, COMMIT_INTENT_ID);
  db.prepare(`INSERT INTO owned_revisit_transitions(
    transition_id, root_id, save_attempt_id, task_revision, root_epoch, state,
    challenge_json, completion_json, origin_json, created_ms, deadline_ms
  ) VALUES (?, ?, ?, 1, 1, 'completed', ?, ?, ?, 1_800_000_006_000, ?)`)
    .run(TRANSITION_ID, seed.rootId, ATTEMPT_ID, JSON.stringify(seed.challenge),
      JSON.stringify(seed.completion), JSON.stringify(seed.origin), seed.challenge.deadline_ms);
  db.prepare('INSERT INTO effect_results(result_id, revision, root_id, json) VALUES (?, 1, ?, ?)')
    .run(seed.effect.result_id, seed.rootId, JSON.stringify(seed.effect));
  if (seed.includeEvent) {
    db.prepare(`INSERT INTO event_log(at_ms, root_id, kind, detail) VALUES (?, ?, ?, ?)`)
      .run(seed.event.verified_ms, seed.rootId, 'owned_first_save_revisit_verified', JSON.stringify(seed.event));
  }
}

function auditSeed(seed, bundle) {
  return auditOwnedFirstSaveEvidence(bundle, {
    identity: IDENTITY,
    targetPath: seed.targetPath,
    contents: Buffer.from(seed.content, 'utf8'),
    rootId: seed.rootId,
    catalogId: seed.profile.catalog_id,
    selector: seed.profile.selector,
  });
}

function computeRustActionHash(stage, targetPath, text) {
  const action = stage === 'edit_receiver'
    ? { kind: 'set_value', value: text }
    : stage === 'set_directory'
      ? { kind: 'set_value', value: awaitlessPath.dirname(targetPath) }
      : stage === 'set_filename'
        ? { kind: 'set_value', value: awaitlessPath.basename(targetPath) }
        : { kind: 'press' };
  const primitive = JSON.stringify({ type: 'ax_action', payload: { action } });
  return createHash('sha256').update('computer-use-owned-first-save-action-v1\n', 'utf8')
    .update(primitive, 'utf8').digest('hex');
}

test('audit bundle matches the Rust receipt golden and redacts private path, content, goal text, and raw JSON', () => {
  const seed = buildEvidence();
  assert.equal(Buffer.byteLength(CONTENT, 'utf8'), RUST_CHAIN.scope.requested_content_byte_count);
  assert.equal(CONTENT_SHA256, RUST_CHAIN.scope.requested_content_sha256);
  assert.equal(pathCommitment(TARGET_PATH), RUST_CHAIN.scope.target_path_sha256);
  assert.equal(pathCommitment(awaitlessPath.dirname(TARGET_PATH), 'computer-use-owned-first-save-directory-v1\n'),
    RUST_CHAIN.scope.target_directory_sha256);
  for (const [index, [stage]] of [
    ['edit_receiver'], ['open_save_panel'], ['set_directory'], ['set_filename'], ['commit_save'],
  ].entries()) {
    assert.equal(RUST_CHAIN.receipts[index].action_sha256, computeRustActionHash(stage, TARGET_PATH, CONTENT),
      `Rust receipt stage ${stage} action hash matches the independent primitive encoding`);
  }
  withDatabase(seed, ({ dbPath }) => {
    const before = readFileSync(dbPath);
    const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
    const after = readFileSync(dbPath);
    assert.deepEqual(after, before, 'bundle export leaves the Host database unchanged');
    assert.equal(bundle.kind, 'owned_first_save_audit_bundle');
    assert.equal(bundle.schema_version, HOST_SCHEMA_VERSION);
    assert.equal(bundle.transitions.length, 1);
    assert.equal(bundle.transitions[0].origin.witness.receipt_chain.receipts.length, 5);
    assert.equal(bundle.transitions[0].completion.new_registration.document_path_sha256,
      RUST_CHAIN.scope.target_path_sha256);
    assert.equal(bundle.verified_events[0].event.source.process.pid, 43);
    const encoded = JSON.stringify(bundle);
    for (const privateValue of [
      PRIVATE_TEXT, CONTENT, TARGET_PATH, awaitlessPath.dirname(TARGET_PATH),
      '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit', 'PRIVATE_AX_LABEL',
    ]) assert.equal(encoded.includes(privateValue), false, `${privateValue} is not exported`);
    assert.equal(encoded.includes('goal_json'), false, 'raw goal JSON is not exported');
    assert.equal(encoded.includes('origin_json'), false, 'raw transition JSON is not exported');
    assert.equal(encoded.includes('challenge_json'), false, 'raw challenge JSON is not exported');
  });
});

test('pure audit validates the completed Root, five receipts, commit/edit intent split, reopen lineage, and final Source', () => {
  const seed = buildEvidence();
  withDatabase(seed, ({ dbPath }) => {
    const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
    const result = auditSeed(seed, bundle);
    assert.equal(result.kind, 'owned_first_save_audit_result');
    assert.equal(result.status, 'passed', result.reason_codes.join(', '));
    assert.deepEqual(result.reason_codes, []);
    assert.deepEqual(result.final_read, {
      status: 'current_ui', source_sequence: seed.event.source.source_sequence,
      observed_at_ms: seed.event.source.observed_ms, snapshot_id: seed.event.source.snapshot_id,
    });
    assert.deepEqual(result.effect, {
      result_id: seed.effect.result_id,
      revision: seed.effect.revision,
      attempt_id: seed.effect.attempt_id,
      intent_id: seed.effect.intent_id,
      source_sequence: seed.event.source.source_sequence,
    });
    assert.equal(result.effect.intent_id, EDIT_INTENT_ID);
    assert.equal(bundle.first_save_attempts[0].intent_id, COMMIT_INTENT_ID,
      'latest Attempt intent remains the CommitSave stage');
  });
});

test('missing the durable reopened Source event remains partial_or_unknown', () => {
  const seed = buildEvidence({ includeEvent: false });
  withDatabase(seed, ({ dbPath }) => {
    const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
    const result = auditSeed(seed, bundle);
    assert.equal(result.status, 'partial_or_unknown');
    assert.ok(result.reason_codes.includes('missing_reopened_source_event'));
    assert.deepEqual(result.final_read, {
      status: 'unknown', source_sequence: null, observed_at_ms: null, snapshot_id: null,
    });
    assert.equal(result.effect, null);
  });
});

test('audit rejects a changed stage action commitment instead of trusting its hex shape', () => {
  const seed = buildEvidence();
  seed.origin.witness.receipt_chain.receipts[2].action_sha256 = 'f'.repeat(64);
  withDatabase(seed, ({ dbPath }) => {
    const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
    const result = auditSeed(seed, bundle);
    assert.equal(result.status, 'partial_or_unknown');
    assert.ok(result.reason_codes.includes('first_save_receipt_chain_invalid'));
  });
});

test('audit rejects edit and commit intents being collapsed or reassigned', () => {
  const seed = buildEvidence();
  seed.effect.intent_id = COMMIT_INTENT_ID;
  withDatabase(seed, ({ dbPath }) => {
    const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
    const result = auditSeed(seed, bundle);
    assert.equal(result.status, 'partial_or_unknown');
    assert.ok(result.reason_codes.includes('effect_attempt_receipt_correlation_mismatch'));
    assert.equal(result.effect, null);
  });
});

test('audit rejects stale, wrong-namespace, wrong-session, or wrong-content reopened Source facts', () => {
  for (const change of [
    event => { event.source.identity_boundary.namespace = SOURCE_NAMESPACE_2; },
    event => { event.source.clock_domain = 'macos/8/wall'; },
    event => { event.session_epoch -= 1; },
    event => { event.source.observed_ms = event.reopen_boundary_ms; },
    event => { event.receiver.value_readback.sha256 = 'e'.repeat(64); },
  ]) {
    const seed = buildEvidence();
    change(seed.event);
    withDatabase(seed, ({ dbPath }) => {
      const result = auditSeed(seed, exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId }));
      assert.equal(result.status, 'partial_or_unknown');
      assert.ok(result.reason_codes.includes('reopened_source_proof_invalid'));
      assert.equal(result.final_read.status, 'unknown');
    });
  }
});

test('saved-document proof enforces the complete Rust contract before promotion', () => {
  const mutations = [
    ['scope completeness', document => { document.scope_complete = false; }],
    ['continuous observation', document => { document.observer_state = 'coverage_incomplete'; }],
    ['non-secure receiver', document => { document.secure = true; }],
    ['path before commit', document => { document.ax_document_path_sha256_before = 'e'.repeat(64); }],
    ['scoped process', document => { document.owner_process.pid += 1; }],
    ['plain text format census', document => { document.document_format.document_format = 'rich_text'; }],
    ['application focus binding', document => { document.application_focused_object_ref = 'other-focused-object'; }],
    ['value read within AXDocument read interval', document => { document.value_observed_ms = document.ax_document_read_after_ms + 1; }],
  ];
  for (const [label, mutate] of mutations) {
    const seed = buildEvidence();
    mutate(seed.origin.witness.saved_document);
    withDatabase(seed, ({ dbPath }) => {
      const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
      assert.equal(bundle.transitions[0].projection_valid, false, label);
      assert.equal(auditSeed(seed, bundle).status, 'partial_or_unknown', label);
    });
  }
});

test('saved-document scope must exactly match the receipt scope and requested target commitments', () => {
  const mismatchedSavedScope = buildEvidence();
  mismatchedSavedScope.origin.witness.saved_document.scope.untitled_registration_id = 'other-untitled-registration';
  withDatabase(mismatchedSavedScope, ({ dbPath }) => {
    const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: mismatchedSavedScope.rootId });
    const result = auditSeed(mismatchedSavedScope, bundle);
    assert.equal(bundle.transitions[0].projection_valid, true);
    assert.equal(result.status, 'partial_or_unknown');
    assert.ok(result.reason_codes.includes('saved_document_witness_invalid'));
  });

  const mismatchedPath = buildEvidence();
  const wrongPathHash = 'f'.repeat(64);
  const origin = mismatchedPath.origin;
  origin.witness.scope.target_path_sha256 = wrongPathHash;
  origin.witness.receipt_chain.scope.target_path_sha256 = wrongPathHash;
  for (const receipt of origin.witness.receipt_chain.receipts) receipt.scope.target_path_sha256 = wrongPathHash;
  origin.witness.saved_document.scope.target_path_sha256 = wrongPathHash;
  origin.witness.saved_document.ax_document_path_sha256_before = wrongPathHash;
  origin.witness.saved_document.ax_document_path_sha256_after = wrongPathHash;
  withDatabase(mismatchedPath, ({ dbPath }) => {
    const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: mismatchedPath.rootId });
    const result = auditSeed(mismatchedPath, bundle);
    assert.equal(bundle.transitions[0].projection_valid, true);
    assert.equal(result.status, 'partial_or_unknown');
    assert.ok(result.reason_codes.includes('first_save_scope_mismatch'));
  });
});

test('initial and edited receiver summaries remain bound to the frozen untitled owner', () => {
  const mutations = [
    origin => {
      origin.witness.source_reads[0].receiver.registration_id = 'other-registration';
      origin.witness.source_reads[1].receiver.registration_id = 'other-registration';
    },
    origin => {
      origin.witness.source_reads[0].receiver.process.pid += 1;
      origin.witness.source_reads[1].receiver.process.pid += 1;
    },
    origin => {
      origin.witness.source_reads[0].receiver.window_id = 'other-window';
      origin.witness.source_reads[1].receiver.window_id = 'other-window';
    },
    origin => { origin.witness.source_reads[1].receiver.object_ref = 'different-text-view'; },
  ];
  for (const mutate of mutations) {
    const seed = buildEvidence();
    mutate(seed.origin);
    withDatabase(seed, ({ dbPath }) => {
      const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
      const result = auditSeed(seed, bundle);
      assert.equal(result.status, 'partial_or_unknown');
      assert.ok(result.reason_codes.includes('first_save_receiver_summary_invalid'));
    });
  }
});

test('root nullable text fields cannot be oversized and collapsed to SQL null', () => {
  const mutations = [
    ['state_origin', 'x'.repeat(65)],
    ['allowed_scope_app', 'x'.repeat(257)],
    ['allowed_scope_app', 'com.apple.TextEdit'],
  ];
  for (const [column, value] of mutations) {
    const seed = buildEvidence();
    withDatabase(seed, ({ dbPath }) => {
      const db = new DatabaseSync(dbPath);
      db.prepare(`UPDATE root_tasks SET ${column} = ? WHERE root_id = ?`).run(value, seed.rootId);
      db.close();
      const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
      assert.equal(bundle.root.projection_valid, false, `${column} with invalid/nullish projection`);
      assert.equal(auditSeed(seed, bundle).status, 'partial_or_unknown');
    });
  }
});

test('completed transition rejects a persisted failure and preserves its failure-present bit', () => {
  const seed = buildEvidence();
  withDatabase(seed, ({ dbPath }) => {
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE owned_revisit_transitions SET failure = ? WHERE transition_id = ?')
      .run('private transition failure reason', TRANSITION_ID);
    db.close();
    const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
    assert.equal(bundle.transitions[0].failure_present, true);
    assert.equal(Object.hasOwn(bundle.transitions[0], 'failure'), false);
    const result = auditSeed(seed, bundle);
    assert.equal(result.status, 'partial_or_unknown');
    assert.ok(result.reason_codes.includes('first_save_transition_incomplete'));
  });
});

test('event wrapper time must match the atomically persisted verified time', () => {
  const seed = buildEvidence();
  withDatabase(seed, ({ dbPath }) => {
    const db = new DatabaseSync(dbPath);
    db.prepare(`UPDATE event_log SET at_ms = at_ms + 1
      WHERE root_id = ? AND kind = 'owned_first_save_revisit_verified'`).run(seed.rootId);
    db.close();
    const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
    assert.notEqual(bundle.verified_events[0].at_ms, bundle.verified_events[0].event.verified_ms);
    const result = auditSeed(seed, bundle);
    assert.equal(result.status, 'partial_or_unknown');
    assert.ok(result.reason_codes.includes('reopened_source_proof_invalid'));
    assert.equal(result.final_read.status, 'unknown');
  });
});

test('audit compares independently supplied identity, target path, and exact UTF-8 contents', () => {
  const seed = buildEvidence();
  withDatabase(seed, ({ dbPath }) => {
    const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId });
    const wrongIdentity = auditOwnedFirstSaveEvidence(bundle, {
      identity: { suite: 'textedit', task_id: 'TEXTEDIT-02', seed: 1 },
      targetPath: seed.targetPath, contents: Buffer.from(seed.content),
    });
    assert.equal(wrongIdentity.status, 'partial_or_unknown');
    assert.ok(wrongIdentity.reason_codes.includes('frozen_profile_identity_mismatch'));
    const wrongPath = auditOwnedFirstSaveEvidence(bundle, {
      identity: IDENTITY, targetPath: `${seed.targetPath}.other`, contents: Buffer.from(seed.content),
    });
    assert.equal(wrongPath.status, 'partial_or_unknown');
    assert.ok(wrongPath.reason_codes.includes('frozen_owned_document_scope_mismatch'));
    const wrongContents = auditOwnedFirstSaveEvidence(bundle, {
      identity: IDENTITY, targetPath: seed.targetPath, contents: Buffer.from(`${seed.content}!`),
    });
    assert.equal(wrongContents.status, 'partial_or_unknown');
    assert.ok(wrongContents.reason_codes.includes('frozen_goal_mismatch'));
  });
});

test('bundle read refuses future schema versions', () => {
  const seed = buildEvidence();
  withDatabase(seed, ({ dbPath }) => {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA user_version = 14');
    db.close();
    assert.throws(() => exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: seed.rootId }), { code: 'SCHEMA_VERSION' });
  });
});

test('dedicated CLI writes a new private bundle and does not replace it', () => {
  const seed = buildEvidence();
  withDatabase(seed, ({ dbPath, directory }) => {
    const outputDirectory = join(directory, 'product-run');
    mkdirSync(outputDirectory, { mode: 0o700 });
    chmodSync(outputDirectory, 0o700);
    const outputPath = join(outputDirectory, 'owned-first-save-evidence.json');
    const cliPath = fileURLToPath(new URL('./owned-first-save-audit.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [
      cliPath, '--db', dbPath, '--root', seed.rootId, '--output', outputPath,
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      root_id: seed.rootId,
      bytes: Buffer.byteLength(readFileSync(outputPath)),
    });
    const stat = statSync(outputPath, { bigint: true });
    assert.equal(stat.mode & 0o777n, 0o600n);
    const encoded = readFileSync(outputPath, 'utf8');
    assert.equal(encoded.includes(CONTENT), false);
    const refused = spawnSync(process.execPath, [
      cliPath, '--db', dbPath, '--root', seed.rootId, '--output', outputPath,
    ], { encoding: 'utf8' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /OUTPUT_EXISTS/u);
    assert.equal(existsSync(outputPath), true);
  });
});
