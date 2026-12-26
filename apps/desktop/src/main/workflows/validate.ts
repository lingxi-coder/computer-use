import { createHash } from 'node:crypto';
import type {
  WorkflowCapabilityDefinition,
  WorkflowCapabilityRegistry,
  WorkflowDefinition,
  WorkflowJsonValue,
  WorkflowValidationFailure,
  WorkflowValidationIssue,
  WorkflowValidationResult,
  WorkflowValidationSuccess,
  WorkflowValueType,
} from './types.js';

export const WORKFLOW_LIMITS = Object.freeze({
  maxDefinitionBytes: 64 * 1024,
  maxStepNodes: 256,
  maxNestingDepth: 8,
  maxStepExecutions: 512,
  maxActionExecutions: 128,
  maxLoopIterations: 100,
  maxSingleWaitMs: 60_000,
  maxTotalWaitMs: 120_000,
  maxParameters: 64,
  maxOutputs: 64,
  maxRecordEntries: 64,
  maxStringBytes: 8 * 1024,
  maxJsonNodes: 8_192,
});

const workflowValueTypes = new Set<WorkflowValueType>(['string', 'number', 'boolean', 'json']);
const identifierPattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const validationSnapshots = new WeakSet<object>();

type PlainRecord = Record<string, unknown>;
type StepTypes = Map<string, WorkflowValueType>;

interface Cost {
  stepExecutions: number;
  actionExecutions: number;
  waitMs: number;
}

interface ValidationState {
  readonly issues: WorkflowValidationIssue[];
  readonly ids: Set<string>;
  readonly outputNames: Set<string>;
  stepNodes: number;
  cost: Cost;
}

function isPlainRecord(value: unknown): value is PlainRecord {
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

function hasExactKeys(record: PlainRecord, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function addIssue(
  state: ValidationState,
  path: string,
  code: string,
  message: string,
): void {
  state.issues.push({ path, code, message });
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && identifierPattern.test(value);
}

function validValueType(value: unknown): value is WorkflowValueType {
  return typeof value === 'string' && workflowValueTypes.has(value as WorkflowValueType);
}

interface JsonScanBudget {
  nodes: number;
  bytes: number;
}

function validJsonValue(
  value: unknown,
  depth = 0,
  budget: JsonScanBudget = { nodes: 0, bytes: 0 },
): value is WorkflowJsonValue {
  budget.nodes += 1;
  if (depth > 32 || budget.nodes > WORKFLOW_LIMITS.maxJsonNodes) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'string') {
    const bytes = byteLength(value);
    budget.bytes += bytes;
    return bytes <= WORKFLOW_LIMITS.maxStringBytes && budget.bytes <= WORKFLOW_LIMITS.maxDefinitionBytes;
  }
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) {
    if (value.length > WORKFLOW_LIMITS.maxRecordEntries) return false;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== value.length + 1 || !ownKeys.includes('length')) return false;
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return false;
    }
    return value.every((entry) => validJsonValue(entry, depth + 1, budget));
  }
  if (!isPlainRecord(value) || Object.keys(value).length > WORKFLOW_LIMITS.maxRecordEntries) return false;
  return Object.entries(value).every(([key, entry]) => {
    budget.bytes += byteLength(key);
    return budget.bytes <= WORKFLOW_LIMITS.maxDefinitionBytes && validJsonValue(entry, depth + 1, budget);
  });
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function literalType(value: WorkflowJsonValue): WorkflowValueType {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  return 'json';
}

function isAssignable(actual: WorkflowValueType, expected: WorkflowValueType): boolean {
  return actual === expected || expected === 'json';
}

function compatibleForEquality(left: WorkflowValueType, right: WorkflowValueType): boolean {
  return left === right || left === 'json' || right === 'json';
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isPlainRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function digest(value: unknown): string {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => cloneJson(entry)) as T;
  if (isPlainRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneJson(entry)])) as T;
  }
  return value;
}

function cloneRegistry(registry: Record<string, WorkflowCapabilityDefinition>): WorkflowCapabilityRegistry {
  return deepFreeze(cloneJson(registry));
}

