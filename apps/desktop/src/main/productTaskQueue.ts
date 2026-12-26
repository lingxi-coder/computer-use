import type {
  ProviderSettingsSnapshot,
  ProductTaskQueueSnapshot,
  RunRecord,
  TaskModelSnapshot,
  TaskQueueEntry,
  TaskRunCreateRequest,
  TaskRunState,
  UiProjection,
} from '@computer-use/desktop-api';
import type { TaskJournal } from './taskJournal.js';
import type { TaskRepository } from './taskRepository.js';
import type { DurableTaskQueue } from './taskQueue.js';

const TERMINAL_RUN_STATES = new Set<TaskRunState>([
  'completed', 'failed', 'unverified', 'expired', 'cancelled', 'interrupted',
]);

type ModelBinding = {
  readonly connectionId: string;
  readonly providerId: string;
  readonly modelId: string;
};

export type ProductTaskQueuePhase = 'paused' | 'idle' | 'checking_model' | 'dispatching' | 'waiting_for_terminal' | 'waiting_for_model' | 'failed';
export type ProductTaskQueueReason =
  | 'user_paused'
  | 'resume_required'
  | 'model_not_selected'
  | 'model_changed'
  | 'model_not_authorized'
  | 'dispatch_failed'
  | 'interrupted';

export interface ProductTaskQueueStatus {
  readonly phase: ProductTaskQueuePhase;
  readonly reason: ProductTaskQueueReason | null;
  readonly activeRunId: string | null;
  readonly queuedCount: number;
}

export interface ProductTaskQueuePorts {
  readonly queue: DurableTaskQueue;
  readonly repository: TaskRepository;
  readonly journal: Pick<TaskJournal, 'activeTaskId' | 'submitQueued'>;
  readonly projection: () => UiProjection | null;
  readonly settings: () => ProviderSettingsSnapshot;
  /** Synchronously rechecks the current Host-authorized provider/model connection. */
  readonly validateModel: (expected: TaskModelSnapshot, connectionId: string) => boolean;
  readonly dispatch: (objective: string) => void | Promise<void | UiProjection>;
  readonly changed?: () => void;
}

export interface ProductTaskEnqueueRequest {
  readonly requestId: string;
  readonly objective: string;
}

type WaitOutcome<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'aborted' };

function sameModel(left: TaskModelSnapshot, right: TaskModelSnapshot): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId;
}

function modelSnapshot(settings: ProviderSettingsSnapshot): { readonly snapshot: TaskModelSnapshot; readonly connectionId: string } | null {
  if (settings.busy || !settings.selected) return null;
  const connectionId = settings.selected.connection_id;
  const connection = settings.connections.find(candidate => candidate.id === connectionId);
  const provider = settings.providers.find(candidate => candidate.id === connection?.provider_id);
  const model = connection?.models.find(candidate => candidate.id === settings.selected?.model && candidate.selectable);
  if (!connection || !provider || !model) return null;
  return {
    connectionId,
    snapshot: {
      providerId: provider.id,
      providerLabel: provider.label,
      modelId: model.id,
      modelLabel: model.label,
    },
  };
}

/** Main-process queue control. Construction is paused and has no execution side effects. */
export class ProductTaskQueue {
  private paused = true;
  private rebindAllowed = false;
  private pumpPromise: Promise<void> | null = null;
  private pumpAbort: AbortController | null = null;
  private readonly modelBindings = new Map<string, ModelBinding>();
  private readonly waiters = new Set<() => void>();
  private statusValue: ProductTaskQueueStatus = {
    phase: 'paused', reason: 'resume_required', activeRunId: null, queuedCount: 0,
  };

  constructor(private readonly ports: ProductTaskQueuePorts) {
    this.refreshQueueCounts();
  }

  status(): ProductTaskQueueStatus {
    this.refreshQueueCounts(false);
    return this.statusValue;
  }

  snapshot(): ProductTaskQueueSnapshot {
    const queue = this.ports.queue.snapshot();
    return {
      paused: this.paused,
      reason: this.paused ? this.statusValue.reason : null,
      queued: queue.queued,
      active: queue.active,
    };
  }

  recoverAfterRestart(): number {
    this.paused = true;
    this.rebindAllowed = false;
    this.pumpAbort?.abort();
    for (const wake of [...this.waiters]) wake();
    this.modelBindings.clear();
    try {
      const recovered = this.ports.queue.recoverAfterRestart();
      this.setStatus('paused', 'resume_required', null);
      return recovered;
    } catch (error) {
      this.latchUnexpectedFailure();
      throw error;
    }
  }

  enqueue(taskId: string, request: ProductTaskEnqueueRequest): RunRecord {
    const selected = modelSnapshot(this.ports.settings());
    if (!selected) throw new Error('Select an available provider and model before queueing a task.');
    const run = this.ports.queue.enqueue(taskId, { ...request, model: selected.snapshot } satisfies TaskRunCreateRequest);
    if (run.state === 'queued') {
      const existing = this.modelBindings.get(run.id);
      if (existing && existing.connectionId !== selected.connectionId) {
        throw new Error('The queued request is already bound to a different provider connection.');
      }
      this.modelBindings.set(run.id, {
        connectionId: selected.connectionId,
        providerId: selected.snapshot.providerId,
        modelId: selected.snapshot.modelId,
      });
    }
    this.refreshQueueCounts();
    if (!this.paused) queueMicrotask(() => {
      if (!this.paused) this.kick();
    });
    return run;
  }

