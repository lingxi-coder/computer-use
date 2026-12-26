export type RunDomain = 'native' | 'browser';

export interface RunJob {
  id: string;
  taskId: string;
  workflowId: string;
  environmentId: string;
  domain: RunDomain;
  writeResources: readonly string[];
}

export type RunOutcome = 'completed' | 'failed' | 'cancelled';

export interface RunCompletion {
  outcome: RunOutcome;
  /** False means cleanup is not confirmed and the resource lane must stay quarantined. */
  resourcesReleased: boolean;
  error?: unknown;
}

export interface RunStopResult {
  released: boolean;
}

export interface RunHandle {
  completion: Promise<RunCompletion>;
  stop(): Promise<RunStopResult>;
}

/**
 * Launch may settle after its signal aborts; the manager then stops the late
 * handle. A rejected launch has unknown cleanup and quarantines its domain.
 */
export type RunLauncher = (job: Readonly<RunJob>, signal: AbortSignal) => Promise<RunHandle>;

/** Startup must downgrade persisted live work to reviewable state; it never replays it. */
export interface RunRecoveryPort {
  markRunningNeedsRevalidation(): Promise<void>;
}

export interface RunManagerOptions {
  launcher: RunLauncher;
  recovery: RunRecoveryPort;
  limits?: Partial<Record<RunDomain, number>>;
}

export type RunStatus = 'queued' | 'launching' | 'running' | 'cancelling'
  | 'quarantined' | RunOutcome;

export interface RunTicketResult {
  id: string;
  status: RunOutcome | 'quarantined';
  error?: unknown;
}

export interface RunTicket {
  id: string;
  completion: Promise<RunTicketResult>;
}

export interface RunManagerSnapshot {
  initialized: boolean;
  dispatchPaused: boolean;
  jobs: ReadonlyArray<Readonly<Pick<RunJob, 'id' | 'taskId' | 'workflowId' | 'environmentId' | 'domain'>> & {
    status: RunStatus;
    writeResources: readonly string[];
  }>;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

interface RunEntry {
  job: RunJob;
  order: number;
  status: RunStatus;
  controller: AbortController | null;
  handle: RunHandle | null;
  stopPending: boolean;
  cancelRequested: boolean;
  leaseHeld: boolean;
  deferred: Deferred<RunTicketResult>;
  quarantineResult: RunTicketResult | null;
  quarantineFinalStatus: RunOutcome;
  resolved: boolean;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function isTerminal(status: RunStatus): status is RunOutcome {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}

function validateJob(input: RunJob): RunJob {
  if (!input || typeof input !== 'object' || !validIdentifier(input.id) || !validIdentifier(input.taskId)
    || !validIdentifier(input.workflowId) || !validIdentifier(input.environmentId)
    || (input.domain !== 'native' && input.domain !== 'browser') || !Array.isArray(input.writeResources)
    || input.writeResources.some((resource) => !validIdentifier(resource))
    || new Set(input.writeResources).size !== input.writeResources.length) {
    throw new Error('Invalid run job.');
  }
  return Object.freeze({ ...input, writeResources: Object.freeze([...input.writeResources]) });
}

/**
 * A process-local, resource-aware execution queue. Launch and recovery effects
 * are injected so this foundation itself never starts a Host or touches a device.
 */
export class RunManager {
  private readonly launcher: RunLauncher;
  private readonly recovery: RunRecoveryPort;
  private readonly limits: Record<RunDomain, number>;
  private readonly entries = new Map<string, RunEntry>();
  private readonly queue: RunEntry[] = [];
  private nextOrder = 0;
  private initialized = false;
  private dispatchPaused = false;
  private pumping = false;
  private initialization: Promise<void> | null = null;

  constructor(options: RunManagerOptions) {
    this.launcher = options.launcher;
    this.recovery = options.recovery;
    this.limits = {
      browser: options.limits?.browser ?? 2,
      native: options.limits?.native ?? 1,
    };
    if (this.limits.native !== 1) throw new Error('Native run limit is fixed at one.');
    if (Object.values(this.limits).some((limit) => !Number.isSafeInteger(limit) || limit < 1 || limit > 64)) {
      throw new Error('Run domain limits must be positive bounded integers.');
    }
  }

