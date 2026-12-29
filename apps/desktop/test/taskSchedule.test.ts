import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ScheduleEngine,
  type ScheduleDefinition,
  type ScheduleDispatchAcknowledgement,
  type ScheduleStore,
  type ScheduleTriggerClaim,
  previewSchedule,
  validateSchedule,
} from '../src/main/scheduling/scheduleEngine.js';
import { SQLiteScheduleStore } from '../src/main/scheduling/durableScheduleStore.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

class MemoryScheduleStore implements ScheduleStore {
  readonly schedules = new Map<string, ScheduleDefinition>();
  readonly claims = new Map<string, ScheduleTriggerClaim>();
  readonly outcomes = new Map<string, { outcome: string; settled_at_ms: number }>();
  async listSchedules(): Promise<ScheduleDefinition[]> { return [...this.schedules.values()].map((schedule) => structuredClone(schedule)); }
  async saveSchedule(schedule: ScheduleDefinition): Promise<void> { this.schedules.set(schedule.id, structuredClone(schedule)); }
  async claimTrigger(claim: ScheduleTriggerClaim): Promise<boolean> {
    if (this.claims.has(claim.trigger_key)) return false;
    this.claims.set(claim.trigger_key, structuredClone(claim));
    return true;
  }
  async settleTrigger(triggerKey: string, outcome: 'fired' | 'missed' | 'workflow_active' | 'dispatch_failed' | 'stale', settledAtMs: number): Promise<void> {
    this.outcomes.set(triggerKey, { outcome, settled_at_ms: settledAtMs });
  }
}

function intervalSchedule(patch: Partial<ScheduleDefinition> = {}): ScheduleDefinition {
  return {
    id: 'schedule-a', version: 1, workflow_id: 'workflow-a', workflow_version: 7, active: true,
    recurrence: { kind: 'interval', every_ms: 60_000, anchor_ms: 1_000_000 },
    ...patch,
  };
}

function engine(options: {
  store?: MemoryScheduleStore;
  now?: () => number;
  active?: (workflowId: string) => boolean | Promise<boolean>;
  onFire?: (key: string, isCurrent: () => boolean) => ScheduleDispatchAcknowledgement | Promise<ScheduleDispatchAcknowledgement>;
  maxLateness?: number;
} = {}) {
  const store = options.store ?? new MemoryScheduleStore();
  const fired: string[] = [];
  const instance = new ScheduleEngine({
    store,
    now: options.now ?? (() => 1_000_000),
    isWorkflowActive: options.active ?? (() => false),
    onFire: (occurrence, isCurrent) => {
      if (options.onFire) return options.onFire(occurrence.trigger_key, isCurrent);
      if (!isCurrent()) return 'stale';
      fired.push(occurrence.trigger_key);
      return 'accepted';
    },
    ...(options.maxLateness === undefined ? {} : { max_lateness_ms: options.maxLateness }),
  });
  return { instance, store, fired };
}

test('schedule validation bounds ids, versions, intervals, time zones, and weekly days', () => {
  assert.throws(() => validateSchedule({ ...intervalSchedule(), id: 'bad id' }));
  assert.throws(() => validateSchedule({ ...intervalSchedule(), version: 0 }));
  assert.throws(() => validateSchedule({ ...intervalSchedule(), workflow_version: 0 }));
  assert.throws(() => validateSchedule({ ...intervalSchedule(), recurrence: { kind: 'interval', every_ms: 1, anchor_ms: 1_000_000 } }));
  assert.throws(() => validateSchedule({ ...intervalSchedule(), recurrence: { kind: 'daily', time: { hour: 25, minute: 0 }, time_zone: 'UTC' } }));
  assert.throws(() => validateSchedule({ ...intervalSchedule(), recurrence: { kind: 'weekly', weekdays: [0, 0], time: { hour: 9, minute: 0 }, time_zone: 'UTC' } }));
  assert.throws(() => validateSchedule({ ...intervalSchedule(), recurrence: { kind: 'daily', time: { hour: 9, minute: 0 }, time_zone: 'Mars/Olympus' } }));
});

