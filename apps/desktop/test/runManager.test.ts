import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RunManager,
  type RunCompletion,
  type RunHandle,
  type RunJob,
  type RunLauncher,
  type RunRecoveryPort,
  type RunStopResult,
} from '../src/main/runManager.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((settle, fail) => { resolve = settle; reject = fail; });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function job(id: string, domain: RunJob['domain'] = 'browser', patch: Partial<RunJob> = {}): RunJob {
  return {
    id,
    taskId: `${id}:task`,
    workflowId: `${id}:workflow`,
    environmentId: `${id}:environment`,
    domain,
    writeResources: [],
    ...patch,
  };
}

interface FakeHandle extends RunHandle {
  finish(result: RunCompletion): void;
  stops(): number;
}

function fakeHandle(stopResult: RunStopResult = { released: true }): FakeHandle {
  const completion = deferred<RunCompletion>();
  let stopCount = 0;
  return {
    completion: completion.promise,
    finish: completion.resolve,
    stops: () => stopCount,
    stop: async () => {
      stopCount += 1;
      return stopResult;
    },
  };
}

interface LaunchCall {
  job: Readonly<RunJob>;
  signal: AbortSignal;
  handle: FakeHandle;
}

function fixture(options: { recovery?: RunRecoveryPort; launch?: RunLauncher } = {}) {
  const calls: LaunchCall[] = [];
  const recoveryCalls: string[] = [];
  const recovery = options.recovery ?? {
    async markRunningNeedsRevalidation() { recoveryCalls.push('recovered'); },
  };
  const launcher: RunLauncher = options.launch ?? ((next, signal) => {
    const handle = fakeHandle();
    calls.push({ job: next, signal, handle });
    return Promise.resolve(handle);
  });
  const manager = new RunManager({ launcher, recovery });
  return { manager, calls, recoveryCalls };
}

test('default lanes run two browser jobs beside one native job', async () => {
  const f = fixture();
  await f.manager.initialize();

  f.manager.enqueue(job('browser-1'));
  f.manager.enqueue(job('browser-2'));
  f.manager.enqueue(job('native-1', 'native'));
  f.manager.enqueue(job('browser-3'));
  await flush();

  assert.deepEqual(f.calls.map((call) => call.job.id), ['browser-1', 'browser-2', 'native-1']);
  assert.equal(f.manager.snapshot().jobs.find((run) => run.id === 'browser-3')?.status, 'queued');

  f.calls[0]?.handle.finish({ outcome: 'completed', resourcesReleased: true });
  await flush();
  assert.deepEqual(f.calls.map((call) => call.job.id), ['browser-1', 'browser-2', 'native-1', 'browser-3']);
});

test('native execution concurrency cannot be raised above one', () => {
  assert.throws(() => new RunManager({
    launcher: async () => fakeHandle(),
    recovery: { async markRunningNeedsRevalidation() {} },
    limits: { native: 2 },
  }), /Native run limit is fixed at one/);
});

test('eligible FIFO skips a job blocked by an active environment, then starts it after release', async () => {
  const f = fixture();
  await f.manager.initialize();
  f.manager.enqueue(job('first', 'browser', { environmentId: 'shared-env' }));
  f.manager.enqueue(job('same-env', 'browser', { environmentId: 'shared-env' }));
  f.manager.enqueue(job('other-env', 'browser', { environmentId: 'other-env' }));
  await flush();

  assert.deepEqual(f.calls.map((call) => call.job.id), ['first', 'other-env']);
  f.calls[0]?.handle.finish({ outcome: 'completed', resourcesReleased: true });
  await flush();
  assert.deepEqual(f.calls.map((call) => call.job.id), ['first', 'other-env', 'same-env']);
});

test('task and workflow identities are exclusive while active', async () => {
  const f = fixture();
  await f.manager.initialize();
  f.manager.enqueue(job('first-identity', 'browser', { taskId: 'task-shared', workflowId: 'workflow-shared' }));
  f.manager.enqueue(job('same-task', 'browser', { taskId: 'task-shared', workflowId: 'workflow-other' }));
  f.manager.enqueue(job('same-workflow', 'browser', { workflowId: 'workflow-shared' }));
  f.manager.enqueue(job('independent'));
  await flush();

  assert.deepEqual(f.calls.map((call) => call.job.id), ['first-identity', 'independent']);
  f.calls[0]?.handle.finish({ outcome: 'completed', resourcesReleased: true });
  await flush();
  assert.deepEqual(f.calls.map((call) => call.job.id), ['first-identity', 'independent', 'same-task']);
  f.calls[2]?.handle.finish({ outcome: 'completed', resourcesReleased: true });
  await flush();
  assert.deepEqual(f.calls.map((call) => call.job.id), ['first-identity', 'independent', 'same-task', 'same-workflow']);
});

