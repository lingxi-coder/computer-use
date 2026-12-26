import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkflowTestRunBinding, runWorkflowTrial } from '../src/main/workflows/interpreter.js';
import { WorkflowRunStore } from '../src/main/workflows/runStore.js';
import { WorkflowService, WorkflowServiceError, type WorkflowAdapterSession } from '../src/main/workflows/service.js';
import { WorkflowStore } from '../src/main/workflows/store.js';
import { validateWorkflow } from '../src/main/workflows/validate.js';
import type { WorkflowAdapter, WorkflowCapabilityRegistry, WorkflowDefinition } from '../src/main/workflows/types.js';

function definition(id = 'sample'): WorkflowDefinition {
  return {
    id, version: 1, parameters: { value: 'string' }, outputs: { value: 'string' },
    limits: { maxStepExecutions: 4, maxActionExecutions: 1, maxWaitMs: 0 },
    steps: [
      { kind: 'observe', id: 'read', capability: 'read', arguments: { value: { kind: 'reference', reference: { kind: 'parameter', name: 'value' } } } },
      { kind: 'verify', id: 'check', predicate: { op: 'equals', left: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'read' } }, right: { kind: 'reference', reference: { kind: 'parameter', name: 'value' } } } },
      { kind: 'output', id: 'result', name: 'value', value: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'read' } } },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function until(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index++) {
    if (predicate()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.fail('Workflow operation did not reach its expected boundary.');
}

function adapter(mode: WorkflowAdapter['mode'], overrides: Partial<WorkflowAdapter> = {}): WorkflowAdapter {
  return {
    mode,
    async observe(request) { return { status: 'known', value: request.arguments.value! }; },
    async action() { return { status: 'unknown' }; },
    async confirm() { return 'denied'; },
    async wait() {},
    ...overrides,
  };
}

function fixture(t: test.TestContext) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'workflow-service-')));
  const databasePath = join(directory, 'workflows.db');
  let store = new WorkflowStore(databasePath);
  const stores = [store];
  let runStore = new WorkflowRunStore(join(directory, 'workflow-runs.db'));
  const runStores = [runStore];
  const services: WorkflowService[] = [];
  const environment = {
    available: true,
    registry: { read: { id: 'read', kind: 'observe', inputs: { value: 'string' }, output: 'string' } } as WorkflowCapabilityRegistry,
    identity: { environmentId: 'fixture-A', account: 'account-A', model: 'model-A', scope: 'read' },
    factory: (mode: WorkflowAdapter['mode'], _signal: AbortSignal): WorkflowAdapterSession | Promise<WorkflowAdapterSession> => ({ adapter: adapter(mode), async close() {} }),
  };
  const service = (options: ConstructorParameters<typeof WorkflowService>[2] = {}) => {
    const result = new WorkflowService(store, () => environment.available ? {
      registry: environment.registry, context: environment.identity, createAdapter: environment.factory,
    } : null, options);
    services.push(result);
    return result;
  };
  t.after(async () => {
    await Promise.all(services.map(item => item.shutdown()));
    for (const current of stores) current.close();
    for (const current of runStores) current.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    environment, service,
    get store() { return store; },
    get runStore() { return runStore; },
    reopen() { store.close(); store = new WorkflowStore(databasePath); stores.push(store); },
    reopenRuns() { runStore.close(); runStore = new WorkflowRunStore(join(directory, 'workflow-runs.db')); runStores.push(runStore); },
  };
}

test('genuine trial publishes and a fresh service restores execution with the same context and parameters', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  const service = f.service();
  const events: string[] = [];
  service.on('event', event => events.push(event.type));
  const trial = await service.trial('sample', 1, { value: 'hello' });
  assert.equal(trial.state, 'completed');
  assert.equal(trial.result?.outputs.value, 'hello');
  const version = service.publish('sample', 1, { value: 'hello' });
  assert.equal(version.executionBinding?.draftRevision, 1);
  assert.equal(version.executionBinding?.parametersDigest, trial.parametersDigest);
  assert.equal(version.executionBinding?.contextDigest, trial.contextDigest);
  const executed = await service.execute('sample', 1, { value: 'hello' });
  assert.equal(executed.state, 'completed');
  assert.equal(executed.result?.mode, 'execution');
  assert.deepEqual(events, ['run_started', 'run_finished', 'published', 'run_started', 'run_finished']);
  await service.shutdown();
  f.reopen();
  const restored = f.service();
  assert.equal((await restored.execute('sample', 1, { value: 'hello' })).state, 'completed');
  assert.throws(() => restored.execute('sample', 1, { value: 'different' }), error => error instanceof WorkflowServiceError && error.code === 'trial_required');
  f.environment.identity.account = 'account-B';
  assert.throws(() => restored.execute('sample', 1, { value: 'hello' }), /not certified/);
});

