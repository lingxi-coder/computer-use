import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';

import type {
  WorkflowDefinition,
  WorkflowDraftRecord,
  WorkflowDraftValidation,
  WorkflowExecutionSnapshot,
  WorkflowJsonValue,
  WorkflowPublishedVersionSummary,
  WorkflowRunSnapshot,
} from '@computer-use/desktop-api';
import {
  discardWorkflowDraftEditsAndContinue,
  parseWorkflowParameterInputs,
  workflowHasStoppableRun,
  workflowDraftReadyForRuntime,
  workflowDraftOpenAction,
  workflowHasUnsavedEdits,
  WorkflowDraftPanel,
} from '../src/renderer/WorkflowDraftPanel.js';

const definition: WorkflowDefinition = {
  id: 'draft-ui',
  version: 1,
  parameters: { name: 'string', rows: 'json' },
  outputs: { result: 'string' },
  limits: { maxStepExecutions: 16, maxActionExecutions: 8, maxWaitMs: 10_000 },
  steps: [
    { kind: 'observe', id: 'read-title', capability: 'read_title', arguments: {} },
    { kind: 'action', id: 'write-title', capability: 'write_title', arguments: {
      value: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'read-title' } },
    } },
    { kind: 'wait', id: 'wait', durationMs: 100 },
    { kind: 'confirm', id: 'confirm', prompt: 'Continue?', context: {
      name: { kind: 'reference', reference: { kind: 'parameter', name: 'name' } },
    } },
    { kind: 'verify', id: 'verify', predicate: {
      op: 'equals', left: { kind: 'literal', value: 'before' }, right: { kind: 'literal', value: 'after' },
    } },
    { kind: 'condition', id: 'branch', predicate: {
      op: 'equals', left: { kind: 'literal', value: true }, right: { kind: 'literal', value: false },
    }, then: [{ kind: 'wait', id: 'then-wait', durationMs: 10 }], else: [{ kind: 'wait', id: 'else-wait', durationMs: 20 }],
    onUnknown: { kind: 'wait', durationMs: 30 } },
    { kind: 'loop', id: 'loop', iterations: 2, steps: [{ kind: 'wait', id: 'loop-wait', durationMs: 10 }] },
    { kind: 'foreach', id: 'for-rows', items: { kind: 'reference', reference: { kind: 'parameter', name: 'rows' } },
      itemType: 'json', maxItems: 12, steps: [
        { kind: 'foreach', id: 'for-values', items: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'for-rows' } },
          itemType: 'number', maxItems: 100, steps: [{ kind: 'verify', id: 'verify-value-index', predicate: {
            op: 'equals', left: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'for-values' } },
            right: { kind: 'reference', reference: { kind: 'loopIndex', stepId: 'for-rows' } },
          } }] },
      ] },
    { kind: 'foreach', id: 'for-literals', items: { kind: 'literal', value: ['invoice-a', 'invoice-b'] },
      itemType: 'string', maxItems: 10, steps: [{ kind: 'wait', id: 'literal-wait', durationMs: 10 }] },
    { kind: 'try', id: 'try-recovery', steps: [{ kind: 'wait', id: 'try-wait', durationMs: 10 }],
      onFailure: [{ kind: 'wait', id: 'failure-wait', durationMs: 10 }] },
    { kind: 'output', id: 'set-result', name: 'result', value: { kind: 'literal', value: 'done' } },
  ],
};

function json(value: WorkflowDefinition): WorkflowJsonValue {
  return JSON.parse(JSON.stringify(value)) as WorkflowJsonValue;
}

const draft: WorkflowDraftRecord = { id: definition.id, revision: 1, updatedAt: 100, definition: json(definition) };
const validation: WorkflowDraftValidation = { valid: false, issues: [], capabilities: {} };

function panelMarkup(): string {
  const execution: WorkflowExecutionSnapshot = { available: true, activeWorkflowIds: [], runs: [{
    id: 'run-branch', workflowId: definition.id, version: 1, mode: 'execution', state: 'completed',
    parametersDigest: 'a'.repeat(64), contextDigest: 'b'.repeat(64), registryDigest: 'c'.repeat(64), startedAt: 100, finishedAt: 101,
    result: { mode: 'execution', status: 'completed', runId: 'engine-branch', workflowDigest: 'd'.repeat(64), registryDigest: 'c'.repeat(64),
      outputs: {}, events: [{ stepId: 'try-recovery', kind: 'try', status: 'completed', iterationPath: [], branch: 'onFailure' }],
      budget: { remainingStepExecutions: 1, remainingActionExecutions: 0, remainingWaitMs: 0 } },
  }] };
  return renderToStaticMarkup(createElement(WorkflowDraftPanel, {
    drafts: [draft],
    loadError: null,
    reloadDrafts: async () => [draft],
    createDraft: async () => draft,
    saveDraft: async () => draft,
    deleteDraft: async () => {},
    validateDraft: async () => validation,
    execution,
    executionError: null,
    reloadExecution: async () => execution,
    listVersions: async () => [] as readonly WorkflowPublishedVersionSummary[],
    trial: async () => { throw new Error('not called during render'); },
    publish: async () => { throw new Error('not called during render'); },
    execute: async () => { throw new Error('not called during render'); },
    stopWorkflow: async () => {},
  }));
}

