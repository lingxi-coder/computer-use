import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { WorkflowServiceRun } from './service.js';
import type { WorkflowJsonValue, WorkflowRunEvent, WorkflowRunResult } from './types.js';

const SCHEMA_VERSION = 1;
const MAX_RUNS = 128;
const MAX_RESULT_BYTES = 128 * 1024;
const MAX_RESULT_JSON_BYTES = 192 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const WORKFLOW_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const ACTIVE_STATES = new Set(['running', 'stopping']);
const TERMINAL_STATES = new Set(['completed', 'waiting', 'failed', 'unknown', 'cancelled']);
const RUN_STATES = new Set([...ACTIVE_STATES, ...TERMINAL_STATES]);
const RUN_STATUSES = new Set(['completed', 'waiting', 'failed', 'unknown', 'cancelled']);
const STEP_KINDS = new Set(['observe', 'action', 'wait', 'confirm', 'verify', 'condition', 'loop', 'foreach', 'try', 'output']);

type Clock = () => number;

/** Narrow persistence port. Implementations expose only safe run history, never runtime inputs. */
export interface WorkflowRunStorePort {
  recoverInterrupted(): readonly WorkflowServiceRun[];
  create(run: WorkflowServiceRun): void;
  update(run: WorkflowServiceRun): void;
  list(limit?: number): readonly WorkflowServiceRun[];
}

export class WorkflowRunStoreError extends Error {
  constructor(readonly code: 'invalid_input' | 'corrupt' | 'closed' | 'transition' | 'duplicate', message: string) {
    super(message);
    this.name = 'WorkflowRunStoreError';
  }
}

interface JsonBudget {
  nodes: number;
  bytes: number;
  readonly ancestors: Set<object>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cloneSafeJson(value: unknown, budget: JsonBudget, depth = 0): WorkflowJsonValue {
  budget.nodes += 1;
  if (depth > 24 || budget.nodes > 2_048) throw new WorkflowRunStoreError('invalid_input', 'Workflow run results exceed their data limits.');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new WorkflowRunStoreError('invalid_input', 'Workflow run results must contain finite JSON numbers.');
    return value;
  }
  if (typeof value === 'string') {
    budget.bytes += Buffer.byteLength(value, 'utf8');
    if (Buffer.byteLength(value, 'utf8') > 8 * 1024 || budget.bytes > MAX_RESULT_BYTES) {
      throw new WorkflowRunStoreError('invalid_input', 'Workflow run results exceed their data limits.');
    }
    return value;
  }
  if (typeof value !== 'object' || budget.ancestors.has(value)) {
    throw new WorkflowRunStoreError('invalid_input', 'Workflow run results must contain plain JSON values.');
  }
  budget.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > 1_024 || Reflect.ownKeys(value).length !== value.length + 1) {
        throw new WorkflowRunStoreError('invalid_input', 'Workflow run result arrays must be dense and bounded.');
      }
      const entries: WorkflowJsonValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor?.enumerable || !('value' in descriptor)) throw new WorkflowRunStoreError('invalid_input', 'Workflow run results must contain plain JSON values.');
        entries.push(cloneSafeJson(descriptor.value, budget, depth + 1));
      }
      return Object.freeze(entries);
    }
    if (!isRecord(value) || Reflect.ownKeys(value).some(key => typeof key !== 'string') || Object.keys(value).length > 1_024) {
      throw new WorkflowRunStoreError('invalid_input', 'Workflow run results must contain bounded plain JSON objects.');
    }
    const output: Record<string, WorkflowJsonValue> = {};
    for (const key of Object.keys(value)) {
      budget.bytes += Buffer.byteLength(key, 'utf8');
      if (budget.bytes > MAX_RESULT_BYTES) throw new WorkflowRunStoreError('invalid_input', 'Workflow run results exceed their data limits.');
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !('value' in descriptor)) throw new WorkflowRunStoreError('invalid_input', 'Workflow run results must contain plain JSON values.');
      Object.defineProperty(output, key, {
        value: cloneSafeJson(descriptor.value, budget, depth + 1), enumerable: true, configurable: false, writable: false,
      });
    }
    return Object.freeze(output);
  } finally {
    budget.ancestors.delete(value);
  }
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function parseText(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value, 'utf8') > maxBytes
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) {
    throw new WorkflowRunStoreError('invalid_input', `Workflow ${label} is invalid.`);
  }
  return value;
}

