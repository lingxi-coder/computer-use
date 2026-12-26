import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UiProjection } from '@computer-use/desktop-api';
import { TaskRepository } from '../src/main/taskRepository.js';
import { TaskAdmissionError } from '../src/main/taskAdmission.js';
import { TaskJournal } from '../src/main/taskJournal.js';
import { registerTaskHistoryIpc } from '../src/main/taskHistoryIpc.js';
import { Channels } from '../src/shared/channels.js';
import type { IpcEventLike } from '../src/main/ipc.js';

function projection(id: string, state: 'running' | 'completed' | 'cancelled'): UiProjection {
  return { revision: state === 'running' ? 1 : 2, root: { root_task_id: id, state, root_epoch: 1, task_revision: 1, attempts_max: 10, attempts_used: 1, headline: 'Observed state' } } as UiProjection;
}
function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'task-journal-'));
  const repository = new TaskRepository(join(dir, 'catalog.db'));
  t.after(() => { repository.close(); rmSync(dir, { recursive: true, force: true }); });
  let updates = 0;
  const journal = new TaskJournal(repository, () => { updates++; });
  return { repository, journal, updates: () => updates };
}

test('ordinary roots cannot bind a run before the correlated admission', async t => {
  const { journal, repository } = setup(t);
  let accept!: (ui: UiProjection) => void;
  const submitted = journal.submit('Turn notifications off', projection('old-root', 'completed'), undefined,
    () => new Promise<UiProjection>(resolve => { accept = resolve; }));
  journal.observe(projection('unrelated-root', 'running'));
  assert.equal(repository.list().tasks[0]!.runs[0]!.rootTaskId, null);
  accept(projection('new-root', 'running'));
  await submitted;
  journal.observe(projection('unrelated-root', 'completed'));
  assert.equal(repository.list().tasks[0]!.runs[0]!.state, 'running');
  journal.observe(projection('new-root', 'completed'));
  assert.equal(repository.list().tasks[0]!.runs[0]!.state, 'completed');
});

for (const terminalBeforeAck of [true, false]) test(`terminal UI survives admission ordering (before ACK: ${terminalBeforeAck})`, async t => {
  const { journal, repository } = setup(t);
  let accept!: (ui: UiProjection) => void;
  const submitted = journal.submit('First task', null, undefined,
    () => new Promise<UiProjection>(resolve => { accept = resolve; }));
  if (terminalBeforeAck) journal.observe(projection('root-one', 'completed'));
  accept(projection('root-one', 'running'));
  if (!terminalBeforeAck) journal.observe(projection('root-one', 'completed'));
  await submitted;
  assert.equal(repository.list().tasks[0]!.runs[0]!.state, 'completed');
  assert.equal(journal.activeTaskId, null);
});

test('admission prevents double submission before acknowledgement arrives', t => {
  const { journal, repository } = setup(t);
  journal.submit('First task', null, undefined, () => new Promise<UiProjection>(() => {}));
  assert.throws(() => journal.submit('Second task', null, undefined, () => {}), /current task/);
  assert.equal(repository.list().tasks.length, 1);
  journal.interrupt();
});

test('synchronous dispatch failure and explicit Host rejection permit a new submission', async t => {
  const { journal, repository } = setup(t);
  assert.throws(() => journal.submit('First task', null, undefined, () => { throw new Error('refused'); }), /refused/);
  await assert.rejects(Promise.resolve(journal.submit('Second task', null, undefined,
    async () => { throw new TaskAdmissionError('rejected', 'rejected'); })), /rejected/);
  assert.ok(repository.list().tasks.every(task => task.runs[0]!.state === 'failed'));
  await journal.submit('Third task', null, undefined, async () => projection('third-root', 'completed'));
  assert.equal(repository.list().tasks[0]!.runs[0]!.state, 'completed');
});

test('session retirement leaves an interrupted record without declaring success', async t => {
  const { journal, repository } = setup(t);
  await journal.submit('First task', null, undefined, async () => projection('root-one', 'running'));
  journal.interrupt();
  assert.equal(repository.list().tasks[0]!.runs[0]!.state, 'interrupted');
});

