import type { ScopedTaskRequest, UiProjection } from '@computer-use/desktop-api';
import { scopedTaskRequest } from '../ipc.js';
import { TaskAdmissionError } from '../taskAdmission.js';
import type { WorkflowAdapter, WorkflowActionInvocation, WorkflowCapabilityRegistry, WorkflowJsonValue } from './types.js';
import type { WorkflowAdapterSession } from './service.js';
import { createControlWorkflowSession } from './controlAdapter.js';
import type { AdmittedHostRoot, VerifiedHostRootResult } from './hostResult.js';

export const NATIVE_WORKFLOW_CAPABILITIES: WorkflowCapabilityRegistry = Object.freeze({
  run_scoped_task: Object.freeze({
    id: 'run_scoped_task', kind: 'action',
    inputs: Object.freeze({ objective: 'string', scope: 'json' }), output: 'json',
  }),
});

export interface HostWorkflowPorts {
  /** Identifies the exact current NativeSession and its current authorization context. */
  isCurrent(): boolean;
  snapshot(): UiProjection | null;
  subscribe(listener: (projection: UiProjection) => void): () => void;
  /** Rechecks the live model, catalog, window authorization and requested scope. */
  authorize(request: ScopedTaskRequest): void;
  /** Must resolve with the exact correlated Host admission acknowledgement. */
  submit(request: ScopedTaskRequest): Promise<UiProjection>;
  /** Main closes over the pinned current NativeSession ledger path. */
  readVerifiedRootResult(root: AdmittedHostRoot, request: ScopedTaskRequest): VerifiedHostRootResult | null;
  stopTaskAndWait(rootTaskId: string): Promise<boolean>;
  confirm(prompt: string, context: Readonly<Record<string, WorkflowJsonValue>>, signal: AbortSignal): Promise<boolean>;
}

const TERMINAL_ROOT_STATES = new Set(['completed', 'failed', 'unverified', 'expired', 'cancelled']);

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return actual.length === sortedExpected.length && actual.every((key, index) => key === sortedExpected[index]);
}

function runScopedRequest(argumentsValue: unknown): ScopedTaskRequest | null {
  if (argumentsValue === null || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)
    || (Object.getPrototypeOf(argumentsValue) !== Object.prototype && Object.getPrototypeOf(argumentsValue) !== null)) return null;
  const value = argumentsValue as Record<string, unknown>;
  if (!exactKeys(value, ['objective', 'scope']) || typeof value.objective !== 'string') return null;
  try { return scopedTaskRequest({ objective: value.objective, allowed_scope: value.scope }); }
  catch { return null; }
}

function rootIdentity(projection: UiProjection | null): AdmittedHostRoot | null {
  const root = projection?.root;
  if (!root || typeof root.root_task_id !== 'string' || root.root_task_id.length === 0
    || !Number.isSafeInteger(root.task_revision) || root.task_revision < 1
    || !Number.isSafeInteger(root.root_epoch) || root.root_epoch < 1) return null;
  return { rootTaskId: root.root_task_id, taskRevision: root.task_revision, rootEpoch: root.root_epoch };
}

function verifiedValue(result: VerifiedHostRootResult): WorkflowJsonValue {
  return {
    rootTaskId: result.rootTaskId,
    taskRevision: result.taskRevision,
    rootEpoch: result.rootEpoch,
    summary: {
      application: result.application,
      targetLabel: result.targetLabel,
      desired: { type: result.desired.type, value: result.desired.value },
      confirmationScope: result.confirmationScope,
      predicate: result.predicate,
      resultId: result.resultId,
      resultRevision: result.resultRevision,
      evidenceCount: result.evidenceCount,
      observedAtMs: result.observedAtMs,
    },
  };
}

function resultMatches(result: VerifiedHostRootResult, admitted: AdmittedHostRoot): boolean {
  return result.rootTaskId === admitted.rootTaskId
    && result.taskRevision === admitted.taskRevision
    && result.rootEpoch === admitted.rootEpoch
    && result.predicate === 'goal.required@1'
    && result.resultId === `effect-${admitted.rootTaskId}`
    && Number.isSafeInteger(result.resultRevision) && result.resultRevision > 0
    && Number.isSafeInteger(result.evidenceCount) && result.evidenceCount > 0
    && Number.isSafeInteger(result.observedAtMs) && result.observedAtMs >= 0
    && (result.cleanup === 'released' || result.cleanup === 'not_needed');
}

