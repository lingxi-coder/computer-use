import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createWorkflowTestRunBinding,
  publishWorkflow,
  runWorkflow,
  runWorkflowTrial,
  restoreStoredWorkflowPublication,
} from '../src/main/workflows/interpreter.js';
import { WorkflowStore, WorkflowStoreError } from '../src/main/workflows/store.js';
import { validateWorkflow } from '../src/main/workflows/validate.js';
import type {
  WorkflowAdapter,
  WorkflowCapabilityRegistry,
  WorkflowDefinition,
} from '../src/main/workflows/types.js';

const registry: WorkflowCapabilityRegistry = {
  tick: { id: 'tick', kind: 'action', inputs: {}, output: null },
};

function createDirectory(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'cu-workflow-store-')));
}

function definition(id: string, version = 1): WorkflowDefinition {
  return {
    id,
    version,
    parameters: {},
    outputs: {},
    limits: { maxStepExecutions: 1, maxActionExecutions: 1, maxWaitMs: 0 },
    steps: [{ kind: 'action', id: 'tick-once', capability: 'tick', arguments: {} }],
  };
}

function adapter<T extends 'trial' | 'execution'>(mode: T): WorkflowAdapter & { readonly mode: T } {
  return {
    mode,
    async observe() { return { status: 'known' }; },
    async action() { return { status: 'completed', effect: 'verified', evidenceRef: 'test:tick-effect' }; },
    async confirm() { return 'confirmed'; },
    async wait() {},
  };
}

function assertStoreError(action: () => unknown, code: WorkflowStoreError['code']): WorkflowStoreError {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof WorkflowStoreError);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`Expected WorkflowStoreError(${code}).`);
}

test('workflow drafts persist with revision compare-and-swap and allow unfinished definitions', (context) => {
  const directory = createDirectory();
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'workflows.sqlite');
  let now = 100;
  const store = new WorkflowStore(databasePath, { clock: () => now });
  context.after(() => store.close());

  const unfinished = { ...definition('draft-one'), steps: [] };
  assert.equal(validateWorkflow(unfinished, registry).ok, false);
  const created = store.createDraft(unfinished);
  assert.equal(created.revision, 1);
  assert.equal(created.updatedAt, 100);
  assert.deepEqual(created.definition, unfinished);
  assert.equal(Object.isFrozen(created), true);
  assert.equal(store.getDraft('draft-one')?.revision, 1);

  assertStoreError(() => store.createDraft(unfinished), 'revision_conflict');
  now = 200;
  const saved = store.saveDraft('draft-one', 1, definition('draft-one'));
  assert.equal(saved.revision, 2);
  assert.equal(saved.updatedAt, 200);
  assert.equal(store.listDrafts().length, 1);

  const conflict = assertStoreError(() => store.saveDraft('draft-one', 1, unfinished), 'revision_conflict');
  assert.equal(conflict.expectedRevision, 1);
  assert.equal(conflict.actualRevision, 2);
  assertStoreError(() => store.deleteDraft('draft-one', 1), 'revision_conflict');
  store.deleteDraft('draft-one', 2);
  assert.equal(store.getDraft('draft-one'), null);
  assert.deepEqual(store.listDrafts(), []);

  store.close();
  const reopened = new WorkflowStore(databasePath);
  context.after(() => reopened.close());
  assert.equal(reopened.getDraft('draft-one'), null);
});

