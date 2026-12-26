import { randomUUID } from 'node:crypto';
import { isWorkflowValidationSuccess, validateWorkflow, WORKFLOW_LIMITS } from './validate.js';
import { isStoredWorkflowVersion } from './store.js';
import type {
  PublishedWorkflow,
  WorkflowAdapter,
  WorkflowArgument,
  WorkflowCapabilityDefinition,
  WorkflowCapabilityOutcome,
  WorkflowJsonValue,
  WorkflowPredicate,
  WorkflowRootBudget,
  WorkflowRunEvent,
  WorkflowRunResult,
  WorkflowStep,
  WorkflowTestRunBinding,
  WorkflowTrialResult,
  WorkflowValueType,
  WorkflowValidationSuccess,
  WorkflowPublishResult,
  WorkflowLimits,
  WorkflowExecutionAdapter,
  WorkflowTrialAdapter,
  WorkflowCapabilityRegistry,
} from './types.js';

const UNKNOWN = Symbol('workflow-value-unknown');
type RuntimeValue = WorkflowJsonValue | typeof UNKNOWN;
interface RuntimeLoopBinding {
  readonly item: WorkflowJsonValue;
  readonly index: number;
}

const MAX_ROOT_RUNTIME_MS = 5 * 60_000;
const publishedSnapshots = new WeakSet<object>();
const trialResults = new WeakSet<object>();
const testRunBindings = new WeakSet<object>();

type WorkflowSnapshot = Pick<WorkflowValidationSuccess, 'definition' | 'capabilities' | 'workflowDigest' | 'registryDigest'>;

export interface WorkflowRunOptions {
  readonly signal?: AbortSignal;
  readonly rootBudget?: WorkflowRootBudget;
}

interface InternalBudget {
  stepExecutions: number;
  actionExecutions: number;
  waitMs: number;
}

type Terminal = { readonly status: WorkflowRunResult['status']; readonly reason?: string; readonly recoverable?: boolean };

type AwaitedAdapter<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error' }
  | { readonly kind: 'aborted' };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return false;
  }
  return true;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

interface JsonScanBudget {
  nodes: number;
  bytes: number;
}

function isJsonValue(
  value: unknown,
  depth = 0,
  budget: JsonScanBudget = { nodes: 0, bytes: 0 },
): value is WorkflowJsonValue {
  budget.nodes += 1;
  if (depth > 32 || budget.nodes > WORKFLOW_LIMITS.maxJsonNodes) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value).byteLength;
    budget.bytes += bytes;
    return bytes <= WORKFLOW_LIMITS.maxStringBytes && budget.bytes <= WORKFLOW_LIMITS.maxDefinitionBytes;
  }
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) {
    if (value.length > WORKFLOW_LIMITS.maxRecordEntries) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== value.length + 1 || !keys.includes('length')) return false;
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return false;
    }
    return value.every((entry) => isJsonValue(entry, depth + 1, budget));
  }
  if (!isPlainRecord(value) || Object.keys(value).length > WORKFLOW_LIMITS.maxRecordEntries) return false;
  return Object.entries(value).every(([key, entry]) => {
    budget.bytes += new TextEncoder().encode(key).byteLength;
    return budget.bytes <= WORKFLOW_LIMITS.maxDefinitionBytes && isJsonValue(entry, depth + 1, budget);
  });
}

function typeOfValue(value: WorkflowJsonValue): WorkflowValueType {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'json';
}

function matchesType(value: WorkflowJsonValue, type: WorkflowValueType): boolean {
  return type === 'json' || typeOfValue(value) === type;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function cloneJsonValue(value: WorkflowJsonValue): WorkflowJsonValue {
  if (Array.isArray(value)) return value.map((entry) => cloneJsonValue(entry));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneJsonValue(entry)]));
  }
  return value;
}

function createResult(
  mode: WorkflowRunResult['mode'],
  status: WorkflowRunResult['status'],
  runId: string,
  snapshot: WorkflowSnapshot,
  outputValues: ReadonlyMap<string, RuntimeValue>,
  events: readonly WorkflowRunEvent[],
  rootBudget: WorkflowRootBudget,
  reason?: string,
): WorkflowRunResult {
  const outputs = Object.fromEntries(
    [...outputValues].filter((entry): entry is [string, WorkflowJsonValue] => entry[1] !== UNKNOWN),
  ) as Record<string, WorkflowJsonValue>;
  return deepFreeze({
    mode,
    status,
    runId,
    workflowDigest: snapshot.workflowDigest,
    registryDigest: snapshot.registryDigest,
    outputs,
    events: [...events],
    ...(reason ? { reason } : {}),
    budget: {
      remainingStepExecutions: rootBudget.remainingStepExecutions,
      remainingActionExecutions: rootBudget.remainingActionExecutions,
      remainingWaitMs: rootBudget.remainingWaitMs,
    },
  });
}

