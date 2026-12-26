import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createWorkflowRootBudget,
  createWorkflowTestRunBinding,
  publishWorkflow,
  runWorkflow,
  runWorkflowTrial,
} from '../src/main/workflows/interpreter.js';
import { validateWorkflow } from '../src/main/workflows/validate.js';
import type {
  WorkflowAdapter,
  WorkflowCapabilityRegistry,
  WorkflowDefinition,
} from '../src/main/workflows/types.js';

const registry: WorkflowCapabilityRegistry = {
  readFlag: { id: 'readFlag', kind: 'observe', inputs: {}, output: 'boolean' },
  readList: { id: 'readList', kind: 'observe', inputs: {}, output: 'json' },
  writeValue: { id: 'writeValue', kind: 'action', inputs: { value: 'string' }, output: 'string' },
  tick: { id: 'tick', kind: 'action', inputs: {}, output: null },
};

function definition(steps: WorkflowDefinition['steps'], overrides: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return {
    id: 'sample-workflow',
    version: 1,
    parameters: {},
    outputs: {},
    limits: { maxStepExecutions: 32, maxActionExecutions: 16, maxWaitMs: 2_000 },
    steps,
    ...overrides,
  };
}

async function publish(
  def: WorkflowDefinition,
  parameterInput: unknown = {},
  trial: WorkflowAdapter & { readonly mode: 'trial' } = trialAdapter(),
) {
  const validation = validateWorkflow(def, registry);
  if (!validation.ok) throw new Error(JSON.stringify(validation.issues));
  const trialResult = await runWorkflowTrial(validation, trial, parameterInput);
  const testRun = createWorkflowTestRunBinding(validation, trialResult);
  if (!testRun) throw new Error(`workflow trial was not publishable: ${trialResult.status}`);
  const result = publishWorkflow(validation, testRun);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.publication;
}

function createAdapter<T extends 'trial' | 'execution'>(
  mode: T,
  overrides: Partial<Omit<WorkflowAdapter, 'mode'>> = {},
): WorkflowAdapter & { readonly mode: T } {
  return {
    async observe() {
      return { status: 'known', value: true };
    },
    async action(request) {
      return {
        status: 'completed',
        effect: 'verified',
        evidenceRef: `adapter:${request.stepId}`,
        ...(request.arguments.value === undefined ? {} : { value: request.arguments.value }),
      };
    },
    async confirm() {
      return 'confirmed';
    },
    async wait() {},
    ...overrides,
    mode,
  };
}

function adapter(overrides: Partial<Omit<WorkflowAdapter, 'mode'>> = {}) {
  return createAdapter('execution', overrides);
}

function trialAdapter(overrides: Partial<Omit<WorkflowAdapter, 'mode'>> = {}) {
  return createAdapter('trial', overrides);
}

