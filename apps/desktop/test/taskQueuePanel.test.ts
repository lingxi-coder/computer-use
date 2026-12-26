import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { ProductTaskQueueSnapshot } from '@computer-use/desktop-api';
import { TaskQueuePanel } from '../src/renderer/TaskQueuePanel.js';

const snapshot: ProductTaskQueueSnapshot = {
  paused: true,
  reason: 'resume_required',
  active: { taskId: 'task-active', run: {
    id: 'run-active', rootTaskId: null, state: 'dispatching', objective: 'Active request', createdAt: 1, updatedAt: 1,
    model: null, events: [],
  } },
  queued: [{ taskId: 'task-queued', run: {
    id: 'run-queued', rootTaskId: null, state: 'queued', objective: 'Next request', createdAt: 2, updatedAt: 2,
    model: null, events: [],
  } }],
};

test('queue panel shows pause reason, dispatch, waiting request, and explicit controls', () => {
  const html = renderToStaticMarkup(createElement(TaskQueuePanel, {
    snapshot,
    loadError: null,
    reload: async () => snapshot,
    pause: async () => {},
    resume: async () => {},
    cancel: async () => {},
  }));

  assert.match(html, /Paused · resume_required/);
  assert.match(html, /Active dispatch/);
  assert.match(html, /Active request/);
  assert.match(html, /Next request/);
  assert.match(html, /Resume queue/);
  assert.match(html, /Cancel/);
  assert.match(html, /aria-label="Cancel queued task run-queued"/);
});

test('queue panel reports an unavailable snapshot instead of presenting a fabricated empty queue', () => {
  const html = renderToStaticMarkup(createElement(TaskQueuePanel, {
    snapshot: null,
    loadError: 'Queue status could not be loaded.',
    reload: async () => snapshot,
    pause: async () => {},
    resume: async () => {},
    cancel: async () => {},
  }));

  assert.match(html, /Queue status could not be loaded/);
  assert.doesNotMatch(html, /No queued tasks/);
});
