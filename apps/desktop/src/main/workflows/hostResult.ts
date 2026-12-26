import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ScopedTaskRequest } from '@computer-use/desktop-api';

export interface AdmittedHostRoot {
  readonly rootTaskId: string;
  readonly taskRevision: number;
  readonly rootEpoch: number;
}

export interface VerifiedHostRootResult extends AdmittedHostRoot {
  readonly resultId: string;
  readonly resultRevision: number;
  readonly application: string;
  readonly targetLabel: string;
  readonly desired: Readonly<{ type: 'bool' | 'text' | 'number'; value: boolean | string | number }>;
  readonly confirmationScope: 'current_ui' | 'ui_revisit' | 'commit';
  readonly predicate: 'goal.required@1';
  readonly evidenceCount: number;
  readonly observedAtMs: number;
  readonly cleanup: 'released' | 'not_needed';
}

export class HostResultReadError extends Error {
  constructor(readonly code: 'unsafe_database' | 'unsupported_schema' | 'read_failed') {
    super('The durable Host result is unavailable.');
    this.name = 'HostResultReadError';
  }
}

interface RootRow {
  readonly root_id: unknown;
  readonly user_text: unknown;
  readonly state: unknown;
  readonly task_revision: unknown;
  readonly root_epoch: unknown;
  readonly cleanup: unknown;
  readonly goal_json: unknown;
  readonly allowed_scope_json: unknown;
  readonly allowed_scope_app: unknown;
  readonly has_allowed_row_scope: unknown;
  readonly has_allowed_row_edit_scope: unknown;
  readonly has_allowed_modal_scope: unknown;
  readonly has_allowed_owned_document_scope: unknown;
}

interface EffectRow {
  readonly root_id: unknown;
  readonly result_id: unknown;
  readonly revision: unknown;
  readonly json: unknown;
}

const EXPECTED_HOST_SCHEMA_VERSION = 13;
const MAX_ROOT_ID_BYTES = 256;
const MAX_EFFECT_RESULT_ID_BYTES = MAX_ROOT_ID_BYTES + Buffer.byteLength('effect-', 'utf8');
const MAX_USER_TEXT_BYTES = 8 * 1024;
const MAX_ROOT_STATE_BYTES = 64;
const MAX_CLEANUP_BYTES = 64;
const MAX_SCOPE_APP_BYTES = 256;
const MAX_EFFECT_RESULT_BYTES = 16 * 1024;
const REQUIRED_ROOT_COLUMNS = [
  'root_id', 'user_text', 'state', 'task_revision', 'root_epoch', 'cleanup', 'goal_json', 'allowed_scope_json',
  'allowed_scope_app',
  'allowed_row_scope_json', 'allowed_row_edit_scope_json', 'allowed_modal_scope_json',
  'allowed_owned_document_scope_json',
];
const REQUIRED_EFFECT_COLUMNS = ['root_id', 'result_id', 'revision', 'json'];
const SCOPE_FIELDS = ['application', 'no_unrelated_controls', 'targets'];
const TARGET_FIELDS = ['control', 'disambiguator', 'form', 'group'];
const GOAL_EFFECT_FIELDS = [
  'attempt_id', 'causality', 'confirmation_scope', 'evidence_group', 'input_span', 'intent_id',
  'observed_ms', 'predicate', 'result_id', 'revision', 'root_task_id', 'status', 'target',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function safeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!isRecord(value)) throw new Error('invalid JSON value');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function canonicalScope(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.targets)) throw new Error('invalid scope');
  const target = value.targets[0];
  if (!isRecord(target)) throw new Error('invalid scope target');
  return canonicalJson({
    application: value.application,
    no_unrelated_controls: value.no_unrelated_controls,
    targets: [{
      control: target.control,
      group: target.group ?? null,
      ...(target.form === undefined || target.form === null ? {} : { form: target.form }),
      disambiguator: target.disambiguator ?? null,
    }],
  });
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_EFFECT_RESULT_BYTES) return null;
  try { return JSON.parse(value) as unknown; } catch { return null; }
}