  /** A user Resume explicitly permits rebinding persisted runs to the currently selected authorized connection. */
  resume(): void {
    this.paused = false;
    this.rebindAllowed = true;
    this.setStatus('idle', null, null);
    this.kick();
  }

  pause(): void {
    this.pauseWithReason('user_paused', 'paused');
  }

  /** Stop All latches dispatch first, then durably cancels every still-unclaimed queue entry. */
  stopAll(): ProductTaskQueueSnapshot {
    this.pauseWithReason('user_paused', 'paused');
    const { queued } = this.ports.queue.snapshot();
    for (const entry of queued) this.ports.queue.cancelPending(entry.taskId, entry.run.id);
    this.refreshQueueCounts();
    this.notifyChanged();
    return this.snapshot();
  }

  cancelPending(taskId: string, runId: string): RunRecord | null {
    const result = this.ports.queue.cancelPending(taskId, runId);
    this.refreshQueueCounts();
    return result;
  }

  /** Called for every Main projection update so terminal runs can release the next FIFO entry. */
  observe(): void {
    for (const wake of [...this.waiters]) wake();
    if (!this.paused) this.kick();
    this.refreshQueueCounts();
  }

  private kick(): void {
    if (this.paused || this.pumpPromise) return;
    const abort = new AbortController();
    this.pumpAbort = abort;
    this.pumpPromise = Promise.resolve().then(() => this.pump(abort.signal)).catch(() => {
      if (!abort.signal.aborted && !this.paused) {
        this.latchUnexpectedFailure();
        this.recoverQueueBestEffort();
      }
    }).finally(() => {
      if (this.pumpAbort === abort) this.pumpAbort = null;
      this.pumpPromise = null;
      if (!this.paused && this.statusValue.phase === 'idle') {
        try {
          if (this.ports.queue.snapshot().queued.length > 0) this.kick();
        } catch {
          this.latchUnexpectedFailure();
          this.recoverQueueBestEffort();
        }
      }
    });
  }

  private recoverQueueBestEffort(): void {
    try { this.ports.queue.recoverAfterRestart(); } catch { /* The in-memory pause remains authoritative. */ }
  }

  /** Fail closed without another database read; this also protects the pump's rejection path. */
  private latchUnexpectedFailure(): void {
    this.paused = true;
    this.rebindAllowed = false;
    this.pumpAbort?.abort();
    for (const wake of [...this.waiters]) wake();
    this.modelBindings.clear();
    this.statusValue = {
      phase: 'failed',
      reason: 'dispatch_failed',
      activeRunId: this.statusValue.activeRunId,
      queuedCount: this.statusValue.queuedCount,
    };
    this.notifyChanged();
  }

  private async pump(signal: AbortSignal): Promise<void> {
    while (!this.paused && !signal.aborted) {
      const snapshot = this.ports.queue.snapshot();
      if (snapshot.active) {
        const terminal = await this.waitForTerminal(snapshot.active, signal);
        if (terminal === 'aborted') return;
        if (terminal === 'interrupted') {
          this.pauseWithReason('interrupted', 'failed');
          return;
        }
        continue;
      }

      const next = snapshot.queued[0];
      if (!next) {
        this.setStatus('idle', null, null);
        return;
      }

      this.setStatus('checking_model', null, null);
      const binding = this.checkAndBindModel(next.run, true);
      if (!binding) return;
      const claimed = this.ports.queue.claimNext();
      if (!claimed) {
        if (this.ports.journal.activeTaskId !== null) {
          this.setStatus('waiting_for_terminal', null, null);
          await this.waitForChange(signal);
          continue;
        }
        this.pauseWithReason('dispatch_failed', 'failed');
        return;
      }
      if (claimed.run.id !== next.run.id || claimed.taskId !== next.taskId) {
        this.ports.queue.recoverAfterRestart();
        this.pauseWithReason('dispatch_failed', 'failed');
        return;
      }
      const confirmedBinding = this.checkAndBindModel(claimed.run, false);
      if (!confirmedBinding || !this.sameCurrentBinding(confirmedBinding, claimed.run)) {
        // The claim has crossed the durable at-most-once boundary. Preserve it as uncertain.
        this.ports.queue.recoverAfterRestart();
        this.pauseWithReason('model_changed', 'waiting_for_model');
        return;
      }

      this.setStatus('dispatching', null, claimed.run.id);
      const admission = this.ports.journal.submitQueued(
        claimed,
        this.ports.projection(),
        () => this.ports.dispatch(claimed.run.objective),
      );
      const admitted = await this.awaitOperation(admission, signal);
      if (admitted.kind === 'aborted') return;
      if (admitted.kind === 'error') {
        // Journal owns the failure state; never put a claimed side effect back in the FIFO.
        this.ports.queue.recoverAfterRestart();
        this.pauseWithReason('dispatch_failed', 'failed');
        return;
      }
      const terminal = await this.waitForTerminal(claimed, signal);
      if (terminal === 'aborted') return;
      if (terminal === 'interrupted') {
        this.pauseWithReason('interrupted', 'failed');
        return;
      }
    }
  }

