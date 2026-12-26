import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ProviderSettingsSnapshot } from '@computer-use/desktop-api';
import { DecisionWorker, ScriptedTeacher } from '@computer-use/decision-worker';
import { Supervisor } from '../src/main/supervisor.js';
import { DecisionRelay } from '../src/main/decisionRelay.js';
import { TaskJournal } from '../src/main/taskJournal.js';
import { TaskRepository } from '../src/main/taskRepository.js';
import { DurableTaskQueue } from '../src/main/taskQueue.js';
import { ProductTaskQueue } from '../src/main/productTaskQueue.js';
import { binaries, collectLogs, TEXT, until, alive } from './helpers.js';

test('durable FIFO reaches two independently verified simulated Host roots', { timeout: 60_000 }, async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cu-queue-process-')));
  const repository = new TaskRepository(join(dir, 'catalog.db'));
  const supervisor = await Supervisor.start({ binaries: binaries(), mode: 'execute', durableDataDirectory: join(dir, 'execution') });
  const logs = collectLogs(supervisor);
  const pids = Object.values(supervisor.pids);
  const relay = new DecisionRelay(supervisor, new DecisionWorker(new ScriptedTeacher()));
  relay.attach();
  const journal = new TaskJournal(repository, () => {});
  const settings = {
    busy: false, selected: { connection_id: 'simulated', model: 'scripted' },
    connections: [{ id: 'simulated', provider_id: 'fixture', available: true, models: [{ id: 'scripted', label: 'Scripted', selectable: true }] }],
    providers: [{ id: 'fixture', label: 'Fixture' }],
  } as ProviderSettingsSnapshot;
  const controller = new ProductTaskQueue({ queue: new DurableTaskQueue(repository), repository, journal,
    settings: () => settings, projection: () => supervisor.projection, validateModel: () => true,
    dispatch: objective => supervisor.operator({ command: 'create_task', text: objective }),
  });
  supervisor.on('projection', projection => {
    journal.observe(projection); controller.observe();
    if (projection.pending_confirmation) supervisor.operator({ command: 'confirm_goal', confirmation_id: projection.pending_confirmation.confirmation_id, approved: true });
  });
  try {
    const tasks = ['one', 'two'].map(id => repository.create({ requestId: id, objective: TEXT }));
    tasks.forEach((task, i) => controller.enqueue(task.id, { requestId: `run-${i}`, objective: TEXT }));
    assert.equal(supervisor.projection?.root ?? null, null);
    controller.resume();
    await until(() => tasks.every(task => repository.get(task.id)?.runs[0]?.state === 'completed'), 'two queued verified roots', logs);
    const roots = tasks.map(task => repository.get(task.id)!.runs[0]!.rootTaskId);
    assert.equal(new Set(roots).size, 2);
    assert.equal(controller.snapshot().queued.length, 0);
  } finally {
    controller.pause();
    await supervisor.shutdown();
    journal.interrupt(); repository.close();
    assert.ok(pids.every(pid => !alive(pid)));
    rmSync(dir, { recursive: true, force: true });
  }
});
