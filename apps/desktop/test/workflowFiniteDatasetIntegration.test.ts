import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { WorkflowJsonValue } from '@computer-use/desktop-api';
import { CONTROL_WORKFLOW_CAPABILITIES, createControlWorkflowSession } from '../src/main/workflows/controlAdapter.js';
import { WorkflowRunStore } from '../src/main/workflows/runStore.js';
import { WorkflowService, WorkflowServiceError } from '../src/main/workflows/service.js';
import { WorkflowStore } from '../src/main/workflows/store.js';
import type { WorkflowDefinition } from '../src/main/workflows/types.js';

const workflow: WorkflowDefinition = {
  id: 'review-rows',
  version: 1,
  parameters: { rows: 'json' },
  outputs: {},
  limits: { maxStepExecutions: 4, maxActionExecutions: 0, maxWaitMs: 0 },
  steps: [{
    kind: 'foreach',
    id: 'each-row',
    items: { kind: 'reference', reference: { kind: 'parameter', name: 'rows' } },
    itemType: 'string',
    maxItems: 3,
    steps: [{
      kind: 'confirm',
      id: 'approve-row',
      prompt: 'Approve this row?',
      context: {
        row: { kind: 'reference', reference: { kind: 'loopItem', stepId: 'each-row' } },
        index: { kind: 'reference', reference: { kind: 'loopIndex', stepId: 'each-row' } },
      },
    }],
  }],
};

const parameters = { rows: ['alpha', 'beta', 'gamma'] };
const executionContext = Object.freeze({ environment: 'local-control-workflow', capabilityVersion: 1 });

test('finite dataset trial, certification, execution and persisted history survive service/store restart', async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'workflow-foreach-integration-')));
  const workflowPath = join(directory, 'catalog.db');
  const runPath = join(directory, 'runs.db');
  let store = new WorkflowStore(workflowPath);
  let runStore = new WorkflowRunStore(runPath);
  const services: WorkflowService[] = [];
  const confirmations: Array<{
    readonly mode: 'trial' | 'execution';
    readonly prompt: string;
    readonly context: Readonly<Record<string, WorkflowJsonValue>>;
  }> = [];

  const createService = (): WorkflowService => {
    const service = new WorkflowService(store, () => ({
      registry: CONTROL_WORKFLOW_CAPABILITIES,
      context: executionContext,
      createAdapter: (mode, signal) => createControlWorkflowSession(mode, {
        projection: () => null,
        isCurrent: () => true,
        async confirm(prompt, context) {
          const row = context.row;
          const index = context.index;
          if (row === undefined || index === undefined) throw new Error('Foreach confirmation context is incomplete.');
          confirmations.push({ mode, prompt, context: { row, index } });
          return true;
        },
      }, signal),
    }), { runStore });
    services.push(service);
    return service;
  };

  t.after(async () => {
    await Promise.all(services.map(service => service.shutdown()));
    store.close();
    runStore.close();
    rmSync(directory, { recursive: true, force: true });
  });

  store.createDraft(workflow);
  const firstService = createService();
  const trial = await firstService.trial(workflow.id, 1, parameters);
  assert.equal(trial.state, 'completed');
  assert.deepEqual(confirmations.splice(0), [
    { mode: 'trial', prompt: 'Approve this row?', context: { row: 'alpha', index: 0 } },
    { mode: 'trial', prompt: 'Approve this row?', context: { row: 'beta', index: 1 } },
    { mode: 'trial', prompt: 'Approve this row?', context: { row: 'gamma', index: 2 } },
  ]);

  const publication = firstService.publish(workflow.id, 1, parameters);
  assert.equal(publication.version, 1);
  const executed = await firstService.execute(workflow.id, publication.version, parameters);
  assert.equal(executed.state, 'completed');
  assert.equal(executed.result?.status, 'completed');
  assert.deepEqual(confirmations.map(call => [call.mode, call.context]), [
    ['execution', { row: 'alpha', index: 0 }],
    ['execution', { row: 'beta', index: 1 }],
    ['execution', { row: 'gamma', index: 2 }],
  ]);
  assert.deepEqual(executed.result?.events.map(event => [event.stepId, event.kind, event.status, event.iterationPath]), [
    ['approve-row', 'confirm', 'completed', [1]],
    ['approve-row', 'confirm', 'completed', [2]],
    ['approve-row', 'confirm', 'completed', [3]],
    ['each-row', 'foreach', 'completed', []],
  ]);

  await firstService.shutdown();
  store.close();
  runStore.close();
  store = new WorkflowStore(workflowPath);
  runStore = new WorkflowRunStore(runPath);

  const restartedService = createService();
  const historyAfterRestart = restartedService.snapshot().runs;
  const persistedExecution = historyAfterRestart.find(run => run.id === executed.id);
  const persistedTrial = historyAfterRestart.find(run => run.id === trial.id);
  assert.equal(persistedTrial?.state, 'completed');
  assert.equal(persistedExecution?.state, 'completed');
  assert.deepEqual(persistedExecution?.result?.events.map(event => [event.stepId, event.kind, event.iterationPath]), [
    ['approve-row', 'confirm', [1]],
    ['approve-row', 'confirm', [2]],
    ['approve-row', 'confirm', [3]],
    ['each-row', 'foreach', []],
  ]);

  const confirmationsBeforeRestartedExecution = confirmations.length;
  const rerun = await restartedService.execute(workflow.id, publication.version, parameters);
  assert.equal(rerun.state, 'completed');
  assert.deepEqual(confirmations.slice(confirmationsBeforeRestartedExecution).map(call => [call.mode, call.context]), [
    ['execution', { row: 'alpha', index: 0 }],
    ['execution', { row: 'beta', index: 1 }],
    ['execution', { row: 'gamma', index: 2 }],
  ]);

  const confirmationsBeforeChangedParameters = confirmations.length;
  const persistedRunsBeforeChangedParameters = runStore.list().length;
  assert.throws(
    () => restartedService.execute(workflow.id, publication.version, { rows: ['changed', 'beta', 'gamma'] }),
    error => error instanceof WorkflowServiceError && error.code === 'trial_required',
  );
  assert.equal(confirmations.length, confirmationsBeforeChangedParameters,
    'uncertified parameters must be rejected before creating a control adapter or requesting confirmation');
  assert.equal(runStore.list().length, persistedRunsBeforeChangedParameters,
    'rejected parameters must not create an execution-history row');
});
