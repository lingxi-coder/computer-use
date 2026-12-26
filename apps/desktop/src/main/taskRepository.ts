import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RootState, UiProjection } from '@computer-use/desktop-api';
import type {
  RunRecord,
  TaskCenterSnapshot,
  TaskCreateRequest,
  TaskEvent,
  TaskEventData,
  TaskHistoryFilter,
  TaskHistoryPage,
  TaskHistorySummary,
  TaskMessage,
  TaskMessageCreateRequest,
  TaskModelSnapshot,
  TaskQueueEntry,
  TaskQueueSnapshot,
  TaskRecord,
  TaskRunCreateRequest,
  TaskRunFailureReason,
  TaskRunState,
} from '../../../../packages/desktop-api/src/taskCenter.js';

const MAX_LIST_SIZE = 50;
const MAX_HISTORY_QUERY_BYTES = 1024;
const MAX_HISTORY_PREVIEW_BYTES = 512;
const MAX_TITLE_BYTES = 512;
const MAX_OBJECTIVE_BYTES = 16 * 1024;
const MAX_MESSAGE_BYTES = 32 * 1024;
const MAX_MODEL_LABEL_BYTES = 256;
const MAX_MODEL_ID_BYTES = 512;
const MAX_MESSAGES_PER_TASK = 2048;
const MAX_RUNS_PER_TASK = 256;
const MAX_QUEUED_RUNS = 1_000;
const MAX_EVENTS_PER_RUN = 4096;
const MAX_HEADLINE_BYTES = 4096;
const MAX_REQUEST_ID_BYTES = 256;
const MAX_ID_BYTES = 256;
const ROOT_STATES: readonly RootState[] = [
  'draft', 'compiling_goal', 'awaiting_confirmation', 'needs_input', 'ready', 'running',
  'waiting_evidence', 'waiting_plan', 'pausing', 'suspended', 'needs_revalidation',
  'cancelling', 'completed', 'failed', 'unverified', 'expired', 'cancelled',
];
const RUN_STATES = [...ROOT_STATES, 'interrupted', 'queued', 'dispatching'] as const;
const FINAL_STATES = new Set<TaskRunState>(['completed', 'failed', 'unverified', 'expired', 'cancelled']);
const ACTIVE_RUN_STATE_VALUES = [
  'draft', 'compiling_goal', 'awaiting_confirmation', 'needs_input', 'ready', 'running',
  'waiting_evidence', 'waiting_plan', 'pausing', 'suspended', 'needs_revalidation', 'cancelling',
  'queued', 'dispatching',
] as const;
const TASK_REPOSITORY_SCHEMA_VERSION = 2;
const FAILURE_REASONS: readonly TaskRunFailureReason[] = [
  'cancelled', 'dispatch_failed', 'host_error', 'validation_error', 'rejected', 'unknown',
];

type Clock = () => number;
type IdFactory = () => string;

interface TaskRow {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
  archived: number;
}
interface TaskRepositorySnapshot {
  activeTaskId: string | null;
  tasks: TaskRecord[];
}
interface MessageRow {
  id: string;
  role: TaskMessage['role'];
  content: string;
  created_at: number;
}
interface RunRow {
  id: string;
  root_task_id: string | null;
  state: string;
  objective: string;
  created_at: number;
  updated_at: number;
  model_json: string | null;
  last_root_json: string | null;
  failure_reason: string | null;
  queue_managed: number;
}
interface EventRow {
  seq: number;
  id: string;
  type: TaskEvent['type'];
  created_at: number;
  data_json: string;
}
interface RootSummary {
  rootTaskId: string;
  state: RootState;
  headline: string;
  rootEpoch: number;
  taskRevision: number;
  attemptsUsed: number;
  attemptsMax: number;
}

interface HistoryCursor {
  version: 1;
  queryHash: string;
  filter: TaskHistoryFilter;
  limit: number;
  snapshotUpdatedAt: number;
  snapshotRowId: number;
  updatedAt: number;
  createdAt: number;
  id: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => keys.includes(key)) && keys.every((key) => allowed.has(key));
}

function isBoundedText(value: unknown, maxBytes: number, allowLines = false): value is string {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > maxBytes || !value.trim()) return false;
  return !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)
    && (allowLines || !/[\r\n]/u.test(value));
}

function validateId(value: unknown, label = 'identifier'): string {
  if (!isBoundedText(value, MAX_ID_BYTES) || /[\s/\\]/u.test(value)) {
    throw new Error(`Invalid task ${label}.`);
  }
  return value;
}

function validateRequestId(value: unknown): string {
  if (!isBoundedText(value, MAX_REQUEST_ID_BYTES) || /[\s/\\]/u.test(value)) {
    throw new Error('Invalid task request identifier.');
  }
  return value;
}

function validateObjective(value: unknown): string {
  if (!isBoundedText(value, MAX_OBJECTIVE_BYTES, true)) throw new Error('Invalid task objective.');
  return value;
}

function validateMessageContent(value: unknown): string {
  if (!isBoundedText(value, MAX_MESSAGE_BYTES, true)) throw new Error('Invalid task message.');
  return value;
}

function validateTitle(value: unknown): string {
  if (!isBoundedText(value, MAX_TITLE_BYTES, true)) throw new Error('Invalid task title.');
  return value.trim();
}

function validateTimestamp(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error('Invalid task timestamp.');
  return value as number;
}

function safeGeneratedTitle(objective: string): string {
  const firstLine = objective.split(/\r?\n/u, 1)[0]!.replace(/\s+/gu, ' ').trim();
  let title = '';
  for (const character of firstLine) {
    if (Buffer.byteLength(title + character, 'utf8') > MAX_TITLE_BYTES) break;
    title += character;
  }
  return title || 'New task';
}

function boundedHistoryPreview(value: string): string {
  const ellipsis = '…';
  const contentLimit = MAX_HISTORY_PREVIEW_BYTES - Buffer.byteLength(ellipsis, 'utf8');
  let preview = '';
  for (const character of value) {
    if (Buffer.byteLength(preview + character, 'utf8') > contentLimit) return `${preview}${ellipsis}`;
    preview += character;
  }
  return preview;
}

