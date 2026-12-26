import type { UiProjection } from '@computer-use/desktop-api';
import type { WorkflowAdapter, WorkflowCapabilityRegistry, WorkflowJsonValue } from './types.js';

export const CONTROL_WORKFLOW_CAPABILITIES: WorkflowCapabilityRegistry = Object.freeze({
  'host_status': Object.freeze({ id: 'host_status', kind: 'observe', inputs: Object.freeze({}), output: 'json' }),
});

export interface ControlWorkflowPorts {
  projection(): UiProjection | null;
  confirm(prompt: string, context: Readonly<Record<string, WorkflowJsonValue>>, signal: AbortSignal): Promise<boolean>;
  isCurrent(): boolean;
}

/** Real read-only Host facts, local waits and explicit operator confirmations. No device input capability. */
export function createControlWorkflowSession(mode: WorkflowAdapter['mode'], ports: ControlWorkflowPorts, signal: AbortSignal) {
  const controller = new AbortController();
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  const current = () => !closed && !signal.aborted && !controller.signal.aborted && ports.isCurrent();
  const combined = (requestSignal: AbortSignal) => AbortSignal.any([signal, controller.signal, requestSignal]);
  const track = <T>(promise: Promise<T>): Promise<T> => {
    pending.add(promise);
    void promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  };
  const adapter: WorkflowAdapter = {
    mode,
    async observe(request) {
      if (!current() || request.signal.aborted || request.capability !== 'host_status' || Object.keys(request.arguments).length !== 0) {
        return { status: 'unknown' };
      }
      const projection = ports.projection();
      if (!projection) return { status: 'unknown' };
      // A state observation is deliberately not an input receipt or proof of a business effect.
      return { status: 'known', value: {
        mode: projection.mode,
        rootState: projection.root?.state ?? null,
        rootId: projection.root?.root_task_id ?? null,
        revision: projection.revision,
      } };
    },
    async action() { return { status: 'failed', reason: 'capability_not_registered' }; },
    confirm(request) {
      if (!current() || request.signal.aborted) return Promise.resolve('unknown');
      const abort = combined(request.signal);
      return track(Promise.resolve().then(() => {
        if (!current() || abort.aborted) return false;
        return ports.confirm(request.prompt, request.context, abort);
      }).then(approved => !current() || abort.aborted ? 'unknown' as const : approved ? 'confirmed' as const : 'denied' as const));
    },
    wait(request) {
      const abort = combined(request.signal);
      if (!current() || abort.aborted) return Promise.reject(new Error('Workflow session is not current.'));
      return track(new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => {
          clearTimeout(timer);
          abort.removeEventListener('abort', cancel);
          if (error) reject(error); else resolve();
        };
        const cancel = () => finish(new Error('Workflow wait cancelled.'));
        const timer = setTimeout(() => finish(current() ? undefined : new Error('Workflow session changed.')), request.durationMs);
        abort.addEventListener('abort', cancel, { once: true });
        if (abort.aborted) cancel();
      }));
    },
  };
  return {
    adapter,
    async close(): Promise<void> {
      closed = true;
      controller.abort();
      await Promise.allSettled([...pending]);
    },
  };
}