test('validation, trial, publication, and execution bind the same immutable workflow', async () => {
  const source = definition([
    { kind: 'observe', id: 'read', capability: 'readFlag', arguments: {} },
    {
      kind: 'condition',
      id: 'branch',
      predicate: {
        op: 'equals',
        left: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'read' } },
        right: { kind: 'literal', value: true },
      },
      then: [{ kind: 'action', id: 'write', capability: 'writeValue', arguments: { value: { kind: 'literal', value: 'done' } } }],
      else: [],
      onUnknown: { kind: 'wait', durationMs: 25 },
    },
    { kind: 'output', id: 'result', name: 'label', value: { kind: 'literal', value: 'complete' } },
  ], {
    outputs: { label: 'string' },
    limits: { maxStepExecutions: 8, maxActionExecutions: 2, maxWaitMs: 100 },
  });

  const validation = validateWorkflow(source, registry);
  assert.equal(validation.ok, true);
  if (!validation.ok) return;
  assert.equal(Object.isFrozen(validation.definition.steps), true);
  assert.equal(Object.isFrozen(validation.definition.steps[0]), true);
  const trial = await runWorkflowTrial(validation, trialAdapter());
  assert.equal(trial.mode, 'trial');
  assert.equal(trial.status, 'completed');
  const testRun = createWorkflowTestRunBinding(validation, trial);
  assert.notEqual(testRun, null);
  if (!testRun) return;
  const published = publishWorkflow(validation, testRun);
  assert.equal(published.ok, true);
  if (!published.ok) return;
  assert.equal(published.publication.testRun.workflowDigest, published.publication.workflowDigest);
  assert.equal(Object.isFrozen(published.publication), true);
  assert.equal(publishWorkflow({ ...validation }, testRun).ok, false);
  const untested = publishWorkflow(validation, undefined);
  assert.equal(untested.ok, false);
  assert.equal(!untested.ok && untested.issues.some((issue) => issue.code === 'invalid_test_run'), true);

  const execution = await runWorkflow(published.publication, adapter());
  assert.equal(execution.mode, 'execution');
  assert.equal(execution.status, 'completed');
  assert.deepEqual(execution.outputs, { label: 'complete' });

  const wrongType = structuredClone(source) as unknown as { steps: Array<Record<string, unknown>> };
  wrongType.steps[1]!.predicate = {
    op: 'equals',
    left: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'read' } },
    right: { kind: 'literal', value: 'true' },
  };
  const typeFailure = validateWorkflow(wrongType, registry);
  assert.equal(typeFailure.ok, false);
  assert.equal(!typeFailure.ok && typeFailure.issues.some((issue) => issue.code === 'predicate_type_mismatch'), true);

  const extraField = { ...source, unsafeScript: 'process.exit(1)' };
  assert.equal(validateWorkflow(extraField, registry).ok, false);
  assert.equal(publishWorkflow(validation, {
    workflowDigest: '0'.repeat(64),
    registryDigest: validation.registryDigest,
    status: 'passed',
    runId: 'mismatched',
  }).ok, false);
});

test('unknown condition waits once and never selects its false branch', async () => {
  const publication = await publish(definition([
    { kind: 'observe', id: 'read', capability: 'readFlag', arguments: {} },
    {
      kind: 'condition',
      id: 'branch',
      predicate: {
        op: 'equals',
        left: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'read' } },
        right: { kind: 'literal', value: true },
      },
      then: [{ kind: 'action', id: 'then-action', capability: 'tick', arguments: {} }],
      else: [{ kind: 'action', id: 'else-action', capability: 'tick', arguments: {} }],
      onUnknown: { kind: 'wait', durationMs: 40 },
    },
  ]));
  const calls: string[] = [];
  let waited = 0;
  const result = await runWorkflow(publication, adapter({
    async observe(request) {
      calls.push(request.stepId);
      return { status: 'unknown' };
    },
    async action(request) {
      calls.push(request.stepId);
      return { status: 'completed', effect: 'verified', evidenceRef: 'test:branch-effect' };
    },
    async wait(request) {
      waited += request.durationMs;
    },
  }));
  assert.equal(result.status, 'waiting');
  assert.deepEqual(calls, ['read']);
  assert.equal(waited, 40);
  assert.deepEqual(result.events.map((event) => event.status), ['unknown', 'waiting']);
});

test('a known read result can complete without an action receipt', async () => {
  const publication = await publish(definition([
    { kind: 'observe', id: 'read', capability: 'readFlag', arguments: {} },
    {
      kind: 'verify',
      id: 'check',
      predicate: {
        op: 'equals',
        left: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'read' } },
        right: { kind: 'literal', value: true },
      },
    },
    { kind: 'output', id: 'result', name: 'ok', value: { kind: 'literal', value: true } },
  ], {
    outputs: { ok: 'boolean' },
    limits: { maxStepExecutions: 3, maxActionExecutions: 0, maxWaitMs: 0 },
  }));
  const result = await runWorkflow(publication, adapter({
    async observe(request) {
      assert.equal(request.kind, 'observe');
      return { status: 'known', value: true };
    },
  }));
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.outputs, { ok: true });
  assert.equal(result.events[0]?.evidenceRef, undefined);
});

