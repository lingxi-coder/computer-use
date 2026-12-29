import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ScheduleService,
  type ScheduleAdmissionPort,
  type ScheduleTimerPort,
} from '../src/main/scheduling/service.js';
import { SQLiteScheduleStore } from '../src/main/scheduling/durableScheduleStore.js';
import type { ScheduleDefinition, ScheduleOccurrence } from '../src/main/scheduling/scheduleEngine.js';

interface TimerTask {
  id: number;
  callback: () => void;
  delayMs: number;
}

class ManualTimers implements ScheduleTimerPort {
  private nextId = 0;
  private readonly tasks = new Map<number, TimerTask>();

  schedule(callback: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.tasks.set(id, { id, callback, delayMs });
    return id;
  }

  cancel(handle: unknown): void {
    if (typeof handle === 'number') this.tasks.delete(handle);
  }

  get count(): number { return this.tasks.size; }

  nextDelay(): number | null {
    return this.tasks.values().next().value?.delayMs ?? null;
  }

  fireNext(): void {
    const task = this.tasks.values().next().value as TimerTask | undefined;
    if (!task) throw new Error('No timer is armed.');
    this.tasks.delete(task.id);
    task.callback();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function onceSchedule(id: string, atMs: number): ScheduleDefinition {
  return {
    id,
    version: 1,
    workflow_id: 'workflow-safe',
    workflow_version: 7,
    active: true,
    recurrence: { kind: 'once', at_ms: atMs },
  };
}

function schedulePort(options: {
  active?: ScheduleAdmissionPort['isWorkflowActive'];
  reserve?: ScheduleAdmissionPort['reserveWorkflow'];
} = {}): ScheduleAdmissionPort {
  return {
    isWorkflowActive: options.active ?? (() => false),
    reserveWorkflow: options.reserve ?? (() => 'accepted'),
  };
}

function databasePath(): { directory: string; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'cu-schedule-service-'));
  return { directory, path: join(directory, 'schedules.sqlite') };
}

test('startup suppresses already-due work until the timer records it as missed', async (context) => {
  const files = databasePath();
  context.after(() => rmSync(files.directory, { recursive: true, force: true }));
  const seeded = new SQLiteScheduleStore(files.path);
  await seeded.saveSchedule(onceSchedule('startup-once', 1_000_000));
  seeded.close();

  const timers = new ManualTimers();
  const reserved: ScheduleOccurrence[] = [];
  let now = 1_000_000;
  const service = new ScheduleService({
    databasePath: files.path,
    admission: schedulePort({ reserve: (occurrence) => { reserved.push(occurrence); return 'accepted'; } }),
    now: () => now,
    tickPeriodMs: 15_000,
    timers,
  });
  context.after(() => service.close());

  await service.start();
  assert.equal(reserved.length, 0);
  assert.equal(timers.count, 1);
  assert.equal(timers.nextDelay(), 15_000);
  assert.deepEqual(await service.triggerHistory(), []);

  now += 15_000;
  timers.fireNext();
  await flush();
  const history = await service.triggerHistory();
  assert.equal(reserved.length, 0);
  assert.equal(history.length, 1);
  assert.equal(history[0]?.outcome, 'missed');
  assert.equal(timers.count, 1, 'the interval is rearmed after the whole tick settles');

  await service.close();
  assert.equal(timers.count, 0);
});

test('accepted scheduled admission is pinned to the durable workflow version', async (context) => {
  const files = databasePath();
  context.after(() => rmSync(files.directory, { recursive: true, force: true }));
  const timers = new ManualTimers();
  const reserved: ScheduleOccurrence[] = [];
  let now = 500_000;
  const service = new ScheduleService({
    databasePath: files.path,
    admission: schedulePort({ reserve: (occurrence, isCurrent) => {
      if (!isCurrent()) return 'stale';
      reserved.push(occurrence);
      return 'accepted';
    } }),
    now: () => now,
    timers,
  });
  context.after(() => service.close());

  await service.start();
  await service.activate({ ...onceSchedule('pinned-once', 500_001), workflow_id: 'workflow-pinned', workflow_version: 12 });
  now = 500_001;
  const results = await service.tickNow();
  assert.equal(results[0]?.status, 'fired');
  assert.deepEqual(reserved.map((item) => [item.workflow_id, item.workflow_version]), [['workflow-pinned', 12]]);
  const [history] = await service.triggerHistory('pinned-once');
  assert.equal(history?.outcome, 'fired');
  assert.equal(history?.workflow_version, 12);
});

