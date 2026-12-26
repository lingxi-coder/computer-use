import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createWorkflowTestRunBinding, runWorkflow, runWorkflowTrial } from './interpreter.js';
import type { WorkflowRunStorePort } from './runStore.js';
import type { WorkflowExecutionBinding, WorkflowStore, WorkflowVersionRecord } from './store.js';
import type {
  PublishedWorkflow, WorkflowAdapter, WorkflowCapabilityRegistry, WorkflowExecutionAdapter,
  WorkflowJsonValue, WorkflowRunResult, WorkflowTestRunBinding, WorkflowTrialAdapter,
  WorkflowValidationSuccess,
} from './types.js';
import { validateWorkflow, WORKFLOW_LIMITS } from './validate.js';

export interface WorkflowAdapterSession {
  readonly adapter: WorkflowAdapter;
  /** Resolves only after this adapter can issue no more input and its resources are released. */
  close(): Promise<void>;
}

/** Main supplies stable environment/account/model/scope identity, never a renderer capability. */
export interface WorkflowServiceContext {
  readonly registry: WorkflowCapabilityRegistry;
  readonly context: Readonly<Record<string, WorkflowJsonValue>>;
  /** Revalidate current authorization here; a publication never restores a device grant. */
  createAdapter(mode: 'trial' | 'execution', signal: AbortSignal): WorkflowAdapterSession | Promise<WorkflowAdapterSession>;
}

export interface WorkflowServiceRun {
  readonly id: string;
  readonly workflowId: string;
  readonly version: number;
  readonly mode: 'trial' | 'execution';
  readonly draftRevision?: number;
  readonly state: 'running' | 'stopping' | WorkflowRunResult['status'];
  readonly parametersDigest: string;
  readonly contextDigest: string;
  readonly registryDigest: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly result?: WorkflowRunResult;
  readonly reason?: string;
}

export interface WorkflowServiceSnapshot {
  readonly available: boolean;
  readonly activeWorkflowIds: readonly string[];
  readonly runs: readonly WorkflowServiceRun[];
}

export type WorkflowServiceEvent =
  | { readonly type: 'run_started' | 'run_stopping' | 'run_finished'; readonly run: WorkflowServiceRun }
  | { readonly type: 'published'; readonly workflowId: string; readonly version: number };

export class WorkflowServiceError extends Error {
  constructor(readonly code: 'service_closed' | 'unavailable' | 'workflow_active' | 'invalid_request'
    | 'draft_changed' | 'invalid_definition' | 'trial_required' | 'context_changed' | 'version_not_found', message: string) {
    super(message);
    this.name = 'WorkflowServiceError';
  }
}

interface ContextSnapshot {
  readonly source: WorkflowServiceContext;
  readonly validation: WorkflowValidationSuccess;
  readonly contextDigest: string;
}

interface TrialProof {
  readonly validation: WorkflowValidationSuccess;
  readonly binding: WorkflowTestRunBinding;
  readonly executionBinding: WorkflowExecutionBinding;
}

interface ActiveRun {
  record: WorkflowServiceRun;
  readonly controller: AbortController;
  readonly snapshot: ContextSnapshot;
  quarantined: boolean;
  reason?: string;
  completion: Promise<WorkflowServiceRun>;
}

type Settlement<T> = { kind: 'value'; value: T } | { kind: 'error' } | { kind: 'timeout' } | { kind: 'aborted' };