test('cancelling one pending job does not disturb peers and active cancellation releases its lane', async () => {
  const f = fixture();
  await f.manager.initialize();
  const first = f.manager.enqueue(job('active-1'));
  f.manager.enqueue(job('active-2'));
  const pending = f.manager.enqueue(job('pending'));
  f.manager.enqueue(job('next'));
  await flush();

  assert.equal(f.manager.cancel('pending'), true);
  assert.deepEqual(await pending.completion, { id: 'pending', status: 'cancelled' });
  assert.equal(f.manager.cancel('active-1'), true);
  await flush();

  assert.equal(f.calls[0]?.handle.stops(), 1);
  assert.deepEqual(await first.completion, { id: 'active-1', status: 'cancelled' });
  assert(f.calls.some((call) => call.job.id === 'next'));
  assert.equal(f.manager.snapshot().jobs.find((run) => run.id === 'active-2')?.status, 'running');
  assert.equal(f.manager.snapshot().jobs.find((run) => run.id === 'next')?.status, 'running');
});

test('stopAll pauses synchronously and stops a handle that resolves after launch was aborted', async () => {
  const calls: Array<{ job: Readonly<RunJob>; signal: AbortSignal; handle: Deferred<RunHandle> }> = [];
  const launch: RunLauncher = (next, signal) => {
    const handle = deferred<RunHandle>();
    calls.push({ job: next, signal, handle });
    return handle.promise;
  };
  const f = fixture({ launch });
  await f.manager.initialize();
  const launching = f.manager.enqueue(job('late-launch', 'native'));
  const pending = f.manager.enqueue(job('pending-native', 'native'));
  assert.equal(calls.length, 1);

  f.manager.stopAll();
  assert.equal(f.manager.snapshot().dispatchPaused, true);
  assert.equal(calls[0]?.signal.aborted, true);
  assert.deepEqual(await pending.completion, { id: 'pending-native', status: 'cancelled' });

  const afterStop = f.manager.enqueue(job('after-stop', 'native'));
  const lateHandle = fakeHandle();
  calls[0]?.handle.resolve(lateHandle);
  await flush();
  assert.equal(lateHandle.stops(), 1);
  assert.deepEqual(await launching.completion, { id: 'late-launch', status: 'cancelled' });
  assert.equal(calls.length, 1);

  f.manager.resume();
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.job.id, 'after-stop');
  assert.equal(f.manager.snapshot().dispatchPaused, false);
  calls[1]?.handle.resolve(fakeHandle());
  await flush();
  assert.equal(f.manager.snapshot().jobs.find((run) => run.id === 'after-stop')?.status, 'running');
  void afterStop;
});

test('startup revalidates persisted running work before dispatch and does not replay it', async () => {
  const recovery = deferred<void>();
  let recoveryCalls = 0;
  const persisted = [{ id: 'persisted-run', state: 'running' }];
  const f = fixture({ recovery: {
    async markRunningNeedsRevalidation() {
      recoveryCalls += 1;
      await recovery.promise;
      persisted.forEach((run) => {
        if (run.state === 'running') run.state = 'needs_revalidation';
      });
    },
  } });
  const start = f.manager.initialize();
  const queued = f.manager.enqueue(job('new-work'));
  await flush();
  assert.equal(recoveryCalls, 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.manager.snapshot().initialized, false);

  recovery.resolve();
  await start;
  await flush();
  assert.deepEqual(persisted, [{ id: 'persisted-run', state: 'needs_revalidation' }]);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]?.job.id, 'new-work');
  assert.equal(recoveryCalls, 1);
  void queued;
});

test('unconfirmed cleanup quarantines its whole domain until explicitly acknowledged', async () => {
  const calls: LaunchCall[] = [];
  const launcher: RunLauncher = (next, signal) => {
    const handle = fakeHandle({ released: false });
    calls.push({ job: next, signal, handle });
    return Promise.resolve(handle);
  };
  const manager = new RunManager({ launcher, recovery: { async markRunningNeedsRevalidation() {} } });
  await manager.initialize();
  const first = manager.enqueue(job('quarantined-browser'));
  await flush();
  manager.cancel('quarantined-browser');
  await flush();
  assert.deepEqual(await first.completion, { id: 'quarantined-browser', status: 'quarantined' });

  manager.enqueue(job('blocked-browser'));
  manager.enqueue(job('separate-native', 'native'));
  await flush();
  assert.deepEqual(calls.map((call) => call.job.id), ['quarantined-browser', 'separate-native']);
  assert.equal(manager.snapshot().jobs.find((run) => run.id === 'blocked-browser')?.status, 'queued');

  assert.equal(manager.acknowledgeQuarantine('quarantined-browser'), true);
  await flush();
  assert.deepEqual(calls.map((call) => call.job.id), ['quarantined-browser', 'separate-native', 'blocked-browser']);
});