test('typed parameters and earlier step outputs feed verification and declared outputs', async () => {
  const metadata = { source: 'test' };
  const publication = await publish(definition([
    {
      kind: 'confirm',
      id: 'approve',
      prompt: 'Continue?',
      context: { metadata: { kind: 'reference', reference: { kind: 'parameter', name: 'metadata' } } },
    },
    {
      kind: 'action',
      id: 'write',
      capability: 'writeValue',
      arguments: { value: { kind: 'reference', reference: { kind: 'parameter', name: 'message' } } },
    },
    {
      kind: 'verify',
      id: 'check',
      predicate: {
        op: 'equals',
        left: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'write' } },
        right: { kind: 'reference', reference: { kind: 'parameter', name: 'message' } },
      },
    },
    { kind: 'output', id: 'result', name: 'echo', value: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'write' } } },
  ], {
    parameters: { message: 'string', metadata: 'json' },
    outputs: { echo: 'string' },
    limits: { maxStepExecutions: 4, maxActionExecutions: 1, maxWaitMs: 0 },
  }), { message: 'ready', metadata });
  let received = '';
  const result = await runWorkflow(publication, adapter({
    async action(request) {
      received = request.arguments.value as string;
      return { status: 'completed', effect: 'verified', evidenceRef: 'test:effect/1', value: received };
    },
  }), { message: 'ready', metadata });
  assert.equal(result.status, 'completed');
  assert.equal(received, 'ready');
  assert.deepEqual(result.outputs, { echo: 'ready' });
  assert.equal(result.events.find((event) => event.stepId === 'write')?.evidenceRef, 'test:effect/1');
  assert.equal(Object.isFrozen(metadata), false);
});

test('foreach binds typed item and zero-based index only within each bounded iteration', async () => {
  const publication = await publish(definition([
    {
      kind: 'foreach',
      id: 'items',
      items: { kind: 'reference', reference: { kind: 'parameter', name: 'values' } },
      itemType: 'string',
      maxItems: 2,
      steps: [
        { kind: 'action', id: 'write', capability: 'writeValue', arguments: {
          value: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'items' } },
        } },
        { kind: 'confirm', id: 'inspect', prompt: 'Continue?', context: {
          item: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'items' } },
          index: { kind: 'reference', reference: { kind: 'loopIndex', stepId: 'items' } },
        } },
      ],
    },
  ], {
    parameters: { values: 'json' },
    limits: { maxStepExecutions: 5, maxActionExecutions: 2, maxWaitMs: 0 },
  }), { values: ['alpha', 'beta'] });

  const actionValues: unknown[] = [];
  const contexts: unknown[] = [];
  const result = await runWorkflow(publication, adapter({
    async action(request) {
      actionValues.push(request.arguments.value);
      return { status: 'completed', effect: 'verified', evidenceRef: `test:${request.stepId}`, value: request.arguments.value as string };
    },
    async confirm(request) {
      contexts.push({ item: request.context.item, index: request.context.index });
      return 'confirmed';
    },
  }), { values: ['alpha', 'beta'] });

  assert.equal(result.status, 'completed');
  assert.deepEqual(actionValues, ['alpha', 'beta']);
  assert.deepEqual(contexts, [{ item: 'alpha', index: 0 }, { item: 'beta', index: 1 }]);
  assert.deepEqual(result.events.map(event => [event.stepId, event.iterationPath]), [
    ['write', [1]], ['inspect', [1]], ['write', [2]], ['inspect', [2]], ['items', []],
  ]);
});

