import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { OperatorCommand, UiProjection, ScopedTaskRequest } from '@computer-use/desktop-api';
import { HostBridge } from '../src/main/hostBridge.js';
import { TaskJournal } from '../src/main/taskJournal.js';
import { TaskRepository } from '../src/main/taskRepository.js';
import type { StopBridge } from '../src/main/stopBridge.js';
import { demoModels, demoProviders } from './demoProviderFixture.js';

const accepted: UiProjection = { revision: 7, mode: 'observe', root: {
  root_task_id: 'admitted-root', root_epoch: 1, task_revision: 1, state: 'awaiting_confirmation',
  headline: 'Review the goal', attempts_used: 0, attempts_max: 3,
}, stop_status: 'not_stopped', cleanup: 'not_needed', pending_confirmation: null, capabilities: null, timeline: [], observation: null };
const request: ScopedTaskRequest = { objective: 'Enable Background option', allowed_scope: {
  application: 'Settings', targets: [{ control: 'Background option' }], no_unrelated_controls: true as const,
} };

test('workflow admission preserves exact Host ACK while recording the same root in task history', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cu-workflow-bridge-'));
  const repository = new TaskRepository(join(directory, 'tasks.db'));
  const journal = new TaskJournal(repository, () => {});
  const commands: OperatorCommand[] = [];
  const bridge = new HostBridge({ projection: null, operator: async command => { commands.push(command); return accepted; } },
    { press() {} } as unknown as StopBridge, undefined, undefined, demoModels, undefined, demoProviders, journal);
  try {
    const hostileRequest = { ...request, command: 'create_task' } as typeof request;
    assert.equal(await bridge.createScopedTaskAdmission(hostileRequest), accepted);
    const task = repository.list().tasks[0]!;
    assert.equal(task.runs[0]!.rootTaskId, accepted.root!.root_task_id);
    assert.deepEqual(commands, [{ command: 'create_scoped_task', ...request }]);
    assert.notEqual(task.runs[0]!.state, 'completed', 'admission is not verification');
  } finally { journal.interrupt(); repository.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('workflow admission refuses missing ACK and never returns an unrelated projection', async () => {
  const bridge = new HostBridge({ projection: accepted, operator: async () => undefined },
    { press() {} } as unknown as StopBridge, undefined, undefined, demoModels, undefined, demoProviders);
  await assert.rejects(bridge.createScopedTaskAdmission(request), /not confirmed/);
});