function validateRegistry(input: unknown, state: ValidationState): Record<string, WorkflowCapabilityDefinition> | null {
  if (!isPlainRecord(input) || Object.keys(input).length > WORKFLOW_LIMITS.maxRecordEntries) {
    addIssue(state, 'capabilities', 'invalid_registry', 'Capability registry must be a bounded plain object.');
    return null;
  }

  const registry: Record<string, WorkflowCapabilityDefinition> = Object.create(null) as Record<
    string,
    WorkflowCapabilityDefinition
  >;
  for (const [key, value] of Object.entries(input)) {
    const path = `capabilities.${key}`;
    if (!validIdentifier(key) || !isPlainRecord(value) || !hasExactKeys(value, ['id', 'kind', 'inputs', 'output'])) {
      addIssue(state, path, 'invalid_capability', 'Capability entries must use the closed capability shape.');
      continue;
    }
    if (value.id !== key || (value.kind !== 'observe' && value.kind !== 'action')) {
      addIssue(state, path, 'invalid_capability_identity', 'Capability id and kind must match the registry entry.');
      continue;
    }
    if (!isPlainRecord(value.inputs) || Object.keys(value.inputs).length > WORKFLOW_LIMITS.maxRecordEntries) {
      addIssue(state, `${path}.inputs`, 'invalid_capability_inputs', 'Capability inputs must be a bounded type map.');
      continue;
    }
    let inputsValid = true;
    for (const [name, type] of Object.entries(value.inputs)) {
      if (!validIdentifier(name) || !validValueType(type)) {
        addIssue(state, `${path}.inputs.${name}`, 'invalid_capability_input', 'Capability input names and types must be valid.');
        inputsValid = false;
      }
    }
    if (!inputsValid || (value.output !== null && !validValueType(value.output))) {
      if (inputsValid) addIssue(state, `${path}.output`, 'invalid_capability_output', 'Capability output must be a value type or null.');
      continue;
    }
    registry[key] = {
      id: key,
      kind: value.kind,
      inputs: Object.fromEntries(Object.entries(value.inputs) as [string, WorkflowValueType][]),
      output: value.output,
    };
  }
  return registry;
}

function argumentType(
  input: unknown,
  parameters: ReadonlyMap<string, WorkflowValueType>,
  stepTypes: StepTypes,
  loopTypes: ReadonlyMap<string, WorkflowValueType>,
  path: string,
  state: ValidationState,
): WorkflowValueType | null {
  if (!isPlainRecord(input)) {
    addIssue(state, path, 'invalid_argument', 'Arguments must be a literal or a typed reference.');
    return null;
  }
  if (input.kind === 'literal' && hasExactKeys(input, ['kind', 'value'])) {
    if (!validJsonValue(input.value)) {
      addIssue(state, `${path}.value`, 'invalid_literal', 'Literal values must be bounded JSON data.');
      return null;
    }
    return literalType(input.value);
  }
  if (input.kind !== 'reference' || !hasExactKeys(input, ['kind', 'reference']) || !isPlainRecord(input.reference)) {
    addIssue(state, path, 'invalid_argument', 'Arguments must use the closed literal or reference shape.');
    return null;
  }
  const reference = input.reference;
  if (reference.kind === 'parameter' && hasExactKeys(reference, ['kind', 'name']) && validIdentifier(reference.name)) {
    const type = parameters.get(reference.name);
    if (!type) {
      addIssue(state, `${path}.reference`, 'unknown_parameter', `Parameter '${reference.name}' is not declared.`);
      return null;
    }
    return type;
  }
  if (reference.kind === 'stepOutput' && hasExactKeys(reference, ['kind', 'stepId']) && validIdentifier(reference.stepId)) {
    const type = stepTypes.get(reference.stepId);
    if (!type) {
      addIssue(state, `${path}.reference`, 'unknown_step_output', 'Step output references must name an earlier visible output.');
      return null;
    }
    return type;
  }
  if (reference.kind === 'loopItem' && hasExactKeys(reference, ['kind', 'stepId']) && validIdentifier(reference.stepId)) {
    const type = loopTypes.get(reference.stepId);
    if (!type) {
      addIssue(state, `${path}.reference`, 'unknown_loop_item', 'Loop item references must name a lexically visible foreach step.');
      return null;
    }
    return type;
  }
  if (reference.kind === 'loopIndex' && hasExactKeys(reference, ['kind', 'stepId']) && validIdentifier(reference.stepId)) {
    if (!loopTypes.has(reference.stepId)) {
      addIssue(state, `${path}.reference`, 'unknown_loop_index', 'Loop index references must name a lexically visible foreach step.');
      return null;
    }
    return 'number';
  }
  addIssue(state, `${path}.reference`, 'invalid_reference', 'References must use a declared parameter or earlier step output.');
  return null;
}

