import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { ScopedTaskRequest } from '@computer-use/desktop-api';
import { HostResultReadError, readVerifiedHostRootResult } from '../src/main/workflows/hostResult.js';

function currentEngineMigrations(): readonly string[] {
  const source = readFileSync(new URL('../../../crates/interaction-engine/src/infrastructure/schema.rs', import.meta.url), 'utf8');
  const marker = 'pub const MIGRATIONS: &[&str] = &[';
  assert.equal(source.split(marker).length - 1, 1, 'Engine migration list declaration changed');
  let cursor = source.indexOf(marker) + marker.length;
  const migrations: string[] = [];
  while (true) {
    cursor += /^\s*/u.exec(source.slice(cursor))?.[0].length ?? 0;
    if (source.startsWith('];', cursor)) break;
    const opening = /^r#"\r?\n/u.exec(source.slice(cursor));
    assert.ok(opening, 'Engine migration list contains an unrecognized entry');
    cursor += opening[0].length;
    const terminator = /\r?\n"#,/gu;
    terminator.lastIndex = cursor;
    const entryEnd = terminator.exec(source);
    assert.ok(entryEnd, 'Engine migration entry is unterminated or not comma-delimited');
    migrations.push(source.slice(cursor, entryEnd.index));
    cursor = entryEnd.index + entryEnd[0].length;
  }
  assert.ok(migrations.length > 0, 'Engine migration list is empty');
  return migrations;
}

const ENGINE_MIGRATIONS = currentEngineMigrations();
const ENGINE_SCHEMA_VERSION = ENGINE_MIGRATIONS.length;

const request: ScopedTaskRequest = {
  objective: 'Set the Name field to Ada',
  allowed_scope: { application: 'TextEdit', no_unrelated_controls: true, targets: [{ control: 'Name' }] },
};
const root = {
  root_id: 'root-17', user_text: request.objective, state: 'completed', task_revision: 1,
  root_epoch: 1, cleanup: 'released',
};
const storedScope = {
  application: 'TextEdit', no_unrelated_controls: true,
  targets: [{ control: 'Name', group: null, disambiguator: null }],
};
const goal = {
  root_task_id: root.root_id, task_revision: root.task_revision, user_text: root.user_text,
  allowed_scope: storedScope, scope: { app: 'com.apple.TextEdit', account: null },
  target: { semantic_target: 'field.name', label: 'Name' }, desired: { type: 'text', value: 'Ada' },
  confirmation_scope: 'ui_revisit',
};
const effect = {
  attempt_id: 'attempt-4', causality: 'confirmed', confirmation_scope: 'ui_revisit',
  evidence_group: ['snapshot-before', 'snapshot-after'], input_span: { from_ms: 40, to_ms: 75 },
  intent_id: 'intent-4', observed_ms: 90, predicate: 'goal.required@1', result_id: 'effect-root-17',
  revision: 3, root_task_id: root.root_id, status: 'satisfied', target: 'field.name',
};

