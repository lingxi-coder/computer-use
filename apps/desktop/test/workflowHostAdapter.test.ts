import assert from 'node:assert/strict';
import test from 'node:test';
import type { RootState, ScopedTaskRequest, UiProjection } from '@computer-use/desktop-api';
import {
  createNativeWorkflowSession,
  NATIVE_WORKFLOW_CAPABILITIES,
  type HostWorkflowPorts,
} from '../src/main/workflows/hostAdapter.js';
import { TaskAdmissionError } from '../src/main/taskAdmission.js';
import type { WorkflowActionInvocation } from '../src/main/workflows/types.js';
import type { VerifiedHostRootResult } from '../src/main/workflows/hostResult.js';

const request: ScopedTaskRequest = {
  objective: 'Set the Name field to Ada',
  allowed_scope: { application: 'TextEdit', no_unrelated_controls: true, targets: [{ control: 'Name' }] },
};

function projection(rootState: string, revision: number, rootId = 'root-23'): UiProjection {
  return {
    mode: 'execute', cleanup: 'released', revision, stop_status: 'not_stopped', timeline: [],
    root: {
      root_task_id: rootId, task_revision: 1, root_epoch: 1, state: rootState as RootState,
      headline: request.objective, attempts_used: 1, attempts_max: 12,
    },
  };
}

function verifiedResult(): VerifiedHostRootResult {
  return {
    rootTaskId: 'root-23', taskRevision: 1, rootEpoch: 1,
    resultId: 'effect-root-23', resultRevision: 2,
    application: 'com.apple.TextEdit', targetLabel: 'Name', desired: { type: 'text', value: 'Ada' },
    confirmationScope: 'ui_revisit', predicate: 'goal.required@1', evidenceCount: 2, observedAtMs: 350,
    cleanup: 'released',
  };
}

function invocation(signal: AbortSignal, args: Readonly<Record<string, unknown>> = {
  objective: request.objective, scope: request.allowed_scope,
}): WorkflowActionInvocation {
  return {
    workflowId: 'native-example', workflowVersion: 1, runId: 'run-1', stepId: 'perform',
    capability: 'run_scoped_task', arguments: args as WorkflowActionInvocation['arguments'], signal, kind: 'action',
  };
}

function livePorts(overrides: Partial<HostWorkflowPorts> = {}): HostWorkflowPorts & { emit(value: UiProjection): void } {
  let currentProjection: UiProjection | null = projection('completed', 4, 'root-22');
  const listeners = new Set<(value: UiProjection) => void>();
  const base: HostWorkflowPorts = {
    isCurrent: () => true,
    snapshot: () => currentProjection,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    authorize: () => {},
    submit: async () => projection('ready', 5),
    readVerifiedRootResult: () => verifiedResult(),
    stopTaskAndWait: async () => true,
    confirm: async () => true,
  };
  return Object.assign({
    emit(value: UiProjection) { currentProjection = value; for (const listener of listeners) listener(value); },
  }, base, overrides);
}

test('native capability admits one scoped Host root and uses durable verified evidence', async () => {
  assert.deepEqual(NATIVE_WORKFLOW_CAPABILITIES.run_scoped_task, {
    id: 'run_scoped_task', kind: 'action', inputs: { objective: 'string', scope: 'json' }, output: 'json',
  });
  const signal = new AbortController().signal;
  const live = livePorts({
  });
  let liveSubscriberCount = 0;
  const subscribed = live.subscribe;
  live.subscribe = listener => {
    liveSubscriberCount += 1;
    const unsubscribe = subscribed(listener);
    return () => { liveSubscriberCount -= 1; unsubscribe(); };
  };
  let submitCount = 0;
  let authorizationChecks = 0;
  live.authorize = () => { authorizationChecks += 1; };
  live.submit = async input => {
    submitCount += 1;
    assert.equal(liveSubscriberCount, 1, 'projection subscription must precede Host dispatch');
    assert.deepEqual(input, request);
    live.emit(projection('completed', 6));
    return projection('ready', 5);
  };
  const session = createNativeWorkflowSession('execution', live, signal);
  const result = await session.adapter.action(invocation(signal));
  assert.deepEqual(result, {
    status: 'completed', effect: 'verified', evidenceRef: 'host-ledger:root-23:effect-root-23:2',
    value: {
      rootTaskId: 'root-23', taskRevision: 1, rootEpoch: 1,
      summary: {
        application: 'com.apple.TextEdit', targetLabel: 'Name', desired: { type: 'text', value: 'Ada' },
        confirmationScope: 'ui_revisit', predicate: 'goal.required@1', resultId: 'effect-root-23',
        resultRevision: 2, evidenceCount: 2, observedAtMs: 350,
      },
    },
  });
  assert.equal(submitCount, 1);
  assert.equal(authorizationChecks, 3, 'Main rechecks the model/window/scope before dispatch, after admission and before accepting the result');
  assert.equal((await session.adapter.action(invocation(signal))).status, 'failed');
  assert.equal(submitCount, 1, 'a loop or second action must never create another Host root');
  await session.close();
});