function parseTimestamp(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new WorkflowRunStoreError('invalid_input', `Workflow ${label} is invalid.`);
  return value as number;
}

function parseDigest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !DIGEST.test(value)) throw new WorkflowRunStoreError('invalid_input', `Workflow ${label} is invalid.`);
  return value;
}

function safeRunResult(value: unknown, runMode: WorkflowServiceRun['mode']): WorkflowRunResult {
  if (!isRecord(value) || (value.mode !== 'trial' && value.mode !== 'execution') || value.mode !== runMode
    || typeof value.status !== 'string' || !RUN_STATUSES.has(value.status)
    || typeof value.runId !== 'string' || !ID.test(value.runId)
    || !Array.isArray(value.events) || value.events.length > 512 || !isRecord(value.budget)) {
    throw new WorkflowRunStoreError('invalid_input', 'Workflow run result is invalid.');
  }
  const outputBudget: JsonBudget = { nodes: 0, bytes: 0, ancestors: new Set() };
  const outputs = cloneSafeJson(value.outputs, outputBudget);
  if (!isRecord(outputs)) throw new WorkflowRunStoreError('invalid_input', 'Workflow run outputs are invalid.');
  const events: WorkflowRunEvent[] = value.events.map(event => {
    if (!isRecord(event) || typeof event.stepId !== 'string' || Buffer.byteLength(event.stepId, 'utf8') > 64
      || !event.stepId || typeof event.kind !== 'string' || !STEP_KINDS.has(event.kind)
      || typeof event.status !== 'string' || !RUN_STATUSES.has(event.status)
      || !Array.isArray(event.iterationPath) || event.iterationPath.length > 24
      || event.iterationPath.some(index => !Number.isSafeInteger(index) || (index as number) < 0)
      || (event.kind === 'try' && event.branch !== 'primary' && event.branch !== 'onFailure')
      || (event.kind !== 'try' && event.branch !== undefined)) {
      throw new WorkflowRunStoreError('invalid_input', 'Workflow run result events are invalid.');
    }
    // evidenceRef is deliberately omitted; renderer history needs the event outcome only.
    return Object.freeze({
      stepId: event.stepId,
      kind: event.kind as WorkflowRunEvent['kind'],
      status: event.status as WorkflowRunEvent['status'],
      iterationPath: Object.freeze([...event.iterationPath]) as readonly number[],
      ...(event.kind === 'try' ? { branch: event.branch as 'primary' | 'onFailure' } : {}),
    });
  });
  const budget = value.budget;
  const counts = [budget.remainingStepExecutions, budget.remainingActionExecutions, budget.remainingWaitMs];
  if (counts.some(count => !Number.isSafeInteger(count) || (count as number) < 0)) {
    throw new WorkflowRunStoreError('invalid_input', 'Workflow run result budget is invalid.');
  }
  const result: WorkflowRunResult = {
    mode: value.mode,
    status: value.status as WorkflowRunResult['status'],
    runId: value.runId,
    workflowDigest: parseDigest(value.workflowDigest, 'result workflow digest'),
    registryDigest: parseDigest(value.registryDigest, 'result registry digest'),
    outputs: outputs as Readonly<Record<string, WorkflowJsonValue>>,
    events: Object.freeze(events),
    ...(value.reason === undefined ? {} : { reason: parseText(value.reason, 'result reason', 512) }),
    budget: Object.freeze({
      remainingStepExecutions: counts[0] as number,
      remainingActionExecutions: counts[1] as number,
      remainingWaitMs: counts[2] as number,
    }),
  };
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_RESULT_JSON_BYTES) {
    throw new WorkflowRunStoreError('invalid_input', 'Workflow run result exceeds its storage limit.');
  }
  return freeze(result);
}