export function createWorkflowRootBudget(
  limits: WorkflowLimits,
  nowMs = Date.now(),
): WorkflowRootBudget {
  return {
    remainingStepExecutions: limits.maxStepExecutions,
    remainingActionExecutions: limits.maxActionExecutions,
    remainingWaitMs: limits.maxWaitMs,
    deadlineAtMs: nowMs + MAX_ROOT_RUNTIME_MS,
  };
}

function validRootBudget(budget: WorkflowRootBudget, nowMs: number): boolean {
  return Number.isSafeInteger(budget.remainingStepExecutions) &&
    budget.remainingStepExecutions >= 0 && budget.remainingStepExecutions <= WORKFLOW_LIMITS.maxStepExecutions &&
    Number.isSafeInteger(budget.remainingActionExecutions) &&
    budget.remainingActionExecutions >= 0 && budget.remainingActionExecutions <= WORKFLOW_LIMITS.maxActionExecutions &&
    Number.isSafeInteger(budget.remainingWaitMs) &&
    budget.remainingWaitMs >= 0 && budget.remainingWaitMs <= WORKFLOW_LIMITS.maxTotalWaitMs &&
    Number.isFinite(budget.deadlineAtMs) && budget.deadlineAtMs > nowMs && budget.deadlineAtMs <= nowMs + MAX_ROOT_RUNTIME_MS;
}

function validateParameters(
  input: unknown,
  expected: Readonly<Record<string, WorkflowValueType>>,
): Map<string, RuntimeValue> | null {
  if (!isPlainRecord(input) || Object.keys(input).length !== Object.keys(expected).length) return null;
  const values = new Map<string, RuntimeValue>();
  const scanBudget: JsonScanBudget = { nodes: 0, bytes: 0 };
  for (const [name, type] of Object.entries(expected)) {
    if (!Object.hasOwn(input, name)) return null;
    const value = input[name];
    if (!isJsonValue(value, 0, scanBudget) || !matchesType(value, type)) return null;
    values.set(name, cloneJsonValue(value));
  }
  if (Object.keys(input).some((name) => !Object.hasOwn(expected, name))) return null;
  return values;
}

function resolveArgument(
  argument: WorkflowArgument,
  parameters: ReadonlyMap<string, RuntimeValue>,
  stepValues: ReadonlyMap<string, RuntimeValue>,
  loopValues: ReadonlyMap<string, RuntimeLoopBinding>,
): RuntimeValue {
  if (argument.kind === 'literal') return argument.value;
  if (argument.reference.kind === 'parameter') return parameters.get(argument.reference.name) ?? UNKNOWN;
  if (argument.reference.kind === 'stepOutput') return stepValues.get(argument.reference.stepId) ?? UNKNOWN;
  const binding = loopValues.get(argument.reference.stepId);
  if (!binding) return UNKNOWN;
  return argument.reference.kind === 'loopItem' ? binding.item : binding.index;
}

function resolveArgumentMap(
  input: Readonly<Record<string, WorkflowArgument>>,
  parameters: ReadonlyMap<string, RuntimeValue>,
  stepValues: ReadonlyMap<string, RuntimeValue>,
  loopValues: ReadonlyMap<string, RuntimeLoopBinding>,
): Record<string, WorkflowJsonValue> | null {
  const output: Record<string, WorkflowJsonValue> = Object.create(null) as Record<string, WorkflowJsonValue>;
  for (const [key, argument] of Object.entries(input)) {
    const value = resolveArgument(argument, parameters, stepValues, loopValues);
    if (value === UNKNOWN) return null;
    output[key] = value;
  }
  return deepFreeze(output);
}

function sameJsonValue(left: WorkflowJsonValue, right: WorkflowJsonValue): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((entry, index) => sameJsonValue(entry, right[index] as WorkflowJsonValue));
  }
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length || leftKeys.some((key, index) => key !== rightKeys[index])) return false;
  const leftObject = left as { readonly [key: string]: WorkflowJsonValue };
  const rightObject = right as { readonly [key: string]: WorkflowJsonValue };
  return leftKeys.every((key) => sameJsonValue(leftObject[key] as WorkflowJsonValue, rightObject[key] as WorkflowJsonValue));
}

