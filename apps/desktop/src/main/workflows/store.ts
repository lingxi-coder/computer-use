import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { publishWorkflow, restoreStoredWorkflowPublication } from './interpreter.js';
import type {
  PublishedWorkflow,
  WorkflowCapabilityRegistry,
  WorkflowJsonValue,
  WorkflowDraftRecord,
  WorkflowTestRunBinding,
  WorkflowValidationSuccess,
} from './types.js';
import { WORKFLOW_LIMITS } from './validate.js';

export type { WorkflowDraftRecord } from './types.js';

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const MAX_DRAFTS = 500;
const MAX_VERSIONS_PER_WORKFLOW = 256;
const SCHEMA_VERSION = 3;
const storedVersions = new WeakSet<object>();

/** Main-only provenance: IPC copies and caller-constructed snapshots have no authority. */
export function isStoredWorkflowVersion(value: unknown): value is WorkflowVersionRecord {
  return value !== null && typeof value === 'object' && storedVersions.has(value);
}

function isWorkflowId(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER.test(value);
}

/** A durable, immutable data snapshot. It is not an executable publication capability. */
export interface WorkflowExecutionBinding {
  readonly draftRevision: number;
  readonly parametersDigest: string;
  readonly contextDigest: string;
}

export interface WorkflowVersionRecord {
  readonly executionBinding?: WorkflowExecutionBinding;
  readonly executionParameters?: Readonly<Record<string, WorkflowJsonValue>>;
  readonly workflowId: string;
  readonly version: number;
  readonly createdAt: number;
  readonly definition: WorkflowJsonValue;
  readonly workflowDigest: string;
  readonly registryDigest: string;
  readonly validation: {
    readonly status: 'valid';
    readonly workflowDigest: string;
    readonly registryDigest: string;
  };
  readonly testRun: WorkflowTestRunBinding;
}

export type WorkflowStoreErrorCode =
  | 'invalid_store_input'
  | 'revision_conflict'
  | 'draft_not_found'
  | 'invalid_publication'
  | 'store_corrupt'
  | 'store_closed';

export class WorkflowStoreError extends Error {
  readonly code: WorkflowStoreErrorCode;
  readonly expectedRevision?: number | null;
  readonly actualRevision?: number | null;

  constructor(
    code: WorkflowStoreErrorCode,
    message: string,
    revisions?: { readonly expectedRevision: number | null; readonly actualRevision: number | null },
  ) {
    super(message);
    this.name = 'WorkflowStoreError';
    this.code = code;
    if (revisions) {
      this.expectedRevision = revisions.expectedRevision;
      this.actualRevision = revisions.actualRevision;
    }
  }
}