test('interval previews return the next three stable fire times', () => {
  const schedule = intervalSchedule();
  const preview = previewSchedule(schedule, 1_000_001);
  assert.deepEqual(preview.map((item) => item.fire_time_ms), [1_060_000, 1_120_000, 1_180_000]);
  assert.deepEqual(preview.map((item) => item.trigger_key), [
    'schedule-a:1:1060000', 'schedule-a:1:1120000', 'schedule-a:1:1180000',
  ]);
});

test('recurring previews begin at a future start date beyond the scan window', () => {
  const recurrence = {
    start_date: '2029-01-01', time: { hour: 9, minute: 0 }, time_zone: 'Asia/Shanghai',
  };
  const after = Date.parse('2026-01-02T12:00:00Z');
  const daily = intervalSchedule({ recurrence: { ...recurrence, kind: 'daily' } });
  const weekly = intervalSchedule({ recurrence: { ...recurrence, kind: 'weekly', weekdays: [2] } });
  assert.deepEqual(previewSchedule(daily, after).map((item) => item.fire_time_ms), [
    Date.parse('2029-01-01T01:00:00Z'), Date.parse('2029-01-02T01:00:00Z'), Date.parse('2029-01-03T01:00:00Z'),
  ]);
  assert.deepEqual(previewSchedule(weekly, after).map((item) => item.fire_time_ms), [
    Date.parse('2029-01-02T01:00:00Z'), Date.parse('2029-01-09T01:00:00Z'), Date.parse('2029-01-16T01:00:00Z'),
  ]);
});

test('daily schedules skip nonexistent DST wall times', () => {
  const schedule: ScheduleDefinition = {
    id: 'spring-daily', version: 4, workflow_id: 'workflow-a', workflow_version: 2, active: true,
    recurrence: { kind: 'daily', time: { hour: 2, minute: 30 }, time_zone: 'America/Los_Angeles' },
  };
  const preview = previewSchedule(schedule, Date.parse('2026-03-07T12:00:00Z'));
  assert.deepEqual(preview.map((item) => item.fire_time_ms), [
    Date.parse('2026-03-09T09:30:00Z'),
    Date.parse('2026-03-10T09:30:00Z'),
    Date.parse('2026-03-11T09:30:00Z'),
  ]);
});

test('repeated DST wall times produce exactly one earlier-offset occurrence', () => {
  const schedule: ScheduleDefinition = {
    id: 'fall-daily', version: 1, workflow_id: 'workflow-a', workflow_version: 2, active: true,
    recurrence: { kind: 'daily', time: { hour: 1, minute: 30 }, time_zone: 'America/Los_Angeles' },
  };
  const preview = previewSchedule(schedule, Date.parse('2026-10-31T12:00:00Z'));
  assert.equal(preview[0]?.fire_time_ms, Date.parse('2026-11-01T08:30:00Z'));
  assert.deepEqual(preview.map((item) => item.fire_time_ms), [
    Date.parse('2026-11-01T08:30:00Z'),
    Date.parse('2026-11-02T09:30:00Z'),
    Date.parse('2026-11-03T09:30:00Z'),
  ]);
});

test('weekly previews obey local weekdays and time zones', () => {
  const schedule: ScheduleDefinition = {
    id: 'weekly', version: 2, workflow_id: 'workflow-a', workflow_version: 9, active: true,
    recurrence: { kind: 'weekly', weekdays: [1, 3], time: { hour: 9, minute: 0 }, time_zone: 'America/Los_Angeles' },
  };
  const preview = previewSchedule(schedule, Date.parse('2026-10-10T12:00:00Z'));
  assert.deepEqual(preview.map((item) => item.fire_time_ms), [
    Date.parse('2026-10-12T16:00:00Z'),
    Date.parse('2026-10-14T16:00:00Z'),
    Date.parse('2026-10-19T16:00:00Z'),
  ]);
});

