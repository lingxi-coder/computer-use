import assert from 'node:assert/strict';
import test from 'node:test';
import { createControlWorkflowSession } from '../src/main/workflows/controlAdapter.js';

test('control workflow closes real waits and waits for confirmation cleanup', async () => {
  const abort = new AbortController();
  let promptClosed = false;
  const session = createControlWorkflowSession('trial', {
    projection: () => null, isCurrent: () => true,
    confirm: (_prompt, _context, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => { promptClosed = true; resolve(false); }, { once: true });
    }),
  }, abort.signal);
  const base = { workflowId: 'test', runId: 'run', stepId: 'step', signal: abort.signal };
  const waiting = session.adapter.wait({ ...base, durationMs: 30_000 });
  const rejection = assert.rejects(waiting, /cancelled/);
  const prompt = session.adapter.confirm({ ...base, prompt: 'Confirm', context: {} });
  await Promise.resolve();
  await session.close();
  await rejection;
  assert.equal(promptClosed, true);
  assert.equal(await prompt, 'unknown');
});

test('control adapter never produces action effect evidence or stale observations', async () => {
  const signal = new AbortController().signal;
  const session = createControlWorkflowSession('execution', { projection: () => null, isCurrent: () => false, confirm: async () => true }, signal);
  const request = { workflowId: 'test', workflowVersion: 1, runId: 'run', stepId: 'step', capability: 'host_status', arguments: {}, signal };
  assert.deepEqual(await session.adapter.observe({ ...request, kind: 'observe' }), { status: 'unknown' });
  assert.equal((await session.adapter.action({ ...request, kind: 'action' })).status, 'failed');
  await session.close();
});

test('production control registry validates and runs a real local trial/publication/execution', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { WorkflowStore } = await import('../src/main/workflows/store.js');
  const { WorkflowService } = await import('../src/main/workflows/service.js');
  const { CONTROL_WORKFLOW_CAPABILITIES } = await import('../src/main/workflows/controlAdapter.js');
  const dir = mkdtempSync(join(tmpdir(), 'workflow-control-product-'));
  const store = new WorkflowStore(join(dir, 'catalog.db'));
  const service = new WorkflowService(store, () => ({
    registry: CONTROL_WORKFLOW_CAPABILITIES,
    context: { environment: 'local-host-observation', capabilityVersion: 1 },
    createAdapter: (mode, signal) => createControlWorkflowSession(mode, { projection: () => null, isCurrent: () => true, confirm: async () => false }, signal),
  }));
  t.after(async () => { await service.shutdown(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.createDraft({ id: 'control-product', version: 1, parameters: {}, outputs: {}, limits: { maxStepExecutions: 1, maxActionExecutions: 0, maxWaitMs: 1 }, steps: [{ id: 'wait', kind: 'wait', durationMs: 1 }] });
  assert.equal((await service.trial('control-product', 1)).state, 'completed');
  const version = service.publish('control-product', 1);
  assert.equal(version.version, 1);
  assert.equal((await service.execute('control-product', 1)).state, 'completed');
});