function validateModel(value: unknown): TaskModelSnapshot | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'modelId,modelLabel,providerId,providerLabel') {
    throw new Error('Invalid task model summary.');
  }
  const { providerId, providerLabel, modelId, modelLabel } = value;
  if (!isBoundedText(providerId, MAX_ID_BYTES) || !isBoundedText(providerLabel, MAX_MODEL_LABEL_BYTES)
    || !isBoundedText(modelId, MAX_MODEL_ID_BYTES) || !isBoundedText(modelLabel, MAX_MODEL_LABEL_BYTES)) {
    throw new Error('Invalid task model summary.');
  }
  return { providerId, providerLabel, modelId, modelLabel };
}

function isFinalState(state: TaskRunState): boolean { return FINAL_STATES.has(state); }

function parseRootSummary(value: unknown): RootSummary {
  if (!isRecord(value)
    || Object.keys(value).sort().join(',') !== 'attemptsMax,attemptsUsed,headline,rootEpoch,rootTaskId,state,taskRevision'
    || !isBoundedText(value.rootTaskId, MAX_ID_BYTES) || /[\s/\\]/u.test(value.rootTaskId)
    || typeof value.state !== 'string' || !ROOT_STATES.includes(value.state as RootState)
    || typeof value.headline !== 'string' || Buffer.byteLength(value.headline, 'utf8') > MAX_HEADLINE_BYTES
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value.headline)
    || !Number.isSafeInteger(value.rootEpoch) || (value.rootEpoch as number) < 0
    || !Number.isSafeInteger(value.taskRevision) || (value.taskRevision as number) < 0
    || !Number.isSafeInteger(value.attemptsUsed) || (value.attemptsUsed as number) < 0
    || !Number.isSafeInteger(value.attemptsMax) || (value.attemptsMax as number) < 0) {
    throw new Error('Invalid task run summary.');
  }
  return {
    rootTaskId: value.rootTaskId,
    state: value.state as RootSummary['state'],
    headline: value.headline,
    rootEpoch: value.rootEpoch as number,
    taskRevision: value.taskRevision as number,
    attemptsUsed: value.attemptsUsed as number,
    attemptsMax: value.attemptsMax as number,
  };
}

function rootSummary(projection: UiProjection): RootSummary | null {
  const root = projection.root;
  if (!root) return null;
  return parseRootSummary({
    rootTaskId: root.root_task_id,
    state: root.state,
    headline: root.headline,
    rootEpoch: root.root_epoch,
    taskRevision: root.task_revision,
    attemptsUsed: root.attempts_used,
    attemptsMax: root.attempts_max,
  });
}

function parseEventData(value: unknown, type: TaskEvent['type']): TaskEventData {
  if (!isRecord(value)) throw new Error('Invalid task event.');
  if (type === 'failed' || type === 'interrupted') {
    if (Object.keys(value).sort().join(',') !== 'reason' || !FAILURE_REASONS.includes(value.reason as TaskRunFailureReason)) {
      throw new Error('Invalid task event.');
    }
    return { reason: value.reason as TaskRunFailureReason };
  }
  return parseRootSummary(value);
}

function eventType(summary: RootSummary, previous: RootSummary | null): TaskEvent['type'] {
  if (!previous) return 'root_started';
  if (summary.state !== previous.state && isFinalState(summary.state)) return 'root_finished';
  return 'root_updated';
}

function sameSummary(left: RootSummary | null, right: RootSummary): boolean {
  return left !== null
    && left.rootTaskId === right.rootTaskId && left.state === right.state && left.headline === right.headline
    && left.rootEpoch === right.rootEpoch && left.taskRevision === right.taskRevision
    && left.attemptsUsed === right.attemptsUsed && left.attemptsMax === right.attemptsMax;
}

function parseJson(value: string, label: string): unknown {
  try { return JSON.parse(value) as unknown; }
  catch { throw new Error(`Stored task ${label} is invalid.`); }
}

/** Durable task/run history. This database stores only task text and safe summaries, never runtime credentials. */
export class TaskRepository {
  private readonly database: DatabaseSync;
  private readonly clock: Clock;
  private readonly idFactory: IdFactory;
  private transactionDepth = 0;
  private savepointSequence = 0;
  private closed = false;

