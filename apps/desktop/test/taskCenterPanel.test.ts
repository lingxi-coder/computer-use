/// <reference path="../src/renderer/env.d.ts" />

import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { TaskRecord, TaskCenterSnapshot, TaskHistorySummary } from '@computer-use/desktop-api';
import { decideHistorySnapshotUpdate, filterTaskHistory, taskIsActive, taskState, TaskCenterPanel } from '../src/renderer/TaskCenterPanel.js';

const now = Date.now();

function task(overrides: Partial<TaskRecord> & Pick<TaskRecord, 'id' | 'title'>): TaskRecord {
  const { id, title, createdAt, updatedAt, archived, messages, runs } = overrides;
  return {
    ...overrides,
    id,
    title,
    createdAt: createdAt ?? now - 5_000,
    updatedAt: updatedAt ?? now,
    archived: archived ?? false,
    messages: messages ?? [{ id: `${id}:message`, role: 'user', content: `Message for ${title}`, createdAt: now - 2_000 }],
    runs: runs ?? [{
      id: `${id}:run`, rootTaskId: `${id}:root`, state: 'running',
      objective: `Objective for ${title}`, createdAt: now - 4_000, updatedAt: now,
      model: { providerId: 'openai', providerLabel: 'OpenAI', modelId: 'gpt-test', modelLabel: 'GPT Test' },
      events: [{
        id: `${id}:event`, seq: 1, type: 'root_started', createdAt: now - 3_000,
        data: { rootTaskId: `${id}:root`, state: 'running', headline: 'Working', rootEpoch: 1, taskRevision: 1, attemptsUsed: 1, attemptsMax: 4 },
      }],
    }],
  };
}

function summary(record: TaskRecord): TaskHistorySummary {
  const latest = record.runs.at(-1);
  const message = record.messages.at(-1)?.content;
  return {
    id: record.id,
    title: record.title,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    archived: record.archived,
    preview: message ?? latest?.objective ?? record.title,
    runsCount: record.runs.length,
    latestRun: latest ? {
      state: latest.state,
      createdAt: latest.createdAt,
      updatedAt: latest.updatedAt,
      objectivePreview: latest.objective,
      model: latest.model,
    } : null,
  };
}

test('task history filters by activity, completion, archive and searchable content', () => {
  const active = task({ id: 'active', title: 'Current task' });
  const completed = task({ id: 'completed', title: 'Finished task', runs: [{
    ...task({ id: 'completed-inner', title: 'Finished task' }).runs[0]!, state: 'completed',
  }] });
  const archived = task({ id: 'archived', title: 'Old task', archived: true });
  const tasks = [active, completed, archived];

  assert.deepEqual(filterTaskHistory(tasks, 'active', '').map((item) => item.id), ['active']);
  assert.deepEqual(filterTaskHistory(tasks, 'completed', '').map((item) => item.id), ['completed']);
  assert.deepEqual(filterTaskHistory(tasks, 'archived', '').map((item) => item.id), ['archived']);
  assert.deepEqual(filterTaskHistory(tasks, 'all', '  original request '), []);
  assert.deepEqual(filterTaskHistory(tasks, 'all', 'objective for finished').map((item) => item.id), ['completed']);
  assert.equal(taskState(archived).label, 'Archived');
});

test('the active task id locks its row even before a root run id exists', () => {
  const queued = task({ id: 'queued-task', title: 'Waiting to launch', runs: [{
    ...task({ id: 'queued-inner', title: 'Waiting to launch' }).runs[0]!, rootTaskId: null, state: 'queued',
  }] });
  const completed = task({ id: 'completed-task', title: 'Finished', runs: [{
    ...task({ id: 'completed-inner', title: 'Finished' }).runs[0]!, state: 'completed',
  }] });

  assert.equal(taskIsActive(queued, 'queued-task'), true);
  assert.equal(taskIsActive(completed, null), false);
});

test('history status uses the last run when creation timestamps tie', () => {
  const first = task({ id: 'first-run', title: 'Same timestamp' }).runs[0]!;
  const second = { ...task({ id: 'second-run', title: 'Same timestamp' }).runs[0]!, state: 'queued' as const };
  assert.equal(taskState(task({ id: 'same-time-runs', title: 'Same timestamp', runs: [first, second] })).label, 'Queued');
});