test('history IPC rejects untrusted senders and malformed mutation arguments', t => {
  const { repository } = setup(t);
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const registration = registerTaskHistoryIpc({ handle: (channel, callback) => { handlers.set(channel, callback); }, removeHandler: channel => { handlers.delete(channel); } },
    { files: ['/app/index.html'] }, repository, () => {});
  const good = { senderFrame: { url: 'file:///app/index.html' } };
  const bad = { senderFrame: { url: 'https://evil.example/' } };
  for (const handler of handlers.values()) assert.throws(() => handler(bad), /untrusted/);
  assert.throws(() => handlers.get(Channels.taskHistory)!(good, 'unexpected'), /arguments/);
  const saved = repository.create({ requestId: 'ipc-history-summary', objective: 'IPC summary row' });
  repository.appendMessage(saved.id, { role: 'assistant', content: 'Large preview '.repeat(2_000) });
  const snapshot = handlers.get(Channels.taskHistory)!(good) as { tasks: Array<Record<string, unknown>> };
  assert.equal(snapshot.tasks.length, 1);
  assert.equal('messages' in snapshot.tasks[0]!, false);
  assert.equal('runs' in snapshot.tasks[0]!, false);
  assert.ok(Buffer.byteLength(snapshot.tasks[0]!.preview as string, 'utf8') <= 512);
  const firstPage = handlers.get(Channels.taskHistoryPage)!(good, { query: '', filter: 'all', limit: 10 }) as {
    activeTaskId: string | null; tasks: unknown[]; nextCursor: string | null; hasMore: boolean;
  };
  assert.equal(firstPage.activeTaskId, null);
  assert.equal(firstPage.tasks.length, 1);
  assert.equal(firstPage.nextCursor, null);
  assert.equal(firstPage.hasMore, false);
  assert.throws(() => handlers.get(Channels.taskHistoryPage)!(good, { cursor: 'invalid' }), /cursor/);
  assert.throws(() => handlers.get(Channels.taskDetail)!(good, '../../secret'), /identifier/);
  assert.throws(() => handlers.get(Channels.renameTask)!(good, 'task', '\n'), /title/);
  assert.throws(() => handlers.get(Channels.archiveTask)!(good, 'task', 'yes'), /flag/);
  registration.removeHandlers(); assert.equal(handlers.size, 0);
});

test('history IPC retirement fences closed database reads and keeps durable interrupted state', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'task-history-shutdown-'));
  const databasePath = join(dir, 'catalog.db');
  const repository = new TaskRepository(databasePath);
  t.after(() => { repository.close(); rmSync(dir, { recursive: true, force: true }); });
  const journal = new TaskJournal(repository, () => {});
  await journal.submit('Keep this interrupted run', null, undefined, async () => projection('shutdown-root', 'running'));

  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const registration = registerTaskHistoryIpc({
    handle: (channel, callback) => { handlers.set(channel, callback); },
    removeHandler: channel => { handlers.delete(channel); },
  }, { files: ['/app/index.html'] }, repository, () => {}, () => journal.activeTaskId);
  const trusted = { senderFrame: { url: 'file:///app/index.html' } };
  const page = handlers.get(Channels.taskHistoryPage)!;
  assert.equal((page(trusted, { query: '', filter: 'all', limit: 10 }) as { tasks: unknown[] }).tasks.length, 1);

  journal.interrupt();
  registration.retire();
  repository.close();

  const unavailable = /Task history is unavailable during shutdown\./;
  assert.throws(() => handlers.get(Channels.taskHistory)!(trusted), unavailable);
  assert.throws(() => page(trusted, { query: '', filter: 'all', limit: 10 }), unavailable);
  assert.throws(() => handlers.get(Channels.taskDetail)!(trusted, 'task-id'), unavailable);
  assert.throws(() => handlers.get(Channels.renameTask)!(trusted, 'task-id', 'Title'), unavailable);
  assert.throws(() => handlers.get(Channels.archiveTask)!(trusted, 'task-id', false), unavailable);
  assert.throws(() => handlers.get(Channels.deleteTask)!(trusted, 'task-id'), unavailable);

  const reopened = new TaskRepository(databasePath);
  try {
    const saved = reopened.list().tasks[0]!;
    assert.equal(saved.runs[0]!.state, 'interrupted');
    assert.equal(saved.runs[0]!.events.at(-1)!.type, 'interrupted');
  } finally { reopened.close(); }
  registration.removeHandlers();
  assert.equal(handlers.size, 0);
});