function fixture(t: test.TestContext, overrides: {
  root?: Record<string, unknown>;
  goal?: Record<string, unknown>;
  scope?: unknown;
  allowedScopeApp?: string | null;
  rowScope?: unknown;
  rowEditScope?: unknown;
  modalScope?: unknown;
  ownedDocumentScope?: unknown;
  effect?: Record<string, unknown>;
  schemaVersion?: number;
} = {}): string {
  const directory = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'workflow-host-result-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'host.db');
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA user_version = ${overrides.schemaVersion ?? ENGINE_SCHEMA_VERSION};
    CREATE TABLE root_tasks (
      root_id TEXT PRIMARY KEY, user_text TEXT NOT NULL, state TEXT NOT NULL, task_revision INTEGER NOT NULL,
      root_epoch INTEGER NOT NULL, cleanup TEXT NOT NULL, goal_json TEXT, allowed_scope_json TEXT,
      allowed_scope_app TEXT, allowed_row_scope_json TEXT, allowed_row_edit_scope_json TEXT, allowed_modal_scope_json TEXT,
      allowed_owned_document_scope_json TEXT
    );
    CREATE TABLE effect_results (root_id TEXT NOT NULL, result_id TEXT NOT NULL, revision INTEGER NOT NULL, json TEXT NOT NULL);
  `);
  const storedRoot = { ...root, ...overrides.root };
  const sqlValue = (value: unknown): string | number => {
    if (typeof value === 'string' || typeof value === 'number') return value;
    throw new Error('invalid test fixture SQL value');
  };
  const storedScopeValue = Object.hasOwn(overrides, 'scope') ? overrides.scope : storedScope;
  const allowedScopeApp = Object.hasOwn(overrides, 'allowedScopeApp') ? overrides.allowedScopeApp ?? null : 'com.apple.TextEdit';
  const storedRowScope = overrides.rowScope ?? null;
  const storedRowEditScope = overrides.rowEditScope ?? null;
  const storedModalScope = overrides.modalScope ?? null;
  const storedOwnedDocumentScope = overrides.ownedDocumentScope ?? null;
  const jsonColumn = (value: unknown): string | null => {
    if (value === null) return null;
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error('invalid test fixture JSON value');
    return json;
  };
  database.prepare(`INSERT INTO root_tasks (
    root_id, user_text, state, task_revision, root_epoch, cleanup, goal_json, allowed_scope_json,
    allowed_scope_app, allowed_row_scope_json, allowed_row_edit_scope_json, allowed_modal_scope_json,
    allowed_owned_document_scope_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    sqlValue(storedRoot['root_id']),
    sqlValue(storedRoot['user_text']),
    sqlValue(storedRoot['state']),
    sqlValue(storedRoot['task_revision']),
    sqlValue(storedRoot['root_epoch']),
    sqlValue(storedRoot['cleanup']),
    jsonColumn(overrides.goal ?? goal),
    jsonColumn(storedScopeValue),
    allowedScopeApp,
    jsonColumn(storedRowScope),
    jsonColumn(storedRowEditScope),
    jsonColumn(storedModalScope),
    jsonColumn(storedOwnedDocumentScope),
  );
  const effectValue = overrides.effect ?? effect;
  database.prepare('INSERT INTO effect_results VALUES (?, ?, ?, ?)').run(
    sqlValue(storedRoot['root_id']),
    sqlValue(effectValue.result_id),
    sqlValue(effectValue.revision),
    JSON.stringify(effectValue),
  );
  database.close();
  return databasePath;
}

