import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkflowRunStore, WorkflowRunStoreError } from '../src/main/workflows/runStore.js';
import type { WorkflowServiceRun } from '../src/main/workflows/service.js';

function directory(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'workflow-run-store-')));
}

function run(id: string, startedAt: number, state: WorkflowServiceRun['state'] = 'running'): WorkflowServiceRun {
  return Object.freeze({
    id,
    workflowId: 'sample',
    version: 1,
    mode: 'execution',
    state,
    parametersDigest: 'a'.repeat(64),
    contextDigest: 'b'.repeat(64),
    registryDigest: 'c'.repeat(64),
    startedAt,
    ...(state === 'running' ? {} : { finishedAt: startedAt + 1 }),
  });
}

test('run history snapshots are immutable, bounded, and survive reopening without input fields', async context => {
  const path = join(directory(), 'runs.db');
  context.after(() => rmSync(path.replace(/\/runs\.db$/u, ''), { recursive: true, force: true }));
  let store = new WorkflowRunStore(path, { clock: () => 200 });
  const active = run('run-one', 100);
  const initial: WorkflowServiceRun = Object.freeze({
    ...active,
    state: 'completed', finishedAt: 101,
    result: Object.freeze({
      mode: 'execution', status: 'completed', runId: 'interpreter-run-one',
      workflowDigest: 'd'.repeat(64), registryDigest: 'c'.repeat(64),
      outputs: Object.freeze({ businessValue: 'bounded business result' }),
      events: Object.freeze([
        Object.freeze({ stepId: 'read-one', kind: 'observe', status: 'completed', iterationPath: Object.freeze([]), evidenceRef: 'internal:evidence' }),
        Object.freeze({ stepId: 'items', kind: 'foreach', status: 'completed', iterationPath: Object.freeze([]) }),
        Object.freeze({ stepId: 'recover', kind: 'try', status: 'completed', iterationPath: Object.freeze([]), branch: 'onFailure' }),
      ]),
      budget: Object.freeze({ remainingStepExecutions: 3, remainingActionExecutions: 0, remainingWaitMs: 0 }),
    }),
  });
  store.create(run('run-active', 90));
  store.update(Object.freeze({ ...run('run-active', 90), state: 'stopping' }));
  store.create(active);
  store.update(initial);
  const loaded = store.list();
  assert.deepEqual(loaded.map(item => item.id), ['run-one', 'run-active']);
  assert.equal(Object.isFrozen(loaded[0]), true);
  assert.equal(Object.isFrozen(loaded[0]?.result?.outputs), true);
  assert.equal('evidenceRef' in (loaded[0]?.result?.events[0] ?? {}), false);
  assert.equal(loaded[0]?.result?.events[1]?.kind, 'foreach');
  assert.equal(loaded[0]?.result?.events[2]?.branch, 'onFailure');
  store.close();

  const raw = new DatabaseSync(path);
  const columns = (raw.prepare('PRAGMA table_info(workflow_runs)').all() as Array<{ name: string }>).map(column => column.name);
  assert.equal(columns.some(name => ['parameters_json', 'context_json', 'arguments_json', 'grant_json'].includes(name)), false);
  const serialized = JSON.stringify(raw.prepare('SELECT * FROM workflow_runs').all());
  assert.equal(serialized.includes('internal:evidence'), false);
  assert.equal(serialized.includes('account secret'), false);
  raw.close();

  store = new WorkflowRunStore(path, { clock: () => 250 });
  context.after(() => store.close());
  const reopened = store.list();
  assert.equal(reopened[0]?.result?.outputs.businessValue, 'bounded business result');
  assert.equal(reopened[0]?.result?.events[2]?.branch, 'onFailure', 'branch choice survives reopening as immutable result evidence');
  assert.equal(reopened[1]?.state, 'stopping');
  assert.equal(reopened[1]?.reason, undefined);
});

test('startup marks active rows unknown and never replays them', context => {
  const root = directory();
  const path = join(root, 'runs.db');
  context.after(() => rmSync(root, { recursive: true, force: true }));
  let now = 300;
  let store = new WorkflowRunStore(path, { clock: () => now });
  store.create(run('still-running', 100));
  store.create(run('was-stopping', 110));
  store.update(Object.freeze({ ...run('was-stopping', 110), state: 'stopping' }));
  store.close();

  now = 400;
  store = new WorkflowRunStore(path, { clock: () => now });
  context.after(() => store.close());
  const recovered = store.recoverInterrupted();
  assert.equal(recovered.length, 2);
  assert.ok(recovered.every(item => item.state === 'unknown'));
  assert.ok(recovered.every(item => item.reason === 'interrupted_after_restart'));
  assert.ok(recovered.every(item => item.finishedAt === now));
  assert.deepEqual(store.recoverInterrupted(), recovered, 'a second startup recovery has no active record to replay');
});

test('run identity and terminal snapshots cannot be rewritten and retained history is capped', context => {
  const root = directory();
  const path = join(root, 'runs.db');
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new WorkflowRunStore(path, { clock: () => 1_000 });
  context.after(() => store.close());
  store.create(run('immutable-run', 10));
  assert.throws(() => store.update(Object.freeze({ ...run('immutable-run', 10), contextDigest: 'e'.repeat(64), state: 'stopping' })), WorkflowRunStoreError);
  store.update(Object.freeze({ ...run('immutable-run', 10), state: 'completed', finishedAt: 20 }));
  assert.throws(() => store.update(Object.freeze({ ...run('immutable-run', 10), state: 'failed', finishedAt: 30 })), WorkflowRunStoreError);

  for (let index = 0; index < 130; index += 1) {
    const active = run(`bounded-${index}`, 100 + index);
    store.create(active);
    store.update(Object.freeze({ ...active, state: 'completed', finishedAt: 101 + index }));
  }
  assert.equal(store.list().length, 128);
  assert.throws(() => store.list(129), /limit is invalid/);
});