function safeRun(input: unknown): WorkflowServiceRun {
  if (!isRecord(input) || typeof input.id !== 'string' || !ID.test(input.id)
    || typeof input.workflowId !== 'string' || !WORKFLOW_ID.test(input.workflowId)
    || !Number.isSafeInteger(input.version) || (input.version as number) < 1
    || (input.mode !== 'trial' && input.mode !== 'execution') || typeof input.state !== 'string' || !RUN_STATES.has(input.state)
    || (input.draftRevision !== undefined && (!Number.isSafeInteger(input.draftRevision) || (input.draftRevision as number) < 1))) {
    throw new WorkflowRunStoreError('invalid_input', 'Workflow run metadata is invalid.');
  }
  const startedAt = parseTimestamp(input.startedAt, 'run start time');
  const finishedAt = input.finishedAt === undefined ? undefined : parseTimestamp(input.finishedAt, 'run finish time');
  if (finishedAt !== undefined && finishedAt < startedAt) throw new WorkflowRunStoreError('invalid_input', 'Workflow run finish time is invalid.');
  if (ACTIVE_STATES.has(input.state) ? finishedAt !== undefined || input.result !== undefined
    : finishedAt === undefined) throw new WorkflowRunStoreError('invalid_input', 'Workflow run state and timestamps do not match.');
  const result = input.result === undefined ? undefined : safeRunResult(input.result, input.mode);
  if (result && result.status !== input.state) throw new WorkflowRunStoreError('invalid_input', 'Workflow run result status does not match its state.');
  const reason = input.reason === undefined ? undefined : parseText(input.reason, 'run reason', 512);
  return freeze({
    id: input.id,
    workflowId: input.workflowId,
    version: input.version as number,
    mode: input.mode,
    ...(input.draftRevision === undefined ? {} : { draftRevision: input.draftRevision as number }),
    state: input.state as WorkflowServiceRun['state'],
    parametersDigest: parseDigest(input.parametersDigest, 'parameters digest'),
    contextDigest: parseDigest(input.contextDigest, 'context digest'),
    registryDigest: parseDigest(input.registryDigest, 'registry digest'),
    startedAt,
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(result === undefined ? {} : { result }),
    ...(reason === undefined ? {} : { reason }),
  });
}

function databaseSafeRun(input: unknown): WorkflowServiceRun {
  try { return safeRun(input); }
  catch (error) {
    if (error instanceof WorkflowRunStoreError) throw new WorkflowRunStoreError('corrupt', 'Stored workflow run data is invalid.');
    throw new WorkflowRunStoreError('corrupt', 'Stored workflow run data is invalid.');
  }
}

function sameIdentity(left: WorkflowServiceRun, right: WorkflowServiceRun): boolean {
  return left.id === right.id && left.workflowId === right.workflowId && left.version === right.version
    && left.mode === right.mode && left.draftRevision === right.draftRevision
    && left.parametersDigest === right.parametersDigest && left.contextDigest === right.contextDigest
    && left.registryDigest === right.registryDigest && left.startedAt === right.startedAt;
}

function canTransition(from: WorkflowServiceRun['state'], to: WorkflowServiceRun['state']): boolean {
  if (from === 'running') return to === 'stopping' || TERMINAL_STATES.has(to);
  if (from === 'stopping') return TERMINAL_STATES.has(to) || to === 'stopping';
  return false;
}

/** Durable bounded workflow run history. It stores digests and safe results, never inputs or grants. */
export class WorkflowRunStore implements WorkflowRunStorePort {
  private readonly database: DatabaseSync;
  private readonly clock: Clock;
  private closed = false;