test('workflow draft editor renders typed steps and real runtime controls', () => {
  const markup = panelMarkup();
  for (const label of [
    'Observe capability', 'Action capability', 'Wait', 'Ask for confirmation', 'Verify condition',
    'Condition branch', 'Repeat steps', 'For each item', 'Items dataset', 'Item type', 'Maximum items',
    'Try / recover', 'Try steps', 'On failure',
    'Foreach item', 'Foreach index', 'Earlier step ID', 'Parameter name', 'Start trial',
    'Publish version', 'Published versions', 'recovery',
  ]) assert.ok(markup.includes(label), `missing ${label}`);
  assert.match(markup, /type="number" min="1" max="100" step="1"/);
  assert.match(markup, /try · On failure · completed/);
  assert.match(markup, /value="loopItem">Foreach item<\/option>/);
  assert.match(markup, /value="loopIndex">Foreach index<\/option>/);
  assert.doesNotMatch(markup, /runtime testing and publication are unavailable/);
});

test('only the exact clean, saved, validated revision is eligible for trial and publication', () => {
  const ready = {
    hasSavedDraft: true, validationValid: true, validationBusy: false, dirty: false,
    staleRevision: false, hasFieldErrors: false, baseRevision: 4, savedRevision: 4,
  };
  assert.equal(workflowDraftReadyForRuntime(ready), true);
  for (const change of [
    { dirty: true }, { staleRevision: true }, { validationBusy: true }, { validationValid: false },
    { hasFieldErrors: true }, { savedRevision: 5 }, { baseRevision: null },
  ]) assert.equal(workflowDraftReadyForRuntime({ ...ready, ...change }), false);
});

test('runtime parameters are parsed by declared type and reject incomplete or invalid values', () => {
  const schema = { name: 'string', count: 'number', enabled: 'boolean', options: 'json' } as const;
  const accepted = parseWorkflowParameterInputs(schema, {
    name: 'invoice', count: '2.5', enabled: 'true', options: '{"limit":3}',
  });
  assert.deepEqual(accepted.errors, {});
  assert.deepEqual(JSON.parse(JSON.stringify(accepted.values)), {
    name: 'invoice', count: 2.5, enabled: true, options: { limit: 3 },
  });
  const rejected = parseWorkflowParameterInputs(schema, {
    name: 'invoice', count: '', enabled: 'yes', options: '{broken',
  });
  assert.equal(rejected.values, null);
  assert.deepEqual(Object.keys(rejected.errors).sort(), ['count', 'enabled', 'options']);
});

test('stop stays available while a run is active, but not after cleanup quarantine', () => {
  const run: WorkflowRunSnapshot = {
    id: 'run-1', workflowId: 'draft-ui', version: 1, mode: 'execution', state: 'stopping',
    parametersDigest: 'a'.repeat(64), contextDigest: 'b'.repeat(64), registryDigest: 'c'.repeat(64), startedAt: 1,
  };
  assert.equal(workflowHasStoppableRun({ available: true, activeWorkflowIds: ['draft-ui'], runs: [run] }, 'draft-ui'), true);
  assert.equal(workflowHasStoppableRun({ available: true, activeWorkflowIds: ['draft-ui'], runs: [{ ...run, state: 'unknown', finishedAt: 2 }] }, 'draft-ui'), false);
  assert.equal(workflowHasStoppableRun({ available: true, activeWorkflowIds: [], runs: [run] }, 'draft-ui'), false);
});

test('discard-and-continue transitions bypass the dirty navigation guard and target the requested draft', async () => {
  const second: WorkflowDraftRecord = { ...draft, id: 'draft-second', definition: json({ ...definition, id: 'draft-second' }) };
  const drafts = [draft, second];
  const opened: string[] = [];
  let created = 0;
  await discardWorkflowDraftEditsAndContinue('draft-second', drafts, async () => { created += 1; }, (next) => opened.push(next.id));
  assert.deepEqual(opened, ['draft-second']);
  assert.equal(created, 0);

  await discardWorkflowDraftEditsAndContinue('__new__', drafts, async () => { created += 1; }, (next) => opened.push(next.id));
  assert.equal(created, 1);
  assert.deepEqual(opened, ['draft-second']);
});

test('invalid JSON editor text counts as unsaved and same-row clicks never discard edits', () => {
  assert.equal(workflowHasUnsavedEdits(definition, definition, { 'steps[0].arguments.query': 'Enter valid JSON.' }), true);
  assert.equal(workflowHasUnsavedEdits(definition, definition, {}), false);
  assert.equal(workflowHasUnsavedEdits({ ...definition, version: 2 }, definition, {}), true);
  assert.equal(workflowDraftOpenAction(true, 'draft-ui', 'draft-ui', false), 'stay');
  assert.equal(workflowDraftOpenAction(true, 'draft-ui', 'draft-ui', true), 'confirm');
  assert.equal(workflowDraftOpenAction(true, 'draft-ui', 'draft-other', false), 'confirm');
  assert.equal(workflowDraftOpenAction(false, 'draft-ui', 'draft-ui', true), 'open');
});