function evaluatePredicate(
  predicate: WorkflowPredicate,
  parameters: ReadonlyMap<string, RuntimeValue>,
  stepValues: ReadonlyMap<string, RuntimeValue>,
  loopValues: ReadonlyMap<string, RuntimeLoopBinding>,
): boolean | 'unknown' {
  const left = resolveArgument(predicate.left, parameters, stepValues, loopValues);
  const right = resolveArgument(predicate.right, parameters, stepValues, loopValues);
  if (left === UNKNOWN || right === UNKNOWN) return 'unknown';
  return sameJsonValue(left, right);
}

function normalizeOutcome(
  value: unknown,
  capability: WorkflowCapabilityDefinition,
  kind: 'observe' | 'action',
): WorkflowCapabilityOutcome | null {
  if (!isPlainRecord(value) || typeof value.status !== 'string') return null;
  if (value.status === 'known') {
    if (kind !== 'observe') return null;
    if (capability.output === null) {
      if (!hasExactKeys(value, ['status'])) return null;
      return { status: 'known' };
    }
    if (!hasExactKeys(value, ['status', 'value']) || !isJsonValue(value.value) || !matchesType(value.value, capability.output)) return null;
    return { status: 'known', value: cloneJsonValue(value.value) };
  }
  if (value.status === 'completed') {
    if (
      kind !== 'action' ||
      value.effect !== 'verified' ||
      typeof value.evidenceRef !== 'string' ||
      !value.evidenceRef.trim() ||
      value.evidenceRef.trim() !== value.evidenceRef ||
      new TextEncoder().encode(value.evidenceRef).byteLength > 256 ||
      /[\u0000-\u001f\u007f]/.test(value.evidenceRef)
    ) return null;
    const baseKeys = ['status', 'effect', 'evidenceRef'];
    if (capability.output === null) {
      if (!hasExactKeys(value, baseKeys)) return null;
      return { status: 'completed', effect: 'verified', evidenceRef: value.evidenceRef };
    }
    if (
      !hasExactKeys(value, [...baseKeys, 'value']) ||
      !isJsonValue(value.value) ||
      !matchesType(value.value, capability.output)
    ) return null;
    return {
      status: 'completed',
      effect: 'verified',
      evidenceRef: value.evidenceRef,
      value: cloneJsonValue(value.value),
    };
  }
  if (value.status === 'unknown' || value.status === 'failed') {
    if (!hasExactKeys(value, ['status']) && !hasExactKeys(value, ['status', 'reason'])) return null;
    if (Object.hasOwn(value, 'reason') && (typeof value.reason !== 'string' || value.reason.length > 256)) return null;
    return value.status === 'unknown' ? { status: 'unknown' } : { status: 'failed' };
  }
  return null;
}

function isPublishedWorkflow(value: unknown): value is PublishedWorkflow {
  if (value === null || typeof value !== 'object' || !publishedSnapshots.has(value)) return false;
  const publication = value as PublishedWorkflow;
  return Object.isFrozen(publication) &&
    Object.isFrozen(publication.definition) &&
    Object.isFrozen(publication.capabilities) &&
    publication.validation.status === 'valid' &&
    publication.validation.workflowDigest === publication.workflowDigest &&
    publication.validation.registryDigest === publication.registryDigest &&
    publication.testRun.status === 'passed' &&
    publication.testRun.workflowDigest === publication.workflowDigest &&
    publication.testRun.registryDigest === publication.registryDigest;
}

async function waitWithAbort(
  adapter: WorkflowAdapter,
  request: Parameters<WorkflowAdapter['wait']>[0],
  signal: AbortSignal,
): Promise<AwaitedAdapter<void>> {
  if (signal.aborted) return { kind: 'aborted' };
  let pending: Promise<void>;
  try {
    pending = Promise.resolve(adapter.wait(request));
  } catch {
    return { kind: 'error' };
  }
  return awaitPromise(pending, signal);
}

function awaitPromise<T>(promise: Promise<T>, signal: AbortSignal): Promise<AwaitedAdapter<T>> {
  return new Promise((resolve) => {
    // An adapter may abort synchronously before returning a rejected promise.
    // Consume that rejection even when cancellation has already won the race.
    void promise.catch(() => undefined);
    if (signal.aborted) {
      resolve({ kind: 'aborted' });
      return;
    }
    let settled = false;
    const finish = (result: AwaitedAdapter<T>): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish({ kind: 'value', value }),
      () => finish({ kind: 'error' }),
    );
  });
}