function settleWithin<T>(pending: Promise<T>, durationMs: number, signal?: AbortSignal): Promise<Settlement<T>> {
  return new Promise(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (value: Settlement<T>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      resolve(value);
    };
    const abort = (): void => finish({ kind: 'aborted' });
    timer = setTimeout(() => finish({ kind: 'timeout' }), durationMs);
    pending.then(value => finish({ kind: 'value', value }), () => finish({ kind: 'error' }));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

function record(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cloneJson(input: unknown): WorkflowJsonValue {
  let nodes = 0;
  let bytes = 0;
  const ancestors = new Set<object>();
  const clone = (value: unknown, depth: number): WorkflowJsonValue => {
    if (++nodes > WORKFLOW_LIMITS.maxJsonNodes || depth > 32) throw new Error('JSON structure is too large.');
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const size = Buffer.byteLength(value);
      bytes += size;
      if (size > WORKFLOW_LIMITS.maxStringBytes || bytes > WORKFLOW_LIMITS.maxDefinitionBytes) throw new Error('JSON text is too large.');
      return value;
    }
    if (typeof value !== 'object' || value === null || ancestors.has(value)) throw new Error('Expected finite plain JSON.');
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (value.length > WORKFLOW_LIMITS.maxRecordEntries || Reflect.ownKeys(value).length !== value.length + 1) throw new Error('Invalid JSON array.');
        return Object.freeze(Array.from({ length: value.length }, (_, index) => {
          const entry = Object.getOwnPropertyDescriptor(value, String(index));
          if (!entry?.enumerable || !('value' in entry)) throw new Error('Invalid JSON array.');
          return clone(entry.value, depth + 1);
        }));
      }
      if (!record(value) || Reflect.ownKeys(value).length > WORKFLOW_LIMITS.maxRecordEntries) throw new Error('Invalid JSON object.');
      const entries = Reflect.ownKeys(value).map(key => {
        if (typeof key !== 'string') throw new Error('Invalid JSON key.');
        bytes += Buffer.byteLength(key);
        if (bytes > WORKFLOW_LIMITS.maxDefinitionBytes) throw new Error('JSON text is too large.');
        const entry = Object.getOwnPropertyDescriptor(value, key);
        if (!entry?.enumerable || !('value' in entry)) throw new Error('Invalid JSON property.');
        return [key, clone(entry.value, depth + 1)] as const;
      });
      return Object.freeze(Object.fromEntries(entries));
    } finally { ancestors.delete(value); }
  };
  try { return clone(input, 0); }
  catch { throw new WorkflowServiceError('invalid_request', 'Workflow parameters and context must be bounded plain JSON.'); }
}

