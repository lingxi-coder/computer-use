import assert from 'node:assert/strict';
import test from 'node:test';

import type { WorkflowJsonValue, WorkflowPublishedVersionSummary } from '@computer-use/desktop-api';
import { registerWorkflowExecutionIpc, type WorkflowRuntimePort } from '../src/main/workflowExecutionIpc.js';
import type { IpcEventLike } from '../src/main/ipc.js';
import type { WorkflowVersionRecord } from '../src/main/workflows/store.js';
import { Channels } from '../src/shared/channels.js';

const good: IpcEventLike = { senderFrame: { url: 'file:///app/out/renderer/index.html' } };
const evil: IpcEventLike = { senderFrame: { url: 'https://example.invalid/' } };
const trusted = { files: ['/app/out/renderer/index.html'] };
const digest = 'a'.repeat(64);
const channels = [
  Channels.workflowExecutionSnapshot,
  Channels.workflowVersions,
  Channels.trialWorkflow,
  Channels.publishWorkflow,
  Channels.executeWorkflow,
  Channels.stopWorkflow,
] as const;

function fakeRun(mode: 'trial' | 'execution' = 'trial') {
  return {
    id: 'run-1', workflowId: 'workflow-one', version: 1, mode, draftRevision: 2,
    state: 'completed', parametersDigest: digest, contextDigest: digest, registryDigest: digest,
    startedAt: 100, finishedAt: 110, reason: undefined,
    result: {
      mode, status: 'completed', runId: 'run-1', workflowDigest: digest, registryDigest: digest,
      outputs: { title: 'Invoice' },
      events: [
        { stepId: 'observe-title', kind: 'observe', status: 'completed', iterationPath: [], evidenceRef: '/private/evidence' },
        { stepId: 'items', kind: 'foreach', status: 'completed', iterationPath: [1, 2] },
        { stepId: 'primary-path', kind: 'try', status: 'completed', iterationPath: [], branch: 'primary' },
        { stepId: 'fallback-path', kind: 'try', status: 'completed', iterationPath: [], branch: 'onFailure' },
      ],
      budget: { remainingStepExecutions: 2, remainingActionExecutions: 0, remainingWaitMs: 0 },
    },
  };
}

function fakeVersion(): WorkflowVersionRecord {
  return {
    workflowId: 'workflow-one', version: 1, createdAt: 100,
    definition: { id: 'workflow-one', version: 1, parameters: { search: 'string' }, outputs: {}, steps: [], limits: {} },
    workflowDigest: digest, registryDigest: digest,
    validation: { status: 'valid', workflowDigest: digest, registryDigest: digest },
    testRun: { status: 'passed', runId: 'run-1', workflowDigest: digest, registryDigest: digest },
  } as unknown as WorkflowVersionRecord;
}

test('workflow execution IPC checks trusted sender and exact arity for every runtime command', async (context) => {
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const service = {
    snapshot: () => ({ available: true, activeWorkflowIds: [], runs: [] }),
    trial: async () => fakeRun(), publish: () => fakeVersion(), execute: async () => fakeRun('execution'), stop: async () => {},
  } as unknown as WorkflowRuntimePort;
  const dispose = registerWorkflowExecutionIpc({
    handle: (channel, listener) => handlers.set(channel, listener),
    removeHandler: (channel) => handlers.delete(channel),
  }, trusted, { listVersions: () => [] }, service, () => {});
  context.after(dispose);
  const call = (channel: string, event: IpcEventLike, ...args: unknown[]): unknown => handlers.get(channel)!(event, ...args);

  assert.deepEqual([...handlers.keys()].sort(), [...channels].sort());
  for (const channel of channels) {
    assert.throws(() => call(channel, evil, 'workflow-one', 1, {}), /untrusted sender/, channel);
  }
  assert.throws(() => call(Channels.workflowExecutionSnapshot, good, 'extra'), /Invalid workflow runtime command arguments/);
  assert.throws(() => call(Channels.workflowVersions, good), /Invalid workflow runtime command arguments/);
  assert.throws(() => call(Channels.trialWorkflow, good, 'workflow-one', 1), /Invalid workflow runtime command arguments/);
  assert.throws(() => call(Channels.publishWorkflow, good, 'workflow-one', 1, {}, 'extra'), /Invalid workflow runtime command arguments/);
  await assert.rejects(call(Channels.executeWorkflow, good, 'workflow-one', 0, {}) as Promise<unknown>, /Invalid workflow version/);
  assert.throws(() => call(Channels.stopWorkflow, good), /Invalid workflow runtime command arguments/);
});