function appendEvent(
  events: WorkflowRunEvent[],
  step: WorkflowStep,
  status: WorkflowRunEvent['status'],
  iterationPath: readonly number[],
  evidenceRef?: string,
  branch?: WorkflowRunEvent['branch'],
): void {
  events.push({
    stepId: step.id,
    kind: step.kind,
    status,
    iterationPath: [...iterationPath],
    ...(step.kind === 'action' && status === 'completed' && evidenceRef ? { evidenceRef } : {}),
    ...(step.kind === 'try' && branch ? { branch } : {}),
  });
}

function recoverableFailure(reason: string): Terminal {
  return { status: 'failed', reason, recoverable: true };
}

function invalidRunResult(
  mode: WorkflowRunResult['mode'],
  options: WorkflowRunOptions,
  reason: string,
): WorkflowRunResult {
  const runId = randomUUID();
  const nowMs = Date.now();
  const budget = options.rootBudget ?? {
    remainingStepExecutions: 0,
    remainingActionExecutions: 0,
    remainingWaitMs: 0,
    deadlineAtMs: nowMs + MAX_ROOT_RUNTIME_MS,
  };
  return deepFreeze({
    mode,
    status: 'failed',
    runId,
    workflowDigest: '',
    registryDigest: '',
    outputs: {},
    events: [],
    reason,
    budget: {
      remainingStepExecutions: budget.remainingStepExecutions,
      remainingActionExecutions: budget.remainingActionExecutions,
      remainingWaitMs: budget.remainingWaitMs,
    },
  });
}