test('service persists the chosen try fallback branch and reloads it as history without replay', async t => {
  const f = fixture(t);
  f.environment.registry = { writeValue: { id: 'writeValue', kind: 'action', inputs: { value: 'string' }, output: 'string' } };
  f.store.createDraft({
    id: 'recoverable', version: 1, parameters: { fallback: 'string' }, outputs: {},
    limits: { maxStepExecutions: 4, maxActionExecutions: 2, maxWaitMs: 0 },
    steps: [{
      kind: 'try', id: 'recovery',
      steps: [
        { kind: 'action', id: 'primary-write', capability: 'writeValue', arguments: { value: { kind: 'literal', value: 'primary' } } },
        { kind: 'verify', id: 'primary-check', predicate: {
          op: 'equals', left: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'primary-write' } },
          right: { kind: 'literal', value: 'accepted' },
        } },
      ],
      onFailure: [{ kind: 'action', id: 'fallback-write', capability: 'writeValue', arguments: {
        value: { kind: 'reference', reference: { kind: 'parameter', name: 'fallback' } },
      } }],
    }],
  });
  const actionCalls: string[] = [];
  f.environment.factory = mode => ({
    adapter: adapter(mode, { async action(request) {
      actionCalls.push(`${mode}:${request.stepId}`);
      return {
        status: 'completed', effect: 'verified', evidenceRef: `${mode}:${request.stepId}`,
        value: mode === 'trial' ? 'accepted' : request.stepId === 'primary-write' ? 'not-accepted' : request.arguments.value as string,
      };
    } }),
    async close() {},
  });
  const service = f.service({ runStore: f.runStore });
  const trial = await service.trial('recoverable', 1, { fallback: 'recovered' });
  assert.equal(trial.state, 'completed');
  service.publish('recoverable', 1, { fallback: 'recovered' });
  const executed = await service.execute('recoverable', 1, { fallback: 'recovered' });
  assert.equal(executed.state, 'completed');
  assert.equal(executed.result?.events.find(event => event.stepId === 'recovery')?.branch, 'onFailure');
  assert.deepEqual(actionCalls, ['trial:primary-write', 'execution:primary-write', 'execution:fallback-write']);

  await service.shutdown();
  f.reopenRuns();
  const restarted = f.service({ runStore: f.runStore });
  const restored = restarted.snapshot().runs.find(run => run.id === executed.id);
  assert.equal(restored?.state, 'completed');
  assert.equal(restored?.result?.events.find(event => event.stepId === 'recovery')?.branch, 'onFailure');
  assert.deepEqual(actionCalls, ['trial:primary-write', 'execution:primary-write', 'execution:fallback-write'], 'startup loads the branch marker without rerunning adapters');
});

test('publication requires the exact saved revision, parameters, registry and stable environment', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  const service = f.service();
  assert.throws(() => service.publish('sample', 1, { value: 'hello' }), /completed trial/);
  await service.trial('sample', 1, { value: 'hello' });
  assert.throws(() => service.publish('sample', 1, { value: 'changed' }), /changed/);
  assert.throws(() => service.publish('sample', 1, { value: 'hello' }), /completed trial/);
  await service.trial('sample', 1, { value: 'hello' });
  f.store.saveDraft('sample', 1, definition());
  assert.throws(() => service.publish('sample', 2, { value: 'hello' }), /changed/);
  await service.trial('sample', 2, { value: 'hello' });
  f.environment.registry = { ...f.environment.registry, anotherRead: { id: 'anotherRead', kind: 'observe', inputs: {}, output: null } };
  assert.throws(() => service.publish('sample', 2, { value: 'hello' }), /changed/);
  await service.trial('sample', 2, { value: 'hello' });
  f.environment.identity.environmentId = 'fixture-B';
  assert.throws(() => service.publish('sample', 2, { value: 'hello' }), /changed/);
});

