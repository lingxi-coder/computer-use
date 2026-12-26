import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ProviderSettingsSnapshot, UiProjection } from '@computer-use/desktop-api';
import { TaskAdmissionError } from '../src/main/taskAdmission.js';
import { TaskJournal } from '../src/main/taskJournal.js';
import { TaskRepository } from '../src/main/taskRepository.js';
import { DurableTaskQueue } from '../src/main/taskQueue.js';
import { ProductTaskQueue } from '../src/main/productTaskQueue.js';

function settings(modelId = 'model-a', connectionId = 'connection-a'): ProviderSettingsSnapshot {
  const model = { id: modelId, label: `Label ${modelId}`, selectable: true };
  return {
    providers: [{
      id: 'provider-a',
      label: 'Provider A',
      description: 'Test provider',
      route: {
        provider_id: 'open_ai',
        protocol: 'open_ai_responses',
        base_url: 'https://example.test/v1',
        max_output_tokens: 2048,
        preset_id: 'openai-chatgpt',
      },
      auth: 'openai_oauth',
      models: [model],
      directory_supported: true,
    }],
    connections: [{
      id: connectionId,
      provider_id: 'provider-a',
      storage: 'memory',
      purposes: ['s2_planning'],
      available: true,
      models: [model],
      refreshed_at: 10,
      catalog_source: 'live',
      reason: null,
    }],
    selected: { connection_id: connectionId, model: modelId },
    keychain_available: true,
    busy: false,
    can_configure: true,
    reason: null,
  };
}

function projection(rootId: string, state: 'running' | 'completed', revision: number): UiProjection {
  return {
    revision,
    mode: 'observe',
    root: {
      root_task_id: rootId,
      state,
      headline: `Task ${state}`,
      root_epoch: 1,
      task_revision: revision,
      attempts_used: 1,
      attempts_max: 3,
    },
    stop_status: 'not_stopped',
    cleanup: 'not_needed',
    pending_confirmation: null,
    timeline: [],
    observation: null,
  };
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.fail(`Timed out waiting for ${label}.`);
}

function deferredProjection() {
  let resolve!: (value: UiProjection) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<UiProjection>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createHarness(
  t: test.TestContext,
  options: { readonly dispatch?: (objective: string) => void | Promise<void | UiProjection>; readonly authorized?: () => boolean } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'product-task-queue-'));
  const repository = new TaskRepository(join(directory, 'history.sqlite'));
  const queue = new DurableTaskQueue(repository);
  const calls: string[] = [];
  let activeSettings = settings();
  let journal!: TaskJournal;
  let controller!: ProductTaskQueue;
  let rootSequence = 0;
  journal = new TaskJournal(repository, () => controller?.observe(), () => {});
  controller = new ProductTaskQueue({
    queue,
    repository,
    journal,
    projection: () => null,
    settings: () => activeSettings,
    validateModel: (expected, connectionId) => {
      assert.equal(expected.providerId, 'provider-a');
      assert.equal(expected.modelId, 'model-a');
      assert.equal(connectionId, activeSettings.selected?.connection_id);
      return options.authorized?.() ?? true;
    },
    dispatch: objective => {
      calls.push(objective);
      if (options.dispatch) return options.dispatch(objective);
      const rootId = `queue-root-${++rootSequence}`;
      setImmediate(() => {
        journal.observe(projection(rootId, 'completed', 2));
        controller.observe();
      });
      return Promise.resolve(projection(rootId, 'running', 1));
    },
  });
  t.after(() => { repository.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    repository,
    queue,
    journal,
    controller,
    calls,
    setSettings(value: ProviderSettingsSnapshot) { activeSettings = value; },
  };
}

test('queue stays paused until Resume, then dispatches FIFO one run at a time through TaskJournal', async t => {
  const { repository, controller, queue, calls } = createHarness(t);
  const firstTask = repository.create({ requestId: 'task-one', objective: 'Task one' });
  const secondTask = repository.create({ requestId: 'task-two', objective: 'Task two' });
  const first = controller.enqueue(firstTask.id, { requestId: 'run-one', objective: 'Task one' });
  const second = controller.enqueue(secondTask.id, { requestId: 'run-two', objective: 'Task two' });

  assert.deepEqual(calls, [], 'constructing and enqueueing never starts execution');
  assert.equal(controller.status().phase, 'paused');
  assert.deepEqual(queue.snapshot().queued.map(entry => entry.run.id), [first.id, second.id]);
  assert.deepEqual(controller.snapshot(), {
    paused: true,
    reason: 'resume_required',
    queued: queue.snapshot().queued,
    active: null,
  });

  controller.resume();
  assert.equal(controller.snapshot().paused, false);
  assert.equal(controller.snapshot().reason, null);
  await until(() => calls.length === 2 && queue.snapshot().queued.length === 0 && queue.snapshot().active === null, 'FIFO queue completion');
  assert.deepEqual(calls, ['Task one', 'Task two']);
  assert.equal(repository.get(firstTask.id)?.runs[0]?.state, 'completed');
  assert.equal(repository.get(secondTask.id)?.runs[0]?.state, 'completed');
  assert.equal(controller.status().phase, 'idle');
});