test('missed interval occurrences are claimed once and never burst after a long pause', async () => {
  const start = 1_000_000;
  let now = start + 30 * 60_000 + 30_000;
  const f = engine({ now: () => now, maxLateness: 20_000 });
  await f.instance.activate(intervalSchedule());
  const first = await f.instance.tick();
  assert.equal(first.length, 1);
  assert.equal(first[0]?.status, 'missed');
  assert.deepEqual(f.fired, []);

  now += 4 * 60 * 60_000;
  const resumed = await f.instance.tick();
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0]?.status, 'missed');
  assert.equal(f.store.claims.size, 2);
  assert.deepEqual(f.fired, []);
});

test('active workflows consume the occurrence without overlapping execution', async () => {
  const f = engine({ active: (workflowId) => workflowId === 'workflow-a' });
  await f.instance.activate(intervalSchedule());
  const result = await f.instance.tick();
  assert.equal(result[0]?.status, 'workflow_active');
  assert.equal(f.store.claims.get('schedule-a:1:1000000')?.disposition, 'workflow_active');
  assert.deepEqual(f.fired, []);
});

test('persisted claims deduplicate fire time across scheduler restarts', async () => {
  const store = new MemoryScheduleStore();
  await store.saveSchedule(intervalSchedule());
  let now = 999_999;
  const first = engine({ store, now: () => now });
  await first.instance.initialize();
  now = 1_000_000;
  assert.equal((await first.instance.tick())[0]?.status, 'fired');

  const restarted = engine({ store, now: () => now });
  await restarted.instance.initialize();
  assert.equal((await restarted.instance.tick())[0]?.status, 'duplicate');
  assert.equal(first.fired.length, 1);
  assert.equal(restarted.fired.length, 0);
});

test('new schedule versions produce independent durable trigger identities', async () => {
  const store = new MemoryScheduleStore();
  const first = engine({ store });
  await first.instance.activate(intervalSchedule());
  assert.equal((await first.instance.tick())[0]?.status, 'fired');
  await first.instance.activate(intervalSchedule({ version: 2 }));
  assert.equal((await first.instance.tick())[0]?.status, 'fired');
  assert(store.claims.has('schedule-a:1:1000000'));
  assert(store.claims.has('schedule-a:2:1000000'));
});

test('one-shot schedules deactivate after a durable trigger claim', async () => {
  const f = engine({ now: () => 1_000_000 });
  await f.instance.activate({
    id: 'once', version: 1, workflow_id: 'workflow-a', workflow_version: 3, active: true,
    recurrence: { kind: 'once', at_ms: 1_000_000 },
  });
  assert.equal((await f.instance.tick())[0]?.status, 'fired');
  assert.equal(f.instance.list()[0]?.active, false);
  assert.equal(f.instance.list()[0]?.version, 2);
  assert.deepEqual(await f.instance.tick(), []);
});

test('a one-shot with an unsettled durable claim is consumed after restart without replay', async () => {
  const store = new MemoryScheduleStore();
  const schedule: ScheduleDefinition = {
    id: 'once-crash', version: 1, workflow_id: 'workflow-a', workflow_version: 2, active: true,
    recurrence: { kind: 'once', at_ms: 1_000_000 },
  };
  await store.saveSchedule(schedule);
  store.claims.set('once-crash:1:1000000', {
    schedule_id: schedule.id, schedule_version: schedule.version,
    workflow_id: schedule.workflow_id, workflow_version: schedule.workflow_version,
    fire_time_ms: 1_000_000, trigger_key: 'once-crash:1:1000000',
    claimed_at_ms: 999_999, disposition: 'ready',
  });
  const f = engine({ store, now: () => 1_000_000 });
  await f.instance.initialize();
  const result = await f.instance.tick();
  assert.equal(result[0]?.status, 'duplicate');
  assert.equal(f.instance.list()[0]?.active, false);
  assert.equal(f.instance.list()[0]?.version, 2);
  assert.deepEqual(f.fired, []);
});

