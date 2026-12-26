import assert from 'node:assert/strict';
import test from 'node:test';
import type { ScheduleDefinition, ScheduleOccurrence, ScheduleSnapshot } from '@computer-use/desktop-api';
import type { WorkflowVersionRecord } from '../src/main/workflows/store.js';
import { registerScheduleIpc } from '../src/main/scheduling/scheduleIpc.js';
import type { ScheduleServiceSnapshot } from '../src/main/scheduling/service.js';
import type { ScheduleDefinition as InternalSchedule } from '../src/main/scheduling/scheduleEngine.js';
import type { IpcEventLike, IpcMainLike } from '../src/main/ipc.js';
import { Channels } from '../src/shared/channels.js';

const trusted = { files: ['/app/out/renderer/index.html'] };
const good: IpcEventLike = { senderFrame: { url: 'file:///app/out/renderer/index.html' } };
const evil: IpcEventLike = { senderFrame: { url: 'https://example.invalid/' } };
const digest = 'a'.repeat(64);

function version(id: string, versionNumber: number, eligible: boolean): WorkflowVersionRecord {
  return {
    workflowId: id,
    version: versionNumber,
    createdAt: 1_000,
    definition: { id, version: versionNumber, parameters: {}, outputs: {}, steps: [], limits: {} },
    workflowDigest: digest,
    registryDigest: digest,
    validation: { status: 'valid', workflowDigest: digest, registryDigest: digest },
    testRun: { status: 'passed', runId: 'test-run', workflowDigest: digest, registryDigest: digest },
    ...(eligible ? { executionBinding: { draftRevision: 1, parametersDigest: digest, contextDigest: digest }, executionParameters: {} } : {}),
  } as unknown as WorkflowVersionRecord;
}

function fixture() {
  const handlers = new Map<string, (event: IpcEventLike, ...args: unknown[]) => unknown>();
  const ipc: IpcMainLike = {
    handle(channel, listener) { handlers.set(channel, listener); },
    removeHandler(channel) { handlers.delete(channel); },
  };
  const schedules: InternalSchedule[] = [];
  const versions = [version('certified-workflow', 3, true), version('uncertified-workflow', 1, false)];
  const history = [{
    schedule_id: 'schedule-one', schedule_version: 1, workflow_id: 'certified-workflow', workflow_version: 3,
    fire_time_ms: 2_000, trigger_key: 'schedule-one:1:2000', claimed_at_ms: 1_990,
    disposition: 'ready' as const, outcome: 'fired' as const, settled_at_ms: 2_010,
  }];
  let paused = false;
  let resumes = 0;
  let changed: ScheduleSnapshot | null = null;
  const service = {
    snapshot: (): ScheduleServiceSnapshot => ({ started: true, suspended: false, closed: false, tickInFlight: false, lastTimerError: null }),
    list: () => structuredClone(schedules),
    async activate(value: unknown) { schedules.push(value as InternalSchedule); return structuredClone(value as InternalSchedule); },
    async setActive(id: string, active: boolean) {
      const current = schedules.find(item => item.id === id);
      assert.ok(current);
      if (!current) throw new Error('missing');
      const next = { ...current, version: current.version + 1, active };
      schedules[schedules.indexOf(current)] = next;
      return structuredClone(next);
    },
    async triggerHistory(scheduleId?: string, limit = 100) {
      return history.filter(item => scheduleId === undefined || item.schedule_id === scheduleId).slice(0, limit);
    },
  };
  const registration = registerScheduleIpc(ipc, trusted, service, {
    listAllVersions: () => versions,
  }, {
    validateScheduledVersion(id, selectedVersion) {
      if (!versions.some(item => item.workflowId === id && item.version === selectedVersion && item.executionBinding && item.executionParameters)) {
        throw new Error('This published workflow is not certified for the current environment.');
      }
    },
  }, {
    isDispatchPaused: () => paused,
    async onResumeDispatch() { resumes++; paused = false; },
    changed: (snapshot) => { changed = snapshot; },
    now: () => 1_000,
  });
  return {
    handlers, schedules, history, registration,
    setPaused(value: boolean) { paused = value; },
    resumes: () => resumes,
    changed: () => changed,
  };
}