  initialize(): Promise<void> {
    if (this.initialization) return this.initialization;
    const initialization = this.recovery.markRunningNeedsRevalidation().then(() => {
      this.initialized = true;
      this.pump();
    });
    this.initialization = initialization.catch((error: unknown) => {
      this.initialization = null;
      throw error;
    });
    return this.initialization;
  }

  enqueue(input: RunJob): RunTicket {
    const job = validateJob(input);
    if (this.entries.has(job.id)) throw new Error('Run identifier is already in use.');
    const completion = deferred<RunTicketResult>();
    const entry: RunEntry = {
      job,
      order: this.nextOrder++,
      status: 'queued',
      controller: null,
      handle: null,
      stopPending: false,
      cancelRequested: false,
      leaseHeld: false,
      deferred: completion,
      quarantineResult: null,
      quarantineFinalStatus: 'failed',
      resolved: false,
    };
    this.entries.set(job.id, entry);
    this.queue.push(entry);
    this.pump();
    return { id: job.id, completion: completion.promise };
  }

  /** Cancels one queued, launching, or active job. */
  cancel(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry || isTerminal(entry.status) || entry.status === 'quarantined' || entry.status === 'cancelling') return false;
    if (entry.status === 'queued') {
      this.removeFromQueue(entry);
      this.finish(entry, { id, status: 'cancelled' });
      this.pump();
      return true;
    }
    this.requestCancellation(entry);
    return true;
  }

  /**
   * Latches dispatch off synchronously, cancels work already queued, and asks
   * every launcher/handle to stop. Work enqueued afterward waits for resume.
   */
  stopAll(): void {
    this.dispatchPaused = true;
    for (const entry of [...this.queue]) {
      this.removeFromQueue(entry);
      this.finish(entry, { id: entry.job.id, status: 'cancelled' });
    }
    for (const entry of this.entries.values()) {
      if (entry.leaseHeld && !isTerminal(entry.status) && entry.status !== 'quarantined') {
        this.requestCancellation(entry);
      }
    }
  }

  resume(): void {
    if (!this.dispatchPaused) return;
    this.dispatchPaused = false;
    this.pump();
  }

  /** Call only after an external owner confirms cleanup of a quarantined lane. */
  acknowledgeQuarantine(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.status !== 'quarantined' || !entry.quarantineResult) return false;
    const result = {
      id,
      status: entry.cancelRequested ? 'cancelled' as const : entry.quarantineFinalStatus,
      ...(entry.quarantineResult.error === undefined ? {} : { error: entry.quarantineResult.error }),
    };
    this.release(entry);
    entry.status = result.status;
    this.pump();
    return true;
  }

  snapshot(): RunManagerSnapshot {
    return {
      initialized: this.initialized,
      dispatchPaused: this.dispatchPaused,
      jobs: [...this.entries.values()].sort((left, right) => left.order - right.order).map((entry) => ({
        id: entry.job.id,
        taskId: entry.job.taskId,
        workflowId: entry.job.workflowId,
        environmentId: entry.job.environmentId,
        domain: entry.job.domain,
        writeResources: [...entry.job.writeResources],
        status: entry.status,
      })),
    };
  }

  private pump(): void {
    if (this.pumping || this.dispatchPaused || !this.initialized) return;
    this.pumping = true;
    try {
      while (!this.dispatchPaused) {
        const index = this.queue.findIndex((entry) => this.isEligible(entry));
        if (index < 0) break;
        const [entry] = this.queue.splice(index, 1);
        if (!entry) continue;
        entry.status = 'launching';
        entry.leaseHeld = true;
        entry.controller = new AbortController();
        void this.launch(entry);
      }
    } finally {
      this.pumping = false;
    }
  }

  private isEligible(candidate: RunEntry): boolean {
    if (this.hasQuarantinedLane(candidate.job.domain)) return false;
    const inDomain = [...this.entries.values()].filter((entry) => entry.leaseHeld && entry.job.domain === candidate.job.domain).length;
    if (inDomain >= this.limits[candidate.job.domain]) return false;
    const resources = new Set(candidate.job.writeResources);
    return ![...this.entries.values()].some((entry) => {
      if (!entry.leaseHeld) return false;
      const job = entry.job;
      return job.taskId === candidate.job.taskId
        || job.workflowId === candidate.job.workflowId
        || job.environmentId === candidate.job.environmentId
        || job.writeResources.some((resource) => resources.has(resource));
    });
  }