test('deferred acknowledgement completion survives Pause/Resume and wakes the next FIFO entry', async t => {
  const acknowledgements: ReturnType<typeof deferredProjection>[] = [];
  const { repository, controller, queue, journal, calls } = createHarness(t, {
    dispatch: () => {
      const acknowledgement = deferredProjection();
      acknowledgements.push(acknowledgement);
      return acknowledgement.promise;
    },
  });
  const firstTask = repository.create({ requestId: 'deferred-first-task', objective: 'Deferred first task' });
  const secondTask = repository.create({ requestId: 'deferred-second-task', objective: 'Deferred second task' });
  const first = controller.enqueue(firstTask.id, { requestId: 'deferred-first-run', objective: 'Deferred first task' });
  const second = controller.enqueue(secondTask.id, { requestId: 'deferred-second-run', objective: 'Deferred second task' });

  controller.resume();
  await until(() => acknowledgements.length === 1, 'first deferred acknowledgement');
  controller.pause();
  acknowledgements[0]!.resolve(projection('deferred-root-one', 'running', 1));
  await until(() => repository.get(firstTask.id)?.runs[0]?.state === 'running', 'first acknowledgement persisted while paused');
  assert.deepEqual(calls, ['Deferred first task']);
  assert.equal(queue.snapshot().queued[0]?.run.id, second.id);

  controller.resume();
  await until(() => queue.snapshot().active?.run.id === first.id, 'resumed wait on first run');
  journal.observe(projection('deferred-root-one', 'completed', 2));
  await until(() => acknowledgements.length === 2, 'next FIFO dispatch after first completion');
  assert.deepEqual(calls, ['Deferred first task', 'Deferred second task']);

  acknowledgements[1]!.resolve(projection('deferred-root-two', 'running', 1));
  await until(() => repository.get(secondTask.id)?.runs[0]?.state === 'running', 'second acknowledgement persisted');
  journal.observe(projection('deferred-root-two', 'completed', 2));
  await until(() => queue.snapshot().active === null && queue.snapshot().queued.length === 0, 'second run completion');
  assert.equal(repository.get(firstTask.id)?.runs[0]?.state, 'completed');
  assert.equal(repository.get(secondTask.id)?.runs[0]?.state, 'completed');
});

test('an explicit deferred admission rejection pauses the queue; Resume dispatches the next entry', async t => {
  const acknowledgements: ReturnType<typeof deferredProjection>[] = [];
  const { repository, controller, queue, journal, calls } = createHarness(t, {
    dispatch: () => {
      const acknowledgement = deferredProjection();
      acknowledgements.push(acknowledgement);
      return acknowledgement.promise;
    },
  });
  const firstTask = repository.create({ requestId: 'rejected-first-task', objective: 'Rejected first task' });
  const secondTask = repository.create({ requestId: 'rejected-second-task', objective: 'Rejected second task' });
  controller.enqueue(firstTask.id, { requestId: 'rejected-first-run', objective: 'Rejected first task' });
  controller.enqueue(secondTask.id, { requestId: 'rejected-second-run', objective: 'Rejected second task' });

  controller.resume();
  await until(() => acknowledgements.length === 1, 'rejected deferred acknowledgement');
  acknowledgements[0]!.reject(new TaskAdmissionError('rejected', 'Host refused this task'));
  await until(() => controller.status().phase === 'failed'
    && repository.get(firstTask.id)?.runs[0]?.state === 'failed', 'explicitly rejected first run');
  assert.deepEqual(calls, ['Rejected first task']);
  assert.equal(queue.snapshot().queued[0]?.taskId, secondTask.id);

  controller.resume();
  await until(() => acknowledgements.length === 2, 'explicitly resumed second dispatch');
  acknowledgements[1]!.resolve(projection('rejected-root-two', 'running', 1));
  await until(() => repository.get(secondTask.id)?.runs[0]?.state === 'running', 'resumed acknowledgement persisted');
  journal.observe(projection('rejected-root-two', 'completed', 2));
  await until(() => queue.snapshot().active === null && queue.snapshot().queued.length === 0, 'resumed queue completion');
  assert.deepEqual(calls, ['Rejected first task', 'Rejected second task']);
  assert.equal(repository.get(firstTask.id)?.runs[0]?.state, 'failed');
  assert.equal(repository.get(secondTask.id)?.runs[0]?.state, 'completed');
});