test('activation rejects stale versions and pause/resume advances the version', async () => {
  const f = engine();
  await f.instance.activate(intervalSchedule());
  await assert.rejects(f.instance.activate(intervalSchedule()));
  const paused = await f.instance.setActive('schedule-a', false);
  assert.equal(paused.version, 2);
  assert.equal(paused.active, false);
  const resumed = await f.instance.setActive('schedule-a', true);
  assert.equal(resumed.version, 3);
  assert.equal(resumed.active, true);
});

test('restart skips due once and interval entries that were already due at initialization', async () => {
  const store = new MemoryScheduleStore();
  const now = 1_000_000;
  await store.saveSchedule({
    id: 'once-missed', version: 1, workflow_id: 'workflow-a', workflow_version: 7, active: true,
    recurrence: { kind: 'once', at_ms: now - 20_000 },
  });
  await store.saveSchedule({
    id: 'interval-missed', version: 1, workflow_id: 'workflow-a', workflow_version: 8, active: true,
    recurrence: { kind: 'interval', every_ms: 60_000, anchor_ms: now - 20_000 },
  });
  const f = engine({ store, now: () => now, maxLateness: 60_000 });
  await f.instance.initialize();
  const result = await f.instance.tick();
  assert.deepEqual(result.map((item) => item.status), ['missed', 'missed']);
  assert.deepEqual(f.fired, []);
  assert.equal(f.instance.list().find((schedule) => schedule.id === 'once-missed')?.active, false);
  assert.deepEqual([...store.outcomes.values()].map((item) => item.outcome), ['missed', 'missed']);
});

test('concurrent tick calls share one serialized pass', async () => {
  let activeResolved!: (active: boolean) => void;
  const activeResult = new Promise<boolean>((resolve) => { activeResolved = resolve; });
  const f = engine({ active: () => activeResult });
  await f.instance.activate(intervalSchedule());
  const first = f.instance.tick();
  const second = f.instance.tick();
  assert.equal(first, second);
  activeResolved(false);
  const results = await first;
  assert.equal(results.length, 1);
  assert.equal(f.fired.length, 1);
});

test('pause while the asynchronous workflow check is pending prevents the claim and fire', async () => {
  let activeResolved!: (active: boolean) => void;
  const activeResult = new Promise<boolean>((resolve) => { activeResolved = resolve; });
  const f = engine({ active: () => activeResult });
  await f.instance.activate(intervalSchedule());
  const ticking = f.instance.tick();
  const paused = await f.instance.setActive('schedule-a', false);
  assert.equal(paused.active, false);
  activeResolved(false);
  const result = await ticking;
  assert.equal(result[0]?.status, 'stale');
  assert.equal(f.store.claims.size, 0);
  assert.deepEqual(f.fired, []);
});

test('a later disable does not rewrite an accepted workflow reservation as stale', async () => {
  let allowDispatch!: () => void;
  let enteredDispatch!: () => void;
  const dispatchGate = new Promise<void>((resolve) => { allowDispatch = resolve; });
  const dispatchEntered = new Promise<void>((resolve) => { enteredDispatch = resolve; });
  let reserved = false;
  const f = engine({ onFire: async (_key, isCurrent) => {
    if (!isCurrent()) return 'stale';
    reserved = true;
    enteredDispatch();
    await dispatchGate;
    return 'accepted';
  } });
  await f.instance.activate(intervalSchedule());
  const ticking = f.instance.tick();
  await dispatchEntered;
  assert.equal(reserved, true);
  await f.instance.setActive('schedule-a', false);
  allowDispatch();
  const result = await ticking;
  assert.equal(result[0]?.status, 'fired');
  assert.equal(f.store.outcomes.get('schedule-a:1:1000000')?.outcome, 'fired');
});