test('foreach checks the whole array bound and all item types before any adapter input', async () => {
  const publication = await publish(definition([
    {
      kind: 'foreach', id: 'items',
      items: { kind: 'reference', reference: { kind: 'parameter', name: 'values' } },
      itemType: 'string', maxItems: 2,
      steps: [{ kind: 'action', id: 'write', capability: 'writeValue', arguments: {
        value: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'items' } },
      } }],
    },
  ], {
    parameters: { values: 'json' },
    limits: { maxStepExecutions: 3, maxActionExecutions: 2, maxWaitMs: 0 },
  }), { values: [] });

  for (const [values, reason] of [
    [{ not: 'an array' }, 'foreach_items_not_json_array'],
    [['first', 'second', 'third'], 'foreach_items_exceed_bound'],
    [['valid first item', false], 'foreach_item_type_mismatch'],
  ] as const) {
    let actions = 0;
    const result = await runWorkflow(publication, adapter({
      async action() {
        actions += 1;
        return { status: 'completed', effect: 'verified', evidenceRef: 'test:should-not-run' };
      },
    }), { values });
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, reason);
    assert.equal(actions, 0, `${reason} must be detected before the body starts`);
  }

  const empty = await runWorkflow(publication, adapter(), { values: [] });
  assert.equal(empty.status, 'completed');
  assert.deepEqual(empty.events.map(event => event.stepId), ['items']);

  const sparse = new Array(2) as unknown[];
  sparse[0] = 'first';
  let getterCalls = 0;
  const accessorArray: unknown[] = ['first', 'second'];
  Object.defineProperty(accessorArray, '1', { enumerable: true, configurable: true, get() { getterCalls += 1; return 'second'; } });
  for (const values of [sparse, accessorArray]) {
    let actions = 0;
    const invalid = await runWorkflow(publication, adapter({
      async action() {
        actions += 1;
        return { status: 'completed', effect: 'verified', evidenceRef: 'test:should-not-run' };
      },
    }), { values });
    assert.equal(invalid.status, 'failed');
    assert.equal(invalid.reason, 'invalid_parameters');
    assert.equal(actions, 0);
  }
  assert.equal(getterCalls, 0, 'validation must inspect data descriptors without invoking accessors');
});

test('foreach items that are unknown stop before any body action, and unused unknown reads cannot complete', async () => {
  const publication = await publish(definition([
    { kind: 'observe', id: 'read-list', capability: 'readList', arguments: {} },
    {
      kind: 'foreach', id: 'items',
      items: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'read-list' } },
      itemType: 'string', maxItems: 2,
      steps: [{ kind: 'action', id: 'write', capability: 'writeValue', arguments: {
        value: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'items' } },
      } }],
    },
  ], { limits: { maxStepExecutions: 4, maxActionExecutions: 2, maxWaitMs: 0 } }), {}, trialAdapter({
    async observe() { return { status: 'known', value: ['trial'] }; },
  }));

  let actions = 0;
  const result = await runWorkflow(publication, adapter({
    async observe() { return { status: 'unknown' }; },
    async action() {
      actions += 1;
      return { status: 'completed', effect: 'verified', evidenceRef: 'test:should-not-run' };
    },
  }));
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'foreach_items_unknown');
  assert.equal(actions, 0);

  const unknownBeforeAction = await runWorkflow(await publish(definition([
    { kind: 'observe', id: 'read', capability: 'readFlag', arguments: {} },
    { kind: 'action', id: 'must-not-run', capability: 'tick', arguments: {} },
  ])), adapter({
    async observe() { return { status: 'unknown' }; },
    async action() {
      actions += 1;
      return { status: 'completed', effect: 'verified', evidenceRef: 'test:must-not-run' };
    },
  }));
  assert.equal(unknownBeforeAction.status, 'unknown');
  assert.equal(unknownBeforeAction.reason, 'unresolved_unknown_before_action');
  assert.equal(actions, 0);

  const unusedUnknown = await runWorkflow(await publish(definition([
    { kind: 'observe', id: 'read', capability: 'readFlag', arguments: {} },
  ])), adapter({ async observe() { return { status: 'unknown' }; } }));
  assert.equal(unusedUnknown.status, 'unknown');
  assert.equal(unusedUnknown.reason, 'unresolved_unknown_outcome');
});