test('wake checks only the latest due occurrence and does not burst after sleep', async (context) => {
  const files = databasePath();
  context.after(() => rmSync(files.directory, { recursive: true, force: true }));
  const timers = new ManualTimers();
  const reserved: ScheduleOccurrence[] = [];
  let now = Date.parse('2026-10-01T08:59:00Z');
  const service = new ScheduleService({
    databasePath: files.path,
    admission: schedulePort({ reserve: (occurrence) => { reserved.push(occurrence); return 'accepted'; } }),
    now: () => now,
    timers,
  });
  context.after(() => service.close());

  await service.start();
  await service.activate({
    id: 'daily-sleep', version: 1, workflow_id: 'workflow-safe', workflow_version: 7, active: true,
    recurrence: { kind: 'daily', time: { hour: 9, minute: 0 }, time_zone: 'UTC' },
  });
  await service.suspend();
  assert.equal(timers.count, 0);

  now = Date.parse('2026-10-05T09:05:00Z');
  await service.resume();
  const history = await service.triggerHistory('daily-sleep');
  assert.equal(history.length, 1);
  assert.equal(history[0]?.fire_time_ms, Date.parse('2026-10-05T09:00:00Z'));
  assert.equal(history[0]?.outcome, 'missed');
  assert.deepEqual(reserved, []);
  assert.equal(timers.count, 1);
});

test('a new wake supersedes a pending wake from the previous sleep cycle', async (context) => {
  const files = databasePath();
  context.after(() => rmSync(files.directory, { recursive: true, force: true }));
  const timers = new ManualTimers();
  let ticks = 0;
  const service = new ScheduleService({
    databasePath: files.path,
    admission: schedulePort(),
    timers,
    onTick: () => { ticks += 1; },
  });
  context.after(() => service.close());
  await service.start();
  await service.suspend();
  const firstWake = service.resume();
  const nextSleep = service.suspend();
  const latestWake = service.resume();
  assert.equal(service.resume(), latestWake, 'duplicate wake requests share the current tick');
  await Promise.all([firstWake, nextSleep, latestWake]);
  assert.equal(service.snapshot().suspended, false);
  assert.equal(ticks, 1);
  assert.equal(timers.count, 1);
});

test('close latches admissions, waits for an in-flight tick, then closes the database', async (context) => {
  const files = databasePath();
  context.after(() => rmSync(files.directory, { recursive: true, force: true }));
  const timers = new ManualTimers();
  const active = deferred<boolean>();
  const entered = deferred<void>();
  let now = 1_000_000;
  let reservations = 0;
  const service = new ScheduleService({
    databasePath: files.path,
    admission: schedulePort({
      active: () => { entered.resolve(); return active.promise; },
      reserve: () => { reservations += 1; return 'accepted'; },
    }),
    now: () => now,
    timers,
  });

  await service.start();
  await service.activate({
    id: 'close-waits', version: 1, workflow_id: 'workflow-safe', workflow_version: 7, active: true,
    recurrence: { kind: 'interval', every_ms: 60_000, anchor_ms: now },
  });
  const tick = service.tickNow();
  await entered.promise;
  const closing = service.close();
  assert.equal(service.snapshot().closed, true);
  let closeResolved = false;
  void closing.then(() => { closeResolved = true; });
  await flush();
  assert.equal(closeResolved, false);
  assert.throws(() => service.list(), /Schedule service is closed/);

  active.resolve(false);
  await tick;
  await closing;
  assert.equal(reservations, 0, 'the closed service blocks reservation after the active check');

  const reopened = new SQLiteScheduleStore(files.path);
  try {
    const [history] = await reopened.listTriggerHistory('close-waits');
    assert.equal(history?.outcome, 'stale');
  } finally {
    reopened.close();
  }
  now += 1;
});

test('concurrent schedule creation cannot exceed the durable startup limit', async (context) => {
  const files = databasePath();
  context.after(() => rmSync(files.directory, { recursive: true, force: true }));
  const options = { databasePath: files.path, admission: schedulePort(), timers: new ManualTimers() };
  const service = new ScheduleService(options);
  context.after(() => service.close());
  await service.start();
  const creations = Array.from({ length: 129 }, (_, index) => service.activate(onceSchedule(`once-${index}`, 1)));
  const results = await Promise.allSettled(creations);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 128);
  await service.setActive('once-0', false);
  await service.close();

  const reopened = new ScheduleService(options);
  context.after(() => reopened.close());
  await reopened.start();
  assert.equal(reopened.list().length, 128);
  assert.equal(reopened.list().find(schedule => schedule.id === 'once-0')?.active, false);
});

test('trigger history query is newest-first and bounded', async (context) => {
  const files = databasePath();
  context.after(() => rmSync(files.directory, { recursive: true, force: true }));
  let now = 99;
  const historyService = new ScheduleService({
    databasePath: join(files.directory, 'ordered.sqlite'), admission: schedulePort(), now: () => now,
  });
  context.after(() => historyService.close());
  await historyService.start();
  await historyService.activate(onceSchedule('history-one', 100));
  await historyService.activate(onceSchedule('history-two', 200));
  await historyService.activate(onceSchedule('history-three', 300));
  now = 100;
  await historyService.tickNow();
  now = 200;
  await historyService.tickNow();
  now = 300;
  await historyService.tickNow();

  const history = await historyService.triggerHistory(undefined, 2);
  assert.equal(history.length, 2);
  assert.deepEqual(history.map((row) => row.trigger_key), ['history-three:1:300', 'history-two:1:200']);
  await assert.rejects(historyService.triggerHistory(undefined, 501), /Invalid schedule history limit/);
});
