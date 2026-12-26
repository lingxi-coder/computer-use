import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { exportHostLedgerEvidence } from './host-ledger-evidence.mjs';

// Use the production migration list, not a second handwritten schema which can
// remain green after the Host adds a new migration.
const schemaSource = readFileSync(new URL('../../crates/interaction-engine/src/infrastructure/schema.rs', import.meta.url), 'utf8');
const migrations = [...schemaSource.matchAll(/^    r#"\n([\s\S]*?)^"#,/gm)].map(match => match[1]);
assert.ok(migrations.length > 0);
const migrationList = schemaSource.slice(schemaSource.indexOf('= &[') + 4, schemaSource.lastIndexOf('];'));
assert.equal(migrationList.replace(/^    r#"\n[\s\S]*?^"#,/gm, '').trim(), '',
  'Update this test loader if the production migration literal format changes');

const rootId = 'root-current-textedit';
const privateText = 'PRIVATE_DOCUMENT_CONTENT_NEVER_EXPORTED';

function withDatabase(run) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'cu-current-ledger-'));
  const dbPath = join(directory, 'host.db');
  writeFileSync(dbPath, '', { mode: 0o600, flag: 'wx' });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    for (const [index, migration] of migrations.entries()) {
      db.exec('BEGIN IMMEDIATE');
      db.exec(migration);
      db.exec(`PRAGMA user_version = ${index + 1}`);
      db.exec('COMMIT');
    }
    const insert = db.prepare(`INSERT INTO root_tasks
      (root_id, seq, user_text, state, task_revision, root_epoch, created_ms,
       allowed_row_edit_scope_json, allowed_modal_scope_json, allowed_owned_document_scope_json)
      VALUES (?, 1, ?, 'completed', 1, 1, 10, ?, ?, ?)`);
    insert.run(rootId, privateText, privateText, privateText, privateText);
    insert.run('other-root', privateText, privateText, privateText, privateText);
    return run({ db, dbPath });
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function seedFirstSave(db) {
  db.prepare(`INSERT INTO decisions
    (decision_id, root_id, generation, state, source, created_ms, consumed_attempt)
    VALUES ('decision-first-save', ?, 1, 'consumed', 'rule', 11, 'attempt-first-save')`).run(rootId);
  db.prepare(`INSERT INTO attempts
    (attempt_id, root_id, decision_id, generation, state, skill, subgoal, quota_actions,
     quota_observations, activation_seq, root_epoch, task_revision, plan_revision,
     deadline_ms, effect_class, source, created_ms, intent_id)
    VALUES ('attempt-first-save', ?, 'decision-first-save', 1, 'settled',
      'ui.owned_first_save', 'first-save', 5, 8, 1, 1, 1, 1, 900, 'reversible_edit',
      'rule', 12, 'intent-commit-save')`).run(rootId);
  db.prepare(`INSERT INTO owned_revisit_transitions
    (transition_id, root_id, save_attempt_id, task_revision, root_epoch, state,
     challenge_json, completion_json, origin_json, created_ms, deadline_ms)
    VALUES ('transition-first-save', ?, 'attempt-first-save', 1, 1, 'completed', ?, ?, ?, 20, 900)`)
    .run(rootId, privateText, privateText, privateText);
  const effect = {
    result_id: 'effect-current-textedit', revision: 1, root_task_id: rootId,
    attempt_id: 'attempt-first-save', intent_id: 'intent-edit-document',
    predicate: 'goal.required@1', target: privateText, status: 'satisfied',
    evidence_group: ['snapshot-reopened', 'transition-first-save'],
    input_span: { from_ms: 13, to_ms: 14 }, observed_ms: 30,
    confirmation_scope: 'ui_revisit', causality: 'unknown',
  };
  db.prepare('INSERT INTO effect_results(result_id, revision, root_id, json) VALUES (?, 1, ?, ?)')
    .run(effect.result_id, rootId, JSON.stringify(effect));
}

test('exports a Root from the actual current Host migrations without disclosing private scopes or revisit payloads', () => {
  withDatabase(({ db, dbPath }) => {
    seedFirstSave(db);
    const before = readFileSync(dbPath);
    const evidence = exportHostLedgerEvidence({ dbPath, rootId });
    assert.equal(evidence.schema.user_version, migrations.length);
    assert.equal(evidence.root.root_id, rootId);
    assert.equal(evidence.root.state, 'completed');
    assert.equal(evidence.attempts.length, 1);
    assert.equal(evidence.effect_results[0].projection_status, 'typed_effect_result');
    assert.equal(evidence.effect_results[0].effect_status, 'satisfied');
    assert.equal(evidence.assessment.mvp_complete, false);
    const encoded = JSON.stringify(evidence);
    assert.equal(encoded.includes(privateText), false);
    assert.equal(encoded.includes('other-root'), false);
    assert.deepEqual(readFileSync(dbPath), before, 'Evidence export must leave the Host database unchanged');
  });
});

test('a multi-intent first-save Root stays unaudited until its dedicated receipt chain is independently checked', () => {
  withDatabase(({ db, dbPath }) => {
    seedFirstSave(db);
    const evidence = exportHostLedgerEvidence({ dbPath, rootId });
    assert.equal(evidence.effect_results[0].attempt_reference_status, 'intent_mismatch');
    assert.equal(evidence.cross_references.effect_results_to_attempts.status, 'partial_or_unknown');
    assert.equal(evidence.cross_references.effect_results_to_attempts.matched_attempt_rows, 0);
  });
});

test('rejects a future Host migration rather than treating an unknown schema as current', () => {
  withDatabase(({ db, dbPath }) => {
    db.exec(`PRAGMA user_version = ${migrations.length + 1}`);
    assert.throws(() => exportHostLedgerEvidence({ dbPath, rootId }), { code: 'SCHEMA_VERSION' });
  });
});