test('an unavailable Host model pauses without claiming; explicit Resume rebinds only a matching saved model', async t => {
  let authorized = false;
  const { repository, controller, queue, calls, setSettings } = createHarness(t, { authorized: () => authorized });
  const task = repository.create({ requestId: 'saved-task', objective: 'Saved model task' });
  const run = controller.enqueue(task.id, { requestId: 'saved-run', objective: 'Saved model task' });

  controller.resume();
  await until(() => controller.status().phase === 'waiting_for_model', 'Host model guard pause');
  assert.equal(controller.status().reason, 'model_not_authorized');
  assert.equal(repository.get(task.id)?.runs[0]?.state, 'queued');
  assert.equal(calls.length, 0);

  setSettings(settings('model-b'));
  authorized = true;
  controller.resume();
  await until(() => controller.status().phase === 'waiting_for_model', 'saved-model mismatch pause');
  assert.equal(controller.status().reason, 'model_changed');
  assert.equal(repository.get(task.id)?.runs[0]?.state, 'queued');

  setSettings(settings());
  controller.resume();
  await until(() => calls.length === 1 && queue.snapshot().active === null && queue.snapshot().queued.length === 0, 'matching model resume');
  assert.equal(calls[0], 'Saved model task');
  assert.equal(repository.get(task.id)?.runs[0]?.id, run.id);
});

test('enqueue inside a repository transaction dispatches only after the outer commit', async t => {
  const { repository, controller, calls, queue } = createHarness(t);
  const task = repository.create({ requestId: 'atomic-queue-task', objective: 'Atomic queue admission' });
  controller.resume();
  await new Promise<void>(resolve => setImmediate(resolve));

  const run = repository.atomicQueueMutation(() => {
    const queued = controller.enqueue(task.id, {
      requestId: 'atomic-queue-run', objective: 'Atomic queue admission',
    });
    assert.deepEqual(calls, [], 'the Host dispatch must wait until the outer transaction commits');
    assert.equal(repository.get(task.id)?.runs[0]?.id, queued.id);
    return queued;
  });

  await until(() => calls.length === 1 && queue.snapshot().active === null && queue.snapshot().queued.length === 0, 'committed queue dispatch');
  assert.equal(calls[0], 'Atomic queue admission');
  assert.equal(repository.get(task.id)?.runs[0]?.id, run.id);
  assert.equal(repository.get(task.id)?.runs[0]?.state, 'completed');
});

test('restart keeps unclaimed tasks paused and requires explicit rebind before dispatch', async t => {
  const { repository, queue, controller, calls, setSettings } = createHarness(t);
  const task = repository.create({ requestId: 'restart-task', objective: 'Restart task' });
  const run = queue.enqueue(task.id, {
    requestId: 'restart-run', objective: 'Restart task',
    model: { providerId: 'provider-a', providerLabel: 'Provider A', modelId: 'model-a', modelLabel: 'Label model-a' },
  });
  controller.recoverAfterRestart();
  assert.equal(repository.get(task.id)?.runs[0]?.state, 'queued');
  assert.deepEqual(calls, []);

  setSettings(settings('model-a', 'connection-after-restart'));
  assert.deepEqual(calls, [], 'current connection does not restore permission without a user Resume');
  controller.resume();
  await until(() => calls.length === 1 && queue.snapshot().active === null, 'explicit post-restart resume');
  assert.equal(repository.get(task.id)?.runs[0]?.id, run.id);
  assert.equal(repository.get(task.id)?.runs[0]?.state, 'completed');
});