test('a Completed projection without durable effect proof stays unknown and is cleaned up', async () => {
  let stoppedRoot: string | null = null;
  const live = livePorts({
    submit: async () => projection('completed', 6),
    readVerifiedRootResult: () => null,
    stopTaskAndWait: async rootTaskId => { stoppedRoot = rootTaskId; return true; },
  });
  const signal = new AbortController().signal;
  const session = createNativeWorkflowSession('execution', live, signal);
  assert.deepEqual(await session.adapter.action(invocation(signal)), {
    status: 'unknown', reason: 'host_effect_verification_unavailable',
  });
  assert.equal(stoppedRoot, 'root-23');
  await session.close();
});

test('cancelling a running Host root requests and awaits its root-specific Stop cleanup', async () => {
  const controller = new AbortController();
  let stoppedRoot: string | null = null;
  let cleanupCalls = 0;
  const live = livePorts({
    submit: async () => projection('ready', 5),
    stopTaskAndWait: async rootTaskId => { cleanupCalls += 1; stoppedRoot = rootTaskId; return true; },
  });
  const session = createNativeWorkflowSession('execution', live, controller.signal);
  const pending = session.adapter.action(invocation(controller.signal));
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.deepEqual(await pending, { status: 'unknown', reason: 'host_root_outcome_unknown' });
  assert.equal(stoppedRoot, 'root-23');
  await session.close();
  assert.equal(cleanupCalls, 1);
});

test('a replaced Main session aborts the wait and cleans the exact admitted root', async () => {
  let current = true;
  let stoppedRoot: string | null = null;
  const live = livePorts({
    isCurrent: () => current,
    submit: async () => projection('ready', 5),
    stopTaskAndWait: async rootTaskId => { stoppedRoot = rootTaskId; return true; },
  });
  const signal = new AbortController().signal;
  const session = createNativeWorkflowSession('execution', live, signal);
  const pending = session.adapter.action(invocation(signal));
  await new Promise(resolve => setImmediate(resolve));
  current = false;
  assert.deepEqual(await pending, { status: 'unknown', reason: 'host_root_outcome_unknown' });
  assert.equal(stoppedRoot, 'root-23');
  await session.close();
});

test('invalid scope and a changed authorization context never dispatch a native root', async () => {
  let dispatches = 0;
  const invalidScopeSession = createNativeWorkflowSession('trial', livePorts({
    submit: async () => { dispatches += 1; return projection('ready', 5); },
  }), new AbortController().signal);
  assert.deepEqual(await invalidScopeSession.adapter.action(invocation(new AbortController().signal, { objective: 'bad', scope: {} })), {
    status: 'failed', reason: 'scoped_task_request_invalid',
  });
  await invalidScopeSession.close();

  const live = livePorts({
    authorize: () => { throw new Error('authorization changed'); },
    submit: async () => { dispatches += 1; return projection('ready', 5); },
  });
  const signal = new AbortController().signal;
  const session = createNativeWorkflowSession('trial', live, signal);
  assert.deepEqual(await session.adapter.action(invocation(signal)), {
    status: 'failed', reason: 'scoped_task_authorization_unavailable',
  });
  assert.equal(dispatches, 0);
  await session.close();
});

test('only an explicit correlated Host rejection becomes a pre-execution failure', async () => {
  for (const [outcome, expected] of [
    ['rejected', { status: 'failed', reason: 'host_admission_rejected' }],
    ['unconfirmed', { status: 'unknown', reason: 'host_root_outcome_unknown' }],
  ] as const) {
    let stopCalls = 0;
    const live = livePorts({
      submit: async () => { throw new TaskAdmissionError(outcome, 'synthetic admission outcome'); },
      stopTaskAndWait: async () => { stopCalls += 1; return true; },
    });
    const signal = new AbortController().signal;
    const session = createNativeWorkflowSession('execution', live, signal);
    assert.deepEqual(await session.adapter.action(invocation(signal)), expected);
    await session.close();
    assert.equal(stopCalls, 0, 'no exact root was admitted, so no root-specific cleanup is available or needed');
  }
});