  private checkAndBindModel(run: RunRecord, allowRebind: boolean): ModelBinding | null {
    const saved = run.model;
    const selected = modelSnapshot(this.ports.settings());
    if (!saved || !selected) {
      this.pauseWithReason('model_not_selected', 'waiting_for_model');
      return null;
    }
    if (!sameModel(saved, selected.snapshot)) {
      this.pauseWithReason('model_changed', 'waiting_for_model');
      return null;
    }

    let binding = this.modelBindings.get(run.id);
    if (!binding) {
      if (!allowRebind || !this.rebindAllowed) {
        this.pauseWithReason('resume_required', 'waiting_for_model');
        return null;
      }
      binding = {
        connectionId: selected.connectionId,
        providerId: saved.providerId,
        modelId: saved.modelId,
      };
      this.modelBindings.set(run.id, binding);
    }
    if (binding.connectionId !== selected.connectionId
      || binding.providerId !== saved.providerId || binding.modelId !== saved.modelId) {
      this.pauseWithReason('model_changed', 'waiting_for_model');
      return null;
    }
    if (!this.hostModelValid(saved, binding.connectionId)) {
      this.pauseWithReason('model_not_authorized', 'waiting_for_model');
      return null;
    }
    if (!this.sameCurrentBinding(binding, run)) {
      this.pauseWithReason('model_changed', 'waiting_for_model');
      return null;
    }
    return binding;
  }

  private hostModelValid(model: TaskModelSnapshot, connectionId: string): boolean {
    try { return this.ports.validateModel(model, connectionId) === true; }
    catch { return false; }
  }

  private sameCurrentBinding(binding: ModelBinding, run: RunRecord): boolean {
    const current = modelSnapshot(this.ports.settings());
    return current !== null && current.connectionId === binding.connectionId
      && run.model !== null && sameModel(run.model, current.snapshot);
  }

  private async waitForTerminal(entry: TaskQueueEntry, signal: AbortSignal): Promise<'terminal' | 'interrupted' | 'aborted'> {
    while (!this.paused && !signal.aborted) {
      const run = this.ports.repository.get(entry.taskId)?.runs.find(candidate => candidate.id === entry.run.id);
      if (!run) throw new Error('The active queued task disappeared from durable history.');
      if (run.state === 'interrupted') return 'interrupted';
      if (TERMINAL_RUN_STATES.has(run.state)) return 'terminal';
      this.setStatus('waiting_for_terminal', null, run.id);
      await this.waitForChange(signal);
    }
    return 'aborted';
  }

  private waitForChange(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        this.waiters.delete(finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      this.waiters.add(finish);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  private awaitOperation<T>(operation: Promise<T>, signal: AbortSignal): Promise<WaitOutcome<T>> {
    return new Promise(resolve => {
      let settled = false;
      const finish = (result: WaitOutcome<T>) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const onAbort = () => finish({ kind: 'aborted' });
      signal.addEventListener('abort', onAbort, { once: true });
      operation.then(value => finish({ kind: 'value', value }), error => finish({ kind: 'error', error }));
      if (signal.aborted) onAbort();
    });
  }

  private pauseWithReason(reason: ProductTaskQueueReason, phase: ProductTaskQueuePhase): void {
    this.paused = true;
    this.pumpAbort?.abort();
    for (const wake of [...this.waiters]) wake();
    this.setStatus(phase, reason, null);
  }

  private setStatus(phase: ProductTaskQueuePhase, reason: ProductTaskQueueReason | null, activeRunId: string | null): void {
    let queuedCount = this.statusValue.queuedCount;
    let effectiveActiveRunId = activeRunId;
    try {
      const queue = this.ports.queue.snapshot();
      queuedCount = queue.queued.length;
      effectiveActiveRunId ??= queue.active?.run.id ?? null;
    } catch {
      // Preserve the last known counters while transitioning to a fail-closed state.
    }
    this.statusValue = {
      phase,
      reason,
      activeRunId: effectiveActiveRunId,
      queuedCount,
    };
    this.notifyChanged();
  }

  private refreshQueueCounts(notify = true): void {
    try {
      const queue = this.ports.queue.snapshot();
      this.statusValue = {
        ...this.statusValue,
        activeRunId: queue.active?.run.id ?? null,
        queuedCount: queue.queued.length,
      };
    } catch {
      // Status reads keep the last known snapshot when the durable store is unavailable.
    }
    if (notify) this.notifyChanged();
  }

  private notifyChanged(): void {
    try { this.ports.changed?.(); } catch { /* Renderer delivery is best effort. */ }
  }
}