test('unavailable context and invalid parameter data never create an adapter', t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  let created = 0;
  f.environment.factory = mode => { created++; return { adapter: adapter(mode), async close() {} }; };
  const service = f.service();
  assert.throws(() => service.trial('sample', 1, { value: Number.NaN }), /bounded plain JSON/);
  assert.throws(() => service.trial('sample', 1, { value: 'hello', extra: true }), /declared types/);
  f.environment.available = false;
  assert.throws(() => service.trial('sample', 1, { value: 'hello' }), /unavailable/);
  assert.equal(created, 0);
});

test('a context change during a read invalidates the trial and prevents later steps', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  const read = deferred<Awaited<ReturnType<WorkflowAdapter['observe']>>>();
  let invoked = false;
  let closed = 0;
  f.environment.factory = mode => ({ adapter: adapter(mode, { observe() { invoked = true; return read.promise; } }), async close() { closed++; } });
  const service = f.service();
  const pending = service.trial('sample', 1, { value: 'hello' });
  await until(() => invoked);
  f.environment.identity.account = 'another-account';
  read.resolve({ status: 'known', value: 'hello' });
  const result = await pending;
  assert.notEqual(result.state, 'completed');
  assert.equal(result.reason, 'context_changed');
  assert.equal(closed, 1);
  assert.throws(() => service.publish('sample', 1, { value: 'hello' }), /completed trial/);
});

test('stop retains the workflow slot until the adapter cleanup barrier and ignores late action results', async t => {
  const f = fixture(t);
  f.environment.registry = { write: { id: 'write', kind: 'action', inputs: {}, output: null } };
  f.store.createDraft({ ...definition(), parameters: {}, outputs: {}, steps: [{ kind: 'action', id: 'write', capability: 'write', arguments: {} }] });
  const action = deferred<Awaited<ReturnType<WorkflowAdapter['action']>>>();
  const cleanup = deferred<void>();
  let called = false;
  let closing = false;
  f.environment.factory = mode => ({ adapter: adapter(mode, { action() { called = true; return action.promise; } }), close() { closing = true; return cleanup.promise; } });
  const service = f.service();
  const run = service.trial('sample', 1);
  assert.equal(service.isWorkflowActive('sample'), true, 'reservation precedes the first await');
  assert.throws(() => service.trial('sample', 1), /active/);
  await until(() => called);
  let stopped = false;
  const stop = service.stop('sample').then(() => { stopped = true; });
  await until(() => closing);
  assert.equal(stopped, false);
  assert.equal(service.isWorkflowActive('sample'), true);
  cleanup.resolve();
  await stop;
  const result = await run;
  assert.equal(result.state, 'unknown');
  assert.equal(service.isWorkflowActive('sample'), false);
  action.resolve({ status: 'completed', effect: 'verified', evidenceRef: 'test:late-effect' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(service.snapshot().runs[0]?.state, 'unknown');
  assert.throws(() => service.publish('sample', 1), /completed trial/);
});

test('cleanup failure quarantines the workflow and prevents successful trial reuse', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  f.environment.factory = mode => ({ adapter: adapter(mode), async close() { throw new Error('release not confirmed'); } });
  const service = f.service();
  const result = await service.trial('sample', 1, { value: 'hello' });
  assert.equal(result.state, 'unknown');
  assert.equal(result.result?.status, 'unknown');
  assert.equal(result.reason, 'cleanup_unconfirmed');
  assert.equal(service.isWorkflowActive('sample'), true);
  assert.throws(() => service.trial('sample', 1, { value: 'hello' }), /cleanup remains unconfirmed/);
  await service.stop('sample');
  assert.equal(service.isWorkflowActive('sample'), true);
});

test('a factory completing after Stop only cleans up and cannot reopen its workflow slot', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  const factory = deferred<WorkflowAdapterSession>();
  let started = false;
  let closed = 0;
  let observed = 0;
  f.environment.factory = () => { started = true; return factory.promise; };
  const service = f.service();
  const run = service.trial('sample', 1, { value: 'hello' });
  await until(() => started);
  await service.stop('sample');
  assert.equal((await run).state, 'unknown');
  factory.resolve({ adapter: adapter('trial', { async observe() { observed++; return { status: 'known', value: 'hello' }; } }), async close() { closed++; } });
  await until(() => closed === 1);
  assert.equal(observed, 0);
  assert.equal(service.isWorkflowActive('sample'), true);
});

