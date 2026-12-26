import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DecisionWorker, ScriptedTeacher } from '@computer-use/decision-worker';
import { Supervisor } from '../src/main/supervisor.js';
import { DecisionRelay } from '../src/main/decisionRelay.js';
import { TaskAdmissionError } from '../src/main/taskAdmission.js';
import { TaskJournal } from '../src/main/taskJournal.js';
import { TaskRepository } from '../src/main/taskRepository.js';
import { binaries, collectLogs, TEXT, until, alive } from './helpers.js';

test('real simulated Host runs retain task history and independent ledgers across two process sessions', { timeout: 60_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cu-history-integration-')));
  const catalog = join(root, 'tasks', 'catalog.db');
  const hostPaths: string[] = [];
  try {
    for (let session = 0; session < 2; session++) {
      const repository = new TaskRepository(catalog);
      repository.recoverInterrupted();
      const supervisor = await Supervisor.start({ binaries: binaries(), mode: 'execute', durableDataDirectory: join(root, 'execution') });
      const logs = collectLogs(supervisor);
      const relay = new DecisionRelay(supervisor, new DecisionWorker(new ScriptedTeacher()));
      relay.attach();
      const journal = new TaskJournal(repository, () => {}, () => supervisor.operator({ command: 'stop_task', root_task_id: null }));
      supervisor.on('projection', projection => journal.observe(projection));
      hostPaths.push(supervisor.hostDatabasePath);
      const pids = Object.values(supervisor.pids);
      try {
        await assert.rejects(Promise.resolve(supervisor.operator({ command: 'create_task', text: '' })),
          error => error instanceof TaskAdmissionError && error.outcome === 'rejected');
        assert.equal(supervisor.projection?.root ?? null, null);
        await journal.submit(TEXT, supervisor.projection, undefined, () => supervisor.operator({ command: 'create_task', text: TEXT }));
        await until(() => supervisor.projection?.pending_confirmation != null, 'goal confirmation', logs);
        const admittedRoot = supervisor.projection!.root!.root_task_id;
        await assert.rejects(Promise.resolve(supervisor.operator({ command: 'create_task', text: TEXT })),
          error => error instanceof TaskAdmissionError && error.outcome === 'rejected');
        supervisor.operator({ command: 'confirm_goal', confirmation_id: supervisor.projection!.pending_confirmation!.confirmation_id, approved: true });
        await until(() => supervisor.projection?.root?.state === 'completed', 'verified completion', logs);
        assert.equal(supervisor.projection!.root!.root_task_id, admittedRoot, 'busy submission never starts a queued root');
        const saved = repository.list();
        assert.equal(saved.tasks.length, session + 1);
        assert.ok(saved.tasks.every(task => task.runs[0]!.state === 'completed'));
        assert.equal(journal.activeTaskId, null);
      } finally {
        await supervisor.shutdown();
        journal.interrupt();
        repository.close();
        assert.ok(pids.every(pid => !alive(pid)), 'all simulation children exit');
        assert.equal(existsSync(supervisor.dir), false);
        assert.equal(existsSync(supervisor.hostDatabasePath), true);
      }
    }
    assert.notEqual(hostPaths[0], hostPaths[1]);
    const reopened = new TaskRepository(catalog);
    try {
      assert.equal(reopened.list().tasks.length, 2);
      assert.ok(reopened.list().tasks.every(task => task.runs[0]!.events.at(-1)?.type === 'root_finished'));
    } finally { reopened.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