function validateArgumentMap(
  value: unknown,
  expected: Readonly<Record<string, WorkflowValueType>>,
  parameters: ReadonlyMap<string, WorkflowValueType>,
  stepTypes: StepTypes,
  loopTypes: ReadonlyMap<string, WorkflowValueType>,
  path: string,
  state: ValidationState,
): boolean {
  if (!isPlainRecord(value) || Object.keys(value).length > WORKFLOW_LIMITS.maxRecordEntries) {
    addIssue(state, path, 'invalid_arguments', 'Arguments must be a bounded plain object.');
    return false;
  }
  const supplied = Object.keys(value);
  const required = Object.keys(expected);
  if (supplied.length !== required.length || required.some((key) => !Object.hasOwn(value, key))) {
    addIssue(state, path, 'argument_mismatch', 'Arguments must provide each registered input exactly once.');
  }
  let valid = true;
  for (const [name, argument] of Object.entries(value)) {
    const expectedType = expected[name];
    if (!expectedType) {
      addIssue(state, `${path}.${name}`, 'unknown_argument', 'Unregistered capability inputs are not allowed.');
      valid = false;
      continue;
    }
    const actualType = argumentType(argument, parameters, stepTypes, loopTypes, `${path}.${name}`, state);
    if (!actualType) valid = false;
    else if (!isAssignable(actualType, expectedType)) {
      addIssue(state, `${path}.${name}`, 'argument_type_mismatch', `Expected ${expectedType}, received ${actualType}.`);
      valid = false;
    }
  }
  return valid;
}

function validateFreeArgumentMap(
  value: unknown,
  parameters: ReadonlyMap<string, WorkflowValueType>,
  stepTypes: StepTypes,
  loopTypes: ReadonlyMap<string, WorkflowValueType>,
  path: string,
  state: ValidationState,
): void {
  if (!isPlainRecord(value) || Object.keys(value).length > WORKFLOW_LIMITS.maxRecordEntries) {
    addIssue(state, path, 'invalid_arguments', 'Arguments must be a bounded plain object.');
    return;
  }
  for (const [name, argument] of Object.entries(value)) {
    if (!validIdentifier(name)) addIssue(state, `${path}.${name}`, 'invalid_argument_name', 'Argument names must be simple identifiers.');
    argumentType(argument, parameters, stepTypes, loopTypes, `${path}.${name}`, state);
  }
}

function validatePredicate(
  input: unknown,
  parameters: ReadonlyMap<string, WorkflowValueType>,
  stepTypes: StepTypes,
  loopTypes: ReadonlyMap<string, WorkflowValueType>,
  path: string,
  state: ValidationState,
): boolean {
  if (!isPlainRecord(input) || !hasExactKeys(input, ['op', 'left', 'right']) || input.op !== 'equals') {
    addIssue(state, path, 'invalid_predicate', 'Predicates must use the closed equals shape.');
    return false;
  }
  const left = argumentType(input.left, parameters, stepTypes, loopTypes, `${path}.left`, state);
  const right = argumentType(input.right, parameters, stepTypes, loopTypes, `${path}.right`, state);
  if (left && right && !compatibleForEquality(left, right)) {
    addIssue(state, path, 'predicate_type_mismatch', 'Equality operands must have compatible types.');
    return false;
  }
  return left !== null && right !== null;
}

function countStepNode(path: string, state: ValidationState): void {
  state.stepNodes += 1;
  if (state.stepNodes > WORKFLOW_LIMITS.maxStepNodes) {
    addIssue(state, path, 'too_many_steps', `A workflow may contain at most ${WORKFLOW_LIMITS.maxStepNodes} step nodes.`);
  }
}