test('foreach item/index references are typed, lexically scoped, and do not leak body outputs', () => {
  const nested = definition([
    {
      kind: 'foreach', id: 'outer',
      items: { kind: 'literal', value: [['a', 'b']] }, itemType: 'json', maxItems: 2,
      steps: [{
        kind: 'foreach', id: 'inner',
        items: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'outer' } },
        itemType: 'string', maxItems: 2,
        steps: [{ kind: 'confirm', id: 'confirm', prompt: 'Continue?', context: {
          item: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'inner' } },
          outerIndex: { kind: 'reference', reference: { kind: 'loopIndex', stepId: 'outer' } },
          innerIndex: { kind: 'reference', reference: { kind: 'loopIndex', stepId: 'inner' } },
        } }],
      }],
    },
  ]);
  assert.equal(validateWorkflow(nested, registry).ok, true);

  const wrongIndexType = definition([{
    kind: 'foreach', id: 'items', items: { kind: 'literal', value: ['a'] }, itemType: 'string', maxItems: 1,
    steps: [{ kind: 'verify', id: 'check', predicate: {
      op: 'equals',
      left: { kind: 'reference', reference: { kind: 'loopIndex', stepId: 'items' } },
      right: { kind: 'literal', value: '0' },
    } }],
  }]);
  const wrongType = validateWorkflow(wrongIndexType, registry);
  assert.equal(wrongType.ok, false);
  assert.equal(!wrongType.ok && wrongType.issues.some(issue => issue.code === 'predicate_type_mismatch'), true);

  const escapedItem = definition([
    { kind: 'foreach', id: 'items', items: { kind: 'literal', value: ['a'] }, itemType: 'string', maxItems: 1,
      steps: [{ kind: 'observe', id: 'inside', capability: 'readFlag', arguments: {} }] },
    { kind: 'verify', id: 'outside', predicate: {
      op: 'equals',
      left: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'items' } },
      right: { kind: 'literal', value: 'a' },
    } },
  ]);
  const escapedItemResult = validateWorkflow(escapedItem, registry);
  assert.equal(escapedItemResult.ok, false);
  assert.equal(!escapedItemResult.ok && escapedItemResult.issues.some(issue => issue.code === 'unknown_loop_item'), true);

  const escapedOutput = definition([
    { kind: 'foreach', id: 'items', items: { kind: 'literal', value: ['a'] }, itemType: 'string', maxItems: 1,
      steps: [{ kind: 'observe', id: 'inside', capability: 'readFlag', arguments: {} }] },
    { kind: 'verify', id: 'outside', predicate: {
      op: 'equals',
      left: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'inside' } },
      right: { kind: 'literal', value: true },
    } },
  ]);
  const escapedOutputResult = validateWorkflow(escapedOutput, registry);
  assert.equal(escapedOutputResult.ok, false);
  assert.equal(!escapedOutputResult.ok && escapedOutputResult.issues.some(issue => issue.code === 'unknown_step_output'), true);

  const excessiveBound = validateWorkflow(definition([{
    kind: 'foreach', id: 'too-many', items: { kind: 'literal', value: [] }, itemType: 'string', maxItems: 101,
    steps: [{ kind: 'wait', id: 'wait', durationMs: 1 }],
  }]), registry);
  assert.equal(excessiveBound.ok, false);
  assert.equal(!excessiveBound.ok && excessiveBound.issues.some(issue => issue.code === 'invalid_foreach'), true);
});