  constructor(databasePath: string, options: { readonly clock?: Clock } = {}) {
    if (typeof databasePath !== 'string' || !databasePath.startsWith('/') || Buffer.byteLength(databasePath, 'utf8') > 4096) {
      throw new WorkflowRunStoreError('invalid_input', 'Workflow run storage requires an absolute database path.');
    }
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    this.clock = options.clock ?? Date.now;
    this.database = new DatabaseSync(databasePath);
    this.database.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
    const schemaVersion = Number((this.database.prepare('PRAGMA user_version').get() as Record<string, unknown>)['user_version']);
    if (schemaVersion !== 0 && schemaVersion !== SCHEMA_VERSION) {
      this.database.close();
      throw new WorkflowRunStoreError('corrupt', 'Workflow run history schema version is unsupported.');
    }
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS workflow_runs (
          id TEXT PRIMARY KEY NOT NULL CHECK(length(id) BETWEEN 1 AND 128),
          workflow_id TEXT NOT NULL CHECK(length(workflow_id) BETWEEN 1 AND 64),
          version INTEGER NOT NULL CHECK(version >= 1),
          mode TEXT NOT NULL CHECK(mode IN ('trial', 'execution')),
          draft_revision INTEGER CHECK(draft_revision IS NULL OR draft_revision >= 1),
          state TEXT NOT NULL CHECK(state IN ('running', 'stopping', 'completed', 'waiting', 'failed', 'unknown', 'cancelled')),
          parameters_digest TEXT NOT NULL CHECK(length(parameters_digest) = 64),
          context_digest TEXT NOT NULL CHECK(length(context_digest) = 64),
          registry_digest TEXT NOT NULL CHECK(length(registry_digest) = 64),
          started_at INTEGER NOT NULL CHECK(started_at >= 0),
          finished_at INTEGER CHECK(finished_at IS NULL OR finished_at >= started_at),
          result_json TEXT CHECK(result_json IS NULL OR length(CAST(result_json AS BLOB)) <= ${MAX_RESULT_JSON_BYTES}),
          reason TEXT CHECK(reason IS NULL OR length(CAST(reason AS BLOB)) <= 512),
          CHECK((state IN ('running', 'stopping') AND finished_at IS NULL AND result_json IS NULL)
            OR (state IN ('completed', 'waiting', 'failed', 'unknown', 'cancelled') AND finished_at IS NOT NULL))
        );
        CREATE TRIGGER IF NOT EXISTS workflow_runs_identity_immutable
          BEFORE UPDATE ON workflow_runs
          WHEN OLD.id IS NOT NEW.id OR OLD.workflow_id IS NOT NEW.workflow_id OR OLD.version IS NOT NEW.version
            OR OLD.mode IS NOT NEW.mode OR OLD.draft_revision IS NOT NEW.draft_revision
            OR OLD.parameters_digest IS NOT NEW.parameters_digest OR OLD.context_digest IS NOT NEW.context_digest
            OR OLD.registry_digest IS NOT NEW.registry_digest OR OLD.started_at IS NOT NEW.started_at
          BEGIN SELECT RAISE(ABORT, 'workflow run identity is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS workflow_runs_state_transition
          BEFORE UPDATE ON workflow_runs
          WHEN NOT ((OLD.state = 'running' AND NEW.state IN ('stopping', 'completed', 'waiting', 'failed', 'unknown', 'cancelled'))
            OR (OLD.state = 'stopping' AND NEW.state IN ('stopping', 'completed', 'waiting', 'failed', 'unknown', 'cancelled')))
          BEGIN SELECT RAISE(ABORT, 'workflow run state transition is invalid'); END;
      `);
      this.database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
    } catch (error) {
      if (this.database.isTransaction) this.database.exec('ROLLBACK;');
      this.database.close();
      throw error;
    }
    chmodSync(databasePath, 0o600);
  }

  private assertOpen(): void {
    if (this.closed) throw new WorkflowRunStoreError('closed', 'Workflow run history is closed.');
  }

  private transaction<T>(action: () => T): T {
    this.assertOpen();
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      const result = action();
      this.database.exec('COMMIT;');
      return result;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec('ROLLBACK;');
      throw error;
    }
  }

  private row(id: string): WorkflowServiceRun | null {
    const row = this.database.prepare('SELECT * FROM workflow_runs WHERE id = ?').get(id);
    if (!row) return null;
    const value = row as Record<string, unknown>;
    let result: unknown;
    try { result = value['result_json'] === null ? undefined : JSON.parse(String(value['result_json'])); }
    catch { throw new WorkflowRunStoreError('corrupt', 'Stored workflow run result is invalid.'); }
    return databaseSafeRun({
      id: value['id'], workflowId: value['workflow_id'], version: value['version'], mode: value['mode'],
      ...(value['draft_revision'] === null ? {} : { draftRevision: value['draft_revision'] }),
      state: value['state'], parametersDigest: value['parameters_digest'], contextDigest: value['context_digest'],
      registryDigest: value['registry_digest'], startedAt: value['started_at'],
      ...(value['finished_at'] === null ? {} : { finishedAt: value['finished_at'] }),
      ...(result === undefined ? {} : { result }), ...(value['reason'] === null ? {} : { reason: value['reason'] }),
    });
  }

  private write(run: WorkflowServiceRun): void {
    this.database.prepare(`
      INSERT INTO workflow_runs (
        id, workflow_id, version, mode, draft_revision, state, parameters_digest, context_digest, registry_digest,
        started_at, finished_at, result_json, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(run.id, run.workflowId, run.version, run.mode, run.draftRevision ?? null, run.state,
      run.parametersDigest, run.contextDigest, run.registryDigest, run.startedAt, run.finishedAt ?? null,
      run.result === undefined ? null : JSON.stringify(run.result), run.reason ?? null);
  }

  recoverInterrupted(): readonly WorkflowServiceRun[] {
    this.assertOpen();
    this.transaction(() => {
      const pending = this.database.prepare("SELECT id, started_at FROM workflow_runs WHERE state IN ('running', 'stopping')").all() as Array<Record<string, unknown>>;
      const update = this.database.prepare("UPDATE workflow_runs SET state = 'unknown', finished_at = ?, result_json = NULL, reason = 'interrupted_after_restart' WHERE id = ? AND state IN ('running', 'stopping')");
      for (const row of pending) {
        const startedAt = parseTimestamp(row['started_at'], 'run start time');
        const id = row['id'];
        if (typeof id !== 'string' || !ID.test(id)) throw new WorkflowRunStoreError('corrupt', 'Stored workflow run identity is invalid.');
        const now = this.clock();
        update.run(Math.max(startedAt, parseTimestamp(now, 'history clock')), id);
      }
    });
    return this.list(MAX_RUNS);
  }

  create(input: WorkflowServiceRun): void {
    this.assertOpen();
    const run = safeRun(input);
    if (run.state !== 'running' || run.result !== undefined || run.finishedAt !== undefined) {
      throw new WorkflowRunStoreError('invalid_input', 'A new workflow run must be durably admitted in the running state.');
    }
    this.transaction(() => {
      if (this.row(run.id)) throw new WorkflowRunStoreError('duplicate', 'Workflow run identifier already exists.');
      this.write(run);
      this.database.prepare(`DELETE FROM workflow_runs WHERE id NOT IN (
        SELECT id FROM workflow_runs ORDER BY started_at DESC, rowid DESC LIMIT ?
      )`).run(MAX_RUNS);
    });
  }

  update(input: WorkflowServiceRun): void {
    this.assertOpen();
    const run = safeRun(input);
    this.transaction(() => {
      const current = this.row(run.id);
      if (!current || !sameIdentity(current, run) || !canTransition(current.state, run.state)) {
        throw new WorkflowRunStoreError('transition', 'Workflow run update is not a valid state transition.');
      }
      if (current.state === run.state && run.state === 'stopping') return;
      this.database.prepare(`UPDATE workflow_runs SET state = ?, finished_at = ?, result_json = ?, reason = ? WHERE id = ?`)
        .run(run.state, run.finishedAt ?? null, run.result === undefined ? null : JSON.stringify(run.result), run.reason ?? null, run.id);
    });
  }

  list(limit = MAX_RUNS): readonly WorkflowServiceRun[] {
    this.assertOpen();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RUNS) {
      throw new WorkflowRunStoreError('invalid_input', 'Workflow run history limit is invalid.');
    }
    const rows = this.database.prepare('SELECT * FROM workflow_runs ORDER BY started_at DESC, rowid DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return Object.freeze(rows.map(row => {
      const id = row['id'];
      if (typeof id !== 'string') throw new WorkflowRunStoreError('corrupt', 'Stored workflow run identity is invalid.');
      const parsed = this.row(id);
      if (!parsed) throw new WorkflowRunStoreError('corrupt', 'Stored workflow run disappeared while reading history.');
      return parsed;
    }));
  }

  close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }
}