function validateSteps(
  input: unknown,
  parameters: ReadonlyMap<string, WorkflowValueType>,
  registry: Readonly<Record<string, WorkflowCapabilityDefinition>>,
  outputs: Readonly<Record<string, WorkflowValueType>>,
  stepTypes: StepTypes,
  path: string,
  depth: number,
  topLevel: boolean,
  allowEmpty: boolean,
  state: ValidationState,
  loopTypes: ReadonlyMap<string, WorkflowValueType> = new Map(),
): StepTypes {
  if (!Array.isArray(input) || (!allowEmpty && input.length === 0) || input.length > WORKFLOW_LIMITS.maxStepNodes) {
    addIssue(state, path, 'invalid_steps', 'Step lists must be non-empty bounded arrays.');
    return stepTypes;
  }
  if (depth > WORKFLOW_LIMITS.maxNestingDepth) {
    addIssue(state, path, 'nesting_too_deep', `Workflow nesting is limited to ${WORKFLOW_LIMITS.maxNestingDepth}.`);
    return stepTypes;
  }

  let outputSuffixStarted = false;
  for (let index = 0; index < input.length; index += 1) {
    const stepPath = `${path}[${index}]`;
    const step = input[index];
    if (!isPlainRecord(step) || typeof step.kind !== 'string' || typeof step.id !== 'string') {
      addIssue(state, stepPath, 'invalid_step', 'Each step must be an object with kind and id.');
      continue;
    }
    countStepNode(stepPath, state);
    if (!validIdentifier(step.id)) addIssue(state, `${stepPath}.id`, 'invalid_step_id', 'Step ids must be simple stable identifiers.');
    if (state.ids.has(step.id)) addIssue(state, `${stepPath}.id`, 'duplicate_step_id', `Step id '${step.id}' is already used.`);
    state.ids.add(step.id);

    if (step.kind === 'output') {
      outputSuffixStarted = true;
      if (!topLevel || !hasExactKeys(step, ['kind', 'id', 'name', 'value']) || !validIdentifier(step.name)) {
        addIssue(state, stepPath, 'invalid_output_step', 'Output steps are closed-shape top-level steps with a declared name.');
        continue;
      }
      const expected = outputs[step.name];
      if (!expected) addIssue(state, `${stepPath}.name`, 'undeclared_output', `Output '${step.name}' is not declared.`);
      if (state.outputNames.has(step.name)) addIssue(state, `${stepPath}.name`, 'duplicate_output', `Output '${step.name}' is assigned more than once.`);
      state.outputNames.add(step.name);
      const actual = argumentType(step.value, parameters, stepTypes, loopTypes, `${stepPath}.value`, state);
      if (expected && actual && !isAssignable(actual, expected)) {
        addIssue(state, `${stepPath}.value`, 'output_type_mismatch', `Output '${step.name}' expects ${expected}, received ${actual}.`);
      }
      state.cost.stepExecutions += 1;
      continue;
    }
    if (outputSuffixStarted) addIssue(state, stepPath, 'output_not_terminal', 'Output assignments must be the final top-level steps.');

    state.cost.stepExecutions += 1;
    switch (step.kind) {
      case 'observe':
      case 'action': {
        if (!hasExactKeys(step, ['kind', 'id', 'capability', 'arguments']) || !validIdentifier(step.capability)) {
          addIssue(state, stepPath, 'invalid_capability_step', 'Capability steps must use the closed shape.');
          break;
        }
        const capability = registry[step.capability];
        if (!capability || capability.kind !== step.kind) {
          addIssue(state, `${stepPath}.capability`, 'unregistered_capability', 'Step kind must match a registered host capability.');
          break;
        }
        validateArgumentMap(step.arguments, capability.inputs, parameters, stepTypes, loopTypes, `${stepPath}.arguments`, state);
        if (step.kind === 'action') state.cost.actionExecutions += 1;
        if (capability.output) stepTypes.set(step.id, capability.output);
        break;
      }
      case 'wait': {
        if (!hasExactKeys(step, ['kind', 'id', 'durationMs']) || !isBoundedInteger(step.durationMs, 1, WORKFLOW_LIMITS.maxSingleWaitMs)) {
          addIssue(state, stepPath, 'invalid_wait', 'Wait steps require a bounded positive duration.');
          break;
        }
        state.cost.waitMs += step.durationMs;
        break;
      }
      case 'confirm': {
        if (!hasExactKeys(step, ['kind', 'id', 'prompt', 'context']) || typeof step.prompt !== 'string' || !step.prompt.trim() || byteLength(step.prompt) > WORKFLOW_LIMITS.maxStringBytes) {
          addIssue(state, stepPath, 'invalid_confirmation', 'Confirmation steps require a bounded non-empty prompt and context map.');
          break;
        }
        validateFreeArgumentMap(step.context, parameters, stepTypes, loopTypes, `${stepPath}.context`, state);
        break;
      }
      case 'verify': {
        if (!hasExactKeys(step, ['kind', 'id', 'predicate'])) {
          addIssue(state, stepPath, 'invalid_verify', 'Verification steps must use the closed shape.');
          break;
        }
        validatePredicate(step.predicate, parameters, stepTypes, loopTypes, `${stepPath}.predicate`, state);
        break;
      }
      case 'condition': {
        if (!hasExactKeys(step, ['kind', 'id', 'predicate', 'then', 'else', 'onUnknown']) || !isPlainRecord(step.onUnknown) || !hasExactKeys(step.onUnknown, ['kind', 'durationMs']) || step.onUnknown.kind !== 'wait' || !isBoundedInteger(step.onUnknown.durationMs, 1, WORKFLOW_LIMITS.maxSingleWaitMs)) {
          addIssue(state, stepPath, 'invalid_condition', 'Conditions require true/false step lists and a bounded explicit unknown wait arm.');
          break;
        }
        validatePredicate(step.predicate, parameters, stepTypes, loopTypes, `${stepPath}.predicate`, state);
        const baseCost = { ...state.cost };
        validateSteps(step.then, parameters, registry, outputs, new Map(stepTypes), `${stepPath}.then`, depth + 1, false, true, state, loopTypes);
        const thenCost = subtractCost(state.cost, baseCost);
        state.cost = { ...baseCost };
        validateSteps(step.else, parameters, registry, outputs, new Map(stepTypes), `${stepPath}.else`, depth + 1, false, true, state, loopTypes);
        const elseCost = subtractCost(state.cost, baseCost);
        const branchCost = maxCost(thenCost, elseCost);
        state.cost = addCost(baseCost, {
          stepExecutions: branchCost.stepExecutions,
          actionExecutions: branchCost.actionExecutions,
          waitMs: Math.max(branchCost.waitMs, step.onUnknown.durationMs),
        });
        break;
      }
      case 'loop': {
        if (!hasExactKeys(step, ['kind', 'id', 'iterations', 'steps']) || !isBoundedInteger(step.iterations, 1, WORKFLOW_LIMITS.maxLoopIterations)) {
          addIssue(state, stepPath, 'invalid_loop', 'Loops require a bounded positive iteration count.');
          break;
        }
        const baseCost = { ...state.cost };
        validateSteps(step.steps, parameters, registry, outputs, new Map(stepTypes), `${stepPath}.steps`, depth + 1, false, false, state, loopTypes);
        const bodyCost = subtractCost(state.cost, baseCost);
        state.cost = addCost(baseCost, {
          stepExecutions: bodyCost.stepExecutions * step.iterations,
          actionExecutions: bodyCost.actionExecutions * step.iterations,
          waitMs: bodyCost.waitMs * step.iterations,
        });
        break;
      }
      case 'foreach': {
        if (!hasExactKeys(step, ['kind', 'id', 'items', 'itemType', 'maxItems', 'steps'])
          || !validValueType(step.itemType)
          || !isBoundedInteger(step.maxItems, 1, WORKFLOW_LIMITS.maxLoopIterations)) {
          addIssue(state, stepPath, 'invalid_foreach', `Finite dataset loops require a valid item type and maxItems from 1 to ${WORKFLOW_LIMITS.maxLoopIterations}.`);
          break;
        }
        const itemsType = argumentType(step.items, parameters, stepTypes, loopTypes, `${stepPath}.items`, state);
        if (itemsType && itemsType !== 'json') {
          addIssue(state, `${stepPath}.items`, 'foreach_items_type_mismatch', 'Finite dataset sources must be JSON arrays.');
        }
        const baseCost = { ...state.cost };
        const nestedLoopTypes = new Map(loopTypes);
        nestedLoopTypes.set(step.id, step.itemType);
        validateSteps(
          step.steps,
          parameters,
          registry,
          outputs,
          new Map(stepTypes),
          `${stepPath}.steps`,
          depth + 1,
          false,
          false,
          state,
          nestedLoopTypes,
        );
        const bodyCost = subtractCost(state.cost, baseCost);
        state.cost = addCost(baseCost, {
          stepExecutions: bodyCost.stepExecutions * step.maxItems,
          actionExecutions: bodyCost.actionExecutions * step.maxItems,
          waitMs: bodyCost.waitMs * step.maxItems,
        });
        break;
      }
      case 'try': {
        if (!hasExactKeys(step, ['kind', 'id', 'steps', 'onFailure'])) {
          addIssue(state, stepPath, 'invalid_try', 'Try steps require closed primary and on-failure branches.');
          break;
        }
        const baseCost = { ...state.cost };
        validateSteps(step.steps, parameters, registry, outputs, new Map(stepTypes), `${stepPath}.steps`, depth + 1, false, false, state, loopTypes);
        const primaryCost = subtractCost(state.cost, baseCost);
        state.cost = { ...baseCost };
        validateSteps(step.onFailure, parameters, registry, outputs, new Map(stepTypes), `${stepPath}.onFailure`, depth + 1, false, false, state, loopTypes);
        const failureCost = subtractCost(state.cost, baseCost);
        // The primary path always runs through its failing step before the fallback is eligible.
        state.cost = addCost(baseCost, addCost(primaryCost, failureCost));
        break;
      }
      default:
        addIssue(state, `${stepPath}.kind`, 'unknown_step_kind', `Step kind '${step.kind}' is not supported.`);
    }
  }
  return stepTypes;
}

function isBoundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function subtractCost(total: Cost, before: Cost): Cost {
  return {
    stepExecutions: total.stepExecutions - before.stepExecutions,
    actionExecutions: total.actionExecutions - before.actionExecutions,
    waitMs: total.waitMs - before.waitMs,
  };
}

function maxCost(left: Cost, right: Cost): Cost {
  return {
    stepExecutions: Math.max(left.stepExecutions, right.stepExecutions),
    actionExecutions: Math.max(left.actionExecutions, right.actionExecutions),
    waitMs: Math.max(left.waitMs, right.waitMs),
  };
}

function addCost(left: Cost, right: Cost): Cost {
  return {
    stepExecutions: left.stepExecutions + right.stepExecutions,
    actionExecutions: left.actionExecutions + right.actionExecutions,
    waitMs: left.waitMs + right.waitMs,
  };
}

function checkParametersAndOutputs(
  value: unknown,
  path: string,
  state: ValidationState,
): Readonly<Record<string, WorkflowValueType>> | null {
  const limit = path === 'parameters' ? WORKFLOW_LIMITS.maxParameters : WORKFLOW_LIMITS.maxOutputs;
  if (!isPlainRecord(value) || Object.keys(value).length > limit) {
    addIssue(state, path, 'invalid_value_map', `${path} must be a bounded map of names to value types.`);
    return null;
  }
  const entries: [string, WorkflowValueType][] = [];
  for (const [name, type] of Object.entries(value)) {
    if (!validIdentifier(name) || !validValueType(type)) {
      addIssue(state, `${path}.${name}`, 'invalid_value_type', 'Names and value types must use the closed supported set.');
      continue;
    }
    entries.push([name, type]);
  }
  return Object.fromEntries(entries);
}

