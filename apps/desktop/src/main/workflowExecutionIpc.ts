import type {
  WorkflowExecutionSnapshot,
  WorkflowJsonValue,
  WorkflowParameterValues,
  WorkflowPublishedVersionSummary,
  WorkflowRunEventSnapshot,
  WorkflowRunResultSnapshot,
  WorkflowRunSnapshot,
  WorkflowValueType,
} from '@computer-use/desktop-api';
import { Channels } from '../shared/channels.js';
import { isTrustedSender, type IpcMainLike, type TrustedOrigins } from './ipc.js';
import type { WorkflowStore, WorkflowVersionRecord } from './workflows/store.js';

const WORKFLOW_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const RUN_STATES = new Set(['running', 'stopping', 'completed', 'waiting', 'failed', 'unknown', 'cancelled']);
const RUN_STATUSES = new Set(['completed', 'waiting', 'failed', 'unknown', 'cancelled']);
const STEP_KINDS = new Set(['observe', 'action', 'wait', 'confirm', 'verify', 'condition', 'loop', 'foreach', 'try', 'output']);
const VALUE_TYPES = new Set(['string', 'number', 'boolean', 'json']);

interface InternalRunResult {
  readonly mode: 'trial' | 'execution';
  readonly status: 'completed' | 'waiting' | 'failed' | 'unknown' | 'cancelled';
  readonly runId: string;
  readonly workflowDigest: string;
  readonly registryDigest: string;
  readonly outputs: Readonly<Record<string, unknown>>;
  readonly events: readonly {
    readonly stepId: string;
    readonly kind: string;
    readonly status: string;
    readonly iterationPath: readonly number[];
    readonly branch?: 'primary' | 'onFailure';
  }[];
  readonly reason?: string;
  readonly budget: {
    readonly remainingStepExecutions: number;
    readonly remainingActionExecutions: number;
    readonly remainingWaitMs: number;
  };
}

interface InternalRun {
  readonly id: string;
  readonly workflowId: string;
  readonly version: number;
  readonly mode: 'trial' | 'execution';
  readonly draftRevision?: number;
  readonly state: string;
  readonly parametersDigest: string;
  readonly contextDigest: string;
  readonly registryDigest: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly result?: InternalRunResult;
  readonly reason?: string;
}

interface InternalSnapshot {
  readonly available: boolean;
  readonly activeWorkflowIds: readonly string[];
  readonly runs: readonly InternalRun[];
}

/** Narrow Main-only service port. No context, registry, or adapter crosses IPC. */
export interface WorkflowRuntimePort {
  snapshot(): InternalSnapshot;
  trial(id: string, expectedRevision: number, parameters: WorkflowParameterValues): Promise<InternalRun>;
  publish(id: string, expectedRevision: number, parameters: WorkflowParameterValues): WorkflowVersionRecord;
  execute(id: string, version: number, parameters: WorkflowParameterValues): Promise<InternalRun>;
  stop(id?: string): Promise<void>;
  on?(event: 'status', listener: (snapshot: InternalSnapshot) => void): unknown;
  off?(event: 'status', listener: (snapshot: InternalSnapshot) => void): unknown;
}

interface JsonBudget {
  nodes: number;
  bytes: number;
  readonly ancestors: Set<object>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function cloneJson(value: unknown, budget: JsonBudget = { nodes: 0, bytes: 0, ancestors: new Set() }, depth = 0): WorkflowJsonValue {
  budget.nodes += 1;
  if (depth > 24 || budget.nodes > 2_048) throw new Error('Workflow parameters or results exceed their data limits.');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Workflow data must contain finite JSON numbers.');
    return value;
  }
  if (typeof value === 'string') {
    budget.bytes += Buffer.byteLength(value, 'utf8');
    if (budget.bytes > 64 * 1024) throw new Error('Workflow parameters or results exceed their data limits.');
    return value;
  }
  if (typeof value !== 'object' || budget.ancestors.has(value)) throw new Error('Workflow data must contain plain JSON values.');
  budget.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (value.length > 1_024 || Reflect.ownKeys(value).length !== value.length + 1) throw new Error('Workflow data arrays must be dense and bounded.');
      const entries: WorkflowJsonValue[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new Error('Workflow data must contain plain JSON values.');
        entries.push(cloneJson(descriptor.value, budget, depth + 1));
      }
      return entries;
    }
    if (!isRecord(value) || Reflect.ownKeys(value).some((key) => typeof key !== 'string')) throw new Error('Workflow data must contain plain JSON objects.');
    const keys = Object.keys(value);
    if (keys.length > 1_024) throw new Error('Workflow data objects must be bounded.');
    const result: Record<string, WorkflowJsonValue> = {};
    for (const key of keys) {
      budget.bytes += Buffer.byteLength(key, 'utf8');
      if (budget.bytes > 64 * 1024) throw new Error('Workflow parameters or results exceed their data limits.');
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new Error('Workflow data must contain plain JSON values.');
      Object.defineProperty(result, key, {
        value: cloneJson(descriptor.value, budget, depth + 1), enumerable: true, configurable: false, writable: false,
      });
    }
    return result;
  } finally {
    budget.ancestors.delete(value);
  }
}