test('notification exceptions and reentrant Stop cannot bypass reservation or cleanup', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  const service = f.service();
  service.on('status', () => { throw new Error('renderer closed'); });
  let stop: Promise<void> | undefined;
  service.on('event', event => { if (event.type === 'run_started') stop = service.stop('sample'); });
  const pending = service.trial('sample', 1, { value: 'hello' });
  await stop;
  assert.equal((await pending).state, 'cancelled');
  assert.equal(service.isWorkflowActive('sample'), false);
  await service.shutdown();
  assert.throws(() => service.trial('sample', 1, { value: 'hello' }), /shutting down/);
});

test('legacy data-only publications without execution binding cannot run through the service', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  const validation = validateWorkflow(definition(), f.environment.registry);
  assert.equal(validation.ok, true);
  if (!validation.ok) throw new Error('Invalid test workflow.');
  const result = await runWorkflowTrial(validation, adapter('trial') as WorkflowAdapter & { mode: 'trial' }, { value: 'hello' });
  const binding = createWorkflowTestRunBinding(validation, result);
  assert.ok(binding);
  f.store.publishDraftVersion('sample', 1, validation, binding);
  assert.throws(() => f.service().execute('sample', 1, { value: 'hello' }), /not certified/);
});

test('schedule admission reserves synchronously and uses only the certified persisted parameters', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  const service = f.service();
  await service.trial('sample', 1, { value: 'scheduled-value' });
  service.publish('sample', 1, { value: 'scheduled-value' });
  const beforeValidation = service.snapshot().runs.length;
  service.validateScheduledVersion('sample', 1);
  assert.equal(service.snapshot().runs.length, beforeValidation, 'schedule validation starts no run');
  assert.equal(service.isWorkflowActive('sample'), false);
  assert.equal(service.admitScheduled('sample', 1, undefined, () => false), 'stale');
  assert.equal(service.isWorkflowActive('sample'), false);
  assert.equal(service.admitScheduled('sample', 1, undefined, () => true), 'accepted');
  assert.equal(service.isWorkflowActive('sample'), true);
  assert.equal(service.admitScheduled('sample', 1, undefined, () => true), 'workflow_active');
  assert.throws(() => service.execute('sample', 1, { value: 'scheduled-value' }), /active/);
  await until(() => !service.isWorkflowActive('sample'));
  assert.equal(service.snapshot().runs[0]?.result?.outputs.value, 'scheduled-value');
  assert.throws(() => service.admitScheduled('sample', 1, {}, () => true), /declared types/);
  f.environment.identity.account = 'another-account';
  assert.throws(() => service.validateScheduledVersion('sample', 1), /not certified/);
});

test('a schedule disabled while synchronous preflight runs is not accepted', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  const service = f.service();
  await service.trial('sample', 1, { value: 'hello' });
  service.publish('sample', 1, { value: 'hello' });
  let checks = 0;
  assert.equal(service.admitScheduled('sample', 1, undefined, () => ++checks === 1), 'stale');
  assert.equal(checks, 2);
  assert.equal(service.isWorkflowActive('sample'), false);
});

test('durable admission commits before adapter creation and stores no parameter or context fields', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  let observedState: string | undefined;
  f.environment.factory = mode => {
    observedState = f.runStore.list()[0]?.state;
    return { adapter: adapter(mode), async close() {} };
  };
  const service = f.service({ runStore: f.runStore });
  const finished = await service.trial('sample', 1, { value: 'private-argument' });
  assert.equal(observedState, 'running');
  assert.equal(finished.state, 'completed');
  const stored = f.runStore.list()[0];
  assert.equal(stored?.state, 'completed');
  assert.equal(stored?.result?.outputs.value, 'private-argument');
  assert.equal(Object.hasOwn(stored ?? {}, 'parameters'), false);
  assert.equal(Object.hasOwn(stored ?? {}, 'context'), false);
  assert.equal(JSON.stringify(stored).includes('account-A'), false);
  assert.equal(JSON.stringify(stored).includes('private-argument'), true, 'only the declared output DTO contains business data');
});