async function runWorkflowCore(
  snapshot: WorkflowSnapshot,
  mode: WorkflowRunResult['mode'],
  adapter: WorkflowAdapter,
  parameterInput: unknown,
  options: WorkflowRunOptions,
): Promise<WorkflowRunResult> {
  const runId = randomUUID();
  const nowMs = Date.now();
  const publication = snapshot;
  const budget = options.rootBudget ?? createWorkflowRootBudget(publication.definition.limits, nowMs);
  const outputValues = new Map<string, RuntimeValue>();
  const events: WorkflowRunEvent[] = [];
  if (!validRootBudget(budget, nowMs)) {
    return createResult(mode, 'failed', runId, publication, outputValues, events, budget, 'invalid_root_budget');
  }
  const parameters = validateParameters(parameterInput, publication.definition.parameters);
  if (!parameters) return createResult(mode, 'failed', runId, publication, outputValues, events, budget, 'invalid_parameters');

  const controller = new AbortController();
  let abortReason: 'cancelled' | 'deadline' | null = null;
  const externalSignal = options.signal;
  const abortFromExternal = (): void => {
    if (abortReason === null) abortReason = 'cancelled';
    controller.abort();
  };
  if (externalSignal?.aborted) abortFromExternal();
  else externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
  const deadlineDelay = Math.max(0, budget.deadlineAtMs - Date.now());
  const deadlineTimer = setTimeout(() => {
    if (abortReason === null) abortReason = 'deadline';
    controller.abort();
  }, deadlineDelay);

  const localBudget: InternalBudget = {
    stepExecutions: publication.definition.limits.maxStepExecutions,
    actionExecutions: publication.definition.limits.maxActionExecutions,
    waitMs: publication.definition.limits.maxWaitMs,
  };
  const consumeStep = (): boolean => {
    if (localBudget.stepExecutions <= 0 || budget.remainingStepExecutions <= 0) return false;
    localBudget.stepExecutions -= 1;
    budget.remainingStepExecutions -= 1;
    return true;
  };
  const consumeAction = (): boolean => {
    if (localBudget.actionExecutions <= 0 || budget.remainingActionExecutions <= 0) return false;
    localBudget.actionExecutions -= 1;
    budget.remainingActionExecutions -= 1;
    return true;
  };
  const consumeWait = (durationMs: number): boolean => {
    if (localBudget.waitMs < durationMs || budget.remainingWaitMs < durationMs) return false;
    localBudget.waitMs -= durationMs;
    budget.remainingWaitMs -= durationMs;
    return true;
  };

  const stopForAbort = (): Terminal => ({
    status: abortReason === 'deadline' ? 'failed' : 'cancelled',
    reason: abortReason === 'deadline' ? 'root_deadline_exceeded' : 'cancelled',
  });

  const executeWait = async (stepId: string, durationMs: number): Promise<Terminal | null> => {
    if (controller.signal.aborted) return stopForAbort();
    if (!consumeWait(durationMs)) return { status: 'failed', reason: 'wait_budget_exhausted' };
    const awaited = await waitWithAbort(adapter, {
      workflowId: publication.definition.id,
      runId,
      stepId,
      durationMs,
      signal: controller.signal,
    }, controller.signal);
    if (awaited.kind === 'aborted') return stopForAbort();
    if (awaited.kind === 'error') return recoverableFailure('wait_failed');
    return null;
  };

  const executeSteps = async (
    steps: readonly WorkflowStep[],
    stepValues: Map<string, RuntimeValue>,
    iterationPath: readonly number[],
    loopValues: ReadonlyMap<string, RuntimeLoopBinding>,
  ): Promise<Terminal | null> => {
    for (const step of steps) {
      if (controller.signal.aborted || Date.now() >= budget.deadlineAtMs) {
        if (abortReason === null) abortReason = 'deadline';
        controller.abort();
        return stopForAbort();
      }
      if (!consumeStep()) return { status: 'failed', reason: 'step_budget_exhausted' };
      if (step.kind === 'observe' || step.kind === 'action') {
        if (step.kind === 'action' && events.some(event => event.kind === 'observe' && event.status === 'unknown')) {
          // An unknown read may be handled by the next explicit condition's unknown wait arm,
          // but it must never be followed by an effectful input on an unhandled path.
          return { status: 'unknown', reason: 'unresolved_unknown_before_action' };
        }
        const capability = publication.capabilities[step.capability];
        if (!capability || capability.kind !== step.kind) {
          appendEvent(events, step, 'failed', iterationPath);
          return { status: 'failed', reason: 'capability_not_registered' };
        }
        const args = resolveArgumentMap(step.arguments, parameters, stepValues, loopValues);
        if (!args) {
          appendEvent(events, step, 'unknown', iterationPath);
          return { status: 'unknown', reason: 'capability_input_unknown' };
        }
        if (controller.signal.aborted) {
          appendEvent(events, step, abortReason === 'cancelled' ? 'cancelled' : 'failed', iterationPath);
          return stopForAbort();
        }
        if (step.kind === 'action' && !consumeAction()) {
          appendEvent(events, step, 'failed', iterationPath);
          return { status: 'failed', reason: 'action_budget_exhausted' };
        }
        let pending: Promise<WorkflowCapabilityOutcome>;
        try {
          const invocation = {
            workflowId: publication.definition.id,
            workflowVersion: publication.definition.version,
            runId,
            stepId: step.id,
            capability: step.capability,
            arguments: args,
            signal: controller.signal,
          };
          pending = Promise.resolve(step.kind === 'action'
            ? adapter.action({ ...invocation, kind: 'action' })
            : adapter.observe({ ...invocation, kind: 'observe' }));
        } catch {
          if (step.kind === 'action') {
            appendEvent(events, step, 'unknown', iterationPath);
            return { status: 'unknown', reason: 'action_outcome_unknown' };
          }
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('observation_failed');
        }
        const awaited = await awaitPromise(pending, controller.signal);
        if (awaited.kind === 'aborted') {
          if (step.kind === 'action') {
            appendEvent(events, step, 'unknown', iterationPath);
            return { status: 'unknown', reason: 'action_outcome_unknown_after_abort' };
          }
          appendEvent(events, step, abortReason === 'cancelled' ? 'cancelled' : 'failed', iterationPath);
          return stopForAbort();
        }
        if (awaited.kind === 'error') {
          if (step.kind === 'action') {
            appendEvent(events, step, 'unknown', iterationPath);
            return { status: 'unknown', reason: 'action_outcome_unknown' };
          }
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('observation_failed');
        }
        const outcome = normalizeOutcome(awaited.value, capability, step.kind);
        if (!outcome) {
          if (step.kind === 'action') {
            appendEvent(events, step, 'unknown', iterationPath);
            const unverified = isPlainRecord(awaited.value) && awaited.value.status === 'known';
            return { status: 'unknown', reason: unverified ? 'action_effect_unverified' : 'action_outcome_unknown' };
          }
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('invalid_observation_result');
        }
        if (controller.signal.aborted) {
          if (step.kind === 'action' && outcome.status === 'completed') {
            if (capability.output && outcome.value !== undefined) stepValues.set(step.id, outcome.value);
            appendEvent(events, step, 'completed', iterationPath, outcome.evidenceRef);
          } else {
            appendEvent(events, step, step.kind === 'action' ? 'unknown' : 'cancelled', iterationPath);
          }
          if (step.kind === 'action' && outcome.status !== 'completed') return { status: 'unknown', reason: 'action_outcome_unknown_after_abort' };
          return stopForAbort();
        }
        if (outcome.status === 'unknown') {
          if (step.kind === 'action') {
            appendEvent(events, step, 'unknown', iterationPath);
            return { status: 'unknown', reason: 'action_outcome_unknown' };
          }
          if (capability.output) stepValues.set(step.id, UNKNOWN);
          appendEvent(events, step, 'unknown', iterationPath);
          continue;
        }
        if (outcome.status === 'failed') {
          if (step.kind === 'action') {
            appendEvent(events, step, 'unknown', iterationPath);
            return { status: 'unknown', reason: 'action_outcome_unknown' };
          }
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('observation_failed');
        }
        if (capability.output && outcome.value !== undefined) stepValues.set(step.id, outcome.value);
        appendEvent(
          events,
          step,
          'completed',
          iterationPath,
          outcome.status === 'completed' ? outcome.evidenceRef : undefined,
        );
        continue;
      }

      if (step.kind === 'wait') {
        const terminal = await executeWait(step.id, step.durationMs);
        appendEvent(events, step, terminal ? terminal.status : 'completed', iterationPath);
        if (terminal) return terminal;
        continue;
      }

      if (step.kind === 'confirm') {
        const context = resolveArgumentMap(step.context, parameters, stepValues, loopValues);
        if (!context) {
          appendEvent(events, step, 'unknown', iterationPath);
          return { status: 'unknown', reason: 'confirmation_context_unknown' };
        }
        if (controller.signal.aborted) {
          appendEvent(events, step, abortReason === 'cancelled' ? 'cancelled' : 'failed', iterationPath);
          return stopForAbort();
        }
        let pending: Promise<'confirmed' | 'denied' | 'unknown'>;
        try {
          pending = Promise.resolve(adapter.confirm({
            workflowId: publication.definition.id,
            runId,
            stepId: step.id,
            prompt: step.prompt,
            context,
            signal: controller.signal,
          }));
        } catch {
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('confirmation_failed');
        }
        const awaited = await awaitPromise(pending, controller.signal);
        if (awaited.kind === 'aborted') {
          appendEvent(events, step, abortReason === 'cancelled' ? 'cancelled' : 'failed', iterationPath);
          return stopForAbort();
        }
        if (awaited.kind === 'error') {
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('confirmation_failed');
        }
        if (awaited.value === 'unknown') {
          appendEvent(events, step, 'unknown', iterationPath);
          return { status: 'unknown', reason: 'confirmation_unknown' };
        }
        if (awaited.value === 'denied') {
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('confirmation_denied');
        }
        if (awaited.value !== 'confirmed') {
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('invalid_confirmation_result');
        }
        appendEvent(events, step, 'completed', iterationPath);
        continue;
      }

      if (step.kind === 'verify') {
        const matches = evaluatePredicate(step.predicate, parameters, stepValues, loopValues);
        if (matches === 'unknown') {
          appendEvent(events, step, 'unknown', iterationPath);
          return { status: 'unknown', reason: 'verification_unknown' };
        }
        if (!matches) {
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('verification_failed');
        }
        appendEvent(events, step, 'completed', iterationPath);
        continue;
      }

      if (step.kind === 'condition') {
        const matches = evaluatePredicate(step.predicate, parameters, stepValues, loopValues);
        if (matches === 'unknown') {
          const terminal = await executeWait(step.id, step.onUnknown.durationMs);
          appendEvent(events, step, terminal ? terminal.status : 'waiting', iterationPath);
          return terminal ?? { status: 'waiting', reason: 'condition_unknown_waited' };
        }
        appendEvent(events, step, 'completed', iterationPath);
        const branchResult = await executeSteps(matches ? step.then : step.else, new Map(stepValues), iterationPath, loopValues);
        if (branchResult) return branchResult;
        continue;
      }

      if (step.kind === 'loop') {
        for (let iteration = 1; iteration <= step.iterations; iteration += 1) {
          if (controller.signal.aborted) return stopForAbort();
          const branchResult = await executeSteps(step.steps, new Map(stepValues), [...iterationPath, iteration], loopValues);
          if (branchResult) {
            appendEvent(events, step, branchResult.status, iterationPath);
            return branchResult;
          }
        }
        appendEvent(events, step, 'completed', iterationPath);
        continue;
      }

      if (step.kind === 'foreach') {
        const items = resolveArgument(step.items, parameters, stepValues, loopValues);
        if (items === UNKNOWN) {
          appendEvent(events, step, 'unknown', iterationPath);
          return { status: 'unknown', reason: 'foreach_items_unknown' };
        }
        if (!Array.isArray(items) || !isJsonValue(items)) {
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('foreach_items_not_json_array');
        }
        if (items.length > step.maxItems || items.length > WORKFLOW_LIMITS.maxLoopIterations) {
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('foreach_items_exceed_bound');
        }
        // Validate the entire collection before running the body so a malformed later item
        // cannot be discovered after earlier iterations have already caused effects.
        if (items.some(item => !matchesType(item, step.itemType))) {
          appendEvent(events, step, 'failed', iterationPath);
          return recoverableFailure('foreach_item_type_mismatch');
        }
        for (let index = 0; index < items.length; index += 1) {
          if (controller.signal.aborted) {
            const terminal = stopForAbort();
            appendEvent(events, step, terminal.status, iterationPath);
            return terminal;
          }
          const nestedLoopValues = new Map(loopValues);
          nestedLoopValues.set(step.id, { item: cloneJsonValue(items[index] as WorkflowJsonValue), index });
          const branchResult = await executeSteps(
            step.steps,
            new Map(stepValues),
            [...iterationPath, index + 1],
            nestedLoopValues,
          );
          if (branchResult) {
            appendEvent(events, step, branchResult.status, iterationPath);
            return branchResult;
          }
        }
        appendEvent(events, step, 'completed', iterationPath);
        continue;
      }

      if (step.kind === 'try') {
        const primary = await executeSteps(step.steps, new Map(stepValues), iterationPath, loopValues);
        let selectedBranch: 'primary' | 'onFailure' = 'primary';
        let branchResult = primary;
        if (primary?.status === 'failed' && primary.recoverable) {
          if (!controller.signal.aborted && Date.now() >= budget.deadlineAtMs) {
            abortReason = 'deadline';
            controller.abort();
          }
          if (controller.signal.aborted) {
            branchResult = stopForAbort();
          } else {
            selectedBranch = 'onFailure';
            // The failure branch sees only the enclosing lexical scope. Values created by
            // the failed primary branch are intentionally not available here.
            branchResult = await executeSteps(step.onFailure, new Map(stepValues), iterationPath, loopValues);
          }
        }
        appendEvent(events, step, branchResult ? branchResult.status : 'completed', iterationPath, undefined, selectedBranch);
        if (branchResult) return branchResult;
        continue;
      }

      if (step.kind === 'output') {
        const value = resolveArgument(step.value, parameters, stepValues, loopValues);
        if (value === UNKNOWN) {
          appendEvent(events, step, 'unknown', iterationPath);
          return { status: 'unknown', reason: 'workflow_output_unknown' };
        }
        const expected = publication.definition.outputs[step.name];
        if (!expected || !matchesType(value, expected)) {
          appendEvent(events, step, 'failed', iterationPath);
          return { status: 'failed', reason: 'workflow_output_type_mismatch' };
        }
        outputValues.set(step.name, value);
        appendEvent(events, step, 'completed', iterationPath);
      }
    }
    return null;
  };

  let terminal: Terminal | null = null;
  try {
    terminal = await executeSteps(publication.definition.steps, new Map(), [], new Map());
  } catch {
    terminal = { status: 'failed', reason: 'interpreter_failure' };
  } finally {
    clearTimeout(deadlineTimer);
    externalSignal?.removeEventListener('abort', abortFromExternal);
  }
  if (!terminal) {
    const hasUnknownOutcome = events.some(event => event.status === 'unknown');
    const missingOutput = Object.keys(publication.definition.outputs).some((name) => !outputValues.has(name));
    terminal = hasUnknownOutcome
      ? { status: 'unknown', reason: 'unresolved_unknown_outcome' }
      : missingOutput ? { status: 'failed', reason: 'missing_workflow_output' } : { status: 'completed' };
  }
  return createResult(mode, terminal.status, runId, publication, outputValues, events, budget, terminal.reason);
}