function parseId(value: unknown): string {
  if (typeof value !== 'string' || !WORKFLOW_ID.test(value)) throw new Error('Invalid workflow identifier.');
  return value;
}

function parsePositiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`Invalid workflow ${label}.`);
  return value as number;
}

function parseParameters(value: unknown): WorkflowParameterValues {
  if (!isRecord(value)) throw new Error('Workflow parameters must be a plain object.');
  return cloneJson(value) as WorkflowParameterValues;
}

function parseTimestamp(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`Workflow ${label} is invalid.`);
  return value as number;
}

function parseDigest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !DIGEST.test(value)) throw new Error(`Workflow ${label} is invalid.`);
  return value;
}

function parseText(value: unknown, label: string, max = 2_000): string {
  if (typeof value !== 'string' || value.length > max) throw new Error(`Workflow ${label} is invalid.`);
  return value;
}

function safeRunResult(value: InternalRunResult | undefined): WorkflowRunResultSnapshot | undefined {
  if (value === undefined) return undefined;
  if ((value.mode !== 'trial' && value.mode !== 'execution') || !RUN_STATUSES.has(value.status)
    || typeof value.runId !== 'string' || !RUN_ID.test(value.runId)) throw new Error('Workflow run result is invalid.');
  const events: WorkflowRunEventSnapshot[] = value.events.map((event) => {
    if (!STEP_KINDS.has(event.kind) || !RUN_STATUSES.has(event.status) || !Array.isArray(event.iterationPath)
      || event.iterationPath.length > 24 || event.iterationPath.some((index) => !Number.isSafeInteger(index) || index < 0)
      || (event.kind === 'try' && (!Object.hasOwn(event, 'branch') || (event.branch !== 'primary' && event.branch !== 'onFailure')))
      || (event.kind !== 'try' && Object.hasOwn(event, 'branch'))) {
      throw new Error('Workflow run result is invalid.');
    }
    return {
      stepId: parseText(event.stepId, 'step identifier', 64),
      kind: event.kind as WorkflowRunEventSnapshot['kind'],
      status: event.status as WorkflowRunEventSnapshot['status'],
      iterationPath: [...event.iterationPath],
      ...(event.kind === 'try' ? { branch: event.branch as 'primary' | 'onFailure' } : {}),
    };
  });
  const budget = value.budget;
  for (const count of [budget.remainingStepExecutions, budget.remainingActionExecutions, budget.remainingWaitMs]) {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Workflow run result is invalid.');
  }
  return {
    mode: value.mode,
    status: value.status,
    runId: value.runId,
    workflowDigest: parseDigest(value.workflowDigest, 'workflow digest'),
    registryDigest: parseDigest(value.registryDigest, 'registry digest'),
    outputs: cloneJson(value.outputs) as Readonly<Record<string, WorkflowJsonValue>>,
    events,
    ...(value.reason === undefined ? {} : { reason: parseText(value.reason, 'run reason') }),
    budget: {
      remainingStepExecutions: budget.remainingStepExecutions,
      remainingActionExecutions: budget.remainingActionExecutions,
      remainingWaitMs: budget.remainingWaitMs,
    },
  };
}

function safeRun(value: InternalRun): WorkflowRunSnapshot {
  if ((value.mode !== 'trial' && value.mode !== 'execution') || !RUN_STATES.has(value.state)) throw new Error('Workflow run metadata is invalid.');
  return {
    id: parseText(value.id, 'run identifier', 128),
    workflowId: parseId(value.workflowId),
    version: parsePositiveInteger(value.version, 'version'),
    mode: value.mode,
    ...(value.draftRevision === undefined ? {} : { draftRevision: parsePositiveInteger(value.draftRevision, 'draft revision') }),
    state: value.state as WorkflowRunSnapshot['state'],
    parametersDigest: parseDigest(value.parametersDigest, 'parameters digest'),
    contextDigest: parseDigest(value.contextDigest, 'context digest'),
    registryDigest: parseDigest(value.registryDigest, 'registry digest'),
    startedAt: parseTimestamp(value.startedAt, 'run start time'),
    ...(value.finishedAt === undefined ? {} : { finishedAt: parseTimestamp(value.finishedAt, 'run finish time') }),
    ...(value.result === undefined ? {} : { result: safeRunResult(value.result) }),
    ...(value.reason === undefined ? {} : { reason: parseText(value.reason, 'run reason') }),
  };
}