test('startup exposes interrupted history but restores no active slot or trial proof', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  f.runStore.create(Object.freeze({
    id: 'interrupted-run', workflowId: 'sample', version: 1, mode: 'trial', draftRevision: 1,
    state: 'running', parametersDigest: 'a'.repeat(64), contextDigest: 'b'.repeat(64), registryDigest: 'c'.repeat(64), startedAt: 100,
  }));
  f.reopenRuns();
  const service = f.service({ runStore: f.runStore });
  const recovered = service.snapshot().runs[0];
  assert.equal(recovered?.id, 'interrupted-run');
  assert.equal(recovered?.state, 'unknown');
  assert.equal(recovered?.reason, 'interrupted_after_restart');
  assert.equal(service.isWorkflowActive('sample'), false);
  assert.throws(() => service.publish('sample', 1, { value: 'hello' }), /completed trial/);
  const fresh = await service.trial('sample', 1, { value: 'hello' });
  assert.equal(fresh.state, 'completed');
  assert.equal(service.snapshot().runs[0]?.id, fresh.id);
});

test('scheduled admission durably reserves history before dispatch and records its terminal result', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  const service = f.service({ runStore: f.runStore });
  await service.trial('sample', 1, { value: 'scheduled-business-value' });
  service.publish('sample', 1, { value: 'scheduled-business-value' });
  let adapterSawState: string | undefined;
  f.environment.factory = mode => {
    adapterSawState = f.runStore.list()[0]?.state;
    return { adapter: adapter(mode), async close() {} };
  };
  assert.equal(service.admitScheduled('sample', 1, undefined, () => true), 'accepted');
  assert.equal(f.runStore.list()[0]?.state, 'running');
  await until(() => !service.isWorkflowActive('sample'));
  const saved = f.runStore.list()[0];
  assert.equal(adapterSawState, 'running');
  assert.equal(saved?.mode, 'execution');
  assert.equal(saved?.state, 'completed');
  assert.equal(saved?.result?.outputs.value, 'scheduled-business-value');
});

test('failed terminal persistence fences the workflow and leaves restart history unknown without replay', async t => {
  const f = fixture(t);
  f.store.createDraft(definition());
  const failingRunStore = {
    recoverInterrupted: () => f.runStore.recoverInterrupted(),
    create: (run: Parameters<typeof f.runStore.create>[0]) => f.runStore.create(run),
    update: (run: Parameters<typeof f.runStore.update>[0]) => {
      if (run.finishedAt !== undefined) throw new Error('terminal history unavailable');
      f.runStore.update(run);
    },
    list: (limit?: number) => f.runStore.list(limit),
  };
  let adaptersCreated = 0;
  f.environment.factory = mode => {
    adaptersCreated += 1;
    return { adapter: adapter(mode), async close() {} };
  };
  const service = f.service({ runStore: failingRunStore });
  const run = await service.trial('sample', 1, { value: 'hello' });
  assert.equal(run.state, 'unknown');
  assert.equal(run.reason, 'history_persist_failed');
  assert.equal(service.isWorkflowActive('sample'), true);
  assert.throws(() => service.publish('sample', 1, { value: 'hello' }), /active/);
  assert.throws(() => service.trial('sample', 1, { value: 'hello' }), /active/);
  assert.equal(adaptersCreated, 1);
  assert.equal(f.runStore.list()[0]?.state, 'running');

  await service.shutdown();
  f.reopenRuns();
  const restarted = f.service({ runStore: f.runStore });
  assert.equal(restarted.snapshot().runs[0]?.state, 'unknown');
  assert.equal(restarted.snapshot().runs[0]?.reason, 'interrupted_after_restart');
  assert.equal(restarted.isWorkflowActive('sample'), false);
  assert.throws(() => restarted.publish('sample', 1, { value: 'hello' }), /completed trial/);
  assert.equal(adaptersCreated, 1, 'startup loads history without replaying an unknown run');
});