function validScope(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !exactKeys(value, SCOPE_FIELDS)
    || !validScopeText(value.application, 256)
    || value.no_unrelated_controls !== true || !Array.isArray(value.targets) || value.targets.length !== 1) return false;
  const target = value.targets[0];
  if (!isRecord(target)) return false;
  const keys = Object.keys(target).sort();
  const allowed = TARGET_FIELDS.filter(key => Object.hasOwn(target, key)).sort();
  if (keys.length !== allowed.length || keys.some((key, index) => key !== allowed[index])
    || !Object.hasOwn(target, 'control') || !validScopeText(target.control, 512)) return false;
  for (const key of ['disambiguator', 'form', 'group'] as const) {
    const entry = target[key];
    if (entry !== undefined && entry !== null && !validScopeText(entry, 256)) return false;
  }
  if (target.group !== undefined && target.group !== null && target.form !== undefined && target.form !== null) return false;
  return target.disambiguator === undefined || target.disambiguator === null
    || (target.group !== undefined && target.group !== null && target.disambiguator === target.group);
}

function validScopeText(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && Buffer.byteLength(value, 'utf8') <= maxBytes
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

function validDesired(value: unknown): value is VerifiedHostRootResult['desired'] {
  if (!isRecord(value) || !exactKeys(value, ['type', 'value'])) return false;
  if (value.type === 'bool') return typeof value.value === 'boolean';
  if (value.type === 'text') return typeof value.value === 'string' && Buffer.byteLength(value.value, 'utf8') <= 8 * 1024;
  return value.type === 'number' && typeof value.value === 'number' && Number.isSafeInteger(value.value);
}

function privateDatabaseIdentity(dbPath: string): { readonly path: string; readonly dev: number; readonly ino: number } {
  if (typeof dbPath !== 'string' || !isAbsolute(dbPath) || dbPath.includes('\0') || resolve(dbPath) !== dbPath) {
    throw new HostResultReadError('unsafe_database');
  }
  try {
    const file = lstatSync(dbPath);
    const directoryPath = dirname(dbPath);
    const directory = lstatSync(directoryPath);
    const owner = process.getuid?.();
    if (!file.isFile() || file.isSymbolicLink() || realpathSync(dbPath) !== dbPath
      || !directory.isDirectory() || directory.isSymbolicLink() || realpathSync(directoryPath) !== directoryPath
      || (owner !== undefined && (file.uid !== owner || directory.uid !== owner))
      || file.nlink !== 1 || (file.mode & 0o022) !== 0 || (directory.mode & 0o077) !== 0) {
      throw new HostResultReadError('unsafe_database');
    }
    return { path: dbPath, dev: file.dev, ino: file.ino };
  } catch (error) {
    if (error instanceof HostResultReadError) throw error;
    throw new HostResultReadError('unsafe_database');
  }
}

function assertUnchangedDatabase(identity: ReturnType<typeof privateDatabaseIdentity>): void {
  try {
    const current = privateDatabaseIdentity(identity.path);
    if (current.dev !== identity.dev || current.ino !== identity.ino) throw new HostResultReadError('unsafe_database');
  } catch (error) {
    if (error instanceof HostResultReadError) throw error;
    throw new HostResultReadError('unsafe_database');
  }
}

function tableColumns(database: DatabaseSync, table: string): Set<string> {
  return new Set(database.prepare(`PRAGMA table_info(${table})`).all().map(row => String((row as Record<string, unknown>).name)));
}

function requireColumns(database: DatabaseSync, table: string, required: readonly string[]): void {
  const columns = tableColumns(database, table);
  if (required.some(column => !columns.has(column))) throw new HostResultReadError('unsupported_schema');
}

function verifiedEffect(
  row: EffectRow | undefined,
  rootTaskId: string,
  goal: Record<string, unknown>,
): { readonly id: string; readonly revision: number; readonly evidenceCount: number; readonly observedAtMs: number } | null {
  if (!row || row.root_id !== rootTaskId || row.result_id !== `effect-${rootTaskId}` || !safeInteger(row.revision) || row.revision < 1) return null;
  const value = parseJson(row.json);
  if (!isRecord(value) || !exactKeys(value, GOAL_EFFECT_FIELDS)
    || value.root_task_id !== rootTaskId || value.result_id !== row.result_id || value.revision !== row.revision
    || value.predicate !== 'goal.required@1' || value.status !== 'satisfied'
    || value.target !== (isRecord(goal.target) ? goal.target.semantic_target : undefined)
    || value.confirmation_scope !== goal.confirmation_scope
    || !['confirmed', 'unknown', 'not_applicable'].includes(String(value.causality))
    || !safeInteger(value.observed_ms)
    || !Array.isArray(value.evidence_group) || value.evidence_group.length === 0 || value.evidence_group.length > 256
    || value.evidence_group.some(item => typeof item !== 'string' || item.length === 0 || Buffer.byteLength(item, 'utf8') > 1_024)) {
    return null;
  }
  if (value.input_span !== null && (!isRecord(value.input_span) || !exactKeys(value.input_span, ['from_ms', 'to_ms'])
    || !safeInteger(value.input_span.from_ms) || !safeInteger(value.input_span.to_ms) || value.input_span.to_ms < value.input_span.from_ms)) return null;
  if (value.attempt_id !== null && (typeof value.attempt_id !== 'string' || value.attempt_id.length === 0)) return null;
  if (value.intent_id !== null && (typeof value.intent_id !== 'string' || value.intent_id.length === 0)) return null;
  return { id: row.result_id, revision: row.revision, evidenceCount: value.evidence_group.length, observedAtMs: value.observed_ms };
}

/** Read-only, root-scoped proof from Main's pinned Host database. A projection is never accepted as result evidence. */
export function readVerifiedHostRootResult(
  dbPath: string,
  admitted: AdmittedHostRoot,
  request: ScopedTaskRequest,
): VerifiedHostRootResult | null {
  if (!admitted || typeof admitted.rootTaskId !== 'string' || admitted.rootTaskId.length === 0
    || Buffer.byteLength(admitted.rootTaskId, 'utf8') > 256
    || !safeInteger(admitted.taskRevision) || admitted.taskRevision < 1
    || !safeInteger(admitted.rootEpoch) || admitted.rootEpoch < 1
    || !request || typeof request.objective !== 'string' || !validScope(request.allowed_scope)) return null;

  const identity = privateDatabaseIdentity(dbPath);
  let database: DatabaseSync | undefined;
  let transactionOpen = false;
  try {
    database = new DatabaseSync(identity.path, { readOnly: true, timeout: 2_000 });
    assertUnchangedDatabase(identity);
    const defensiveDatabase = database as DatabaseSync & { enableDefensive?: (enabled: boolean) => void };
    if (typeof defensiveDatabase.enableDefensive !== 'function') throw new HostResultReadError('unsupported_schema');
    defensiveDatabase.enableDefensive(true);
    database.exec('PRAGMA query_only = ON');
    if (database.prepare('PRAGMA query_only').get()?.['query_only'] !== 1) throw new HostResultReadError('read_failed');
    database.exec('BEGIN DEFERRED TRANSACTION');
    transactionOpen = true;
    const version = database.prepare('PRAGMA user_version').get()?.['user_version'];
    if (version !== EXPECTED_HOST_SCHEMA_VERSION) throw new HostResultReadError('unsupported_schema');
    requireColumns(database, 'root_tasks', REQUIRED_ROOT_COLUMNS);
    requireColumns(database, 'effect_results', REQUIRED_EFFECT_COLUMNS);

    const root = database.prepare(`
      SELECT
        CASE WHEN length(CAST(root_id AS BLOB)) <= ${MAX_ROOT_ID_BYTES} THEN root_id ELSE NULL END AS root_id,
        CASE WHEN length(CAST(user_text AS BLOB)) <= ${MAX_USER_TEXT_BYTES} THEN user_text ELSE NULL END AS user_text,
        CASE WHEN length(CAST(state AS BLOB)) <= ${MAX_ROOT_STATE_BYTES} THEN state ELSE NULL END AS state,
        task_revision,
        root_epoch,
        CASE WHEN length(CAST(cleanup AS BLOB)) <= ${MAX_CLEANUP_BYTES} THEN cleanup ELSE NULL END AS cleanup,
        CASE WHEN length(CAST(goal_json AS BLOB)) <= ${MAX_EFFECT_RESULT_BYTES} THEN goal_json ELSE NULL END AS goal_json,
        CASE WHEN length(CAST(allowed_scope_json AS BLOB)) <= ${MAX_EFFECT_RESULT_BYTES} THEN allowed_scope_json ELSE NULL END AS allowed_scope_json,
        CASE WHEN length(CAST(allowed_scope_app AS BLOB)) <= ${MAX_SCOPE_APP_BYTES} THEN allowed_scope_app ELSE NULL END AS allowed_scope_app,
        CASE WHEN allowed_row_scope_json IS NULL THEN 0 ELSE 1 END AS has_allowed_row_scope,
        CASE WHEN allowed_row_edit_scope_json IS NULL THEN 0 ELSE 1 END AS has_allowed_row_edit_scope,
        CASE WHEN allowed_modal_scope_json IS NULL THEN 0 ELSE 1 END AS has_allowed_modal_scope,
        CASE WHEN allowed_owned_document_scope_json IS NULL THEN 0 ELSE 1 END AS has_allowed_owned_document_scope
      FROM root_tasks WHERE root_id = ? LIMIT 1
    `).get(admitted.rootTaskId) as RootRow | undefined;
    if (!root || root.root_id !== admitted.rootTaskId || root.state !== 'completed'
      || root.task_revision !== admitted.taskRevision || root.root_epoch !== admitted.rootEpoch
      || root.user_text !== request.objective || (root.cleanup !== 'released' && root.cleanup !== 'not_needed')
      || !validScopeText(root.allowed_scope_app, MAX_SCOPE_APP_BYTES)
      || root.has_allowed_row_scope !== 0 || root.has_allowed_row_edit_scope !== 0
      || root.has_allowed_modal_scope !== 0 || root.has_allowed_owned_document_scope !== 0) return null;

    const storedScope = parseJson(root.allowed_scope_json);
    if (!validScope(storedScope) || canonicalScope(storedScope) !== canonicalScope(request.allowed_scope)) return null;
    const goal = parseJson(root.goal_json);
    if (!isRecord(goal) || goal.root_task_id !== admitted.rootTaskId || goal.task_revision !== admitted.taskRevision
      || goal.user_text !== request.objective || !validScope(goal.allowed_scope)
      || canonicalScope(goal.allowed_scope) !== canonicalScope(request.allowed_scope)
      || !isRecord(goal.scope) || !validScopeText(goal.scope.app, MAX_SCOPE_APP_BYTES)
      || goal.scope.app !== root.allowed_scope_app
      || !isRecord(goal.target) || typeof goal.target.semantic_target !== 'string' || goal.target.semantic_target.length === 0
      || typeof goal.target.label !== 'string' || goal.target.label.trim() === ''
      || !validDesired(goal.desired)
      || !['current_ui', 'ui_revisit', 'commit'].includes(String(goal.confirmation_scope))) return null;

    const effect = database.prepare(`
      SELECT
        CASE WHEN length(CAST(root_id AS BLOB)) <= ${MAX_ROOT_ID_BYTES} THEN root_id ELSE NULL END AS root_id,
        CASE WHEN length(CAST(result_id AS BLOB)) <= ${MAX_EFFECT_RESULT_ID_BYTES} THEN result_id ELSE NULL END AS result_id,
        revision,
        CASE WHEN length(CAST(json AS BLOB)) <= ${MAX_EFFECT_RESULT_BYTES} THEN json ELSE NULL END AS json
      FROM effect_results
      WHERE root_id = ? AND result_id = ? ORDER BY revision DESC LIMIT 1
    `).get(admitted.rootTaskId, `effect-${admitted.rootTaskId}`) as EffectRow | undefined;
    const verified = verifiedEffect(effect, admitted.rootTaskId, goal);
    if (!verified) return null;
    assertUnchangedDatabase(identity);
    database.exec('COMMIT');
    transactionOpen = false;
    return Object.freeze({
      ...admitted,
      resultId: verified.id,
      resultRevision: verified.revision,
      application: goal.scope.app,
      targetLabel: goal.target.label,
      desired: Object.freeze({ type: goal.desired.type, value: goal.desired.value }) as VerifiedHostRootResult['desired'],
      confirmationScope: goal.confirmation_scope as VerifiedHostRootResult['confirmationScope'],
      predicate: 'goal.required@1',
      evidenceCount: verified.evidenceCount,
      observedAtMs: verified.observedAtMs,
      cleanup: root.cleanup as VerifiedHostRootResult['cleanup'],
    });
  } catch (error) {
    if (error instanceof HostResultReadError) throw error;
    throw new HostResultReadError('read_failed');
  } finally {
    if (database) {
      if (transactionOpen) {
        try { database.exec('ROLLBACK'); } catch { /* Preserve the original read failure. */ }
      }
      database.close();
    }
  }
}