/** Runs one whole, scoped Host task per adapter session. It never turns workflow steps into JS-side input. */
export function createNativeWorkflowSession(
  mode: WorkflowAdapter['mode'],
  ports: HostWorkflowPorts,
  signal: AbortSignal,
): WorkflowAdapterSession {
  const control = createControlWorkflowSession(mode, {
    projection: () => ports.snapshot(),
    confirm: ports.confirm,
    isCurrent: ports.isCurrent,
  }, signal);
  const closeController = new AbortController();
  const pending = new Set<Promise<unknown>>();
  const earlyProjections = new Map<string, UiProjection>();
  let closed = false;
  let usedAction = false;
  let root: AdmittedHostRoot | null = null;
  let currentRootProjection: UiProjection | null = null;
  let rootWaiter: ((projection: UiProjection | null) => void) | null = null;
  let stopPromise: Promise<boolean> | null = null;
  let successfulEffect = false;
  let unsubscribe: (() => void) | null = null;
  let closeTask: Promise<void> | null = null;

  const current = (requestSignal?: AbortSignal): boolean => !closed && !signal.aborted
    && !closeController.signal.aborted && !requestSignal?.aborted && ports.isCurrent();
  const track = <T>(operation: Promise<T>): Promise<T> => {
    pending.add(operation);
    void operation.then(() => pending.delete(operation), () => pending.delete(operation));
    return operation;
  };
  const stopRootAndWait = (rootTaskId: string): Promise<boolean> => {
    if (stopPromise) return stopPromise;
    try { stopPromise = Promise.resolve(ports.stopTaskAndWait(rootTaskId)).catch(() => false); }
    catch { stopPromise = Promise.resolve(false); }
    return stopPromise;
  };

  const receiveProjection = (projection: UiProjection): void => {
    if (!current()) {
      rootWaiter?.(null);
      return;
    }
    const observed = rootIdentity(projection);
    if (!observed) return;
    if (!root) {
      earlyProjections.set(observed.rootTaskId, projection);
      while (earlyProjections.size > 16) earlyProjections.delete(earlyProjections.keys().next().value as string);
      return;
    }
    if (observed.rootTaskId !== root.rootTaskId) return;
    if (!currentRootProjection || projection.revision > currentRootProjection.revision) currentRootProjection = projection;
    rootWaiter?.(currentRootProjection);
  };

  const awaitTerminalProjection = (admitted: AdmittedHostRoot, requestSignal: AbortSignal): Promise<UiProjection> => new Promise((resolve, reject) => {
    let settled = false;
    const currentTimer = setInterval(() => {
      if (!current(requestSignal)) finish(() => reject(new Error('Native workflow session changed.')));
    }, 100);
    const finish = (operation: () => void): void => {
      if (settled) return;
      settled = true;
      clearInterval(currentTimer);
      requestSignal.removeEventListener('abort', aborted);
      rootWaiter = null;
      operation();
    };
    const aborted = (): void => finish(() => reject(new Error('Host root wait was cancelled.')));
    const check = (projection: UiProjection | null): void => {
      if (!current(requestSignal)) { finish(() => reject(new Error('Native workflow session changed.'))); return; }
      if (!projection) { finish(() => reject(new Error('Host root projection was invalidated.'))); return; }
      const identity = rootIdentity(projection);
      if (!identity || identity.rootTaskId !== admitted.rootTaskId
        || identity.taskRevision !== admitted.taskRevision || identity.rootEpoch !== admitted.rootEpoch
        || projection.revision < (currentRootProjection?.revision ?? 0)) return;
      currentRootProjection = projection;
      if (projection.root && TERMINAL_ROOT_STATES.has(projection.root.state)) {
        finish(() => resolve(projection));
      }
    };
    rootWaiter = check;
    if (requestSignal.aborted) { aborted(); return; }
    requestSignal.addEventListener('abort', aborted, { once: true });
    if (currentRootProjection) check(currentRootProjection);
    const latest = ports.snapshot();
    if (latest) receiveProjection(latest);
    if (currentRootProjection) check(currentRootProjection);
  });

  const runAction = async (invocation: WorkflowActionInvocation): Promise<ReturnType<WorkflowAdapter['action']> extends Promise<infer T> ? T : never> => {
    if (invocation.capability !== 'run_scoped_task') return { status: 'failed', reason: 'capability_not_registered' };
    if (usedAction) return { status: 'failed', reason: 'native_workflow_allows_one_root' };
    usedAction = true;
    if (!current(invocation.signal)) return { status: 'unknown', reason: 'native_session_not_current' };
    const request = runScopedRequest(invocation.arguments);
    if (!request) return { status: 'failed', reason: 'scoped_task_request_invalid' };

    let before: UiProjection | null;
    try {
      ports.authorize(request);
      before = ports.snapshot();
    } catch { return { status: 'failed', reason: 'scoped_task_authorization_unavailable' }; }
    if (before && (before.root && !TERMINAL_ROOT_STATES.has(before.root.state)
      || (before.cleanup !== 'released' && before.cleanup !== 'not_needed'))) {
      return { status: 'failed', reason: 'native_execution_lane_busy' };
    }
    const previousRootId = before?.root?.root_task_id ?? null;
    try { unsubscribe = ports.subscribe(receiveProjection); }
    catch { return { status: 'unknown', reason: 'host_projection_subscription_failed' }; }
    const operationSignal = AbortSignal.any([signal, closeController.signal, invocation.signal]);
    try {
      let accepted: UiProjection;
      try { accepted = await ports.submit(request); }
      catch (error) {
        // The Host's correlated rejection ACK proves no root was admitted, so
        // this action failed before execution and needs no root cleanup.
        if (error instanceof TaskAdmissionError && error.outcome === 'rejected') {
          return { status: 'failed', reason: 'host_admission_rejected' };
        }
        throw error;
      }
      const admitted = rootIdentity(accepted);
      if (!admitted || admitted.rootTaskId === previousRootId) {
        return { status: 'unknown', reason: 'host_admission_ack_invalid' };
      }
      root = admitted;
      currentRootProjection = accepted;
      const early = earlyProjections.get(admitted.rootTaskId);
      if (early && early.revision > accepted.revision) currentRootProjection = early;
      earlyProjections.clear();

      if (!current(invocation.signal)) {
        await stopRootAndWait(admitted.rootTaskId);
        return { status: 'unknown', reason: 'native_session_changed_after_admission' };
      }
      try { ports.authorize(request); }
      catch {
        await stopRootAndWait(admitted.rootTaskId);
        return { status: 'unknown', reason: 'scoped_task_authorization_changed' };
      }

      const terminal = await awaitTerminalProjection(admitted, operationSignal);
      if (terminal.root?.state !== 'completed' || !current(invocation.signal)) {
        await stopRootAndWait(admitted.rootTaskId);
        return { status: 'unknown', reason: 'host_root_did_not_complete' };
      }
      try { ports.authorize(request); }
      catch {
        await stopRootAndWait(admitted.rootTaskId);
        return { status: 'unknown', reason: 'scoped_task_authorization_changed' };
      }
      let result: VerifiedHostRootResult | null;
      try { result = ports.readVerifiedRootResult(admitted, request); }
      catch { result = null; }
      if (!result || !resultMatches(result, admitted) || !current(invocation.signal)) {
        await stopRootAndWait(admitted.rootTaskId);
        return { status: 'unknown', reason: 'host_effect_verification_unavailable' };
      }
      successfulEffect = true;
      return {
        status: 'completed', effect: 'verified',
        evidenceRef: `host-ledger:${result.rootTaskId}:${result.resultId}:${result.resultRevision}`,
        value: verifiedValue(result),
      };
    } catch {
      if (root) await stopRootAndWait(root.rootTaskId);
      return { status: 'unknown', reason: 'host_root_outcome_unknown' };
    }
  };

  const adapter: WorkflowAdapter = {
    ...control.adapter,
    action(invocation) { return track(runAction(invocation)); },
  };

  const close = (): Promise<void> => {
    if (closeTask) return closeTask;
    closed = true;
    closeController.abort();
    closeTask = (async () => {
      try {
        await Promise.allSettled([...pending]);
        const cleaned = root && !successfulEffect ? await stopRootAndWait(root.rootTaskId) : true;
        await control.close();
        if (root && !successfulEffect && !cleaned) throw new Error('Native workflow root cleanup remains unconfirmed.');
      } finally {
        if (unsubscribe) { unsubscribe(); unsubscribe = null; }
      }
    })();
    return closeTask;
  };

  return { adapter, close };
}

/** Re-exported for Main wiring and direct ledger tests. */
export { readVerifiedHostRootResult } from './hostResult.js';