test('foreach worst-case cost multiplies body cost and shares the root action budget', async () => {
  const tooSmall = validateWorkflow(definition([{
    kind: 'foreach', id: 'items', items: { kind: 'literal', value: ['a', 'b', 'c'] }, itemType: 'string', maxItems: 3,
    steps: [{ kind: 'action', id: 'write', capability: 'writeValue', arguments: {
      value: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'items' } },
    } }],
  }], { limits: { maxStepExecutions: 4, maxActionExecutions: 2, maxWaitMs: 0 } }), registry);
  assert.equal(tooSmall.ok, false);
  assert.equal(!tooSmall.ok && tooSmall.issues.some(issue => issue.code === 'action_budget_too_small'), true);

  const publication = await publish(definition([{
    kind: 'foreach', id: 'items', items: { kind: 'literal', value: ['a', 'b', 'c'] }, itemType: 'string', maxItems: 3,
    steps: [{ kind: 'action', id: 'write', capability: 'writeValue', arguments: {
      value: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'items' } },
    } }],
  }], { limits: { maxStepExecutions: 4, maxActionExecutions: 3, maxWaitMs: 0 } }));
  const rootBudget = createWorkflowRootBudget(publication.definition.limits);
  rootBudget.remainingActionExecutions = 2;
  let actions = 0;
  const result = await runWorkflow(publication, adapter({
    async action(request) {
      actions += 1;
      return { status: 'completed', effect: 'verified', evidenceRef: `test:${request.stepId}`, value: request.arguments.value as string };
    },
  }), {}, { rootBudget });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'action_budget_exhausted');
  assert.equal(actions, 2);
  assert.equal(rootBudget.remainingActionExecutions, 0);
});

test('known receipt without verified effect, Unknown, or thrown action halts without replay', async () => {
  const publication = await publish(definition([
    { kind: 'action', id: 'uncertain', capability: 'tick', arguments: {} },
    { kind: 'action', id: 'later', capability: 'tick', arguments: {} },
  ]));
  const unverifiedCalls: string[] = [];
  const unverified = await runWorkflow(publication, adapter({
    async action(request) {
      unverifiedCalls.push(request.stepId);
      // A malformed adapter result must still fail closed at the runtime boundary.
      return { status: 'known' } as never;
    },
  }));
  assert.equal(unverified.status, 'unknown');
  assert.equal(unverified.reason, 'action_effect_unverified');
  assert.deepEqual(unverifiedCalls, ['uncertain']);
  assert.equal(unverified.events[0]?.status, 'unknown');

  const emptyEvidence = await runWorkflow(publication, adapter({
    async action() {
      return { status: 'completed', effect: 'verified', evidenceRef: '   ' };
    },
  }));
  assert.equal(emptyEvidence.status, 'unknown');
  assert.equal(emptyEvidence.events[0]?.status, 'unknown');

  const calls: string[] = [];
  const result = await runWorkflow(publication, adapter({
    async action(request) {
      calls.push(request.stepId);
      return { status: 'unknown' };
    },
  }));
  assert.equal(result.status, 'unknown');
  assert.deepEqual(calls, ['uncertain']);

  const thrownCalls: string[] = [];
  const thrown = await runWorkflow(publication, adapter({
    async action(request) {
      thrownCalls.push(request.stepId);
      throw new Error('transport lost after dispatch');
    },
  }));
  assert.equal(thrown.status, 'unknown');
  assert.deepEqual(thrownCalls, ['uncertain']);
});

test('bounded serial loops consume the same root action budget', async () => {
  const publication = await publish(definition([
    { kind: 'loop', id: 'repeat', iterations: 3, steps: [{ kind: 'action', id: 'tick-once', capability: 'tick', arguments: {} }] },
  ], { limits: { maxStepExecutions: 4, maxActionExecutions: 3, maxWaitMs: 0 } }));
  const calls: string[] = [];
  const rootBudget = createWorkflowRootBudget(publication.definition.limits);
  rootBudget.remainingActionExecutions = 2;
  const result = await runWorkflow(publication, adapter({
    async action(request) {
      calls.push(request.stepId);
      return { status: 'completed', effect: 'verified', evidenceRef: 'test:loop-effect' };
    },
  }), {}, { rootBudget });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'action_budget_exhausted');
  assert.equal(calls.length, 2);
  assert.equal(rootBudget.remainingActionExecutions, 0);
});