function stableJson(value: WorkflowJsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Readonly<Record<string, WorkflowJsonValue>>;
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${stableJson(object[key]!)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value: WorkflowJsonValue): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function parameters(input: unknown, validation: WorkflowValidationSuccess): Readonly<Record<string, WorkflowJsonValue>> {
  const value = cloneJson(input);
  if (!record(value) || Object.keys(value).length !== Object.keys(validation.definition.parameters).length
    || Object.entries(validation.definition.parameters).some(([name, type]) => !Object.hasOwn(value, name)
      || (type !== 'json' && typeof value[name] !== type))) {
    throw new WorkflowServiceError('invalid_request', 'Workflow parameters do not match their declared types.');
  }
  return value as Readonly<Record<string, WorkflowJsonValue>>;
}

/** Orchestrates genuine trials and stored publications using only Main-injected capabilities. */
export class WorkflowService extends EventEmitter<{ status: [WorkflowServiceSnapshot]; event: [WorkflowServiceEvent] }> {
  private readonly active = new Map<string, ActiveRun>();
  private readonly trials = new Map<string, TrialProof>();
  private readonly runs: WorkflowServiceRun[] = [];
  private readonly adapterStartTimeoutMs: number;
  private readonly cleanupTimeoutMs: number;
  private closing = false;
  private shutdownTask: Promise<void> | null = null;

  constructor(private readonly store: WorkflowStore, private readonly getContext: () => WorkflowServiceContext | null,
    options: { readonly adapterStartTimeoutMs?: number; readonly cleanupTimeoutMs?: number; readonly runStore?: WorkflowRunStorePort } = {}) {
    super();
    this.adapterStartTimeoutMs = options.adapterStartTimeoutMs ?? 10_000;
    this.cleanupTimeoutMs = options.cleanupTimeoutMs ?? 5_000;
    this.runStore = options.runStore;
    if ([this.adapterStartTimeoutMs, this.cleanupTimeoutMs].some(value => !Number.isSafeInteger(value) || value < 1 || value > 60_000)) {
      throw new WorkflowServiceError('invalid_request', 'Workflow adapter timeouts are invalid.');
    }
    // History is display-only. Recovery closes uncertain records and never restores active slots or trial proofs.
    if (this.runStore) this.runs.push(...this.runStore.recoverInterrupted().slice(0, 64));
  }

  private readonly runStore?: WorkflowRunStorePort;

  snapshot(): WorkflowServiceSnapshot {
    let available = false;
    try { available = !this.closing && this.getContext() !== null; } catch { /* availability is unknown */ }
    return Object.freeze({ available, activeWorkflowIds: Object.freeze([...this.active.keys()]), runs: Object.freeze([...this.runs]) });
  }

  isWorkflowActive(id: string): boolean { return this.active.has(id); }

  trial(id: string, expectedRevision: number, input: unknown = {}): Promise<WorkflowServiceRun> {
    this.assertIdle(id);
    this.trials.delete(id);
    const draft = this.store.getDraft(id);
    if (!draft || draft.revision !== expectedRevision) throw new WorkflowServiceError('draft_changed', 'Save and reload the current workflow draft before running a trial.');
    const context = this.capture(draft.definition);
    const values = parameters(input, context.validation);
    return this.start(context, values, expectedRevision);
  }

  publish(id: string, expectedRevision: number, input: unknown = {}): WorkflowVersionRecord {
    this.assertIdle(id);
    const proof = this.trials.get(id);
    const draft = this.store.getDraft(id);
    if (!proof || !draft || draft.revision !== expectedRevision) {
      this.trials.delete(id);
      throw new WorkflowServiceError('trial_required', 'A completed trial of this saved draft is required.');
    }
    const current = this.capture(draft.definition);
    const values = parameters(input, current.validation);
    if (proof.executionBinding.draftRevision !== expectedRevision
      || proof.validation.workflowDigest !== current.validation.workflowDigest
      || proof.validation.registryDigest !== current.validation.registryDigest
      || proof.executionBinding.contextDigest !== current.contextDigest
      || proof.executionBinding.parametersDigest !== digest(values)) {
      this.trials.delete(id);
      throw new WorkflowServiceError('trial_required', 'The draft, parameters, capabilities or environment changed. Run a new trial.');
    }
    const version = this.store.publishDraftVersion(id, expectedRevision, proof.validation, proof.binding, proof.executionBinding, values);
    this.trials.delete(id);
    this.notify({ type: 'published', workflowId: id, version: version.version });
    return version;
  }

  execute(id: string, version: number, input: unknown = {}): Promise<WorkflowServiceRun> {
    this.assertIdle(id);
    const prepared = this.prepareExecution(id, version, input);
    return this.start(prepared.snapshot, prepared.values, undefined, prepared.publication);
  }

  /** Checks a schedule pin without creating an adapter or claiming an execution slot. */
  validateScheduledVersion(id: string, version: number): void {
    if (this.closing) throw new WorkflowServiceError('service_closed', 'Workflow execution is shutting down.');
    const stored = this.store.getVersion(id, version);
    if (!stored?.executionParameters) throw new WorkflowServiceError('trial_required', 'The published version has no certified scheduling parameters.');
    this.prepareExecution(id, version, stored.executionParameters);
  }

  /** Claims the workflow slot before acknowledging a schedule; it does not await execution. */
  admitScheduled(id: string, version: number, input: unknown | undefined, isCurrent: () => boolean): 'accepted' | 'workflow_active' | 'stale' {
    if (this.closing || !isCurrent()) return 'stale';
    if (this.isWorkflowActive(id) || this.active.size >= 64) return 'workflow_active';
    let values = input;
    if (values === undefined) {
      const stored = this.store.getVersion(id, version);
      if (!stored?.executionParameters) throw new WorkflowServiceError('trial_required', 'The published version has no certified scheduling parameters.');
      values = stored.executionParameters;
    }
    const prepared = this.prepareExecution(id, version, values);
    if (this.closing || !isCurrent()) return 'stale';
    if (this.isWorkflowActive(id) || this.active.size >= 64) return 'workflow_active';
    void this.start(prepared.snapshot, prepared.values, undefined, prepared.publication).catch(() => undefined);
    return 'accepted';
  }

  private prepareExecution(id: string, version: number, input: unknown): {
    snapshot: ContextSnapshot; values: Readonly<Record<string, WorkflowJsonValue>>; publication: PublishedWorkflow;
  } {
    const stored = this.store.getVersion(id, version);
    if (!stored) throw new WorkflowServiceError('version_not_found', 'The published workflow version was not found.');
    const current = this.capture(stored.definition);
    const values = parameters(input, current.validation);
    if (!stored.executionBinding || stored.executionBinding.contextDigest !== current.contextDigest
      || stored.executionBinding.parametersDigest !== digest(values)
      || stored.workflowDigest !== current.validation.workflowDigest || stored.registryDigest !== current.validation.registryDigest) {
      throw new WorkflowServiceError('trial_required', 'The publication is not certified for these parameters and this environment. Run a new trial and publish a version.');
    }
    const publication = this.store.restorePublication(id, version, current.validation.capabilities);
    return { snapshot: current, values, publication };
  }

  stop(id?: string): Promise<void> {
    const selected = id === undefined ? [...this.active.values()] : [this.active.get(id)].filter((value): value is ActiveRun => !!value);
    for (const active of selected) {
      if (active.record.finishedAt !== undefined) continue;
      active.record = Object.freeze({ ...active.record, state: 'stopping' });
      this.replace(active.record);
      try { this.runStore?.update(active.record); } catch { /* A history failure cannot delay the Stop signal. */ }
      active.controller.abort();
      this.notify({ type: 'run_stopping', run: active.record });
    }
    return Promise.all(selected.map(active => active.completion)).then(() => undefined);
  }

  shutdown(): Promise<void> {
    if (!this.shutdownTask) {
      this.closing = true;
      this.trials.clear();
      this.shutdownTask = this.stop();
    }
    return this.shutdownTask;
  }

  private assertIdle(id: string): void {
    if (this.closing) throw new WorkflowServiceError('service_closed', 'Workflow execution is shutting down.');
    if (this.active.has(id) || this.active.size >= 64) throw new WorkflowServiceError('workflow_active', 'The workflow is active or its cleanup remains unconfirmed.');
  }

  private capture(definition: unknown): ContextSnapshot {
    const source = this.getContext();
    if (!source) throw new WorkflowServiceError('unavailable', 'Workflow execution is unavailable.');
    const context = cloneJson(source.context);
    if (!record(context) || Object.keys(context).length === 0) throw new WorkflowServiceError('invalid_request', 'Workflow execution requires a stable environment identity.');
    const validation = validateWorkflow(definition, source.registry);
    if (!validation.ok) throw new WorkflowServiceError('invalid_definition', 'The workflow does not match the current capability registry.');
    return { source, validation, contextDigest: digest(context) };
  }

  private checkCurrent(active: ActiveRun): void {
    if (active.controller.signal.aborted) throw new Error('Workflow stopped.');
    try {
      const current = this.capture(active.snapshot.validation.definition);
      if (current.contextDigest !== active.record.contextDigest || current.validation.registryDigest !== active.record.registryDigest) throw new Error('Context changed.');
      if (active.record.draftRevision !== undefined
        && this.store.getDraft(active.record.workflowId)?.revision !== active.record.draftRevision) {
        active.reason = 'draft_changed';
        throw new Error('Draft changed.');
      }
    } catch {
      active.reason ??= 'context_changed';
      active.controller.abort();
      throw new WorkflowServiceError('context_changed', 'The workflow environment, capability registry or draft changed.');
    }
  }

  private start(snapshot: ContextSnapshot, values: Readonly<Record<string, WorkflowJsonValue>>, draftRevision?: number,
    publication?: PublishedWorkflow): Promise<WorkflowServiceRun> {
    const run: WorkflowServiceRun = Object.freeze({
      id: randomUUID(), workflowId: snapshot.validation.definition.id, version: snapshot.validation.definition.version,
      mode: publication ? 'execution' : 'trial', ...(draftRevision !== undefined ? { draftRevision } : {}),
      state: 'running', parametersDigest: digest(values), contextDigest: snapshot.contextDigest,
      registryDigest: snapshot.validation.registryDigest, startedAt: Date.now(),
    });
    // A durable admission is required before perform() can ask Main for an adapter.
    this.runStore?.create(run);
    const active: ActiveRun = { record: run, controller: new AbortController(), snapshot, quarantined: false, completion: Promise.resolve(run) };
    this.active.set(run.workflowId, active); // Reserve synchronously before any adapter or observer can await.
    this.runs.unshift(run);
    if (this.runs.length > 64) this.runs.length = 64;
    active.completion = Promise.resolve().then(() => this.perform(active, values, publication));
    this.notify({ type: 'run_started', run });
    return active.completion;
  }

  private wrappedAdapter(active: ActiveRun, adapter: WorkflowAdapter): WorkflowAdapter {
    const call = <T>(operation: () => Promise<T>): Promise<T> => {
      const pending = Promise.resolve().then(() => { this.checkCurrent(active); return operation(); })
        .then(value => { this.checkCurrent(active); return value; });
      // The interpreter may already be aborted before it attaches to this promise.
      void pending.catch(() => undefined);
      return pending;
    };
    return {
      mode: adapter.mode,
      observe: invocation => call(() => adapter.observe(invocation)),
      action: invocation => call(() => adapter.action(invocation)),
      confirm: invocation => call(() => adapter.confirm(invocation)),
      wait: invocation => call(() => adapter.wait(invocation)),
    };
  }

  private async perform(active: ActiveRun, values: Readonly<Record<string, WorkflowJsonValue>>,
    publication?: PublishedWorkflow): Promise<WorkflowServiceRun> {
    let session: WorkflowAdapterSession | undefined;
    let result: WorkflowRunResult | undefined;
    let state: WorkflowServiceRun['state'] = 'failed';
    try {
      this.checkCurrent(active);
      const pending = Promise.resolve(active.snapshot.source.createAdapter(active.record.mode, active.controller.signal));
      const acquired = await settleWithin(pending, this.adapterStartTimeoutMs, active.controller.signal);
      if (acquired.kind !== 'value') {
        active.quarantined = true;
        active.reason = 'adapter_start_unconfirmed';
        // A factory completing after cancellation owns cleanup, never a new execution slot.
        void pending.then(late => Promise.resolve().then(() => late.close()).catch(() => undefined), () => undefined);
        state = 'unknown';
      } else {
        session = acquired.value;
        if (!session || typeof session.close !== 'function' || session.adapter?.mode !== active.record.mode) {
          active.reason = 'adapter_session_invalid';
          if (!session || typeof session.close !== 'function') { active.quarantined = true; state = 'unknown'; }
        } else {
          this.checkCurrent(active);
          const adapter = this.wrappedAdapter(active, session.adapter);
          result = publication
            ? await runWorkflow(publication, adapter as WorkflowExecutionAdapter, values, { signal: active.controller.signal })
            : await runWorkflowTrial(active.snapshot.validation, adapter as WorkflowTrialAdapter, values, { signal: active.controller.signal });
          state = result.status;
          if (state === 'completed') this.checkCurrent(active);
        }
      }
    } catch {
      state = active.reason || active.quarantined ? 'unknown' : active.controller.signal.aborted ? 'cancelled' : 'unknown';
      active.reason ??= active.controller.signal.aborted ? 'cancelled' : 'adapter_start_unconfirmed';
      if (!session && !active.controller.signal.aborted) active.quarantined = true;
    } finally {
      if (session && typeof session.close === 'function') {
        let closing: Promise<void>;
        try { closing = Promise.resolve(session.close()); } catch { closing = Promise.reject(new Error('Cleanup failed.')); }
        const cleanup = await settleWithin(closing, this.cleanupTimeoutMs);
        if (cleanup.kind !== 'value') {
          active.quarantined = true;
          active.reason = 'cleanup_unconfirmed';
          state = 'unknown';
        }
      }
    }
    if (state === 'completed') {
      try { this.checkCurrent(active); } catch { state = 'unknown'; }
    }
    if (state === 'completed' && result && active.record.mode === 'trial' && active.record.draftRevision !== undefined) {
      try {
        this.checkCurrent(active);
        const binding = createWorkflowTestRunBinding(active.snapshot.validation, result);
        if (binding) this.trials.set(active.record.workflowId, {
          validation: active.snapshot.validation, binding,
          executionBinding: Object.freeze({ draftRevision: active.record.draftRevision, parametersDigest: active.record.parametersDigest, contextDigest: active.record.contextDigest }),
        });
        else { state = 'failed'; active.reason = 'trial_not_publishable'; }
      } catch { state = 'unknown'; }
    }
    if (result && state !== result.status) result = Object.freeze({ ...result, status: state as WorkflowRunResult['status'],
      ...(active.reason ? { reason: active.reason } : {}) });
    active.record = Object.freeze({ ...active.record, state, finishedAt: Math.max(Date.now(), active.record.startedAt), ...(result ? { result } : {}),
      ...(active.reason ? { reason: active.reason } : {}) });
    if (this.runStore) {
      try {
        this.runStore.update(active.record);
      } catch {
        // The operation has settled, but a result that could not be recorded cannot be published or retried here.
        active.quarantined = true;
        active.reason = 'history_persist_failed';
        this.trials.delete(active.record.workflowId);
        const { result: _result, ...withoutResult } = active.record;
        active.record = Object.freeze({ ...withoutResult, state: 'unknown', reason: active.reason });
        try { this.runStore.update(active.record); } catch { /* Startup will mark any remaining active row as unknown. */ }
      }
    }
    this.replace(active.record);
    if (!active.quarantined && this.active.get(active.record.workflowId) === active) this.active.delete(active.record.workflowId);
    this.notify({ type: 'run_finished', run: active.record });
    return active.record;
  }

  private replace(run: WorkflowServiceRun): void {
    const index = this.runs.findIndex(item => item.id === run.id);
    if (index !== -1) this.runs[index] = run;
  }

  private notify(event: WorkflowServiceEvent): void {
    try { this.emit('event', event); } catch { /* UI delivery cannot change execution or cleanup. */ }
    try { this.emit('status', this.snapshot()); } catch { /* A new subscriber reloads the snapshot. */ }
  }
}