test('runtime bridge passes only bounded identity, revision/version and JSON params, and projects a safe run snapshot', async (context) => {
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const calls: unknown[][] = [];
  const current = { available: true, activeWorkflowIds: ['workflow-one'], runs: [fakeRun()] };
  let statusListener: ((snapshot: unknown) => void) | undefined;
  const service = {
    snapshot: () => current,
    trial: async (...args: unknown[]) => { calls.push(['trial', ...args]); return fakeRun(); },
    publish: (...args: unknown[]) => { calls.push(['publish', ...args]); return fakeVersion(); },
    execute: async (...args: unknown[]) => { calls.push(['execute', ...args]); return fakeRun('execution'); },
    stop: async (...args: unknown[]) => { calls.push(['stop', ...args]); },
    on: (_event: string, listener: (snapshot: unknown) => void) => { statusListener = listener; },
    off: () => { statusListener = undefined; },
  } as unknown as WorkflowRuntimePort;
  const version = fakeVersion();
  const versionSummary: WorkflowPublishedVersionSummary = {
    workflowId: 'workflow-one', version: 1, createdAt: 100, workflowDigest: digest, registryDigest: digest,
    testRunId: 'run-1', parameters: { search: 'string' },
  };
  const changed: unknown[] = [];
  const dispose = registerWorkflowExecutionIpc({
    handle: (channel, listener) => handlers.set(channel, listener),
    removeHandler: (channel) => handlers.delete(channel),
  }, trusted, { listVersions: () => [version] }, service, (snapshot) => changed.push(snapshot));
  context.after(dispose);
  const call = (channel: string, ...args: unknown[]): any => handlers.get(channel)!(good, ...args);

  const snapshot = call(Channels.workflowExecutionSnapshot);
  assert.equal(snapshot.available, true);
  assert.deepEqual(snapshot.activeWorkflowIds, ['workflow-one']);
  assert.equal(snapshot.runs[0].result.outputs.title, 'Invoice');
  assert.equal('evidenceRef' in snapshot.runs[0].result.events[0], false);
  assert.deepEqual(snapshot.runs[0].result.events.map((event: { branch?: string }) => event.branch), [undefined, undefined, 'primary', 'onFailure']);
  assert.equal(snapshot.runs[0].result.events[1].kind, 'foreach');
  assert.deepEqual(snapshot.runs[0].result.events[1].iterationPath, [1, 2]);
  assert.deepEqual(await call(Channels.workflowVersions, 'workflow-one'), [versionSummary]);

  const parameters = { search: 'invoice' } as Record<string, WorkflowJsonValue>;
  const trial = await call(Channels.trialWorkflow, 'workflow-one', 2, parameters);
  assert.equal(trial.mode, 'trial');
  assert.deepEqual(calls[0], ['trial', 'workflow-one', 2, parameters]);
  const published = call(Channels.publishWorkflow, 'workflow-one', 2, parameters);
  assert.equal(published.version, 1);
  const run = await call(Channels.executeWorkflow, 'workflow-one', 1, parameters);
  assert.equal(run.mode, 'execution');
  await call(Channels.stopWorkflow, 'workflow-one');
  assert.deepEqual(calls[3], ['stop', 'workflow-one']);
  assert.ok(changed.length >= 3);

  statusListener?.(current);
  assert.equal(changed.length, 4);
});

test('run event sanitizer rejects unknown, missing, and misplaced branch markers', (context) => {
  const base = fakeRun();
  const sourceEvents = base.result.events as unknown as Array<Record<string, unknown>>;
  const observe = sourceEvents[0]!;
  const primary = sourceEvents[2]!;
  const invalidEventLists: unknown[][] = [
    [{ ...primary, branch: 'retry' }],
    [{ stepId: 'missing-branch', kind: 'try', status: 'completed', iterationPath: [] }],
    [{ ...observe, branch: 'primary' }],
  ];

  for (const events of invalidEventLists) {
    const run = { ...base, result: { ...base.result, events } };
    const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
    const service = { snapshot: () => ({ available: true, activeWorkflowIds: [], runs: [run] }) } as unknown as WorkflowRuntimePort;
    const dispose = registerWorkflowExecutionIpc({
      handle: (channel, listener) => handlers.set(channel, listener),
      removeHandler: (channel) => handlers.delete(channel),
    }, trusted, { listVersions: () => [] }, service, () => {});
    context.after(dispose);
    assert.throws(() => handlers.get(Channels.workflowExecutionSnapshot)!(good), /Workflow run result is invalid/);
  }
});

test('runtime bridge rejects oversized, non-JSON, and cyclic input and reports unavailable without a service', async (context) => {
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const dispose = registerWorkflowExecutionIpc({
    handle: (channel, listener) => handlers.set(channel, listener),
    removeHandler: (channel) => handlers.delete(channel),
  }, trusted, { listVersions: () => [] }, null, () => {});
  context.after(dispose);
  const call = (channel: string, ...args: unknown[]): any => handlers.get(channel)!(good, ...args);

  assert.deepEqual(await call(Channels.workflowExecutionSnapshot), { available: false, activeWorkflowIds: [], runs: [] });
  await assert.rejects(call(Channels.trialWorkflow, 'workflow-one', 1, {}), /runtime is unavailable/);
  const circular: Record<string, unknown> = {};
  circular['self'] = circular;
  const service = {
    snapshot: () => ({ available: true, activeWorkflowIds: [], runs: [] }),
    trial: async () => fakeRun(), publish: () => fakeVersion(), execute: async () => fakeRun('execution'), stop: async () => {},
  } as unknown as WorkflowRuntimePort;
  const secondHandlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const disposeSecond = registerWorkflowExecutionIpc({
    handle: (channel, listener) => secondHandlers.set(channel, listener),
    removeHandler: (channel) => secondHandlers.delete(channel),
  }, trusted, { listVersions: () => [] }, service, () => {});
  context.after(disposeSecond);
  await assert.rejects(secondHandlers.get(Channels.trialWorkflow)!(good, 'workflow-one', 1, circular) as Promise<unknown>, /plain JSON/);
});