function engineMigratedFixture(t: test.TestContext): string {
  const directory = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'workflow-host-result-engine-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'host.db');
  const database = new DatabaseSync(databasePath);
  for (const migration of ENGINE_MIGRATIONS) database.exec(migration);
  database.exec(`PRAGMA user_version = ${ENGINE_SCHEMA_VERSION}`);
  database.prepare(`
    INSERT INTO root_tasks (
      root_id, seq, user_text, state, task_revision, root_epoch, goal_json, created_ms, cleanup,
      allowed_scope_json, allowed_scope_app, allowed_row_scope_json, allowed_row_edit_scope_json,
      allowed_modal_scope_json, allowed_owned_document_scope_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    root.root_id, 1, root.user_text, root.state, root.task_revision, root.root_epoch,
    JSON.stringify(goal), 90, root.cleanup, JSON.stringify(storedScope), 'com.apple.TextEdit', null, null, null, null,
  );
  database.prepare(`
    INSERT INTO effect_results (root_id, result_id, revision, json) VALUES (?, ?, ?, ?)
  `).run(root.root_id, effect.result_id, effect.revision, JSON.stringify(effect));
  database.close();
  return databasePath;
}

const admitted = { rootTaskId: root.root_id, taskRevision: 1, rootEpoch: 1 };

test('reads a verified result only from the exact completed, scoped Host root and effect row', t => {
  assert.equal(ENGINE_SCHEMA_VERSION, 13, 'update the workflow Host schema guard when Engine migrations change');
  const result = readVerifiedHostRootResult(engineMigratedFixture(t), admitted, request);
  assert.deepEqual(result, {
    ...admitted,
    resultId: 'effect-root-17', resultRevision: 3,
    application: 'com.apple.TextEdit', targetLabel: 'Name',
    desired: { type: 'text', value: 'Ada' }, confirmationScope: 'ui_revisit',
    predicate: 'goal.required@1', evidenceCount: 2, observedAtMs: 90, cleanup: 'released',
  });
});

test('rejects a row-scoped root with no control allowed scope', t => {
  const allowedRowScope = {
    application: 'TextEdit',
    target: { table_scope: { scroll_path: [{ role: 'ax_scroll_area', label: 'Preferences' }], column_headers: ['Name'] },
      conditions: [{ column_name: 'Name', value: { type: 'text', value: 'Ada' } }] },
    no_unrelated_rows: true,
  };
  const rowGoal = {
    ...goal,
    allowed_scope: null,
    target: { semantic_target: 'saved-view-row', label: 'Ada', role_hint: 'AXRow', row: allowedRowScope.target },
    desired: { type: 'bool', value: true },
  };
  const rowEffect = { ...effect, target: 'saved-view-row' };
  const rowRoot = fixture(t, { scope: null, rowScope: allowedRowScope, goal: rowGoal, effect: rowEffect });
  assert.equal(readVerifiedHostRootResult(rowRoot, admitted, request), null);

  const mixedScopes = fixture(t, { rowScope: allowedRowScope });
  assert.equal(readVerifiedHostRootResult(mixedScopes, admitted, request), null);
});

test('requires the persisted trusted application pin to be present and match the completed Goal', t => {
  const unpinned = fixture(t, { allowedScopeApp: null });
  assert.equal(readVerifiedHostRootResult(unpinned, admitted, request), null);

  const mismatched = fixture(t, { allowedScopeApp: 'com.apple.Notes' });
  assert.equal(readVerifiedHostRootResult(mismatched, admitted, request), null);
});

test('uses the complete current Engine migration list and rejects every old or future schema version', t => {
  assert.equal(ENGINE_SCHEMA_VERSION, 13, 'update the workflow Host schema guard when Engine migrations change');
  for (let schemaVersion = 0; schemaVersion < ENGINE_SCHEMA_VERSION; schemaVersion += 1) {
    assert.throws(() => readVerifiedHostRootResult(fixture(t, { schemaVersion }), admitted, request),
      error => error instanceof HostResultReadError && error.code === 'unsupported_schema',
      `schema ${schemaVersion} must be rejected`);
  }
  for (let schemaVersion = ENGINE_SCHEMA_VERSION + 1; schemaVersion <= ENGINE_SCHEMA_VERSION + 2; schemaVersion += 1) {
    assert.throws(() => readVerifiedHostRootResult(fixture(t, { schemaVersion }), admitted, request),
      error => error instanceof HostResultReadError && error.code === 'unsupported_schema',
      `schema ${schemaVersion} must be rejected`);
  }
});

test('rejects mixed control roots carrying row-edit, modal, or owned-document authority', t => {
  assert.equal(readVerifiedHostRootResult(fixture(t, { rowEditScope: { kind: 'frozen_row_edit' } }), admitted, request), null);
  assert.equal(readVerifiedHostRootResult(fixture(t, { modalScope: { kind: 'frozen_modal' } }), admitted, request), null);
  assert.equal(readVerifiedHostRootResult(fixture(t, { ownedDocumentScope: { kind: 'owned_first_save' } }), admitted, request), null);
});

test('bounds projected Host text and JSON payloads by UTF-8 bytes', t => {
  const oversizedObjective = 'é'.repeat(4_097);
  assert.equal(oversizedObjective.length, 4_097);
  assert.ok(Buffer.byteLength(oversizedObjective, 'utf8') > 8 * 1024);
  const oversizedObjectiveGoal = { ...goal, user_text: oversizedObjective };
  const oversizedObjectiveRow = fixture(t, {
    root: { ...root, user_text: oversizedObjective }, goal: oversizedObjectiveGoal,
  });
  assert.equal(readVerifiedHostRootResult(oversizedObjectiveRow, admitted,
    { ...request, objective: oversizedObjective }), null);

  const oversizedJsonText = 'é'.repeat(8_193);
  assert.equal(oversizedJsonText.length, 8_193);
  assert.ok(Buffer.byteLength(oversizedJsonText, 'utf8') > 16 * 1024);
  assert.equal(readVerifiedHostRootResult(fixture(t, {
    goal: { ...goal, diagnostic: oversizedJsonText },
  }), admitted, request), null);
  assert.equal(readVerifiedHostRootResult(fixture(t, {
    scope: { ...storedScope, diagnostic: oversizedJsonText },
  }), admitted, request), null);

  const oversizedAppPin = 'é'.repeat(129);
  assert.equal(oversizedAppPin.length, 129);
  assert.ok(Buffer.byteLength(oversizedAppPin, 'utf8') > 256);
  assert.equal(readVerifiedHostRootResult(fixture(t, { allowedScopeApp: oversizedAppPin }), admitted, request), null);

  const oversizedValidEvidence = Array.from({ length: 20 }, () => 'é'.repeat(500));
  const oversizedEffect = { ...effect, evidence_group: oversizedValidEvidence };
  const oversizedEffectJson = JSON.stringify(oversizedEffect);
  assert.ok(oversizedEffectJson.length < 16 * 1024);
  assert.ok(Buffer.byteLength(oversizedEffectJson, 'utf8') > 16 * 1024);
  assert.equal(readVerifiedHostRootResult(fixture(t, { effect: oversizedEffect }), admitted, request), null);
});

test('rejects a root revision, epoch, objective, or scope that differs from the admission', t => {
  const mismatchRevision = fixture(t, { root: { ...root, task_revision: 2 }, goal: { ...goal, task_revision: 2 } });
  assert.equal(readVerifiedHostRootResult(mismatchRevision, admitted, request), null);
  const mismatchEpoch = fixture(t, { root: { ...root, root_epoch: 2 } });
  assert.equal(readVerifiedHostRootResult(mismatchEpoch, admitted, request), null);
  const mismatchObjective = fixture(t, { root: { ...root, user_text: 'Different task' }, goal: { ...goal, user_text: 'Different task' } });
  assert.equal(readVerifiedHostRootResult(mismatchObjective, admitted, request), null);
  const mismatchScope = fixture(t, { scope: { ...storedScope, targets: [{ control: 'Other field', group: null, disambiguator: null }] } });
  assert.equal(readVerifiedHostRootResult(mismatchScope, admitted, request), null);
});

test('requires the Host root to be completed and its exact final goal effect to be satisfied', t => {
  const running = fixture(t, { root: { ...root, state: 'running' } });
  assert.equal(readVerifiedHostRootResult(running, admitted, request), null);
  const unverified = fixture(t, { effect: { ...effect, status: 'unknown' } });
  assert.equal(readVerifiedHostRootResult(unverified, admitted, request), null);
  const wrongTarget = fixture(t, { effect: { ...effect, target: 'field.other' } });
  assert.equal(readVerifiedHostRootResult(wrongTarget, admitted, request), null);
  const emptyEvidence = fixture(t, { effect: { ...effect, evidence_group: [] } });
  assert.equal(readVerifiedHostRootResult(emptyEvidence, admitted, request), null);
  const unclean = fixture(t, { root: { ...root, cleanup: 'unknown' } });
  assert.equal(readVerifiedHostRootResult(unclean, admitted, request), null);
});

test('rejects symlinked, multiply-linked, and group/world-writable Host database paths', t => {
  const databasePath = fixture(t);
  const directory = join(databasePath, '..');
  const hardLink = join(directory, 'host-hard-link.db');
  linkSync(databasePath, hardLink);
  assert.throws(() => readVerifiedHostRootResult(databasePath, admitted, request),
    error => error instanceof HostResultReadError && error.code === 'unsafe_database');
  rmSync(hardLink);

  const symlink = join(directory, 'host-symlink.db');
  symlinkSync(databasePath, symlink);
  assert.throws(() => readVerifiedHostRootResult(symlink, admitted, request),
    error => error instanceof HostResultReadError && error.code === 'unsafe_database');
  rmSync(symlink);

  chmodSync(databasePath, 0o666);
  assert.throws(() => readVerifiedHostRootResult(databasePath, admitted, request),
    error => error instanceof HostResultReadError && error.code === 'unsafe_database');
});
