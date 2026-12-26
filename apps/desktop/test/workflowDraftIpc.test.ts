import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { WorkflowDefinition, WorkflowDraftValidation } from '@computer-use/desktop-api';
import { registerWorkflowDraftIpc } from '../src/main/workflowDraftIpc.js';
import type { IpcEventLike } from '../src/main/ipc.js';
import { WorkflowStore } from '../src/main/workflows/store.js';
import { Channels } from '../src/shared/channels.js';

const good: IpcEventLike = { senderFrame: { url: 'file:///app/out/renderer/index.html' } };
const evil: IpcEventLike = { senderFrame: { url: 'https://example.invalid/' } };
const trusted = { files: ['/app/out/renderer/index.html'] };
const draftChannels = [
  Channels.workflowDrafts,
  Channels.createWorkflowDraft,
  Channels.saveWorkflowDraft,
  Channels.deleteWorkflowDraft,
  Channels.validateWorkflowDraft,
] as const;

function createDefinition(id: string, waitMs = 10): WorkflowDefinition {
  return {
    id,
    version: 1,
    parameters: {},
    outputs: {},
    limits: { maxStepExecutions: 8, maxActionExecutions: 4, maxWaitMs: 1_000 },
    steps: [{ kind: 'wait', id: 'wait-one', durationMs: waitMs }],
  };
}

test('workflow draft IPC is separately registered, sender-checked, and refuses extra arguments', (context) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'cu-workflow-ipc-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new WorkflowStore(join(directory, 'catalog.db'));
  context.after(() => store.close());
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  let changed = 0;
  const dispose = registerWorkflowDraftIpc({
    handle: (channel, listener) => handlers.set(channel, listener),
    removeHandler: (channel) => handlers.delete(channel),
  }, trusted, store, () => { changed += 1; });
  context.after(dispose);
  const call = (channel: string, event: IpcEventLike, ...args: unknown[]): unknown => handlers.get(channel)!(event, ...args);

  assert.deepEqual([...handlers.keys()].sort(), [...draftChannels].sort());
  for (const channel of draftChannels) {
    assert.throws(() => call(channel, evil, 'invalid'), /untrusted sender/, channel);
    assert.throws(() => call(channel, { senderFrame: null }, 'invalid'), /untrusted sender/, channel);
  }
  assert.throws(() => call(Channels.workflowDrafts, good, 'extra'), /Invalid workflow command arguments/);
  assert.throws(() => call(Channels.createWorkflowDraft, good), /Invalid workflow command arguments/);
  assert.throws(() => call(Channels.saveWorkflowDraft, good, 'bad id', 1, createDefinition('bad id')), /Invalid workflow draft identifier/);
  assert.equal(changed, 0);
  assert.deepEqual(store.listDrafts(), []);
});

test('draft mutations survive a failing changed-notification and validation returns no execution capability', (context) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'cu-workflow-ipc-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new WorkflowStore(join(directory, 'catalog.db'));
  context.after(() => store.close());
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  let notifications = 0;
  registerWorkflowDraftIpc({
    handle: (channel, listener) => handlers.set(channel, listener),
    removeHandler: (channel) => handlers.delete(channel),
  }, trusted, store, () => { notifications += 1; throw new Error('renderer window closed'); });
  const call = (channel: string, ...args: unknown[]): unknown => handlers.get(channel)!(good, ...args);

  const created = call(Channels.createWorkflowDraft, createDefinition('draft-safe')) as { id: string; revision: number };
  assert.equal(created.id, 'draft-safe');
  assert.equal(created.revision, 1);
  assert.equal(store.getDraft('draft-safe')?.revision, 1);
  const saved = call(Channels.saveWorkflowDraft, 'draft-safe', 1, createDefinition('draft-safe', 20)) as { revision: number };
  assert.equal(saved.revision, 2);
  assert.equal(store.getDraft('draft-safe')?.revision, 2);

  const unfinished = { ...createDefinition('unfinished'), steps: [] };
  const result = call(Channels.validateWorkflowDraft, unfinished) as WorkflowDraftValidation;
  assert.equal(result.valid, false);
  assert.ok(result.issues.some((issue) => issue.path === 'steps'));
  assert.deepEqual(result.capabilities, {}, 'the empty trusted registry does not imply an execution adapter');

  call(Channels.deleteWorkflowDraft, 'draft-safe', 2);
  assert.deepEqual(store.listDrafts(), []);
  assert.equal(notifications, 3);
});