test('cancellation during an in-flight action records Unknown and stops the workflow', async () => {
  const publication = await publish(definition([
    { kind: 'action', id: 'in-flight', capability: 'tick', arguments: {} },
    { kind: 'action', id: 'must-not-run', capability: 'tick', arguments: {} },
  ]));
  const controller = new AbortController();
  let calls = 0;
  const resultPromise = runWorkflow(publication, adapter({
    async action() {
      calls += 1;
      return new Promise(() => {});
    },
  }), {}, { signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const result = await resultPromise;
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'action_outcome_unknown_after_abort');
  assert.equal(calls, 1);
  assert.deepEqual(result.events.map((event) => event.stepId), ['in-flight']);
});

test('unregistered capabilities and inline executable fields fail closed', () => {
  const unregistered = definition([
    { kind: 'action', id: 'script', capability: 'runScript', arguments: { source: { kind: 'literal', value: 'alert(1)' } } },
  ]);
  assert.equal(validateWorkflow(unregistered, {}).ok, false);

  const inlineScript = definition([
    { kind: 'action', id: 'unsafe', capability: 'tick', arguments: {}, script: 'alert(1)' } as unknown as WorkflowDefinition['steps'][number],
  ]);
  const result = validateWorkflow(inlineScript, registry);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.issues.some((issue) => issue.code === 'invalid_capability_step'), true);
});

test('try runs one deterministic failure branch after a verified action and shares the cumulative root budget', async () => {
  const source = definition([{
    kind: 'try', id: 'recovery',
    steps: [
      { kind: 'action', id: 'primary-write', capability: 'writeValue', arguments: { value: { kind: 'literal', value: 'primary' } } },
      { kind: 'verify', id: 'primary-check', predicate: {
        op: 'equals', left: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'primary-write' } },
        right: { kind: 'literal', value: 'accepted' },
      } },
    ],
    onFailure: [{ kind: 'action', id: 'fallback-write', capability: 'writeValue', arguments: {
      value: { kind: 'reference', reference: { kind: 'parameter', name: 'fallback' } },
    } }],
  }], {
    parameters: { fallback: 'string' },
    limits: { maxStepExecutions: 4, maxActionExecutions: 2, maxWaitMs: 0 },
  });
  const publication = await publish(source, { fallback: 'recovered' }, trialAdapter({
    async action(request) {
      return { status: 'completed', effect: 'verified', evidenceRef: `trial:${request.stepId}`, value: 'accepted' };
    },
  }));
  const calls: Array<{ stepId: string; value: unknown }> = [];
  const rootBudget = createWorkflowRootBudget(publication.definition.limits);
  const result = await runWorkflow(publication, adapter({
    async action(request) {
      calls.push({ stepId: request.stepId, value: request.arguments.value });
      return { status: 'completed', effect: 'verified', evidenceRef: `execution:${request.stepId}`,
        value: request.stepId === 'primary-write' ? 'not-accepted' : request.arguments.value as string };
    },
  }), { fallback: 'recovered' }, { rootBudget });

  assert.equal(result.status, 'completed');
  assert.deepEqual(calls, [
    { stepId: 'primary-write', value: 'primary' },
    { stepId: 'fallback-write', value: 'recovered' },
  ], 'the explicit fallback runs once and never replays the primary action');
  assert.deepEqual(result.events.map(event => [event.stepId, event.status, event.branch]), [
    ['primary-write', 'completed', undefined],
    ['primary-check', 'failed', undefined],
    ['fallback-write', 'completed', undefined],
    ['recovery', 'completed', 'onFailure'],
  ]);
  assert.equal(rootBudget.remainingStepExecutions, 0);
  assert.equal(rootBudget.remainingActionExecutions, 0, 'primary and fallback consume the same root action budget');
});

