import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RootState, TaskRecord, UiProjection } from '@computer-use/desktop-api';
import { TaskRepository } from '../src/main/taskRepository.js';

const objective = 'Summarize the inventory report';

function withRepository(run: (repository: TaskRepository, databasePath: string) => void,
  options: ConstructorParameters<typeof TaskRepository>[1] = {}): void {
  const directory = mkdtempSync(join(tmpdir(), 'computer-use-task-repository-'));
  const databasePath = join(directory, 'task-history.sqlite');
  const repository = new TaskRepository(databasePath, options);
  try { run(repository, databasePath); }
  finally {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function projection(root: {
  root_task_id: string;
  state: RootState;
  headline?: string;
  root_epoch?: number;
  task_revision?: number;
  attempts_used?: number;
  attempts_max?: number;
} | null, additions: Partial<UiProjection> = {}): UiProjection {
  return {
    revision: 1,
    mode: 'observe',
    root: root ? {
      root_task_id: root.root_task_id,
      state: root.state,
      headline: root.headline ?? objective,
      root_epoch: root.root_epoch ?? 1,
      task_revision: root.task_revision ?? 1,
      attempts_used: root.attempts_used ?? 0,
      attempts_max: root.attempts_max ?? 3,
    } : null,
    stop_status: 'not_stopped',
    cleanup: 'not_needed',
    pending_confirmation: null,
    timeline: [],
    observation: null,
    ...additions,
  };
}

test('task and run requests are idempotent, ordered, and survive repository reopen', () => {
  withRepository((repository, databasePath) => {
    const first = repository.create({ requestId: 'create-1', objective });
    assert.equal(statSync(databasePath).mode & 0o777, 0o600, 'task database is private to the user');
    const repeated = repository.create({ requestId: 'create-1', objective });
    assert.equal(repeated.id, first.id);
    assert.equal(first.title, objective);
    assert.equal(first.messages.length, 1);
    assert.equal(first.messages[0]?.role, 'user');
    assert.equal(first.messages[0]?.content, objective);
    assert.throws(() => repository.create({ requestId: 'create-1', objective: 'Changed objective' }), /already used/);

    const model = { providerId: 'openai-chatgpt', providerLabel: 'OpenAI account', modelId: 'gpt-test', modelLabel: 'GPT test' };
    const run = repository.createRun(first.id, { requestId: 'run-1', objective, model });
    assert.equal(run.state, 'queued');
    assert.deepEqual(run.model, model);
    assert.equal(repository.createRun(first.id, { requestId: 'run-1', objective, model }).id, run.id);
    assert.throws(() => repository.createRun(first.id, { requestId: 'run-2', objective: 'another' }), /unfinished run/);

    repository.close();
    const reopened = new TaskRepository(databasePath);
    try {
      const task = reopened.get(first.id)!;
      assert.equal(task.runs[0]?.id, run.id);
      assert.equal(task.runs[0]?.model?.modelId, 'gpt-test');
      assert.equal(reopened.list().activeTaskId, null);
      assert.equal(reopened.list().tasks[0]?.id, first.id);
    } finally { reopened.close(); }
  });
});

test('history cursor pages traverse the full dataset once across equal timestamp boundaries', () => {
  withRepository((repository) => {
    const created: TaskRecord[] = [];
    for (let index = 0; index < 137; index += 1) {
      created.push(repository.create({ requestId: `history-page-${index}`, objective: `History record ${index}` }));
    }
    const expected = [...created].sort((left, right) => right.updatedAt - left.updatedAt
      || right.createdAt - left.createdAt || right.id.localeCompare(left.id));
    const received: string[] = [];
    let cursor: string | null = null;
    let pageCount = 0;
    do {
      const page = repository.historyPage({ limit: 17, cursor });
      pageCount += 1;
      assert.ok(page.tasks.length <= 17, 'each response stays within its requested bound');
      assert.equal(page.hasMore, page.nextCursor !== null);
      received.push(...page.tasks.map((task) => task.id));
      cursor = page.nextCursor;
    } while (cursor !== null);

    assert.equal(pageCount, Math.ceil(created.length / 17));
    assert.equal(received.length, created.length);
    assert.equal(new Set(received).size, created.length, 'keyset pages never repeat a task');
    assert.deepEqual(received, expected.map((task) => task.id), 'timestamp ties use the documented id tie-breaker');
  }, { clock: () => 1_700_000_000_000 });
});

test('a 60-record burst stays outside an already issued cursor snapshot', () => {
  const clock = 1_700_000_000_000;
  withRepository((repository) => {
    const initial: TaskRecord[] = [];
    for (let index = 0; index < 120; index += 1) {
      initial.push(repository.create({ requestId: `burst-initial-${index}`, objective: `Initial task ${index}` }));
    }
    const originalFirstPage = repository.historyPage({ limit: 50 });
    assert.equal(originalFirstPage.tasks.length, 50);
    assert.ok(originalFirstPage.nextCursor);
    const expectedSecondPage = [...initial].sort((left, right) => right.updatedAt - left.updatedAt
      || right.createdAt - left.createdAt || right.id.localeCompare(left.id)).slice(50, 100).map((task) => task.id);

    const burst: TaskRecord[] = [];
    for (let index = 0; index < 60; index += 1) {
      burst.push(repository.create({ requestId: `burst-new-${index}`, objective: `New burst task ${index}` }));
    }
    const oldSnapshotNextPage = repository.historyPage({ limit: 50, cursor: originalFirstPage.nextCursor });
    assert.deepEqual(oldSnapshotNextPage.tasks.map((task) => task.id), expectedSecondPage,
      'continuing the old cursor returns the original second slice without mixing the new burst');
    assert.equal(oldSnapshotNextPage.tasks.some((task) => burst.some((item) => item.id === task.id)), false);
  }, { clock: () => clock });
});

test('history list and page routes return bounded summaries rather than conversations or event ledgers', () => {
  withRepository((repository) => {
    const task = repository.create({ requestId: 'bounded-summary-task', objective: 'Small task title' });
    repository.appendMessage(task.id, { role: 'assistant', content: 'x'.repeat(32 * 1024) });
    repository.createRun(task.id, { requestId: 'bounded-summary-run', objective: 'y'.repeat(16 * 1024) });

    const summary = repository.listSummaries().tasks[0]!;
    const paged = repository.historyPage().tasks[0]!;
    assert.deepEqual(Object.keys(summary).sort(), ['archived', 'createdAt', 'id', 'latestRun', 'preview', 'runsCount', 'title', 'updatedAt']);
    assert.equal('messages' in summary, false);
    assert.equal('runs' in summary, false);
    assert.ok(Buffer.byteLength(summary.preview, 'utf8') <= 512);
    assert.equal(summary.runsCount, 1);
    assert.ok(summary.latestRun);
    assert.ok(Buffer.byteLength(summary.latestRun.objectivePreview, 'utf8') <= 512);
    assert.equal('events' in summary.latestRun, false);
    assert.deepEqual(paged, summary);
    assert.ok(Buffer.byteLength(JSON.stringify(paged), 'utf8') < 2_000);
  });
});

test('history search scans title, messages, and run objectives before applying the page bound', () => {
  withRepository((repository) => {
    const messageTask = repository.create({ requestId: 'search-message-task', objective: 'Ordinary task title' });
    repository.appendMessage(messageTask.id, { role: 'assistant', content: 'A Needle is in this saved message.' });
    const runTask = repository.create({ requestId: 'search-run-task', objective: 'Different task title' });
    repository.createRun(runTask.id, { requestId: 'search-run', objective: 'Find the SPECIAL-needle in a run' });
    const titleTask = repository.create({ requestId: 'search-title-task', objective: 'Saved Title Needle' });
    repository.appendMessage(titleTask.id, { role: 'assistant', content: 'Literal markers: %_.' });
    for (let index = 0; index < 70; index += 1) {
      repository.create({ requestId: `search-fill-${index}`, objective: `Unrelated record ${index}` });
    }

    assert.equal(repository.list().tasks.some((task) => [messageTask.id, runTask.id, titleTask.id].includes(task.id)), false,
      'the matching rows fall outside the ordinary unfiltered first fifty');
    const bySearch = repository.historyPage({ query: 'needle', limit: 2 });
    assert.equal(bySearch.hasMore, true, 'the matching title beyond this page remains available');
    const lastSearchPage = repository.historyPage({ query: 'needle', limit: 2, cursor: bySearch.nextCursor });
    assert.equal(lastSearchPage.hasMore, false);
    assert.deepEqual(new Set([...bySearch.tasks, ...lastSearchPage.tasks].map((task) => task.id)),
      new Set([messageTask.id, runTask.id, titleTask.id]), 'all three searchable fields contribute matches');
    assert.deepEqual(repository.historyPage({ query: '%_', limit: 10 }).tasks.map((task) => task.id), [titleTask.id],
      'search punctuation is treated as literal text');
  }, {
    clock: () => 1_700_000_000_000,
    idFactory: (() => { let sequence = 0; return () => `id_${String(++sequence).padStart(6, '0')}`; })(),
  });
});

test('history pages bind cursors to query, filter, limit, and a stable update-time fence', () => {
  let clock = 1_700_000_000_000;
  withRepository((repository) => {
    const created = Array.from({ length: 5 }, (_, index) => repository.create({
      requestId: `cursor-fence-${index}`, objective: `Cursor fence task ${index}`,
    }));
    const first = repository.historyPage({ limit: 1, query: 'cursor' });
    assert.equal(first.tasks.length, 1);
    assert.ok(first.nextCursor);
    assert.throws(() => repository.historyPage({ limit: 1, query: 'changed', cursor: first.nextCursor }), /cursor/);
    assert.throws(() => repository.historyPage({ limit: 1, query: 'cursor', filter: 'archived', cursor: first.nextCursor }), /cursor/);
    assert.throws(() => repository.historyPage({ limit: 2, query: 'cursor', cursor: first.nextCursor }), /cursor/);

    const changedAfterSnapshot = created.find((task) => task.id !== first.tasks[0]!.id)!;
    clock += 1_000;
    repository.rename(changedAfterSnapshot.id, 'Updated after cursor was issued');
    const insertedAfterSnapshot = repository.create({ requestId: 'cursor-fence-new', objective: 'New cursor history task' });
    const next = repository.historyPage({ limit: 1, query: 'cursor', cursor: first.nextCursor });
    assert.equal(next.tasks.some((task) => task.id === changedAfterSnapshot.id), false,
      'rows updated after the first page fence do not move into later pages');
    assert.equal(next.tasks.some((task) => task.id === insertedAfterSnapshot.id), false,
      'rows created after the first page fence do not enter later pages');
    assert.equal(new Set([first.tasks[0]!.id, ...next.tasks.map((task) => task.id)]).size, next.tasks.length + 1);
    assert.throws(() => repository.historyPage({ cursor: 'not-a-cursor' }), /cursor/);
    assert.throws(() => repository.historyPage({ limit: 51 }), /between 1 and 50/);
  }, { clock: () => clock });
});

test('server history filters include records beyond the ordinary first fifty tasks', () => {
  withRepository((repository) => {
    for (let index = 0; index < 60; index += 1) {
      const task = repository.create({ requestId: `filter-fill-${index}`, objective: `Filter fill ${index}` });
      if (index % 2 === 0) repository.archive(task.id, true);
    }
    const active = repository.create({ requestId: 'filtered-active', objective: 'Active history result' });
    repository.createRun(active.id, { requestId: 'filtered-active-run', objective: 'Active history result' });
    const archived = repository.historyPage({ filter: 'archived', query: 'Filter fill', limit: 50 });
    assert.equal(archived.tasks.length, 30);
    assert.ok(archived.tasks.every((task) => task.archived));
    assert.deepEqual(repository.historyPage({ filter: 'active' }).tasks.map((task) => task.id), [active.id]);
  });
});

test('atomic queue mutation rolls back task creation and continuation messages when the queue is full', () => {
  withRepository(repository => {
    repository.atomicQueueMutation(() => {
      for (let index = 0; index < 1_000; index += 1) {
        const requestId = `queue-capacity-${index}`;
        const task = repository.create({ requestId: `task-${requestId}`, objective: `Queued task ${index}` });
        repository.createQueuedRun(task.id, { requestId: `run-${requestId}`, objective: `Queued task ${index}` });
      }
    });

    const continuation = repository.create({ requestId: 'overflow-continuation-task', objective: 'Existing task' });
    assert.throws(() => repository.atomicQueueMutation(() => {
      repository.appendMessage(continuation.id, {
        requestId: 'overflow-continuation-message', role: 'user', content: 'Continue this task',
      });
      repository.createQueuedRun(continuation.id, {
        requestId: 'overflow-continuation-run', objective: 'Continue this task',
      });
    }), /queue is full/);
    assert.deepEqual(repository.get(continuation.id)?.messages.map(message => message.content), ['Existing task']);
    assert.deepEqual(repository.get(continuation.id)?.runs, []);

    let createdId: string | null = null;
    assert.throws(() => repository.atomicQueueMutation(() => {
      const task = repository.create({ requestId: 'overflow-new-task', objective: 'New task at capacity' });
      createdId = task.id;
      repository.createQueuedRun(task.id, {
        requestId: 'overflow-new-run', objective: 'New task at capacity',
      });
    }), /queue is full/);
    assert.ok(createdId);
    assert.equal(repository.get(createdId!), null, 'the new task and initial message roll back with queue admission');
  });
});

test('projection journaling stores root summaries only and ignores unrelated roots', () => {
  withRepository((repository) => {
    const task = repository.create({ requestId: 'create-root', objective });
    const run = repository.createRun(task.id, { requestId: 'run-root', objective });
    assert.equal(repository.recordProjection(task.id, projection(null)), null);
    const started = repository.recordProjection(task.id, projection({ root_task_id: 'other-root', state: 'running' }))!;
    assert.equal(started.runs[0]?.state, 'running');
    assert.equal(started.runs[0]?.rootTaskId, 'other-root');
    assert.equal(repository.recordProjection(task.id, projection({ root_task_id: 'new-unrelated-root', state: 'running' })), null);

    const secret = 'Bearer task-provider-secret-that-must-not-be-copied';
    const withUnrelatedPrivateData = projection({ root_task_id: 'other-root', state: 'running', task_revision: 2 }, {
      timeline: [{ at_ms: 1, text: secret }],
      observation: { token: secret } as unknown as UiProjection['observation'],
    });
    const stored = repository.recordProjection(task.id, withUnrelatedPrivateData)!;
    assert.equal(stored.runs[0]?.id, run.id);
    assert.equal(stored.runs[0]?.events.length, 2);
    assert.equal(stored.runs[0]?.events[1]?.type, 'root_updated');
    assert(!JSON.stringify(stored).includes(secret));

    const updated = repository.recordProjection(task.id, projection({
      root_task_id: 'other-root', state: 'completed', task_revision: 3, headline: objective,
      attempts_used: 1, attempts_max: 3,
    }))!;
    assert.equal(updated.runs[0]?.state, 'completed');
    assert.equal(updated.runs[0]?.events.length, 3);
    assert.equal(updated.runs[0]?.events[2]?.type, 'root_finished');
    assert.equal(updated.runs[0]?.events[2]?.seq, 3);
    assert.equal(repository.recordProjection(task.id, projection({
      root_task_id: 'other-root', state: 'completed', task_revision: 3, headline: objective,
      attempts_used: 1, attempts_max: 3,
    })), null, 'unchanged projections do not create duplicate events or UI updates');
  });
});

test('recovery interrupts queued and running runs idempotently and late failures cannot overwrite them', () => {
  withRepository((repository, databasePath) => {
    const task = repository.create({ requestId: 'create-recovery', objective });
    const queued = repository.createRun(task.id, { requestId: 'run-queued', objective });
    assert.equal(repository.recoverInterrupted(), 1);
    assert.equal(repository.recoverInterrupted(), 0);
    assert.equal(repository.markRunFailed(task.id, queued.id, 'dispatch_failed').state, 'interrupted');

    const second = repository.createRun(task.id, { requestId: 'run-after-recovery', objective });
    repository.recordProjection(task.id, projection({ root_task_id: 'active-root', state: 'running' }));
    assert.equal(repository.markRunFailed(task.id, second.id, 'dispatch_failed').state, 'running');
    repository.close();
    const reopened = new TaskRepository(databasePath);
    try {
      assert.equal(reopened.recoverInterrupted(), 1);
      assert.equal(reopened.markRunFailed(task.id, second.id, 'dispatch_failed').state, 'interrupted');
      const saved = reopened.get(task.id)!;
      assert.deepEqual(saved.runs.map((run) => run.state), ['interrupted', 'interrupted']);
      assert.equal(saved.runs[1]?.events.at(-1)?.type, 'interrupted');
      assert.equal(reopened.recoverInterrupted(), 0);
      assert.equal(reopened.archive(task.id, true).archived, true, 'an interrupted run can be archived');
      reopened.delete(task.id);
      assert.equal(reopened.get(task.id), null, 'retired interrupted history can be deleted');

      const nextTask = reopened.create({ requestId: 'create-next-session', objective: 'Next session task' });
      reopened.createRun(nextTask.id, { requestId: 'run-next-session', objective: 'Next session task' });
      assert.equal(reopened.recordProjection(nextTask.id, projection({ root_task_id: 'active-root', state: 'running' }))?.runs[0]?.rootTaskId,
        'active-root', 'fresh host sessions may reuse the same root identifier');
    } finally { reopened.close(); }
  });
});

test('message deduplication is scoped to one task and archive/delete preserve unfinished work', () => {
  withRepository((repository) => {
    const first = repository.create({ requestId: 'create-a', objective: 'First' });
    const second = repository.create({ requestId: 'create-b', objective: 'Second' });
    const message = repository.appendMessage(first.id, { requestId: 'message-1', role: 'assistant', content: 'Ready' });
    assert.equal(repository.appendMessage(first.id, { requestId: 'message-1', role: 'assistant', content: 'Ready' }).id, message.id);
    assert.throws(() => repository.appendMessage(second.id, { requestId: 'message-1', role: 'assistant', content: 'Ready' }), /already used/);

    repository.createRun(second.id, { requestId: 'run-queued', objective: 'Second' });
    assert.throws(() => repository.archive(second.id, true), /Active tasks/, 'queued tasks cannot be archived');
    repository.createRun(first.id, { requestId: 'run-active', objective: 'First' });
    repository.recordProjection(first.id, projection({ root_task_id: 'active-root', state: 'running' }));
    assert.throws(() => repository.delete(first.id), /Unfinished/);
    assert.throws(() => repository.archive(first.id, true), /Active tasks/, 'running tasks cannot be archived');
    assert.equal(repository.archive(first.id, false).archived, false);
    assert.equal(repository.rename(first.id, 'Renamed').title, 'Renamed');
  });
});

test('public metadata validation bounds input and rejects credential-shaped model fields', () => {
  withRepository((repository) => {
    const task = repository.create({ requestId: 'create-validation', objective });
    assert.throws(() => repository.create({ requestId: 'bad request id', objective }), /request identifier/);
    assert.throws(() => repository.create({ requestId: 'long-objective', objective: 'x'.repeat(16 * 1024 + 1) }), /objective/);
    assert.throws(() => repository.createRun(task.id, {
      requestId: 'run-secret', objective,
      model: { providerId: 'openai', providerLabel: 'OpenAI', modelId: 'gpt-x', modelLabel: 'GPT-X', api_key: 'secret' } as never,
    }), /model summary/);
    assert.throws(() => repository.list(51), /between 1 and 50/);
    assert.throws(() => repository.historyPage({ limit: 51 }), /between 1 and 50/);
    assert.throws(() => repository.historyPage({ query: 'x'.repeat(1025) }), /search query/);
    assert.throws(() => repository.historyPage({ filter: 'unknown' }), /filter/);
  });
});