export async function runWorkflowTrial(
  validationInput: unknown,
  adapter: WorkflowTrialAdapter,
  parameterInput: unknown = {},
  options: WorkflowRunOptions = {},
): Promise<WorkflowTrialResult> {
  if (adapter.mode !== 'trial') return invalidRunResult('trial', options, 'adapter_mode_mismatch') as WorkflowTrialResult;
  if (!isWorkflowValidationSuccess(validationInput)) {
    return invalidRunResult('trial', options, 'invalid_validation') as WorkflowTrialResult;
  }
  const result = await runWorkflowCore(validationInput, 'trial', adapter, parameterInput, options);
  trialResults.add(result);
  return result as WorkflowTrialResult;
}

export function createWorkflowTestRunBinding(
  validationInput: unknown,
  trialInput: unknown,
): WorkflowTestRunBinding | null {
  if (!isWorkflowValidationSuccess(validationInput) || trialInput === null || typeof trialInput !== 'object') return null;
  if (!trialResults.has(trialInput)) return null;
  const trial = trialInput as WorkflowTrialResult;
  if (
    trial.mode !== 'trial' ||
    trial.status !== 'completed' ||
    trial.workflowDigest !== validationInput.workflowDigest ||
    trial.registryDigest !== validationInput.registryDigest ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(trial.runId)
  ) return null;
  const binding: WorkflowTestRunBinding = deepFreeze({
    workflowDigest: trial.workflowDigest,
    registryDigest: trial.registryDigest,
    status: 'passed',
    runId: trial.runId,
  });
  testRunBindings.add(binding);
  return binding;
}