  private hasQuarantinedLane(domain: RunDomain): boolean {
    return [...this.entries.values()].some((entry) => entry.job.domain === domain && entry.status === 'quarantined');
  }

  private async launch(entry: RunEntry): Promise<void> {
    const controller = entry.controller;
    if (!controller) return;
    try {
      const handle = await this.launcher(entry.job, controller.signal);
      if (!handle || typeof handle.stop !== 'function'
        || !handle.completion || typeof handle.completion.then !== 'function') {
        this.quarantine(entry, { id: entry.job.id, status: 'quarantined', error: new Error('Launcher returned an invalid run handle.') });
        return;
      }
      entry.handle = handle;
      void handle.completion.then((completion) => this.onCompletion(entry, completion)).catch((error: unknown) => {
        this.quarantine(entry, { id: entry.job.id, status: 'quarantined', error });
      });
      if (entry.cancelRequested || controller.signal.aborted || this.dispatchPaused) {
        this.requestHandleStop(entry);
        return;
      }
      entry.status = 'running';
    } catch (error) {
      // Without a handle there is no cleanup acknowledgment, so retain the lease.
      this.quarantine(entry, { id: entry.job.id, status: 'quarantined', ...(error === undefined ? {} : { error }) });
    }
  }

  private onCompletion(entry: RunEntry, completion: RunCompletion): void {
    if (isTerminal(entry.status)) return;
    if (!completion.resourcesReleased) {
      this.quarantine(entry, {
        id: entry.job.id,
        status: 'quarantined',
        ...(completion.error === undefined ? {} : { error: completion.error }),
      }, entry.cancelRequested ? 'cancelled' : completion.outcome);
      return;
    }
    this.finish(entry, {
      id: entry.job.id,
      status: entry.cancelRequested ? 'cancelled' : completion.outcome,
      ...(completion.error === undefined ? {} : { error: completion.error }),
    });
  }

  private requestCancellation(entry: RunEntry): void {
    entry.cancelRequested = true;
    entry.status = 'cancelling';
    entry.controller?.abort();
    if (entry.handle) this.requestHandleStop(entry);
  }

  private requestHandleStop(entry: RunEntry): void {
    if (!entry.handle || entry.stopPending || isTerminal(entry.status)) return;
    entry.stopPending = true;
    const handle = entry.handle;
    void Promise.resolve().then(() => handle.stop()).then((result) => {
      if (isTerminal(entry.status)) return;
      if (result && result.released === true) {
        this.finish(entry, { id: entry.job.id, status: 'cancelled' });
      } else {
        this.quarantine(entry, { id: entry.job.id, status: 'quarantined' });
      }
    }).catch((error: unknown) => {
      this.quarantine(entry, { id: entry.job.id, status: 'quarantined', error });
    });
  }

  private quarantine(entry: RunEntry, result: RunTicketResult, finalStatus: RunOutcome = entry.cancelRequested ? 'cancelled' : 'failed'): void {
    if (isTerminal(entry.status)) return;
    entry.status = 'quarantined';
    entry.quarantineResult = result;
    entry.quarantineFinalStatus = finalStatus;
    if (!entry.resolved) {
      entry.resolved = true;
      entry.deferred.resolve(result);
    }
  }

  private finish(entry: RunEntry, result: RunTicketResult): void {
    if (isTerminal(entry.status)) return;
    this.release(entry);
    entry.status = result.status;
    if (!entry.resolved) {
      entry.resolved = true;
      entry.deferred.resolve(result);
    }
    this.pump();
  }

  private release(entry: RunEntry): void {
    entry.leaseHeld = false;
    entry.controller = null;
    entry.handle = null;
    entry.stopPending = false;
  }

  private removeFromQueue(entry: RunEntry): void {
    const index = this.queue.indexOf(entry);
    if (index >= 0) this.queue.splice(index, 1);
  }
}