test('try validation sums primary and fallback budgets and isolates branch outputs', () => {
  const base = definition([{
    kind: 'try', id: 'recovery',
    steps: [{ kind: 'action', id: 'primary', capability: 'writeValue', arguments: { value: { kind: 'literal', value: 'primary' } } }],
    onFailure: [{ kind: 'action', id: 'fallback', capability: 'writeValue', arguments: { value: { kind: 'literal', value: 'fallback' } } }],
  }], { limits: { maxStepExecutions: 3, maxActionExecutions: 1, maxWaitMs: 0 } });
  const insufficientBudget = validateWorkflow(base, registry);
  assert.equal(insufficientBudget.ok, false);
  assert.equal(!insufficientBudget.ok && insufficientBudget.issues.some(issue => issue.code === 'action_budget_too_small'), true);

  const leakedValue = structuredClone(base) as unknown as { steps: Array<Record<string, unknown>> };
  const attempt = leakedValue.steps[0]!;
  attempt['onFailure'] = [{ kind: 'action', id: 'fallback', capability: 'writeValue', arguments: {
    value: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'primary' } },
  } }];
  const isolated = validateWorkflow(leakedValue, registry);
  assert.equal(isolated.ok, false);
  assert.equal(!isolated.ok && isolated.issues.some(issue => issue.code === 'unknown_step_output'), true);
});

test('unknown outcomes, cancellation, and exhausted root budget never enter a try failure branch', async () => {
  const actionPublication = await publish(definition([{
    kind: 'try', id: 'recover',
    steps: [{ kind: 'action', id: 'uncertain', capability: 'tick', arguments: {} }],
    onFailure: [{ kind: 'action', id: 'fallback', capability: 'tick', arguments: {} }],
  }], { limits: { maxStepExecutions: 3, maxActionExecutions: 2, maxWaitMs: 0 } }));
  const actionCalls: string[] = [];
  const unknown = await runWorkflow(actionPublication, adapter({
    async action(request) {
      actionCalls.push(request.stepId);
      return { status: 'unknown' };
    },
  }));
  assert.equal(unknown.status, 'unknown');
  assert.deepEqual(actionCalls, ['uncertain']);
  assert.equal(unknown.events.find(event => event.stepId === 'recover')?.branch, 'primary');

  const waitPublication = await publish(definition([{
    kind: 'try', id: 'cancelable',
    steps: [{ kind: 'wait', id: 'pending-wait', durationMs: 10 }],
    onFailure: [{ kind: 'action', id: 'must-not-run', capability: 'tick', arguments: {} }],
  }], { limits: { maxStepExecutions: 3, maxActionExecutions: 1, maxWaitMs: 10 } }));
  const controller = new AbortController();
  let fallbackCalls = 0;
  const pending = runWorkflow(waitPublication, adapter({ wait() { return new Promise<void>(() => {}); }, async action() {
    fallbackCalls += 1;
    return { status: 'completed', effect: 'verified', evidenceRef: 'test:must-not-run' };
  } }), {}, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(fallbackCalls, 0);
  assert.equal(cancelled.events.find(event => event.stepId === 'cancelable')?.branch, 'primary');

  const boundedPublication = await publish(definition([{
    kind: 'try', id: 'budgeted',
    steps: [{ kind: 'action', id: 'primary', capability: 'tick', arguments: {} }],
    onFailure: [{ kind: 'action', id: 'budget-fallback', capability: 'tick', arguments: {} }],
  }], { limits: { maxStepExecutions: 3, maxActionExecutions: 2, maxWaitMs: 0 } }));
  const rootBudget = createWorkflowRootBudget(boundedPublication.definition.limits);
  rootBudget.remainingStepExecutions = 1;
  fallbackCalls = 0;
  const exhausted = await runWorkflow(boundedPublication, adapter({ async action() {
    fallbackCalls += 1;
    return { status: 'completed', effect: 'verified', evidenceRef: 'test:budget-fallback' };
  } }), {}, { rootBudget });
  assert.equal(exhausted.status, 'failed');
  assert.equal(exhausted.reason, 'step_budget_exhausted');
  assert.equal(exhausted.events.find(event => event.stepId === 'budgeted')?.branch, 'primary');
  assert.equal(fallbackCalls, 0);
});