function publishIssue(code: string, message: string): WorkflowPublishResult {
  return { ok: false, issues: [{ path: 'publication', code, message }] };
}

export function publishWorkflow(
  validationInput: unknown,
  testRunInput: unknown,
): WorkflowPublishResult {
  if (!isWorkflowValidationSuccess(validationInput)) {
    return publishIssue('invalid_validation_snapshot', 'Publication requires the immutable result returned by workflow validation.');
  }
  if (testRunInput === null || typeof testRunInput !== 'object' || !testRunBindings.has(testRunInput)) {
    return publishIssue('invalid_test_run', 'Publication requires a passed binding generated from a completed workflow trial.');
  }
  const testRun = testRunInput as WorkflowTestRunBinding;
  if (
    testRun.status !== 'passed' ||
    testRun.workflowDigest !== validationInput.workflowDigest ||
    testRun.registryDigest !== validationInput.registryDigest
  ) return publishIssue('test_run_digest_mismatch', 'Test-run evidence must bind to this exact workflow and capability registry.');

  const publication: PublishedWorkflow = deepFreeze({
    definition: validationInput.definition,
    capabilities: validationInput.capabilities,
    workflowDigest: validationInput.workflowDigest,
    registryDigest: validationInput.registryDigest,
    validation: {
      status: 'valid',
      workflowDigest: validationInput.workflowDigest,
      registryDigest: validationInput.registryDigest,
    },
    testRun,
  });
  publishedSnapshots.add(publication);
  return deepFreeze({ ok: true, publication, issues: [] });
}