test('schedule IPC exposes only certified published versions and never returns their parameters', async () => {
  const f = fixture();
  try {
    const snapshot = await f.handlers.get(Channels.scheduleSnapshot)!(good) as ScheduleSnapshot;
    assert.deepEqual(snapshot.workflowVersions.map(item => [item.workflowId, item.version]), [['certified-workflow', 3]]);
    assert.equal('executionParameters' in snapshot.workflowVersions[0]!, false);
    assert.deepEqual(snapshot.triggers.map(item => item.outcome), ['fired']);
  } finally { f.registration.unregister(); }
});

test('schedule preview and create pin one certified immutable version', async () => {
  const f = fixture();
  try {
    const request = {
      workflowId: 'certified-workflow', workflowVersion: 3,
      recurrence: { kind: 'once', atMs: 3_000 },
    };
    const preview = await f.handlers.get(Channels.previewSchedule)!(good, request) as ScheduleOccurrence[];
    assert.deepEqual(preview.map(item => [item.workflowId, item.workflowVersion, item.fireTimeMs]), [['certified-workflow', 3, 3_000]]);
    assert.equal(f.schedules.length, 0, 'preview has no persistence or execution side effect');
    const created = await f.handlers.get(Channels.createSchedule)!(good, request) as ScheduleDefinition;
    assert.equal(created.workflowId, 'certified-workflow');
    assert.equal(created.workflowVersion, 3);
    assert.equal(created.active, true);
    assert.match(created.id, /^[0-9a-f-]{36}$/i);
    assert.equal(f.schedules.length, 1);
    assert.equal((f.changed() as ScheduleSnapshot | null)?.schedules.length, 1);
  } finally { f.registration.unregister(); }
});

test('schedule IPC rejects untrusted senders, extra fields, and uncertified versions before storage', async () => {
  const f = fixture();
  try {
    assert.throws(() => f.handlers.get(Channels.scheduleSnapshot)!(evil), /untrusted/);
    const create = f.handlers.get(Channels.createSchedule)!;
    await assert.rejects(Promise.resolve(create(good, { workflowId: 'certified-workflow', workflowVersion: 3, recurrence: { kind: 'once', atMs: 3_000 }, model: 'renderer-choice' })), /Invalid schedule request/);
    await assert.rejects(Promise.resolve(create(good, {
      workflowId: 'uncertified-workflow', workflowVersion: 1, recurrence: { kind: 'once', atMs: 3_000 },
    })), /not certified/);
    assert.equal(f.schedules.length, 0);
  } finally { f.registration.unregister(); }
});

test('only explicit resume clears the Main schedule-stop latch; schedule toggles do not resume it', async () => {
  const f = fixture();
  try {
    const created = await f.handlers.get(Channels.createSchedule)!(good, {
      workflowId: 'certified-workflow', workflowVersion: 3, recurrence: { kind: 'once', atMs: 3_000 },
    }) as ScheduleDefinition;
    await assert.rejects(Promise.resolve(f.handlers.get(Channels.resumeScheduleDispatch)!(good)), /not paused/);
    assert.equal(f.resumes(), 0);
    f.setPaused(true);
    await f.handlers.get(Channels.setScheduleActive)!(good, created.id, false);
    assert.equal(f.resumes(), 0);
    await f.handlers.get(Channels.resumeScheduleDispatch)!(good);
    assert.equal(f.resumes(), 1);
    assert.equal((f.changed() as ScheduleSnapshot | null)?.dispatchPaused, false);
  } finally { f.registration.unregister(); }
});

test('schedule history validates bounded filters', async () => {
  const f = fixture();
  try {
    const rows = await f.handlers.get(Channels.scheduleHistory)!(good, 'schedule-one', 1) as ScheduleSnapshot['triggers'];
    assert.equal(rows.length, 1);
    assert.throws(() => f.handlers.get(Channels.scheduleHistory)!(good, undefined, 101), /history limit/);
  } finally { f.registration.unregister(); }
});