  constructor(databasePath: string, options: { clock?: Clock; idFactory?: IdFactory } = {}) {
    if (!isBoundedText(databasePath, 4096) || !databasePath.startsWith('/')) {
      throw new Error('Task history requires an absolute database path.');
    }
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    this.clock = options.clock ?? Date.now;
    this.idFactory = options.idFactory ?? randomUUID;
    this.database = new DatabaseSync(databasePath);
    this.database.function('task_casefold', (value) => typeof value === 'string' ? value.toLocaleLowerCase() : '');
    this.database.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
    const schemaVersion = Number((this.database.prepare('PRAGMA user_version').get() as Record<string, unknown>)['user_version']);
    if (schemaVersion < 0 || schemaVersion > TASK_REPOSITORY_SCHEMA_VERSION) {
      this.database.close();
      throw new Error('Task history schema version is unsupported.');
    }
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY,
          create_request_id TEXT NOT NULL UNIQUE,
          create_objective TEXT NOT NULL,
          title TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          request_id TEXT UNIQUE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          request_id TEXT NOT NULL UNIQUE,
          root_task_id TEXT,
          state TEXT NOT NULL CHECK (state IN (${RUN_STATES.map((state) => `'${state}'`).join(', ')})),
          objective TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          model_json TEXT,
          last_root_json TEXT,
          failure_reason TEXT,
          queue_managed INTEGER NOT NULL DEFAULT 0 CHECK (queue_managed IN (0, 1))
        );
        CREATE TABLE IF NOT EXISTS run_events (
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          id TEXT NOT NULL UNIQUE,
          type TEXT NOT NULL CHECK (type IN ('root_started', 'root_updated', 'root_finished', 'interrupted', 'failed')),
          created_at INTEGER NOT NULL,
          data_json TEXT NOT NULL,
          PRIMARY KEY (run_id, seq)
        );
      `);
      const runColumns = this.database.prepare('PRAGMA table_info(runs)').all() as Array<{ name: string }>;
      const hasQueueOwner = runColumns.some((column) => column.name === 'queue_managed');
      const runSchema = this.database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get() as { sql: string } | undefined;
      const needsRunMigration = !hasQueueOwner || !runSchema?.sql.includes("'dispatching'");
      if (needsRunMigration) {
        if (schemaVersion === TASK_REPOSITORY_SCHEMA_VERSION) throw new Error('Task history queue schema is incomplete.');
        this.database.exec(`
          CREATE TABLE runs_migrating (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            request_id TEXT NOT NULL UNIQUE,
            root_task_id TEXT,
            state TEXT NOT NULL CHECK (state IN (${RUN_STATES.map((state) => `'${state}'`).join(', ')})),
            objective TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            model_json TEXT,
            last_root_json TEXT,
            failure_reason TEXT,
            queue_managed INTEGER NOT NULL DEFAULT 0 CHECK (queue_managed IN (0, 1))
          );
          CREATE TABLE run_events_migrating (
            run_id TEXT NOT NULL REFERENCES runs_migrating(id) ON DELETE CASCADE,
            seq INTEGER NOT NULL,
            id TEXT NOT NULL UNIQUE,
            type TEXT NOT NULL CHECK (type IN ('root_started', 'root_updated', 'root_finished', 'interrupted', 'failed')),
            created_at INTEGER NOT NULL,
            data_json TEXT NOT NULL,
            PRIMARY KEY (run_id, seq)
          );
        `);
        const ownerValue = hasQueueOwner ? 'queue_managed' : '0';
        this.database.exec(`INSERT INTO runs_migrating SELECT id, task_id, request_id, root_task_id, state, objective, created_at, updated_at, model_json, last_root_json, failure_reason, ${ownerValue} FROM runs;`);
        this.database.exec('INSERT INTO run_events_migrating SELECT run_id, seq, id, type, created_at, data_json FROM run_events;');
        this.database.exec('DROP TABLE run_events; DROP TABLE runs; ALTER TABLE runs_migrating RENAME TO runs; ALTER TABLE run_events_migrating RENAME TO run_events;');
      }
      this.database.exec('CREATE INDEX IF NOT EXISTS messages_task_order ON messages(task_id, created_at, id);');
      this.database.exec('CREATE INDEX IF NOT EXISTS runs_task_order ON runs(task_id, created_at, id);');
      this.database.exec('CREATE INDEX IF NOT EXISTS runs_queue_order ON runs(queue_managed, state, created_at, id);');
      this.database.exec('CREATE INDEX IF NOT EXISTS tasks_history_order ON tasks(updated_at DESC, created_at DESC, id DESC);');
      this.database.exec(`PRAGMA user_version = ${TASK_REPOSITORY_SCHEMA_VERSION};`);
      this.database.exec('COMMIT;');
    } catch (error) {
      if (this.database.isTransaction) this.database.exec('ROLLBACK;');
      this.database.close();
      throw error;
    }
    chmodSync(databasePath, 0o600);
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Task history is closed.');
  }

  private now(): number { return validateTimestamp(this.clock()); }
  private newId(): string { return validateId(this.idFactory()); }

  /**
   * Atomically groups task/message creation with durable queue admission.
   * Repository writes inside the callback use savepoints on this same connection.
   */
  atomicQueueMutation<T>(work: () => T): T {
    if (typeof work !== 'function') throw new Error('Invalid queue mutation.');
    return this.transaction(work);
  }

  private transaction<T>(work: () => T): T {
    this.assertOpen();
    const outermost = this.transactionDepth === 0;
    const savepoint = `task_repository_${++this.savepointSequence}`;
    let opened = false;
    try {
      this.database.exec(outermost ? 'BEGIN IMMEDIATE;' : `SAVEPOINT ${savepoint};`);
      opened = true;
      this.transactionDepth += 1;
      const value = work();
      this.database.exec(outermost ? 'COMMIT;' : `RELEASE SAVEPOINT ${savepoint};`);
      return value;
    } catch (error) {
      try {
        if (opened) {
          if (outermost) this.database.exec('ROLLBACK;');
          else this.database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`);
        }
      } catch { /* Preserve the failure that caused the rollback. */ }
      throw error;
    } finally {
      if (opened) this.transactionDepth -= 1;
    }
  }

  create(request: TaskCreateRequest): TaskRecord {
    if (!hasExactKeys(request, ['requestId', 'objective'])) throw new Error('Invalid task creation request.');
    const requestId = validateRequestId(request.requestId);
    const objective = validateObjective(request.objective);
    return this.transaction(() => {
      const existing = this.database.prepare('SELECT id, create_objective FROM tasks WHERE create_request_id = ?').get(requestId) as { id: string; create_objective: string } | undefined;
      if (existing) {
        if (existing.create_objective !== objective) throw new Error('Task request identifier was already used.');
        return this.requireTask(existing.id);
      }
      const id = this.newId();
      const timestamp = this.now();
      const title = safeGeneratedTitle(objective);
      this.database.prepare('INSERT INTO tasks(id, create_request_id, create_objective, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, requestId, objective, title, timestamp, timestamp);
      this.database.prepare('INSERT INTO messages(id, task_id, request_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(this.newId(), id, `task-create:${requestId}`, 'user', objective, timestamp);
      return this.requireTask(id);
    });
  }

  createRun(taskIdValue: string, request: TaskRunCreateRequest): RunRecord {
    return this.createRunWithOwner(taskIdValue, request, false);
  }

  /** Create a persisted queue-owned run. Only DurableTaskQueue should claim it for dispatch. */
  createQueuedRun(taskIdValue: string, request: TaskRunCreateRequest): RunRecord {
    return this.createRunWithOwner(taskIdValue, request, true);
  }

  private createRunWithOwner(taskIdValue: string, request: TaskRunCreateRequest, queueManaged: boolean): RunRecord {
    const taskId = validateId(taskIdValue, 'identifier');
    if (!hasExactKeys(request, ['requestId', 'objective'], ['model'])) throw new Error('Invalid task run request.');
    const requestId = validateRequestId(request.requestId);
    const objective = validateObjective(request.objective);
    const model = validateModel(request.model);
    return this.transaction(() => {
      const task = this.requireTaskRow(taskId);
      if (task.archived) throw new Error('Archived tasks cannot start new runs.');
      const existing = this.database.prepare('SELECT id, task_id, objective, model_json, queue_managed FROM runs WHERE request_id = ?').get(requestId) as unknown as
        { id: string; task_id: string; objective: string; model_json: string | null; queue_managed: number } | undefined;
      if (existing) {
        if (existing.task_id !== taskId || existing.objective !== objective
          || (existing.queue_managed === 1) !== queueManaged
          || (existing.model_json === null ? model !== null : JSON.stringify(parseJson(existing.model_json, 'model')) !== JSON.stringify(model))) {
          throw new Error('Run request identifier was already used.');
        }
        return this.requireRun(existing.id);
      }
      if (!queueManaged) {
        const queueIsDispatching = this.database.prepare(`
          SELECT 1 FROM runs WHERE queue_managed = 1 AND state NOT IN (
            'queued', 'completed', 'failed', 'unverified', 'expired', 'cancelled', 'interrupted'
          ) LIMIT 1
        `).get();
        if (queueIsDispatching) throw new Error('A queued task is being dispatched.');
      } else {
        const queueSize = Number((this.database.prepare(`
          SELECT COUNT(*) AS count FROM runs WHERE queue_managed = 1
          AND state NOT IN ('completed', 'failed', 'unverified', 'expired', 'cancelled', 'interrupted')
        `).get() as Record<string, unknown>)['count']);
        if (queueSize >= MAX_QUEUED_RUNS) throw new Error('Task queue is full.');
      }
      const runs = this.database.prepare('SELECT state FROM runs WHERE task_id = ?').all(taskId) as unknown as Array<{ state: string }>;
      if (runs.length >= MAX_RUNS_PER_TASK) throw new Error('Task run history is full.');
      if (runs.some((row) => {
        const state = this.validateRunState(row.state);
        return !isFinalState(state) && state !== 'interrupted';
      })) {
        throw new Error('This task already has an unfinished run.');
      }
      const id = this.newId();
      const timestamp = this.now();
      this.database.prepare(`
        INSERT INTO runs(id, task_id, request_id, state, objective, created_at, updated_at, model_json, queue_managed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, taskId, requestId, 'queued', objective, timestamp, timestamp, model === null ? null : JSON.stringify(model), queueManaged ? 1 : 0);
      this.database.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(timestamp, taskId);
      return this.requireRun(id);
    });
  }

  /** Atomically claims one FIFO queue entry. A claimed run is never made claimable again. */
  claimNextQueuedRun(): TaskQueueEntry | null {
    return this.transaction(() => {
      const busy = this.database.prepare(`
        SELECT 1 FROM runs WHERE
          (queue_managed = 0 AND state NOT IN ('completed', 'failed', 'unverified', 'expired', 'cancelled', 'interrupted'))
          OR (queue_managed = 1 AND state NOT IN ('queued', 'completed', 'failed', 'unverified', 'expired', 'cancelled', 'interrupted'))
        LIMIT 1
      `).get();
      if (busy) return null;
      const next = this.database.prepare(`
        SELECT runs.id, runs.task_id FROM runs
        JOIN tasks ON tasks.id = runs.task_id
        WHERE runs.queue_managed = 1 AND runs.state = 'queued' AND runs.root_task_id IS NULL AND tasks.archived = 0
        ORDER BY runs.created_at ASC, runs.rowid ASC LIMIT 1
      `).get() as { id: string; task_id: string } | undefined;
      if (!next) return null;
      const timestamp = this.now();
      this.database.prepare("UPDATE runs SET state = 'dispatching', updated_at = ? WHERE id = ? AND queue_managed = 1 AND state = 'queued'")
        .run(timestamp, next.id);
      this.database.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(timestamp, next.task_id);
      return { taskId: next.task_id, run: this.requireRun(next.id) };
    });
  }

  taskQueueSnapshot(): TaskQueueSnapshot {
    this.assertOpen();
    const queuedRows = this.database.prepare(`
      SELECT id, task_id FROM runs
      WHERE queue_managed = 1 AND state = 'queued' AND root_task_id IS NULL
      ORDER BY created_at ASC, rowid ASC LIMIT ?
    `).all(MAX_QUEUED_RUNS) as Array<{ id: string; task_id: string }>;
    const activeRows = this.database.prepare(`
      SELECT id, task_id FROM runs
      WHERE queue_managed = 1 AND state NOT IN ('queued', 'completed', 'failed', 'unverified', 'expired', 'cancelled', 'interrupted')
      ORDER BY created_at ASC, rowid ASC LIMIT 2
    `).all() as Array<{ id: string; task_id: string }>;
    if (activeRows.length > 1) throw new Error('Stored task queue has multiple active claims.');
    const entry = (row: { id: string; task_id: string }): TaskQueueEntry => ({ taskId: row.task_id, run: this.requireRun(row.id) });
    return { queued: queuedRows.map(entry), active: activeRows[0] ? entry(activeRows[0]) : null };
  }

  /** Cancel only a queue-owned run that has not been claimed or correlated to a Root. */
  cancelQueuedRun(taskIdValue: string, runIdValue: string): RunRecord | null {
    const taskId = validateId(taskIdValue, 'identifier');
    const runId = validateId(runIdValue, 'run identifier');
    return this.transaction(() => {
      const run = this.database.prepare('SELECT * FROM runs WHERE id = ? AND task_id = ?').get(runId, taskId) as unknown as RunRow | undefined;
      if (!run) throw new Error('Task run was not found.');
      if (run.queue_managed !== 1 || run.state !== 'queued' || run.root_task_id !== null) return null;
      const timestamp = this.now();
      this.appendEvent(runId, 'failed', { reason: 'cancelled' }, timestamp);
      this.database.prepare('UPDATE runs SET state = ?, updated_at = ?, failure_reason = ? WHERE id = ? AND queue_managed = 1 AND state = ? AND root_task_id IS NULL')
        .run('cancelled', timestamp, 'cancelled', runId, 'queued');
      this.database.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(timestamp, taskId);
      return this.requireRun(runId);
    });
  }

  recordProjection(taskIdValue: string, projection: UiProjection): TaskRecord | null {
    const taskId = validateId(taskIdValue, 'identifier');
    const summary = rootSummary(projection);
    if (!summary) return null;
    return this.transaction(() => {
      const task = this.taskRow(taskId);
      if (!task) return null;
      const pending = this.database.prepare(`SELECT * FROM runs WHERE task_id = ? AND (
        (state IN ('queued', 'dispatching') AND root_task_id IS NULL)
        OR (root_task_id = ? AND state NOT IN ('completed', 'failed', 'unverified', 'expired', 'cancelled', 'interrupted'))
      ) ORDER BY created_at DESC, id DESC LIMIT 1`)
        .get(taskId, summary.rootTaskId) as unknown as RunRow | undefined;
      if (!pending) return null;
      if (pending.root_task_id !== null && pending.root_task_id !== summary.rootTaskId) return null;
      const previous = pending.last_root_json === null ? null : parseRootSummary(parseJson(pending.last_root_json, 'summary'));
      if (sameSummary(previous, summary)) return null;
      const type = eventType(summary, previous);
      const timestamp = this.now();
      this.appendEvent(pending.id, type, summary, timestamp);
      this.database.prepare('UPDATE runs SET root_task_id = ?, state = ?, updated_at = ?, last_root_json = ? WHERE id = ?')
        .run(summary.rootTaskId, summary.state, timestamp, JSON.stringify(summary), pending.id);
      this.database.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(timestamp, taskId);
      return this.requireTask(taskId);
    });
  }

  markRunFailed(taskIdValue: string, runIdValue: string, reasonValue: TaskRunFailureReason): RunRecord {
    const taskId = validateId(taskIdValue, 'identifier');
    const runId = validateId(runIdValue, 'run identifier');
    if (!FAILURE_REASONS.includes(reasonValue)) throw new Error('Invalid task run failure reason.');
    return this.transaction(() => {
      const run = this.database.prepare('SELECT * FROM runs WHERE id = ? AND task_id = ?').get(runId, taskId) as unknown as RunRow | undefined;
      if (!run) throw new Error('Task run was not found.');
      const state = this.validateRunState(run.state);
      // Dispatch rejection may arrive after a projection or restart recovery.
      // Never let a late callback replace a real root state or interruption.
      if (state !== 'queued' && state !== 'dispatching') return this.requireRun(runId);
      const timestamp = this.now();
      this.appendEvent(runId, 'failed', { reason: reasonValue }, timestamp);
      this.database.prepare('UPDATE runs SET state = ?, updated_at = ?, failure_reason = ? WHERE id = ?')
        .run('failed', timestamp, reasonValue, runId);
      this.database.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(timestamp, taskId);
      return this.requireRun(runId);
    });
  }

  appendMessage(taskIdValue: string, request: TaskMessageCreateRequest): TaskMessage {
    const taskId = validateId(taskIdValue, 'identifier');
    if (!hasExactKeys(request, ['role', 'content'], ['requestId'])) throw new Error('Invalid task message request.');
    if (request.role !== 'user' && request.role !== 'assistant' && request.role !== 'system') throw new Error('Invalid task message role.');
    const content = validateMessageContent(request.content);
    const requestId = request.requestId === undefined ? null : validateRequestId(request.requestId);
    return this.transaction(() => {
      const task = this.requireTaskRow(taskId);
      if (task.archived) throw new Error('Archived tasks cannot receive messages.');
      if (requestId !== null) {
        const existing = this.database.prepare('SELECT id, task_id, role, content, created_at FROM messages WHERE request_id = ?')
          .get(`append:${requestId}`) as unknown as (MessageRow & { task_id: string }) | undefined;
        if (existing) {
          if (existing.task_id !== taskId || existing.content !== content || existing.role !== request.role) {
            throw new Error('Message request identifier was already used.');
          }
          return this.toMessage(existing);
        }
      }
      const count = this.database.prepare('SELECT COUNT(*) AS count FROM messages WHERE task_id = ?').get(taskId) as unknown as { count: number };
      if (count.count >= MAX_MESSAGES_PER_TASK) throw new Error('Task message history is full.');
      const message = { id: this.newId(), role: request.role, content, createdAt: this.now() } satisfies TaskMessage;
      this.database.prepare('INSERT INTO messages(id, task_id, request_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(message.id, taskId, requestId === null ? null : `append:${requestId}`, message.role, message.content, message.createdAt);
      this.database.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(message.createdAt, taskId);
      return message;
    });
  }

  get(taskIdValue: string): TaskRecord | null {
    const taskId = validateId(taskIdValue, 'identifier');
    this.assertOpen();
    return this.taskRow(taskId) ? this.requireTask(taskId) : null;
  }

  list(limitValue = MAX_LIST_SIZE): TaskRepositorySnapshot {
    if (!Number.isSafeInteger(limitValue) || limitValue < 1 || limitValue > MAX_LIST_SIZE) {
      throw new Error(`Task history list limit must be between 1 and ${MAX_LIST_SIZE}.`);
    }
    this.assertOpen();
    const rows = this.database.prepare('SELECT id FROM tasks ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ?').all(limitValue) as Array<{ id: string }>;
    return { activeTaskId: null, tasks: rows.map((row) => this.requireTask(row.id)) };
  }

  listSummaries(limitValue = MAX_LIST_SIZE): TaskCenterSnapshot {
    if (!Number.isSafeInteger(limitValue) || limitValue < 1 || limitValue > MAX_LIST_SIZE) {
      throw new Error(`Task history list limit must be between 1 and ${MAX_LIST_SIZE}.`);
    }
    this.assertOpen();
    const rows = this.database.prepare('SELECT id FROM tasks ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ?')
      .all(limitValue) as Array<{ id: string }>;
    return { activeTaskId: null, tasks: rows.map((row) => this.requireHistorySummary(row.id)) };
  }

  historyPage(requestValue: unknown = {}): TaskHistoryPage {
    if (!hasExactKeys(requestValue, [], ['query', 'filter', 'cursor', 'limit'])) {
      throw new Error('Invalid task history page request.');
    }
    const queryValue = requestValue.query ?? '';
    if (typeof queryValue !== 'string' || Buffer.byteLength(queryValue, 'utf8') > MAX_HISTORY_QUERY_BYTES
      || /[\u0000-\u001f\u007f-\u009f]/u.test(queryValue)) {
      throw new Error('Invalid task history search query.');
    }
    const query = queryValue.trim();
    const filter = requestValue.filter ?? 'all';
    if (filter !== 'all' && filter !== 'active' && filter !== 'completed' && filter !== 'archived') {
      throw new Error('Invalid task history filter.');
    }
    const limitValue = requestValue.limit ?? MAX_LIST_SIZE;
    if (typeof limitValue !== 'number' || !Number.isSafeInteger(limitValue) || limitValue < 1 || limitValue > MAX_LIST_SIZE) {
      throw new Error(`Task history page limit must be between 1 and ${MAX_LIST_SIZE}.`);
    }
    const limit = limitValue;
    const queryHash = createHash('sha256').update(query.toLocaleLowerCase()).digest('hex');
    const cursor = requestValue.cursor == null
      ? null
      : this.parseHistoryCursor(requestValue.cursor, queryHash, filter, limit);

    this.assertOpen();
    const fence = cursor ? null : this.database.prepare(
      'SELECT COALESCE(MAX(updated_at), 0) AS updated_at, COALESCE(MAX(rowid), 0) AS row_id FROM tasks',
    ).get() as { updated_at: number; row_id: number };
    const snapshotUpdatedAt = validateTimestamp(cursor?.snapshotUpdatedAt ?? fence!.updated_at);
    const snapshotRowId = cursor?.snapshotRowId ?? fence!.row_id;
    if (!Number.isSafeInteger(snapshotRowId) || snapshotRowId < 0) throw new Error('Stored task history row id is invalid.');
    const predicates = ['task.updated_at <= ?', 'task.rowid <= ?'];
    const parameters: Array<string | number> = [snapshotUpdatedAt, snapshotRowId];
    if (filter === 'archived') {
      predicates.push('task.archived = 1');
    } else if (filter === 'active') {
      predicates.push('task.archived = 0');
      predicates.push(`(SELECT run.state FROM runs AS run WHERE run.task_id = task.id
        ORDER BY run.created_at DESC, run.rowid DESC LIMIT 1) IN (${Array.from({ length: ACTIVE_RUN_STATE_VALUES.length }, () => '?').join(', ')})`);
      parameters.push(...ACTIVE_RUN_STATE_VALUES);
    } else if (filter === 'completed') {
      predicates.push('task.archived = 0');
      predicates.push(`(SELECT run.state FROM runs AS run WHERE run.task_id = task.id
        ORDER BY run.created_at DESC, run.rowid DESC LIMIT 1) = ?`);
      parameters.push('completed');
    }
    if (query) {
      predicates.push(`(
        instr(task_casefold(task.title), task_casefold(?)) > 0
        OR EXISTS (SELECT 1 FROM messages AS message WHERE message.task_id = task.id
          AND instr(task_casefold(message.content), task_casefold(?)) > 0)
        OR EXISTS (SELECT 1 FROM runs AS run WHERE run.task_id = task.id
          AND instr(task_casefold(run.objective), task_casefold(?)) > 0)
      )`);
      parameters.push(query, query, query);
    }
    if (cursor) {
      predicates.push(`(task.updated_at < ?
        OR (task.updated_at = ? AND task.created_at < ?)
        OR (task.updated_at = ? AND task.created_at = ? AND task.id < ?))`);
      parameters.push(cursor.updatedAt, cursor.updatedAt, cursor.createdAt,
        cursor.updatedAt, cursor.createdAt, cursor.id);
    }
    parameters.push(limit + 1);
    const rows = this.database.prepare(`
      SELECT task.id, task.updated_at, task.created_at FROM tasks AS task
      WHERE ${predicates.join('\n        AND ')}
      ORDER BY task.updated_at DESC, task.created_at DESC, task.id DESC
      LIMIT ?
    `).all(...parameters) as Array<{ id: string; updated_at: number; created_at: number }>;
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows.at(-1);
    return {
      activeTaskId: null,
      tasks: pageRows.map((row) => this.requireHistorySummary(row.id)),
      nextCursor: hasMore && last ? this.encodeHistoryCursor({
        version: 1,
        queryHash,
        filter,
        limit,
        snapshotUpdatedAt,
        snapshotRowId,
        updatedAt: validateTimestamp(last.updated_at),
        createdAt: validateTimestamp(last.created_at),
        id: validateId(last.id),
      }) : null,
      hasMore,
    };
  }

  rename(taskIdValue: string, titleValue: string): TaskRecord {
    const taskId = validateId(taskIdValue, 'identifier');
    const title = validateTitle(titleValue);
    return this.transaction(() => {
      const task = this.requireTaskRow(taskId);
      if (task.archived) throw new Error('Archived tasks cannot be renamed.');
      this.database.prepare('UPDATE tasks SET title = ?, updated_at = ? WHERE id = ?').run(title, this.now(), taskId);
      return this.requireTask(taskId);
    });
  }

  archive(taskIdValue: string, archived: boolean): TaskRecord {
    const taskId = validateId(taskIdValue, 'identifier');
    if (typeof archived !== 'boolean') throw new Error('Invalid task archive state.');
    return this.transaction(() => {
      this.requireTaskRow(taskId);
      if (archived) {
        const rows = this.database.prepare('SELECT state FROM runs WHERE task_id = ?').all(taskId) as unknown as Array<{ state: string }>;
        if (rows.some((row) => {
          const state = this.validateRunState(row.state);
          return !isFinalState(state) && state !== 'interrupted';
        })) throw new Error('Active tasks cannot be archived. Stop or finish the current run first.');
      }
      this.database.prepare('UPDATE tasks SET archived = ?, updated_at = ? WHERE id = ?').run(archived ? 1 : 0, this.now(), taskId);
      return this.requireTask(taskId);
    });
  }

  delete(taskIdValue: string): void {
    const taskId = validateId(taskIdValue, 'identifier');
    this.transaction(() => {
      this.requireTaskRow(taskId);
      const rows = this.database.prepare('SELECT state FROM runs WHERE task_id = ?').all(taskId) as unknown as Array<{ state: string }>;
      if (rows.some((row) => {
        const state = this.validateRunState(row.state);
        return !isFinalState(state) && state !== 'interrupted';
      })) {
        throw new Error('Unfinished task runs must be stopped or finished before deleting history.');
      }
      this.database.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
    });
  }

  recoverInterrupted(): number {
    return this.transaction(() => {
      const unfinished = this.database.prepare("SELECT id, task_id FROM runs WHERE queue_managed = 0 AND state NOT IN (?, ?, ?, ?, ?, ?)")
        .all('completed', 'failed', 'unverified', 'expired', 'cancelled', 'interrupted') as unknown as Array<{ id: string; task_id: string }>;
      if (unfinished.length === 0) return 0;
      const timestamp = this.now();
      for (const run of unfinished) {
        this.appendEvent(run.id, 'interrupted', { reason: 'unknown' }, timestamp);
        this.database.prepare('UPDATE runs SET state = ?, updated_at = ? WHERE id = ?').run('interrupted', timestamp, run.id);
        this.database.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(timestamp, run.task_id);
      }
      return unfinished.length;
    });
  }

  /** On restart, queue entries never claimed for dispatch remain queued; all uncertain work is interrupted. */
  recoverQueueInterrupted(): number {
    return this.transaction(() => {
      const uncertain = this.database.prepare(`
        SELECT id, task_id FROM runs WHERE queue_managed = 1
          AND (state <> 'queued' OR root_task_id IS NOT NULL)
          AND state NOT IN (?, ?, ?, ?, ?, ?)
      `).all('completed', 'failed', 'unverified', 'expired', 'cancelled', 'interrupted') as unknown as Array<{ id: string; task_id: string }>;
      if (uncertain.length === 0) return 0;
      const timestamp = this.now();
      for (const run of uncertain) {
        this.appendEvent(run.id, 'interrupted', { reason: 'unknown' }, timestamp);
        this.database.prepare('UPDATE runs SET state = ?, updated_at = ? WHERE id = ?').run('interrupted', timestamp, run.id);
        this.database.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(timestamp, run.task_id);
      }
      return uncertain.length;
    });
  }

  close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }

  private taskRow(taskId: string): TaskRow | null {
    this.assertOpen();
    return (this.database.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as unknown as TaskRow | undefined) ?? null;
  }

  private encodeHistoryCursor(cursor: HistoryCursor): string {
    return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
  }

  private parseHistoryCursor(value: unknown, queryHash: string, filter: TaskHistoryFilter, limit: number): HistoryCursor {
    if (typeof value !== 'string' || value.length > 1024 || !/^[A-Za-z0-9_-]+$/u.test(value)) {
      throw new Error('Invalid task history cursor.');
    }
    try {
      const json = Buffer.from(value, 'base64url').toString('utf8');
      if (Buffer.from(json, 'utf8').toString('base64url') !== value) throw new Error('non-canonical cursor');
      const parsed: unknown = JSON.parse(json);
    if (!hasExactKeys(parsed, ['version', 'queryHash', 'filter', 'limit', 'snapshotUpdatedAt', 'snapshotRowId', 'updatedAt', 'createdAt', 'id'])
        || parsed.version !== 1 || parsed.queryHash !== queryHash || parsed.filter !== filter || parsed.limit !== limit
        || typeof parsed.queryHash !== 'string' || !/^[a-f0-9]{64}$/u.test(parsed.queryHash)
        || (parsed.filter !== 'all' && parsed.filter !== 'active' && parsed.filter !== 'completed' && parsed.filter !== 'archived')
        || !Number.isSafeInteger(parsed.snapshotUpdatedAt) || (parsed.snapshotUpdatedAt as number) < 0
        || !Number.isSafeInteger(parsed.snapshotRowId) || (parsed.snapshotRowId as number) < 0
        || !Number.isSafeInteger(parsed.updatedAt) || (parsed.updatedAt as number) < 0
        || (parsed.updatedAt as number) > (parsed.snapshotUpdatedAt as number)
        || !Number.isSafeInteger(parsed.createdAt) || (parsed.createdAt as number) < 0) {
        throw new Error('cursor does not match the requested history page');
      }
      return {
        version: 1,
        queryHash: parsed.queryHash,
        filter: parsed.filter as TaskHistoryFilter,
        limit: parsed.limit as number,
        snapshotUpdatedAt: parsed.snapshotUpdatedAt as number,
        snapshotRowId: parsed.snapshotRowId as number,
        updatedAt: parsed.updatedAt as number,
        createdAt: parsed.createdAt as number,
        id: validateId(parsed.id),
      };
    } catch {
      throw new Error('Invalid task history cursor.');
    }
  }

  private requireTaskRow(taskId: string): TaskRow {
    const row = this.taskRow(taskId);
    if (!row) throw new Error('Task was not found.');
    return row;
  }

  private requireTask(taskId: string): TaskRecord {
    const row = this.requireTaskRow(taskId);
    const messages = this.database.prepare('SELECT id, role, content, created_at FROM messages WHERE task_id = ? ORDER BY created_at, rowid')
      .all(taskId) as unknown as MessageRow[];
    const runs = this.database.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY created_at, rowid')
      .all(taskId) as unknown as RunRow[];
    if (messages.length > MAX_MESSAGES_PER_TASK || runs.length > MAX_RUNS_PER_TASK) {
      throw new Error('Stored task history is too large.');
    }
    return {
      id: validateId(row.id),
      title: validateTitle(row.title),
      createdAt: validateTimestamp(row.created_at),
      updatedAt: validateTimestamp(row.updated_at),
      archived: row.archived === 1,
      messages: messages.map((message) => this.toMessage(message)),
      runs: runs.map((run) => this.toRun(run)),
    };
  }

  private requireHistorySummary(taskIdValue: string): TaskHistorySummary {
    const taskId = validateId(taskIdValue, 'identifier');
    this.assertOpen();
    const row = this.database.prepare(`
      SELECT task.id, task.title, task.created_at, task.updated_at, task.archived,
        (SELECT message.content FROM messages AS message WHERE message.task_id = task.id
          ORDER BY message.created_at DESC, message.rowid DESC LIMIT 1) AS latest_message,
        (SELECT COUNT(*) FROM runs AS run WHERE run.task_id = task.id) AS runs_count,
        (SELECT run.state FROM runs AS run WHERE run.task_id = task.id
          ORDER BY run.created_at DESC, run.rowid DESC LIMIT 1) AS latest_state,
        (SELECT run.created_at FROM runs AS run WHERE run.task_id = task.id
          ORDER BY run.created_at DESC, run.rowid DESC LIMIT 1) AS latest_created_at,
        (SELECT run.updated_at FROM runs AS run WHERE run.task_id = task.id
          ORDER BY run.created_at DESC, run.rowid DESC LIMIT 1) AS latest_updated_at,
        (SELECT run.objective FROM runs AS run WHERE run.task_id = task.id
          ORDER BY run.created_at DESC, run.rowid DESC LIMIT 1) AS latest_objective,
        (SELECT run.model_json FROM runs AS run WHERE run.task_id = task.id
          ORDER BY run.created_at DESC, run.rowid DESC LIMIT 1) AS latest_model_json
      FROM tasks AS task WHERE task.id = ?
    `).get(taskId) as {
      id: string; title: string; created_at: number; updated_at: number; archived: number;
      latest_message: string | null; runs_count: number; latest_state: string | null;
      latest_created_at: number | null; latest_updated_at: number | null;
      latest_objective: string | null; latest_model_json: string | null;
    } | undefined;
    if (!row) throw new Error('Task was not found.');
    if (row.archived !== 0 && row.archived !== 1) throw new Error('Stored task archive state is invalid.');
    if (!Number.isSafeInteger(row.runs_count) || row.runs_count < 0) throw new Error('Stored task run count is invalid.');
    const latestRun = row.latest_state === null ? null : {
      state: this.validateRunState(row.latest_state),
      createdAt: validateTimestamp(row.latest_created_at),
      updatedAt: validateTimestamp(row.latest_updated_at),
      objectivePreview: boundedHistoryPreview(validateObjective(row.latest_objective)),
      model: row.latest_model_json === null
        ? null
        : validateModel(parseJson(row.latest_model_json, 'model summary')),
    };
    const latestMessage = row.latest_message === null ? null : validateMessageContent(row.latest_message);
    return {
      id: validateId(row.id),
      title: validateTitle(row.title),
      createdAt: validateTimestamp(row.created_at),
      updatedAt: validateTimestamp(row.updated_at),
      archived: row.archived === 1,
      preview: boundedHistoryPreview(latestMessage ?? latestRun?.objectivePreview ?? validateTitle(row.title)),
      runsCount: row.runs_count,
      latestRun,
    };
  }

  private requireRun(runId: string): RunRecord {
    this.assertOpen();
    const row = this.database.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as unknown as RunRow | undefined;
    if (!row) throw new Error('Task run was not found.');
    return this.toRun(row);
  }

  private validateRunState(value: string): TaskRunState {
    if (!RUN_STATES.includes(value as TaskRunState)) throw new Error('Stored task run state is invalid.');
    return value as TaskRunState;
  }

  private toMessage(row: MessageRow): TaskMessage {
    if (!['user', 'assistant', 'system'].includes(row.role) || !isBoundedText(row.content, MAX_MESSAGE_BYTES, true)) {
      throw new Error('Stored task message is invalid.');
    }
    return { id: validateId(row.id), role: row.role, content: row.content, createdAt: validateTimestamp(row.created_at) };
  }

  private toRun(row: RunRow): RunRecord {
    if (row.queue_managed !== 0 && row.queue_managed !== 1) throw new Error('Stored task queue owner is invalid.');
    const events = this.database.prepare('SELECT seq, id, type, created_at, data_json FROM run_events WHERE run_id = ? ORDER BY seq')
      .all(row.id) as unknown as EventRow[];
    if (events.length > MAX_EVENTS_PER_RUN) throw new Error('Stored task event history is too large.');
    const modelValue = row.model_json === null ? null : validateModel(parseJson(row.model_json, 'model'));
    if (row.last_root_json !== null) parseRootSummary(parseJson(row.last_root_json, 'summary'));
    return {
      id: validateId(row.id, 'run identifier'),
      rootTaskId: row.root_task_id === null ? null : validateId(row.root_task_id, 'root identifier'),
      state: this.validateRunState(row.state),
      objective: validateObjective(row.objective),
      createdAt: validateTimestamp(row.created_at),
      updatedAt: validateTimestamp(row.updated_at),
      model: modelValue,
      events: events.map((event) => this.toEvent(event)),
    };
  }

  private toEvent(row: EventRow): TaskEvent {
    const allowed: readonly TaskEvent['type'][] = ['root_started', 'root_updated', 'root_finished', 'interrupted', 'failed'];
    if (!allowed.includes(row.type)) throw new Error('Stored task event type is invalid.');
    return {
      seq: validateTimestamp(row.seq),
      id: validateId(row.id, 'event identifier'),
      type: row.type,
      createdAt: validateTimestamp(row.created_at),
      data: parseEventData(parseJson(row.data_json, 'event'), row.type),
    };
  }

  private appendEvent(runId: string, type: TaskEvent['type'], data: TaskEventData, timestamp: number): void {
    const count = this.database.prepare('SELECT COUNT(*) AS count FROM run_events WHERE run_id = ?').get(runId) as unknown as { count: number };
    if (count.count >= MAX_EVENTS_PER_RUN) {
      // Keep the initial root event and the newest history while preserving a
      // monotonically increasing sequence for clients that already saw rows.
      this.database.prepare(`DELETE FROM run_events WHERE run_id = ? AND seq = (
        SELECT seq FROM run_events WHERE run_id = ? AND type != 'root_started' ORDER BY seq ASC LIMIT 1
      )`).run(runId, runId);
    }
    const sequence = (this.database.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events WHERE run_id = ?').get(runId) as unknown as { seq: number }).seq + 1;
    this.database.prepare('INSERT INTO run_events(run_id, seq, id, type, created_at, data_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(runId, sequence, this.newId(), type, timestamp, JSON.stringify(data));
  }
}