function safeSnapshot(value: InternalSnapshot | null): WorkflowExecutionSnapshot {
  if (!value) return { available: false, activeWorkflowIds: [], runs: [] };
  if (typeof value.available !== 'boolean' || !Array.isArray(value.activeWorkflowIds) || !Array.isArray(value.runs)
    || value.activeWorkflowIds.length > 500 || value.runs.length > 500) throw new Error('Workflow runtime status is invalid.');
  return {
    available: value.available,
    activeWorkflowIds: value.activeWorkflowIds.map(parseId),
    runs: value.runs.map(safeRun),
  };
}

function safeVersion(value: WorkflowVersionRecord): WorkflowPublishedVersionSummary {
  const definition = value.definition;
  if (!isRecord(definition) || !isRecord(definition['parameters'])) throw new Error('Stored workflow version metadata is invalid.');
  const parameters: Record<string, WorkflowValueType> = {};
  for (const [name, type] of Object.entries(definition['parameters'])) {
    if (name.length === 0 || name.length > 64 || typeof type !== 'string' || !VALUE_TYPES.has(type)) {
      throw new Error('Stored workflow version metadata is invalid.');
    }
    parameters[name] = type as WorkflowValueType;
  }
  if (typeof value.testRun.runId !== 'string' || !RUN_ID.test(value.testRun.runId)) throw new Error('Stored workflow version metadata is invalid.');
  return {
    workflowId: parseId(value.workflowId),
    version: parsePositiveInteger(value.version, 'version'),
    createdAt: parseTimestamp(value.createdAt, 'version creation time'),
    workflowDigest: parseDigest(value.workflowDigest, 'workflow digest'),
    registryDigest: parseDigest(value.registryDigest, 'registry digest'),
    testRunId: value.testRun.runId,
    parameters,
  };
}

function notifyChanged(changed: (snapshot: WorkflowExecutionSnapshot) => void, service: WorkflowRuntimePort): void {
  try { changed(safeSnapshot(service.snapshot())); } catch { /* A later snapshot read can recover the renderer. */ }
}

/** Runtime commands only accept a workflow identity, saved revision/version and typed JSON parameters. */
export function registerWorkflowExecutionIpc(
  ipc: IpcMainLike,
  trusted: TrustedOrigins,
  store: Pick<WorkflowStore, 'listVersions'>,
  service: WorkflowRuntimePort | null,
  changed: (snapshot: WorkflowExecutionSnapshot) => void,
): () => void {
  const requireService = (): WorkflowRuntimePort => {
    if (!service) throw new Error('Workflow runtime is unavailable.');
    return service;
  };
  const handlers: Record<string, { count: number; invoke: (...args: unknown[]) => unknown }> = {
    [Channels.workflowExecutionSnapshot]: { count: 0, invoke: () => safeSnapshot(service?.snapshot() ?? null) },
    [Channels.workflowVersions]: { count: 1, invoke: (id) => store.listVersions(parseId(id)).map(safeVersion) },
    [Channels.trialWorkflow]: {
      count: 3,
      invoke: async (id, revision, parameters) => {
        const runtime = requireService();
        const result = safeRun(await runtime.trial(parseId(id), parsePositiveInteger(revision, 'draft revision'), parseParameters(parameters)));
        notifyChanged(changed, runtime);
        return result;
      },
    },
    [Channels.publishWorkflow]: {
      count: 3,
      invoke: (id, revision, parameters) => {
        const runtime = requireService();
        const version = safeVersion(runtime.publish(parseId(id), parsePositiveInteger(revision, 'draft revision'), parseParameters(parameters)));
        notifyChanged(changed, runtime);
        return version;
      },
    },
    [Channels.executeWorkflow]: {
      count: 3,
      invoke: async (id, version, parameters) => {
        const runtime = requireService();
        const result = safeRun(await runtime.execute(parseId(id), parsePositiveInteger(version, 'version'), parseParameters(parameters)));
        notifyChanged(changed, runtime);
        return result;
      },
    },
    [Channels.stopWorkflow]: {
      count: 1,
      invoke: async (id) => { await requireService().stop(parseId(id)); },
    },
  };

  for (const [channel, handler] of Object.entries(handlers)) {
    ipc.handle(channel, (event, ...args) => {
      if (!isTrustedSender(event.senderFrame?.url, trusted)) throw new Error('refused: untrusted sender');
      if (args.length !== handler.count) throw new Error('Invalid workflow runtime command arguments.');
      return handler.invoke(...args);
    });
  }

  const onStatus = (): void => { if (service) notifyChanged(changed, service); };
  service?.on?.('status', onStatus);
  return () => {
    for (const channel of Object.keys(handlers)) ipc.removeHandler(channel);
    service?.off?.('status', onStatus);
  };
}