test('live history updates preserve the cursor snapshot after load more, while a single page refreshes', () => {
  const loadedPages = {
    key: 'all\u0000',
    loadedMore: true,
    page: { activeTaskId: null, tasks: [], nextCursor: 'tail-cursor-from-original-snapshot', hasMore: true },
  };
  const frozen = decideHistorySnapshotUpdate(loadedPages, 'all\u0000');
  assert.equal(frozen.refreshFirstPage, false);
  assert.equal(frozen.showRefreshNotice, true);
  assert.equal(frozen.preserve?.page.nextCursor, loadedPages.page.nextCursor,
    'live updates leave the loaded result and its exact tail cursor untouched');

  const firstPage = decideHistorySnapshotUpdate({ ...loadedPages, loadedMore: false }, 'all\u0000');
  assert.equal(firstPage.refreshFirstPage, true);
  assert.equal(firstPage.preserve, null);
  assert.equal(firstPage.showRefreshNotice, false);

  const queryChanged = decideHistorySnapshotUpdate(loadedPages, 'active\u0000');
  assert.equal(queryChanged.refreshFirstPage, true);
  assert.equal(queryChanged.preserve, null);
});

test('task center server rendering keeps history, filters, composer and progress disclosure available', () => {
  const renderedTask = task({ id: 'rendered', title: 'Turn off Daily picks' });
  const snapshot: TaskCenterSnapshot = { activeTaskId: 'rendered', tasks: [summary(renderedTask)] };
  const html = renderToStaticMarkup(createElement(TaskCenterPanel, {
    snapshot,
    loadError: null,
    loadTaskHistory: async () => ({ ...snapshot, nextCursor: null, hasMore: false }),
    loadTask: async (id: string) => id === renderedTask.id ? renderedTask : null,
    renameTask: async () => undefined,
    archiveTask: async () => undefined,
    deleteTask: async () => undefined,
    enqueueContinuation: async () => undefined,
    canCreateFromHistory: true,
    activeRootTaskId: 'rendered:root',
    liveRunInspector: createElement('div', null, 'Current live run'),
    composer: createElement('div', null, 'Existing model and task controls'),
  }));

  assert.match(html, /Task history/);
  assert.match(html, /Search task history/);
  assert.match(html, /Completed/);
  assert.match(html, /Turn off Daily picks/);
  assert.match(html, /Continue this task with a new instruction/);
  assert.match(html, /Continue in queue/);
  assert.match(html, /previous request is not replayed/);
  assert.doesNotMatch(html, /Use as new task/);
  assert.match(html, /Task conversation/);
  assert.match(html, /<section class="task-center-conversation"/);
  assert.doesNotMatch(html, /<main/);
  assert.match(html, /role="listitem"><button type="button"/);
  assert.doesNotMatch(html, /<button[^>]*role="listitem"/);
  assert.match(html, /<details class="task-center-inspector" aria-label="Task progress and details"/);
  assert.match(html, /<summary class="task-center-inspector-summary"><span>Progress and details<\/span>/);
  assert.match(html, /Current live run/);
  assert.match(html, /Existing model and task controls/);
  assert.doesNotMatch(html, /schedule|workflow automation/i);
});

test('first-use task center keeps its empty prompt compact and composer controls in the panel', () => {
  const html = renderToStaticMarkup(createElement(TaskCenterPanel, {
    snapshot: { activeTaskId: null, tasks: [] },
    loadError: null,
    loadTaskHistory: async () => ({ activeTaskId: null, tasks: [], nextCursor: null, hasMore: false }),
    loadTask: async () => null,
    renameTask: async () => undefined,
    archiveTask: async () => undefined,
    deleteTask: async () => undefined,
    enqueueContinuation: async () => undefined,
    canCreateFromHistory: true,
    activeRootTaskId: null,
    liveRunInspector: createElement('p', null, 'No task is running.'),
    composer: createElement('div', null,
      createElement('textarea', { 'aria-label': 'Task' }),
      createElement('button', { type: 'button' }, 'Start')),
  }));

  assert.match(html, /data-empty="true"/);
  assert.match(html, /task-center-message-scroll is-empty/);
  assert.match(html, /<h2>New task<\/h2>/);
  assert.match(html, /Start a task with the current model and scope controls below/);
  assert.doesNotMatch(html, /Start with a task/);
  assert.doesNotMatch(html, /Creates a separate task in history/);
  assert.match(html, /aria-label="Task"/);
  assert.match(html, />Start<\/button>/);
});
