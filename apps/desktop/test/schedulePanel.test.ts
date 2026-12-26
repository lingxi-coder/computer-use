/// <reference path="../src/renderer/env.d.ts" />

import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ScheduleTriggerHistoryEntry } from '@computer-use/desktop-api';
import { SchedulePanel, scheduleRecurrenceSummary, scheduleTriggerLabel, type SchedulePanelApi } from '../src/renderer/SchedulePanel.js';

const api: SchedulePanelApi = {
  async scheduleSnapshot() { return { available: false, dispatchPaused: false, schedules: [], workflowVersions: [], triggers: [], reason: null }; },
  async createSchedule() { throw new Error('unused'); },
  async previewSchedule() { return []; },
  async setScheduleActive() { throw new Error('unused'); },
  async scheduleHistory() { return []; },
  async resumeScheduleDispatch() {},
  onSchedules() { return () => undefined; },
};

test('schedule summaries cover once, interval, daily, and weekly recurrence types', () => {
  assert.match(scheduleRecurrenceSummary({ kind: 'once', atMs: Date.parse('2026-10-12T16:00:00Z') }), /^Once · /);
  assert.match(scheduleRecurrenceSummary({ kind: 'interval', everyMs: 3_600_000, anchorMs: 0 }), /^Every 60 minutes · starts /);
  assert.equal(scheduleRecurrenceSummary({ kind: 'daily', time: { hour: 9, minute: 5 }, timeZone: 'Asia/Shanghai' }), 'Daily at 09:05 · Asia/Shanghai');
  assert.equal(scheduleRecurrenceSummary({ kind: 'weekly', weekdays: [1, 5], time: { hour: 17, minute: 30 }, timeZone: 'America/Los_Angeles' }), 'Mon, Fri at 17:30 · America/Los_Angeles');
});

test('trigger history distinguishes pending from settled outcomes', () => {
  const pending: ScheduleTriggerHistoryEntry = {
    scheduleId: 'schedule-one', scheduleVersion: 1, workflowId: 'workflow-one', workflowVersion: 2,
    fireTimeMs: 10, triggerKey: 'schedule-one:1:10', claimedAtMs: 9,
    disposition: 'ready', outcome: null, settledAtMs: null,
  };
  assert.equal(scheduleTriggerLabel(pending), 'Pending');
  assert.equal(scheduleTriggerLabel({ ...pending, outcome: 'workflow_active' }), 'workflow_active');
});

test('schedule editor server render exposes accessible recurrence, preview, and history controls', () => {
  const html = renderToStaticMarkup(createElement(SchedulePanel, { api }));
  assert.match(html, /aria-label="Schedules"/);
  assert.match(html, /New schedule/);
  assert.match(html, /Schedules could not be loaded|No published workflow versions/);
  assert.match(html, /Trigger history/);
  assert.match(html, /Refresh history/);
});