test('disable during durable claim prevents admission before the workflow slot is reserved', async () => {
  let releaseClaim!: () => void;
  let claimEntered!: () => void;
  const claimGate = new Promise<void>((resolve) => { releaseClaim = resolve; });
  const entered = new Promise<void>((resolve) => { claimEntered = resolve; });
  const f = engine();
  await f.instance.activate(intervalSchedule());
  const claimNormally = f.store.claimTrigger.bind(f.store);
  f.store.claimTrigger = async (claim) => {
    claimEntered();
    await claimGate;
    return claimNormally(claim);
  };
  const ticking = f.instance.tick();
  await entered;
  await f.instance.setActive('schedule-a', false);
  releaseClaim();
  const result = await ticking;
  assert.equal(result[0]?.status, 'stale');
  assert.equal(f.store.outcomes.get('schedule-a:1:1000000')?.outcome, 'stale');
  assert.deepEqual(f.fired, []);
});

test('a competing manual run can win after the early active check and before admission', async () => {
  let workflowSlotTaken = false;
  const f = engine({
    active: () => workflowSlotTaken,
    onFire: (_key, isCurrent) => {
      if (!isCurrent()) return 'stale';
      if (workflowSlotTaken) return 'workflow_active';
      workflowSlotTaken = true;
      return 'accepted';
    },
  });
  await f.instance.activate(intervalSchedule());
  const claimNormally = f.store.claimTrigger.bind(f.store);
  f.store.claimTrigger = async (claim) => {
    const claimed = await claimNormally(claim);
    workflowSlotTaken = true; // Manual workflow reserves the shared slot after the early check.
    return claimed;
  };
  const result = await f.instance.tick();
  assert.equal(result[0]?.status, 'workflow_active');
  assert.equal(f.store.claims.get('schedule-a:1:1000000')?.disposition, 'ready');
  assert.equal(f.store.outcomes.get('schedule-a:1:1000000')?.outcome, 'workflow_active');
  assert.deepEqual(f.fired, []);
});

test('SQLite definitions and trigger outcomes survive closing and reopening the database', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'computer-use-schedules-'));
  const path = join(directory, 'schedules.sqlite');
  let store: SQLiteScheduleStore | undefined;
  try {
    store = new SQLiteScheduleStore(path);
    const schedule = intervalSchedule();
    await store.saveSchedule(schedule);
    const claim: ScheduleTriggerClaim = {
      schedule_id: schedule.id,
      schedule_version: schedule.version,
      workflow_id: schedule.workflow_id,
      workflow_version: schedule.workflow_version,
      fire_time_ms: 1_000_000,
      trigger_key: 'schedule-a:1:1000000',
      claimed_at_ms: 1_000_001,
      disposition: 'ready',
    };
    assert.equal(await store.claimTrigger(claim), true);
    await store.settleTrigger(claim.trigger_key, 'fired', 1_000_002);
    store.close();

    store = new SQLiteScheduleStore(path);
    assert.deepEqual(await store.listSchedules(), [schedule]);
    assert.equal(await store.claimTrigger(claim), false);
    await assert.rejects(store.claimTrigger({ ...claim, workflow_version: claim.workflow_version + 1 }));
    assert.deepEqual(await store.listTriggerClaims(), [{
      ...claim,
      outcome: 'fired',
      settled_at_ms: 1_000_002,
    }]);
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('SQLite schedule saves reject same-version mutation and stale version rollback', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'computer-use-schedules-'));
  const path = join(directory, 'schedules.sqlite');
  const store = new SQLiteScheduleStore(path);
  try {
    const schedule = intervalSchedule();
    await store.saveSchedule(schedule);
    await assert.rejects(store.saveSchedule({ ...schedule, workflow_version: schedule.workflow_version + 1 }));
    await assert.rejects(store.saveSchedule({ ...schedule, version: schedule.version - 1 }));
    await store.saveSchedule({ ...schedule, version: schedule.version + 1 });
    assert.equal((await store.listSchedules())[0]?.version, 2);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
