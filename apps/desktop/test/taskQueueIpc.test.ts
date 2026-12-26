import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskRepository } from '../src/main/taskRepository.js';
import { registerTaskQueueIpc } from '../src/main/taskQueueIpc.js';
import type { ProductTaskQueue } from '../src/main/productTaskQueue.js';
import type { IpcEventLike } from '../src/main/ipc.js';
import { Channels } from '../src/shared/channels.js';

const good = { senderFrame: { url: 'file:///app/index.html' } };
const trusted = { files: ['/app/index.html'] };

test('queue IPC validates origin, arity, text and live model before persisting', t => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-ipc-'));
  const repository = new TaskRepository(join(dir, 'catalog.db'));
  t.after(() => { repository.close(); rmSync(dir, { recursive: true, force: true }); });
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  let authorized = false;
  let calls = 0;
  const queue = { snapshot: () => ({ paused: true, reason: null, queued: [], active: null }),
    enqueue: () => { calls++; }, pause() {}, resume() {}, cancelPending: () => null } as unknown as ProductTaskQueue;
  registerTaskQueueIpc({ handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) }, trusted,
    repository, queue, () => { if (!authorized) throw new Error('Not connected'); }, () => {});
  const call = (channel: string, event: IpcEventLike, ...args: unknown[]) => handlers.get(channel)!(event, ...args);
  for (const channel of handlers.keys()) assert.throws(() => call(channel, { senderFrame: { url: 'https://evil.invalid' } }), /untrusted/);
  assert.throws(() => call(Channels.enqueueTask, good, 'Task'), /arguments/);
  assert.throws(() => call(Channels.enqueueTask, good, '\u0000', undefined), /request/);
  assert.throws(() => call(Channels.enqueueTask, good, 'a'.repeat(8193), undefined), /request/);
  assert.throws(() => call(Channels.enqueueTask, good, 'Task', undefined), /Not connected/);
  assert.equal(repository.list().tasks.length, 0);
  authorized = true;
  call(Channels.enqueueTask, good, 'New task', undefined);
  assert.equal(calls, 1);
  assert.deepEqual(repository.list().tasks[0]?.messages.map(message => message.content), ['New task']);
});

test('continuation queues only the new instruction and records it in the same conversation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-ipc-'));
  const repository = new TaskRepository(join(dir, 'catalog.db'));
  t.after(() => { repository.close(); rmSync(dir, { recursive: true, force: true }); });
  const task = repository.create({ requestId: 'initial', objective: 'Original instruction' });
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  let objective = '';
  const queue = { enqueue: (id: string, request: { requestId: string; objective: string }) => {
    assert.equal(id, task.id); objective = request.objective;
    return repository.createQueuedRun(id, request);
  } } as unknown as ProductTaskQueue;
  registerTaskQueueIpc({ handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) }, trusted,
    repository, queue, () => {}, () => {});
  handlers.get(Channels.enqueueTask)!(good, 'Inspect current state first', task.id);
  assert.equal(objective, 'Inspect current state first');
  const saved = repository.get(task.id)!;
  assert.deepEqual(saved.messages.map(message => message.content), ['Original instruction', 'Inspect current state first']);
  assert.equal(saved.runs[0]?.objective, objective);
});

test('a failed queue admission rolls back new tasks and continuation messages', t => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-ipc-rollback-'));
  const repository = new TaskRepository(join(dir, 'catalog.db'));
  t.after(() => { repository.close(); rmSync(dir, { recursive: true, force: true }); });
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const queue = { enqueue: () => { throw new Error('Task queue is full.'); } } as unknown as ProductTaskQueue;
  registerTaskQueueIpc({ handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) }, trusted,
    repository, queue, () => {}, () => {});
  assert.throws(() => handlers.get(Channels.enqueueTask)!(good, 'Unqueued new instruction', undefined), /full/);
  assert.equal(repository.list().tasks.length, 0);
  const task = repository.create({ requestId: 'initial', objective: 'Existing task' });
  assert.throws(() => handlers.get(Channels.enqueueTask)!(good, 'Unqueued continuation', task.id), /full/);
  assert.deepEqual(repository.get(task.id)?.messages.map(message => message.content), ['Existing task']);
});