test('Stop All cancels only pending entries and a dispatch failure is never requeued', async t => {
  const cancelled = createHarness(t);
  const firstTask = cancelled.repository.create({ requestId: 'cancel-task-one', objective: 'Cancel one' });
  const secondTask = cancelled.repository.create({ requestId: 'cancel-task-two', objective: 'Cancel two' });
  const first = cancelled.controller.enqueue(firstTask.id, { requestId: 'cancel-run-one', objective: 'Cancel one' });
  const second = cancelled.controller.enqueue(secondTask.id, { requestId: 'cancel-run-two', objective: 'Cancel two' });
  cancelled.controller.stopAll();
  assert.deepEqual(cancelled.calls, []);
  assert.equal(cancelled.repository.get(firstTask.id)?.runs[0]?.state, 'cancelled');
  assert.equal(cancelled.repository.get(secondTask.id)?.runs[0]?.state, 'cancelled');
  assert.equal(cancelled.queue.snapshot().queued.length, 0);
  assert.equal(cancelled.controller.snapshot().paused, true);
  assert.equal(cancelled.controller.snapshot().queued.length, 0);
  assert.notEqual(first.id, second.id);

  const failed = createHarness(t, { dispatch: () => { throw new Error('known dispatch failure'); } });
  const failedTask = failed.repository.create({ requestId: 'failed-task', objective: 'Fails before admission' });
  const waitingTask = failed.repository.create({ requestId: 'waiting-task', objective: 'Waits behind failure' });
  failed.controller.enqueue(failedTask.id, { requestId: 'failed-run', objective: 'Fails before admission' });
  const waiting = failed.controller.enqueue(waitingTask.id, { requestId: 'waiting-run', objective: 'Waits behind failure' });
  failed.controller.resume();
  await until(() => failed.controller.status().phase === 'failed', 'failed dispatch latch');
  assert.equal(failed.repository.get(failedTask.id)?.runs[0]?.state, 'failed');
  assert.deepEqual(failed.queue.snapshot().queued.map(entry => entry.run.id), [waiting.id]);
  assert.deepEqual(failed.calls, ['Fails before admission']);
});

test('storage failures in the background pump fail closed without unhandled rejection or redispatch', async t => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const snapshotFailure = createHarness(t);
    const snapshotTask = snapshotFailure.repository.create({ requestId: 'snapshot-failure-task', objective: 'Snapshot failure' });
    snapshotFailure.controller.enqueue(snapshotTask.id, { requestId: 'snapshot-failure-run', objective: 'Snapshot failure' });
    const snapshot = snapshotFailure.queue.snapshot.bind(snapshotFailure.queue);
    const recoverSnapshotFailure = snapshotFailure.queue.recoverAfterRestart.bind(snapshotFailure.queue);
    snapshotFailure.queue.snapshot = () => { throw new Error('database snapshot failed'); };
    snapshotFailure.queue.recoverAfterRestart = () => { throw new Error('database recovery failed'); };
    snapshotFailure.controller.resume();
    await until(() => snapshotFailure.controller.status().phase === 'failed', 'snapshot failure latch');
    await new Promise<void>(resolve => setImmediate(resolve));
    snapshotFailure.queue.snapshot = snapshot;
    snapshotFailure.queue.recoverAfterRestart = recoverSnapshotFailure;
    assert.equal(snapshotFailure.calls.length, 0);
    assert.equal(snapshotFailure.repository.get(snapshotTask.id)?.runs[0]?.state, 'queued');
    assert.equal(snapshotFailure.controller.snapshot().paused, true);

    const claimFailure = createHarness(t);
    const claimTask = claimFailure.repository.create({ requestId: 'claim-failure-task', objective: 'Claim failure' });
    claimFailure.controller.enqueue(claimTask.id, { requestId: 'claim-failure-run', objective: 'Claim failure' });
    const claimNext = claimFailure.queue.claimNext.bind(claimFailure.queue);
    const recoverClaimFailure = claimFailure.queue.recoverAfterRestart.bind(claimFailure.queue);
    claimFailure.queue.claimNext = () => {
      claimNext();
      throw new Error('claim acknowledgement was lost');
    };
    claimFailure.queue.recoverAfterRestart = () => { throw new Error('database recovery failed'); };
    claimFailure.controller.resume();
    await until(() => claimFailure.controller.status().phase === 'failed', 'claim failure latch');
    await new Promise<void>(resolve => setImmediate(resolve));
    claimFailure.queue.claimNext = claimNext;
    claimFailure.queue.recoverAfterRestart = recoverClaimFailure;
    assert.equal(claimFailure.calls.length, 0);
    assert.equal(claimFailure.queue.snapshot().active?.run.state, 'dispatching', 'an acknowledged claim is preserved as uncertain');
    assert.equal(claimFailure.controller.snapshot().paused, true);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