interface JsonBudget {
  nodes: number;
  bytes: number;
  readonly ancestors: Set<object>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cloneBoundedJson(value: unknown, budget: JsonBudget = { nodes: 0, bytes: 0, ancestors: new Set() }, depth = 0): WorkflowJsonValue {
  budget.nodes += 1;
  if (depth > 32 || budget.nodes > WORKFLOW_LIMITS.maxJsonNodes) {
    throw new WorkflowStoreError('invalid_store_input', 'Workflow draft exceeds its JSON structure limits.');
  }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new WorkflowStoreError('invalid_store_input', 'Workflow drafts must contain finite JSON numbers.');
    return value;
  }
  if (typeof value === 'string') {
    const bytes = Buffer.byteLength(value, 'utf8');
    budget.bytes += bytes;
    if (bytes > WORKFLOW_LIMITS.maxStringBytes || budget.bytes > WORKFLOW_LIMITS.maxDefinitionBytes) {
      throw new WorkflowStoreError('invalid_store_input', 'Workflow draft exceeds its JSON size limits.');
    }
    return value;
  }
  if (typeof value !== 'object') {
    throw new WorkflowStoreError('invalid_store_input', 'Workflow drafts must contain JSON data only.');
  }
  if (budget.ancestors.has(value)) throw new WorkflowStoreError('invalid_store_input', 'Workflow drafts cannot contain cycles.');
  budget.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const keys = Reflect.ownKeys(value);
      if (value.length > WORKFLOW_LIMITS.maxRecordEntries || keys.length !== value.length + 1 || !keys.includes('length')) {
        throw new WorkflowStoreError('invalid_store_input', 'Workflow draft arrays must be dense and bounded.');
      }
      const entries: WorkflowJsonValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
          throw new WorkflowStoreError('invalid_store_input', 'Workflow draft arrays must contain plain data entries.');
        }
        entries.push(cloneBoundedJson(descriptor.value, budget, depth + 1));
      }
      return entries;
    }
    if (!isPlainRecord(value) || Reflect.ownKeys(value).some((key) => typeof key !== 'string')) {
      throw new WorkflowStoreError('invalid_store_input', 'Workflow drafts must use plain JSON objects.');
    }
    const keys = Object.keys(value);
    if (keys.length > WORKFLOW_LIMITS.maxRecordEntries) {
      throw new WorkflowStoreError('invalid_store_input', 'Workflow draft objects must be bounded.');
    }
    const result: Record<string, WorkflowJsonValue> = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
        throw new WorkflowStoreError('invalid_store_input', 'Workflow drafts must use plain data properties.');
      }
      budget.bytes += Buffer.byteLength(key, 'utf8');
      if (budget.bytes > WORKFLOW_LIMITS.maxDefinitionBytes) {
        throw new WorkflowStoreError('invalid_store_input', 'Workflow draft exceeds its JSON size limits.');
      }
      Object.defineProperty(result, key, {
        value: cloneBoundedJson(descriptor.value, budget, depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result;
  } finally {
    budget.ancestors.delete(value);
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isPlainRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function digest(value: unknown): string {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function parseDraftContent(id: unknown, input: unknown): WorkflowJsonValue {
  if (!isWorkflowId(id)) {
    throw new WorkflowStoreError('invalid_store_input', 'Workflow draft id is invalid.');
  }
  const definition = cloneBoundedJson(input);
  if (!isPlainRecord(definition) || definition.id !== id) {
    throw new WorkflowStoreError('invalid_store_input', 'Workflow draft content must carry its matching id.');
  }
  let serialized: string;
  try { serialized = JSON.stringify(definition); }
  catch { throw new WorkflowStoreError('invalid_store_input', 'Workflow draft content is not serializable.'); }
  if (Buffer.byteLength(serialized, 'utf8') > WORKFLOW_LIMITS.maxDefinitionBytes) {
    throw new WorkflowStoreError('invalid_store_input', 'Workflow draft exceeds its storage size limit.');
  }
  return definition;
}

function parseDraftRow(value: unknown): WorkflowDraftRecord {
  if (!isPlainRecord(value) || !isWorkflowId(value.id)
    || !Number.isSafeInteger(value.revision) || (value.revision as number) < 1
    || !Number.isSafeInteger(value.updated_at) || (value.updated_at as number) < 0
    || typeof value.definition_json !== 'string') {
    throw new WorkflowStoreError('store_corrupt', 'Stored workflow draft metadata is invalid.');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(value.definition_json); }
  catch { throw new WorkflowStoreError('store_corrupt', 'Stored workflow draft data is invalid.'); }
  let definition: WorkflowJsonValue;
  try { definition = parseDraftContent(value.id, parsed); }
  catch { throw new WorkflowStoreError('store_corrupt', 'Stored workflow draft data is invalid.'); }
  return freeze({ id: value.id, revision: value.revision as number, updatedAt: value.updated_at as number, definition });
}

function validateExecutionBinding(value: unknown): WorkflowExecutionBinding {
  if (!isPlainRecord(value) || Object.keys(value).length !== 3
    || !Number.isSafeInteger(value.draftRevision) || (value.draftRevision as number) < 1
    || typeof value.parametersDigest !== 'string' || !DIGEST.test(value.parametersDigest)
    || typeof value.contextDigest !== 'string' || !DIGEST.test(value.contextDigest)) {
    throw new WorkflowStoreError('invalid_publication', 'Invalid workflow execution binding.');
  }
  return freeze({ draftRevision: value.draftRevision as number, parametersDigest: value.parametersDigest, contextDigest: value.contextDigest });
}

function parseExecutionParameters(input: unknown, binding?: WorkflowExecutionBinding): Readonly<Record<string, WorkflowJsonValue>> {
  let parsed: unknown;
  try { parsed = JSON.parse(String(input)); } catch { throw new WorkflowStoreError('store_corrupt', 'Invalid workflow parameters.'); }
  const clone = cloneBoundedJson(parsed);
  if (!isPlainRecord(clone) || !binding || digest(clone) !== binding.parametersDigest) {
    throw new WorkflowStoreError('store_corrupt', 'Workflow parameters do not match their trial.');
  }
  return freeze(clone as Record<string, WorkflowJsonValue>);
}

function registryJson(registry: WorkflowCapabilityRegistry): string {
  const clone = cloneBoundedJson(registry);
  const serialized = JSON.stringify(clone);
  if (Buffer.byteLength(serialized, 'utf8') > WORKFLOW_LIMITS.maxDefinitionBytes) {
    throw new WorkflowStoreError('invalid_publication', 'The validated capability snapshot exceeds its storage size limit.');
  }
  return serialized;
}

function versionFromRow(value: unknown): WorkflowVersionRecord {
  if (!isPlainRecord(value)
    || !isWorkflowId(value.workflow_id)
    || !Number.isSafeInteger(value.version) || (value.version as number) < 1
    || !Number.isSafeInteger(value.created_at) || (value.created_at as number) < 0
    || typeof value.definition_json !== 'string' || typeof value.capabilities_json !== 'string'
    || typeof value.workflow_digest !== 'string' || !DIGEST.test(value.workflow_digest)
    || typeof value.registry_digest !== 'string' || !DIGEST.test(value.registry_digest)
    || typeof value.test_run_id !== 'string' || !RUN_ID.test(value.test_run_id)) {
    throw new WorkflowStoreError('store_corrupt', 'Stored workflow version metadata is invalid.');
  }
  let definitionInput: unknown;
  let registryInput: unknown;
  try {
    definitionInput = JSON.parse(value.definition_json);
    registryInput = JSON.parse(value.capabilities_json);
  } catch {
    throw new WorkflowStoreError('store_corrupt', 'Stored workflow version data is invalid.');
  }
  let definition: WorkflowJsonValue;
  let capabilities: WorkflowJsonValue;
  try {
    definition = parseDraftContent(value.workflow_id, definitionInput);
    capabilities = cloneBoundedJson(registryInput);
  } catch {
    throw new WorkflowStoreError('store_corrupt', 'Stored workflow version data is invalid.');
  }
  if (!isPlainRecord(definition) || definition.version !== value.version
    || digest(definition) !== value.workflow_digest || digest(capabilities) !== value.registry_digest) {
    throw new WorkflowStoreError('store_corrupt', 'Stored workflow version digests do not match their snapshots.');
  }
  let executionBinding: WorkflowExecutionBinding | undefined;
  if (value.execution_binding_json != null) {
    let proof: unknown;
    try { proof = JSON.parse(String(value.execution_binding_json)); } catch { throw new WorkflowStoreError('store_corrupt', 'Invalid execution binding.'); }
    executionBinding = validateExecutionBinding(proof);
  }
  const testRun: WorkflowTestRunBinding = {
    workflowDigest: value.workflow_digest,
    registryDigest: value.registry_digest,
    status: 'passed',
    runId: value.test_run_id,
  };
  const record: WorkflowVersionRecord = freeze({
    ...(executionBinding ? { executionBinding } : {}),
    ...(value.execution_parameters_json != null ? { executionParameters: parseExecutionParameters(value.execution_parameters_json, executionBinding) } : {}),
    workflowId: value.workflow_id,
    version: value.version as number,
    createdAt: value.created_at as number,
    definition,
    workflowDigest: value.workflow_digest,
    registryDigest: value.registry_digest,
    validation: { status: 'valid', workflowDigest: value.workflow_digest, registryDigest: value.registry_digest },
    testRun,
  });
  storedVersions.add(record);
  return record;
}

/** Durable drafts and immutable workflow snapshots. It does not execute or restore publications. */
export class WorkflowStore {
  private readonly database: DatabaseSync;
  private readonly clock: () => number;
  private closed = false;

  constructor(databasePath: string, options: { readonly clock?: () => number } = {}) {
    if (typeof databasePath !== 'string' || !databasePath.startsWith('/') || Buffer.byteLength(databasePath, 'utf8') > 4096) {
      throw new WorkflowStoreError('invalid_store_input', 'Workflow storage requires an absolute database path.');
    }
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    this.clock = options.clock ?? Date.now;
    this.database = new DatabaseSync(databasePath);
    this.database.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
    const existingSchema = Number((this.database.prepare('PRAGMA user_version').get() as Record<string, unknown>)['user_version']);
    if (existingSchema !== 0 && existingSchema !== 1 && existingSchema !== 2 && existingSchema !== SCHEMA_VERSION) {
      this.database.close();
      throw new WorkflowStoreError('store_corrupt', 'Workflow store schema version is unsupported.');
    }
    this.database.exec('BEGIN IMMEDIATE;');
    try {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS workflow_drafts (
        id TEXT PRIMARY KEY NOT NULL CHECK(length(id) BETWEEN 1 AND 64),
        revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
        updated_at INTEGER NOT NULL CHECK(updated_at >= 0),
        definition_json TEXT NOT NULL CHECK(length(CAST(definition_json AS BLOB)) <= ${WORKFLOW_LIMITS.maxDefinitionBytes})
      );
      CREATE TABLE IF NOT EXISTS workflow_versions (
        workflow_id TEXT NOT NULL CHECK(length(workflow_id) BETWEEN 1 AND 64),
        version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 1000000),
        created_at INTEGER NOT NULL CHECK(created_at >= 0),
        definition_json TEXT NOT NULL CHECK(length(CAST(definition_json AS BLOB)) <= ${WORKFLOW_LIMITS.maxDefinitionBytes}),
        execution_binding_json TEXT,
        execution_parameters_json TEXT,
        capabilities_json TEXT NOT NULL CHECK(length(CAST(capabilities_json AS BLOB)) <= ${WORKFLOW_LIMITS.maxDefinitionBytes}),
        workflow_digest TEXT NOT NULL CHECK(length(workflow_digest) = 64),
        registry_digest TEXT NOT NULL CHECK(length(registry_digest) = 64),
        test_run_id TEXT NOT NULL CHECK(length(test_run_id) BETWEEN 1 AND 128),
        PRIMARY KEY(workflow_id, version)
      );
      CREATE TRIGGER IF NOT EXISTS workflow_versions_immutable_update
        BEFORE UPDATE ON workflow_versions BEGIN SELECT RAISE(ABORT, 'workflow versions are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS workflow_versions_immutable_delete
        BEFORE DELETE ON workflow_versions BEGIN SELECT RAISE(ABORT, 'workflow versions are immutable'); END;
    `);
    if (existingSchema === 1) this.database.exec('ALTER TABLE workflow_versions ADD COLUMN execution_binding_json TEXT;');
    if (existingSchema === 1 || existingSchema === 2) this.database.exec('ALTER TABLE workflow_versions ADD COLUMN execution_parameters_json TEXT;');
    this.database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`);
    } catch (error) {
      if (this.database.isTransaction) this.database.exec('ROLLBACK;');
      this.database.close();
      throw error;
    }
    const version = Number((this.database.prepare('PRAGMA user_version').get() as Record<string, unknown>)['user_version']);
    if (version !== SCHEMA_VERSION) throw new WorkflowStoreError('store_corrupt', 'Workflow store schema version is unsupported.');
    chmodSync(databasePath, 0o600);
  }

  private assertOpen(): void {
    if (this.closed) throw new WorkflowStoreError('store_closed', 'Workflow store is closed.');
  }

  private timestamp(): number {
    const value = this.clock();
    if (!Number.isSafeInteger(value) || value < 0) throw new WorkflowStoreError('invalid_store_input', 'Workflow store clock returned an invalid timestamp.');
    return value;
  }

  private transaction<T>(work: () => T): T {
    this.assertOpen();
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      const result = work();
      this.database.exec('COMMIT;');
      return result;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec('ROLLBACK;');
      throw error;
    }
  }

  private currentDraft(id: string): WorkflowDraftRecord | null {
    const row = this.database.prepare('SELECT id, revision, updated_at, definition_json FROM workflow_drafts WHERE id = ?').get(id);
    return row ? parseDraftRow(row) : null;
  }

  createDraft(definitionInput: unknown): WorkflowDraftRecord {
    const provisional = cloneBoundedJson(definitionInput);
    if (!isPlainRecord(provisional) || typeof provisional.id !== 'string') {
      throw new WorkflowStoreError('invalid_store_input', 'A workflow draft needs an id.');
    }
    const id = provisional.id;
    const definition = parseDraftContent(id, provisional);
    const definitionJson = JSON.stringify(definition);
    return this.transaction(() => {
      const current = this.currentDraft(id);
      if (current) throw new WorkflowStoreError('revision_conflict', 'A workflow draft with this id already exists.', { expectedRevision: null, actualRevision: current.revision });
      const count = Number((this.database.prepare('SELECT COUNT(*) AS count FROM workflow_drafts').get() as Record<string, unknown>)['count']);
      if (count >= MAX_DRAFTS) throw new WorkflowStoreError('invalid_store_input', 'The workflow draft limit has been reached.');
      const updatedAt = this.timestamp();
      this.database.prepare('INSERT INTO workflow_drafts (id, revision, updated_at, definition_json) VALUES (?, 1, ?, ?)')
        .run(id, updatedAt, definitionJson);
      return freeze({ id, revision: 1, updatedAt, definition });
    });
  }

  saveDraft(id: string, expectedRevision: number, definitionInput: unknown): WorkflowDraftRecord {
    const definition = parseDraftContent(id, definitionInput);
    const definitionJson = JSON.stringify(definition);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new WorkflowStoreError('invalid_store_input', 'Expected draft revision is invalid.');
    }
    return this.transaction(() => {
      const current = this.currentDraft(id);
      if (!current) throw new WorkflowStoreError('draft_not_found', 'Workflow draft was not found.');
      if (current.revision !== expectedRevision) {
        throw new WorkflowStoreError('revision_conflict', 'Workflow draft changed since it was read.', { expectedRevision, actualRevision: current.revision });
      }
      const revision = current.revision + 1;
      if (!Number.isSafeInteger(revision) || revision > Number.MAX_SAFE_INTEGER) {
        throw new WorkflowStoreError('invalid_store_input', 'Workflow draft revision limit has been reached.');
      }
      const updatedAt = this.timestamp();
      this.database.prepare('UPDATE workflow_drafts SET revision = ?, updated_at = ?, definition_json = ? WHERE id = ? AND revision = ?')
        .run(revision, updatedAt, definitionJson, id, expectedRevision);
      return freeze({ id, revision, updatedAt, definition });
    });
  }

  listDrafts(): WorkflowDraftRecord[] {
    this.assertOpen();
    const rows = this.database.prepare('SELECT id, revision, updated_at, definition_json FROM workflow_drafts ORDER BY updated_at DESC, id ASC').all();
    return rows.map(parseDraftRow);
  }

  getDraft(id: string): WorkflowDraftRecord | null {
    this.assertOpen();
    if (!isWorkflowId(id)) throw new WorkflowStoreError('invalid_store_input', 'Workflow draft id is invalid.');
    return this.currentDraft(id);
  }

  deleteDraft(id: string, expectedRevision: number): void {
    if (!isWorkflowId(id) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new WorkflowStoreError('invalid_store_input', 'Workflow draft deletion request is invalid.');
    }
    this.transaction(() => {
      const current = this.currentDraft(id);
      if (!current) throw new WorkflowStoreError('draft_not_found', 'Workflow draft was not found.');
      if (current.revision !== expectedRevision) {
        throw new WorkflowStoreError('revision_conflict', 'Workflow draft changed since it was read.', { expectedRevision, actualRevision: current.revision });
      }
      this.database.prepare('DELETE FROM workflow_drafts WHERE id = ? AND revision = ?').run(id, expectedRevision);
    });
  }

  /** Persists a version only when the existing in-memory validation and trial binding can publish it. */
  publishDraftVersion(
    id: string,
    expectedRevision: number,
    validation: WorkflowValidationSuccess,
    testRun: WorkflowTestRunBinding,
    proof?: WorkflowExecutionBinding,
    executionParameters?: Readonly<Record<string, WorkflowJsonValue>>,
  ): WorkflowVersionRecord {
    if (!isWorkflowId(id) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new WorkflowStoreError('invalid_store_input', 'Workflow version publication request is invalid.');
    }
    return this.transaction(() => {
      const current = this.currentDraft(id);
      if (!current) throw new WorkflowStoreError('draft_not_found', 'Workflow draft was not found.');
      if (current.revision !== expectedRevision) {
        throw new WorkflowStoreError('revision_conflict', 'Workflow draft changed since it was read.', { expectedRevision, actualRevision: current.revision });
      }
      if (stableStringify(validation.definition) !== stableStringify(current.definition)) {
        throw new WorkflowStoreError('invalid_publication', 'Validation must match the exact saved draft revision.');
      }
      const published = publishWorkflow(validation, testRun);
      if (!published.ok) throw new WorkflowStoreError('invalid_publication', 'Workflow publication requires the current validated draft and a passed genuine trial binding.');
      const publication: PublishedWorkflow = published.publication;
      const latest = Number((this.database.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM workflow_versions WHERE workflow_id = ?').get(id) as Record<string, unknown>)['version']);
      const expectedVersion = latest + 1;
      if (publication.definition.version !== expectedVersion || expectedVersion > 1_000_000) {
        throw new WorkflowStoreError('invalid_publication', 'Published workflow versions must increase by exactly one.');
      }
      const count = Number((this.database.prepare('SELECT COUNT(*) AS count FROM workflow_versions WHERE workflow_id = ?').get(id) as Record<string, unknown>)['count']);
      if (count >= MAX_VERSIONS_PER_WORKFLOW) throw new WorkflowStoreError('invalid_publication', 'The immutable workflow version limit has been reached.');
      const executionBinding = proof ? validateExecutionBinding(proof) : undefined;
      if (executionBinding && executionBinding.draftRevision !== expectedRevision) throw new WorkflowStoreError('invalid_publication', 'Execution binding revision does not match.');
      const bindingJson = executionBinding ? JSON.stringify(executionBinding) : null;
      const parametersJson = executionParameters === undefined ? null : JSON.stringify(cloneBoundedJson(executionParameters));
      if (parametersJson !== null) parseExecutionParameters(parametersJson, executionBinding);
      const createdAt = this.timestamp();
      const definitionJson = JSON.stringify(publication.definition);
      const capabilitiesJson = registryJson(publication.capabilities);
      this.database.prepare(`
        INSERT INTO workflow_versions (
          workflow_id, version, created_at, definition_json, capabilities_json,
          workflow_digest, registry_digest, test_run_id, execution_binding_json, execution_parameters_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        publication.definition.version,
        createdAt,
        definitionJson,
        capabilitiesJson,
        publication.workflowDigest,
        publication.registryDigest,
        publication.testRun.runId,
        bindingJson,
        parametersJson,
      );
      return versionFromRow({
        workflow_id: id,
        version: publication.definition.version,
        created_at: createdAt,
        definition_json: definitionJson,
        capabilities_json: capabilitiesJson,
        workflow_digest: publication.workflowDigest,
        registry_digest: publication.registryDigest,
        test_run_id: publication.testRun.runId,
        execution_binding_json: bindingJson,
        execution_parameters_json: parametersJson,
      });
    });
  }

  listVersions(id: string): WorkflowVersionRecord[] {
    this.assertOpen();
    if (!isWorkflowId(id)) throw new WorkflowStoreError('invalid_store_input', 'Workflow id is invalid.');
    const rows = this.database.prepare(`
      SELECT workflow_id, version, created_at, definition_json, capabilities_json,
             workflow_digest, registry_digest, test_run_id, execution_binding_json, execution_parameters_json
      FROM workflow_versions WHERE workflow_id = ? ORDER BY version ASC
    `).all(id);
    return rows.map(versionFromRow);
  }

  listAllVersions(limit = 200): WorkflowVersionRecord[] {
    this.assertOpen();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new WorkflowStoreError('invalid_store_input', 'Invalid version list limit.');
    return this.database.prepare('SELECT * FROM workflow_versions ORDER BY created_at DESC, workflow_id, version DESC LIMIT ?').all(limit).map(versionFromRow);
  }

  getVersion(id: string, version: number): WorkflowVersionRecord | null {
    this.assertOpen();
    if (!isWorkflowId(id) || !Number.isSafeInteger(version) || version < 1) {
      throw new WorkflowStoreError('invalid_store_input', 'Workflow version identity is invalid.');
    }
    const row = this.database.prepare(`
      SELECT workflow_id, version, created_at, definition_json, capabilities_json,
             workflow_digest, registry_digest, test_run_id, execution_binding_json, execution_parameters_json
      FROM workflow_versions WHERE workflow_id = ? AND version = ?
    `).get(id, version);
    return row ? versionFromRow(row) : null;
  }

  /** Restore data provenance only; adapters must independently reauthorize the current environment. */
  restorePublication(id: string, version: number, registry: WorkflowCapabilityRegistry): PublishedWorkflow {
    const record = this.getVersion(id, version);
    if (!record) throw new WorkflowStoreError('invalid_publication', 'Workflow version was not found.');
    const result = restoreStoredWorkflowPublication(record, registry);
    if (!result.ok) throw new WorkflowStoreError('invalid_publication', result.issues[0]?.message ?? 'Stored publication is invalid.');
    return result.publication;
  }

  close(): void {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }
}