function normalizeLimits(input: unknown, state: ValidationState): WorkflowDefinition['limits'] | null {
  if (!isPlainRecord(input) || !hasExactKeys(input, ['maxStepExecutions', 'maxActionExecutions', 'maxWaitMs'])) {
    addIssue(state, 'limits', 'invalid_limits', 'Workflow limits must use the closed bounded limits shape.');
    return null;
  }
  if (
    !isBoundedInteger(input.maxStepExecutions, 1, WORKFLOW_LIMITS.maxStepExecutions) ||
    !isBoundedInteger(input.maxActionExecutions, 0, WORKFLOW_LIMITS.maxActionExecutions) ||
    !isBoundedInteger(input.maxWaitMs, 0, WORKFLOW_LIMITS.maxTotalWaitMs)
  ) {
    addIssue(state, 'limits', 'limit_out_of_range', 'Declared workflow limits exceed the interpreter maximum.');
    return null;
  }
  return {
    maxStepExecutions: input.maxStepExecutions,
    maxActionExecutions: input.maxActionExecutions,
    maxWaitMs: input.maxWaitMs,
  };
}

function failure(issues: WorkflowValidationIssue[]): WorkflowValidationFailure {
  return { ok: false, issues: deepFreeze(issues) };
}

export function validateWorkflow(definitionInput: unknown, registryInput: unknown): WorkflowValidationResult {
  const state: ValidationState = {
    issues: [],
    ids: new Set<string>(),
    outputNames: new Set<string>(),
    stepNodes: 0,
    cost: { stepExecutions: 0, actionExecutions: 0, waitMs: 0 },
  };
  if (!isPlainRecord(definitionInput) || !hasExactKeys(definitionInput, ['id', 'version', 'parameters', 'outputs', 'limits', 'steps'])) {
    addIssue(state, 'workflow', 'invalid_workflow', 'Workflow must use the closed definition shape.');
    return failure(state.issues);
  }
  if (!validJsonValue(definitionInput)) {
    addIssue(state, 'workflow', 'not_json_data', 'Workflow definitions must contain only bounded plain JSON data.');
    return failure(state.issues);
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(definitionInput);
  } catch {
    addIssue(state, 'workflow', 'not_serializable', 'Workflow must contain only finite JSON data.');
    return failure(state.issues);
  }
  if (!serialized || byteLength(serialized) > WORKFLOW_LIMITS.maxDefinitionBytes) {
    addIssue(state, 'workflow', 'workflow_too_large', `Workflow definitions are limited to ${WORKFLOW_LIMITS.maxDefinitionBytes} bytes.`);
    return failure(state.issues);
  }
  if (!validIdentifier(definitionInput.id) || !isBoundedInteger(definitionInput.version, 1, 1_000_000)) {
    addIssue(state, 'workflow', 'invalid_identity', 'Workflow id and positive version must be valid.');
  }

  const registry = validateRegistry(registryInput, state);
  const parametersRecord = checkParametersAndOutputs(definitionInput.parameters, 'parameters', state);
  const outputs = checkParametersAndOutputs(definitionInput.outputs, 'outputs', state);
  const limits = normalizeLimits(definitionInput.limits, state);
  const parameters = new Map(Object.entries(parametersRecord ?? {}));
  const safeRegistry = registry ?? Object.create(null) as Record<string, WorkflowCapabilityDefinition>;

  if (outputs) {
    validateSteps(definitionInput.steps, parameters, safeRegistry, outputs, new Map(), 'steps', 0, true, false, state);
    const declared = Object.keys(outputs);
    for (const output of declared) {
      if (!state.outputNames.has(output)) addIssue(state, 'steps', 'unassigned_output', `Declared output '${output}' has no assignment.`);
    }
    for (const output of state.outputNames) {
      if (!Object.hasOwn(outputs, output)) addIssue(state, 'steps', 'undeclared_output', `Output '${output}' is not declared.`);
    }
  }

  if (limits) {
    if (state.cost.stepExecutions > limits.maxStepExecutions) addIssue(state, 'limits.maxStepExecutions', 'step_budget_too_small', 'The declared step budget is below the workflow worst-case execution count.');
    if (state.cost.actionExecutions > limits.maxActionExecutions) addIssue(state, 'limits.maxActionExecutions', 'action_budget_too_small', 'The declared action budget is below the workflow worst-case action count.');
    if (state.cost.waitMs > limits.maxWaitMs) addIssue(state, 'limits.maxWaitMs', 'wait_budget_too_small', 'The declared wait budget is below the workflow worst-case wait duration.');
  }
  if (state.stepNodes > WORKFLOW_LIMITS.maxStepNodes) addIssue(state, 'steps', 'step_node_limit_exceeded', 'Workflow exceeds the structural step-node limit.');
  if (state.issues.length || !registry || !parametersRecord || !outputs || !limits) return failure(state.issues);

  const normalized: WorkflowDefinition = {
    id: definitionInput.id as string,
    version: definitionInput.version as number,
    parameters: parametersRecord,
    outputs,
    limits,
    steps: cloneJson(definitionInput.steps) as unknown as WorkflowDefinition['steps'],
  };
  const frozenDefinition = deepFreeze(normalized);
  const frozenRegistry = cloneRegistry(registry);
  const success: WorkflowValidationSuccess = {
    ok: true,
    definition: frozenDefinition,
    capabilities: frozenRegistry,
    workflowDigest: digest(frozenDefinition),
    registryDigest: digest(frozenRegistry),
    issues: [],
  };
  const frozenSuccess = deepFreeze(success);
  validationSnapshots.add(frozenSuccess);
  return frozenSuccess;
}

export function isWorkflowValidationSuccess(value: unknown): value is WorkflowValidationSuccess {
  return value !== null && typeof value === 'object' && validationSnapshots.has(value);
}