test('immutable versions require the genuine current trial binding and remain data-only after restart', async (context) => {
  const directory = createDirectory();
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'workflows.sqlite');
  const store = new WorkflowStore(databasePath, { clock: () => 300 });
  context.after(() => store.close());
  const source = definition('published-one');
  store.createDraft(source);

  const validation = validateWorkflow(source, registry);
  assert.equal(validation.ok, true);
  if (!validation.ok) return;
  const forged = {
    workflowDigest: validation.workflowDigest,
    registryDigest: validation.registryDigest,
    status: 'passed',
    runId: 'fake-trial',
  } as const;
  assertStoreError(
    () => store.publishDraftVersion('published-one', 1, validation, forged),
    'invalid_publication',
  );
  assert.deepEqual(store.listVersions('published-one'), []);

  const trial = await runWorkflowTrial(validation, adapter('trial'));
  const binding = createWorkflowTestRunBinding(validation, trial);
  assert.ok(binding);
  if (!binding) return;
  const version = store.publishDraftVersion('published-one', 1, validation, binding);
  assert.equal(version.version, 1);
  assert.equal(version.createdAt, 300);
  assert.equal(version.testRun.runId, trial.runId);
  assert.equal(version.workflowDigest, validation.workflowDigest);
  assert.equal(Object.isFrozen(version), true);

  store.close();
  const raw = new DatabaseSync(databasePath);
  assert.throws(() => raw.prepare('UPDATE workflow_versions SET test_run_id = ? WHERE workflow_id = ?').run('changed', 'published-one'));
  raw.close();

  const reopened = new WorkflowStore(databasePath);
  context.after(() => reopened.close());
  const restored = reopened.getVersion('published-one', 1);
  assert.ok(restored);
  if (!restored) return;
  assert.equal(restored.workflowDigest, validation.workflowDigest);
  assert.equal(restored.registryDigest, validation.registryDigest);
  assert.equal(restored.testRun.runId, trial.runId);
  assert.deepEqual(restored.definition, source);
  assert.equal(reopened.listVersions('published-one').length, 1);
  assert.equal(publishWorkflow(validation, restored.testRun).ok, false);

  const cannotExecute = await runWorkflow(restored as never, adapter('execution'));
  assert.equal(cannotExecute.status, 'failed');
  assert.equal(cannotExecute.reason, 'invalid_publication');
  reopened.deleteDraft('published-one', 1);
  assert.equal(reopened.getVersion('published-one', 1)?.version, 1);
});

test('publication rejects stale revisions and content that differs from the saved draft', async () => {
  const directory = createDirectory();
  try {
    const store = new WorkflowStore(join(directory, 'workflows.sqlite'));
    try {
      const original = definition('stale-draft');
      store.createDraft(original);
      const validation = validateWorkflow(original, registry);
      assert.equal(validation.ok, true);
      if (!validation.ok) return;
      const trial = await runWorkflowTrial(validation, adapter('trial'));
      const binding = createWorkflowTestRunBinding(validation, trial);
      assert.ok(binding);
      if (!binding) return;

      store.saveDraft('stale-draft', 1, { ...original, version: 2 });
      const conflict = assertStoreError(
        () => store.publishDraftVersion('stale-draft', 1, validation, binding),
        'revision_conflict',
      );
      assert.equal(conflict.actualRevision, 2);
      assertStoreError(
        () => store.publishDraftVersion('stale-draft', 2, validation, binding),
        'invalid_publication',
      );
      assert.deepEqual(store.listVersions('stale-draft'), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});


test('trusted stored publications restore after reopen while copies and changed registries do not', async () => {
  const directory = createDirectory();
  const path = join(directory, 'catalog.db');
  let store = new WorkflowStore(path);
  try {
    const source = definition('restore-version');
    store.createDraft(source);
    const validation = validateWorkflow(source, registry);
    assert.ok(validation.ok);
    if (!validation.ok) return;
    const result = await runWorkflowTrial(validation, adapter('trial'));
    const binding = createWorkflowTestRunBinding(validation, result);
    assert.ok(binding);
    if (!binding) return;
    const proof = { draftRevision: 1, parametersDigest: 'a'.repeat(64), contextDigest: 'b'.repeat(64) };
    store.publishDraftVersion(source.id, 1, validation, binding, proof);
    store.close();
    store = new WorkflowStore(path);
    const record = store.getVersion(source.id, 1);
    assert.deepEqual(record?.executionBinding, proof);
    assert.equal(restoreStoredWorkflowPublication(structuredClone(record), registry).ok, false);
    assert.throws(() => store.restorePublication(source.id, 1, {}), /registry has changed/);
    const publication = store.restorePublication(source.id, 1, registry);
    assert.equal((await runWorkflow(publication, adapter('execution'))).status, 'completed');
    assert.equal(publishWorkflow(validation, record?.testRun).ok, false);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