export async function runWorkflow(
  publicationInput: unknown,
  adapter: WorkflowExecutionAdapter,
  parameterInput: unknown = {},
  options: WorkflowRunOptions = {},
): Promise<WorkflowRunResult> {
  if (adapter.mode !== 'execution') return invalidRunResult('execution', options, 'adapter_mode_mismatch');
  if (!isPublishedWorkflow(publicationInput)) return invalidRunResult('execution', options, 'invalid_publication');
  return runWorkflowCore(publicationInput, 'execution', adapter, parameterInput, options);
}

/** Trusted local storage restores a publication, never a device grant or a new trial proof. */
export function restoreStoredWorkflowPublication(input: unknown, registry: WorkflowCapabilityRegistry): WorkflowPublishResult {
  if (!isStoredWorkflowVersion(input)) return publishIssue('invalid_stored_version', 'A Main-owned stored version is required.');
  const validation = validateWorkflow(input.definition, registry);
  if (!validation.ok || validation.workflowDigest !== input.workflowDigest || validation.registryDigest !== input.registryDigest) {
    return publishIssue('stored_version_mismatch', 'The stored workflow or current capability registry has changed. Run a new trial before publishing.');
  }
  const publication: PublishedWorkflow = deepFreeze({
    definition: validation.definition,
    capabilities: validation.capabilities,
    workflowDigest: validation.workflowDigest,
    registryDigest: validation.registryDigest,
    validation: input.validation,
    testRun: input.testRun,
  });
  publishedSnapshots.add(publication);
  return { ok: true, publication, issues: [] };
}