test('write-resource leases prevent conflicting jobs across execution domains', async () => {
  const f = fixture();
  await f.manager.initialize();
  f.manager.enqueue(job('browser-writer', 'browser', { writeResources: ['document:42'] }));
  f.manager.enqueue(job('native-writer', 'native', { writeResources: ['document:42'] }));
  await flush();
  assert.deepEqual(f.calls.map((call) => call.job.id), ['browser-writer']);

  f.calls[0]?.handle.finish({ outcome: 'completed', resourcesReleased: true });
  await flush();
  assert.deepEqual(f.calls.map((call) => call.job.id), ['browser-writer', 'native-writer']);
});

test('the launcher receives an immutable copy of job identity and write leases', async () => {
  const calls: Array<{ job: Readonly<RunJob>; signal: AbortSignal; handle: FakeHandle }> = [];
  const launcher: RunLauncher = (next, signal) => {
    assert.equal(Object.isFrozen(next), true);
    assert.equal(Object.isFrozen(next.writeResources), true);
    assert.throws(() => { (next as RunJob).environmentId = 'unlocked-environment'; });
    assert.throws(() => { (next.writeResources as string[]).push('unlocked-resource'); });
    const handle = fakeHandle();
    calls.push({ job: next, signal, handle });
    return Promise.resolve(handle);
  };
  const manager = new RunManager({ launcher, recovery: { async markRunningNeedsRevalidation() {} } });
  await manager.initialize();
  manager.enqueue(job('immutable-writer', 'browser', { writeResources: ['document:locked'] }));
  manager.enqueue(job('same-resource', 'browser', { writeResources: ['document:locked'] }));
  await flush();

  assert.equal(manager.snapshot().jobs.find((run) => run.id === 'immutable-writer')?.environmentId, 'immutable-writer:environment');
  assert.equal(manager.snapshot().jobs.find((run) => run.id === 'immutable-writer')?.status, 'running');
  assert.equal(manager.snapshot().jobs.find((run) => run.id === 'same-resource')?.status, 'queued');
  calls[0]?.handle.finish({ outcome: 'completed', resourcesReleased: true });
  await flush();
  assert.equal(calls[1]?.job.id, 'same-resource');
});

test('a rejected launch with unknown cleanup quarantines its domain', async () => {
  const calls: string[] = [];
  const launcher: RunLauncher = async (next) => {
    calls.push(next.id);
    if (next.id === 'launch-unknown') throw new Error('launcher rejected after dispatch');
    return fakeHandle();
  };
  const manager = new RunManager({ launcher, recovery: { async markRunningNeedsRevalidation() {} } });
  await manager.initialize();
  const failed = manager.enqueue(job('launch-unknown'));
  await flush();
  const failedResult = await failed.completion;
  assert.equal(failedResult.status, 'quarantined');
  assert.equal((failedResult.error as Error).message, 'launcher rejected after dispatch');

  manager.enqueue(job('blocked-until-confirmed'));
  await flush();
  assert.deepEqual(calls, ['launch-unknown']);
  assert.equal(manager.acknowledgeQuarantine('launch-unknown'), true);
  await flush();
  assert.deepEqual(calls, ['launch-unknown', 'blocked-until-confirmed']);
  assert.equal(manager.snapshot().jobs.find((run) => run.id === 'launch-unknown')?.status, 'failed');
});

test('a late handle has its completion rejection observed before cancellation cleanup', async () => {
  const calls: Array<{ signal: AbortSignal; resolve(handle: RunHandle): void }> = [];
  const launcher: RunLauncher = (_next, signal) => {
    const gate = deferred<RunHandle>();
    calls.push({ signal, resolve: gate.resolve });
    return gate.promise;
  };
  const manager = new RunManager({ launcher, recovery: { async markRunningNeedsRevalidation() {} } });
  await manager.initialize();
  const ticket = manager.enqueue(job('cancel-before-launch-settles', 'native'));
  assert.equal(manager.cancel('cancel-before-launch-settles'), true);
  assert.equal(calls[0]?.signal.aborted, true);

  const completion = deferred<RunCompletion>();
  calls[0]?.resolve({ completion: completion.promise, stop: async () => ({ released: false }) });
  await flush();
  completion.reject(new Error('late completion rejected'));
  await flush();

  assert.equal((await ticket.completion).status, 'quarantined');
  assert.equal(manager.snapshot().jobs.find((run) => run.id === 'cancel-before-launch-settles')?.status, 'quarantined');
});