test('history IPC preserves genuine repository errors until shutdown retirement', t => {
  const dir = mkdtempSync(join(tmpdir(), 'task-history-errors-'));
  const repository = new TaskRepository(join(dir, 'catalog.db'));
  t.after(() => { repository.close(); rmSync(dir, { recursive: true, force: true }); });
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const registration = registerTaskHistoryIpc({
    handle: (channel, callback) => { handlers.set(channel, callback); },
    removeHandler: channel => { handlers.delete(channel); },
  }, { files: ['/app/index.html'] }, repository, () => {});
  const trusted = { senderFrame: { url: 'file:///app/index.html' } };
  repository.close();
  assert.throws(() => handlers.get(Channels.taskHistoryPage)!(trusted, { query: '', filter: 'all', limit: 10 }),
    /Task history is closed\./);
  registration.retire();
  assert.throws(() => handlers.get(Channels.taskHistoryPage)!(trusted, { query: '', filter: 'all', limit: 10 }),
    /Task history is unavailable during shutdown\./);
  registration.removeHandlers();
});

test('renderer notification failure cannot block dispatch or journaling', async t => {
  const { repository } = setup(t);
  const journal = new TaskJournal(repository, () => { throw new Error('renderer destroyed'); });
  await journal.submit('First task', null, undefined, async () => projection('root-one', 'completed'));
  assert.equal(repository.list().tasks[0]!.runs[0]!.state, 'completed');
  assert.doesNotThrow(() => journal.interrupt());
});

test('late admission and late rejection cannot clear a newer session task', async t => {
  const { repository, journal } = setup(t);
  let acceptOld!: (ui: UiProjection) => void;
  const old = journal.submit('Old task', null, undefined, () => new Promise<UiProjection>(resolve => { acceptOld = resolve; }));
  journal.interrupt();
  await journal.submit('New task', null, undefined, async () => projection('new-root', 'running'));
  acceptOld(projection('old-root', 'completed')); await old;
  journal.observe(projection('new-root', 'completed'));
  const tasks = repository.list().tasks;
  assert.equal(tasks.find(task => task.runs[0]!.objective === 'Old task')!.runs[0]!.state, 'interrupted');
  assert.equal(tasks.find(task => task.runs[0]!.objective === 'New task')!.runs[0]!.state, 'completed');
});

test('unknown admission requests Stop and closes new admission until session retirement', async t => {
  const { repository } = setup(t);
  let stops = 0;
  const journal = new TaskJournal(repository, () => {}, () => { stops++; });
  await assert.rejects(Promise.resolve(journal.submit('Unconfirmed request', null, undefined,
    async () => { throw new TaskAdmissionError('unconfirmed', 'timeout'); })), /timeout/);
  assert.equal(stops, 1);
  assert.equal(repository.list().tasks[0]!.runs[0]!.state, 'interrupted');
  assert.throws(() => journal.submit('New request', null, undefined, () => {}), /Restart Computer Use/);
  journal.interrupt();
  await journal.submit('New session', null, undefined, async () => projection('new-root', 'completed'));
});

test('missing and never-resolving admission acknowledgements fail closed', async t => {
  const { repository } = setup(t);
  let stops = 0;
  const journal = new TaskJournal(repository, () => {}, () => { stops++; }, 5);
  assert.throws(() => journal.submit('Missing acknowledgement', null, undefined, () => {}), /acknowledgement/);
  journal.interrupt();
  journal.submit('No reply', null, undefined, () => new Promise<UiProjection>(() => {}));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stops, 2);
  assert.equal(repository.list().tasks[0]!.runs[0]!.state, 'interrupted');
});
