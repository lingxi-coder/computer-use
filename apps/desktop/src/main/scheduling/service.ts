import { SQLiteScheduleStore, type StoredScheduleTrigger } from './durableScheduleStore.js';
import {
  ScheduleEngine,
  type ScheduleDefinition,
  type ScheduleDispatchAcknowledgement,
  type ScheduleOccurrence,
  type ScheduleTickResult,
} from './scheduleEngine.js';

const DEFAULT_TICK_PERIOD_MS = 15_000;

export interface ScheduleAdmissionPort {
  isWorkflowActive(workflowId: string): boolean | Promise<boolean>;
  /**
   * Must synchronously check `isCurrent` and atomically reserve the exact
   * workflow/version slot before the first await. `accepted` is returned only
   * after reservation; competing manual/scheduled work returns
   * `workflow_active`. Reservation is not revoked by a later schedule edit.
   */
  reserveWorkflow(
    occurrence: ScheduleOccurrence,
    isCurrent: () => boolean,
  ): ScheduleDispatchAcknowledgement | Promise<ScheduleDispatchAcknowledgement>;
}

export interface ScheduleTimerPort {
  schedule(callback: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

export interface ScheduleServiceOptions {
  readonly databasePath: string;
  readonly admission: ScheduleAdmissionPort;
  readonly now?: () => number;
  readonly tickPeriodMs?: number;
  readonly maxLatenessMs?: number;
  readonly timers?: ScheduleTimerPort;
  readonly onTick?: (results: readonly ScheduleTickResult[]) => void;
  readonly onError?: (error: unknown) => void;
}

export interface ScheduleServiceSnapshot {
  started: boolean;
  suspended: boolean;
  closed: boolean;
  tickInFlight: boolean;
  lastTimerError: string | null;
}

const systemTimers: ScheduleTimerPort = {
  schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Main-owned timer/lifecycle wrapper for durable schedules. It never creates
 * workflow authority: a real, atomic Main admission port is mandatory.
 */
export class ScheduleService {
  private readonly store: SQLiteScheduleStore;
  private readonly engine: ScheduleEngine;
  private readonly timers: ScheduleTimerPort;
  private readonly tickPeriodMs: number;
  private readonly onTick?: (results: readonly ScheduleTickResult[]) => void;
  private readonly onError?: (error: unknown) => void;
  private started = false;
  private suspended = false;
  private closed = false;
  private timerHandle: unknown | null = null;
  private activeTick: Promise<ScheduleTickResult[]> | null = null;
  private startTask: Promise<void> | null = null;
  private suspendTask: Promise<void> = Promise.resolve();
  private resumeTask: Promise<void> | null = null;
  private closeTask: Promise<void> | null = null;
  private lifecycleGeneration = 0;
  private lastTimerError: unknown | null = null;

  constructor(options: ScheduleServiceOptions) {
    if (!options || typeof options !== 'object' || !options.admission
      || typeof options.admission.isWorkflowActive !== 'function'
      || typeof options.admission.reserveWorkflow !== 'function') {
      throw new Error('A real schedule workflow admission port is required.');
    }
    this.tickPeriodMs = options.tickPeriodMs ?? DEFAULT_TICK_PERIOD_MS;
    if (!Number.isSafeInteger(this.tickPeriodMs) || this.tickPeriodMs < 250 || this.tickPeriodMs > 60_000) {
      throw new Error('Invalid schedule timer period.');
    }
    this.timers = options.timers ?? systemTimers;
    this.onTick = options.onTick;
    this.onError = options.onError;
    this.store = new SQLiteScheduleStore(options.databasePath);
    this.engine = new ScheduleEngine({
      store: this.store,
      now: options.now ?? Date.now,
      isWorkflowActive: (workflowId) => options.admission.isWorkflowActive(workflowId),
      onFire: (occurrence, scheduleIsCurrent) => {
        const isCurrent = (): boolean => this.canAdmit() && scheduleIsCurrent();
        if (!isCurrent()) return 'stale';
        return options.admission.reserveWorkflow(occurrence, isCurrent);
      },
      ...(options.maxLatenessMs === undefined ? {} : { max_lateness_ms: options.maxLatenessMs }),
    });
  }

  async start(): Promise<void> {
    this.assertOpen();
    if (this.started) return;
    if (!this.startTask) {
      const task = this.engine.initialize().then(() => {
        if (this.closed) return;
        this.started = true;
        if (!this.suspended) this.armTimer();
      });
      this.startTask = task.catch((error: unknown) => {
        this.startTask = null;
        throw error;
      });
    }
    await this.startTask;
  }

  list(): ScheduleDefinition[] {
    this.assertStarted();
    return this.engine.list();
  }

  activate(schedule: unknown): Promise<ScheduleDefinition> {
    this.assertStarted();
    return this.engine.activate(schedule);
  }

  setActive(id: string, active: boolean): Promise<ScheduleDefinition> {
    this.assertStarted();
    return this.engine.setActive(id, active);
  }

  preview(id: string, afterMs?: number, count = 3): ScheduleOccurrence[] {
    this.assertStarted();
    return afterMs === undefined
      ? this.engine.preview(id, undefined, count)
      : this.engine.preview(id, afterMs, count);
  }

  async triggerHistory(scheduleId?: string, limit = 100): Promise<StoredScheduleTrigger[]> {
    this.assertOpen();
    return this.store.listTriggerHistory(scheduleId, limit);
  }

  /** Manual wake/test entry point; overlapping requests share the in-flight tick. */
  tickNow(): Promise<ScheduleTickResult[]> {
    this.assertStarted();
    if (this.suspended || this.closed) return Promise.resolve([]);
    return this.beginTick();
  }

  /** Stop new timer ticks/admissions and wait for the current tick to settle. */
  suspend(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const generation = ++this.lifecycleGeneration;
    this.suspended = true;
    // A pending resume belongs to the previous sleep cycle. Its generation
    // guard prevents rearming, and activeTick still owns any work it started.
    this.resumeTask = null;
    this.disarmTimer();
    const pending = this.activeTick;
    const task = pending ? pending.catch((error: unknown) => this.reportError(error)).then(() => undefined) : Promise.resolve();
    this.suspendTask = task.then(() => {
      if (generation === this.lifecycleGeneration) this.disarmedAfterSuspension();
    });
    return this.suspendTask;
  }

  /** Run one bounded due check on wake, then resume the ordinary timer. */
  resume(): Promise<void> {
    this.assertStarted();
    if (this.closed) return Promise.reject(new Error('Schedule service is closed.'));
    if (!this.suspended && !this.resumeTask) return Promise.resolve();
    if (this.resumeTask) return this.resumeTask;
    const generation = ++this.lifecycleGeneration;
    const task = (async () => {
      await this.suspendTask;
      if (this.closed || generation !== this.lifecycleGeneration) return;
      if (!this.suspended) return;
      this.suspended = false;
      try {
        await this.beginTick();
      } catch (error) {
        this.reportError(error);
        throw error;
      } finally {
        if (generation === this.lifecycleGeneration && !this.closed && !this.suspended) this.armTimer();
      }
    })();
    let tracked: Promise<void>;
    tracked = task.finally(() => {
      if (this.resumeTask === tracked) this.resumeTask = null;
    });
    this.resumeTask = tracked;
    return tracked;
  }

  snapshot(): ScheduleServiceSnapshot {
    return {
      started: this.started,
      suspended: this.suspended,
      closed: this.closed,
      tickInFlight: this.activeTick !== null,
      lastTimerError: this.lastTimerError instanceof Error ? this.lastTimerError.message : this.lastTimerError === null ? null : String(this.lastTimerError),
    };
  }

  close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    this.closed = true;
    this.suspended = true;
    this.lifecycleGeneration += 1;
    this.disarmTimer();
    const start = this.startTask;
    const tick = this.activeTick;
    this.closeTask = (async () => {
      if (start) await start.catch((error: unknown) => this.reportError(error));
      if (tick) await tick.catch((error: unknown) => this.reportError(error));
      this.store.close();
    })();
    return this.closeTask;
  }

  private canAdmit(): boolean {
    return this.started && !this.suspended && !this.closed;
  }

  private beginTick(): Promise<ScheduleTickResult[]> {
    if (this.activeTick) return this.activeTick;
    const run = this.engine.tick().then(results => {
      try { this.onTick?.(results); } catch (error) { this.reportError(error); }
      return results;
    });
    const tracked = run.finally(() => {
      if (this.activeTick === tracked) this.activeTick = null;
    });
    this.activeTick = tracked;
    return tracked;
  }

  private armTimer(): void {
    if (!this.canAdmit() || this.timerHandle !== null) return;
    this.timerHandle = this.timers.schedule(() => {
      this.timerHandle = null;
      if (!this.canAdmit()) return;
      void this.beginTick().catch((error: unknown) => this.reportError(error)).finally(() => {
        if (this.canAdmit()) this.armTimer();
      });
    }, this.tickPeriodMs);
  }

  private disarmTimer(): void {
    if (this.timerHandle === null) return;
    this.timers.cancel(this.timerHandle);
    this.timerHandle = null;
  }

  private disarmedAfterSuspension(): void {
    // Keeping this explicit makes the suspend completion point auditable: no
    // timer or engine tick remains when the caller permits system sleep.
    this.disarmTimer();
  }

  private reportError(error: unknown): void {
    this.lastTimerError = error;
    try { this.onError?.(error); } catch { /* Error reporting cannot rearm or block scheduling. */ }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Schedule service is closed.');
  }

  private assertStarted(): void {
    this.assertOpen();
    if (!this.started) throw new Error('Schedule service has not started.');
  }
}
