import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RootState, UiProjection } from '@computer-use/desktop-api';
import { TaskRepository } from '../src/main/taskRepository.js';
import { DurableTaskQueue } from '../src/main/taskQueue.js';

function withStore(run: (repository: TaskRepository, queue: DurableTaskQueue, databasePath: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), 'computer-use-task-queue-'));
  const databasePath = join(directory, 'task-history.sqlite');
  let sequence = 0;
  let now = 1_000;
  const repository = new TaskRepository(databasePath, {
    clock: () => now++,
    idFactory: () => `test-id-${++sequence}`,
  });
  try { run(repository, new DurableTaskQueue(repository), databasePath); }
  finally {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function projection(rootId: string, state: RootState): UiProjection {
  return {
    revision: 1,
    mode: 'observe',
    root: {
      root_task_id: rootId,
      state,
      headline: `Task ${state}`,
      root_epoch: 1,
      task_revision: state === 'running' ? 1 : 2,
      attempts_used: 1,
      attempts_max: 3,
    },
    stop_status: 'not_stopped',
    cleanup: 'not_needed',
    pending_confirmation: null,
    timeline: [],
    observation: null,
  };
}

test('queue claims FIFO once and keeps immediate TaskJournal runs out of the queue', () => {
  withStore((repository, queue) => {
    const firstTask = repository.create({ requestId: 'create-first', objective: 'First queued task' });
    const secondTask = repository.create({ requestId: 'create-second', objective: 'Second queued task' });
    const cancelledTask = repository.create({ requestId: 'create-cancelled', objective: 'Cancelled queued task' });
    const first = queue.enqueue(firstTask.id, { requestId: 'queued-first', objective: 'First queued task' });
    const second = queue.enqueue(secondTask.id, { requestId: 'queued-second', objective: 'Second queued task' });
    const cancelled = queue.enqueue(cancelledTask.id, { requestId: 'queued-cancelled', objective: 'Cancelled queued task' });
    const cancelledRecord = queue.cancelPending(cancelledTask.id, cancelled.id);
    assert.equal(cancelledRecord?.state, 'cancelled');
    assert.equal(cancelledRecord?.events.at(-1)?.type, 'failed');
    assert.deepEqual(queue.snapshot().queued.map(entry => entry.run.id), [first.id, second.id]);

    const claim = queue.claimNext();
    assert.equal(claim?.taskId, firstTask.id);
    assert.equal(claim?.run.id, first.id);
    assert.equal(claim?.run.state, 'dispatching');
    assert.equal(queue.claimNext(), null, 'a second claim cannot overlap a dispatching run');
    assert.equal(queue.cancelPending(firstTask.id, first.id), null, 'a dispatching run requires the independent Stop path');

    const unrelatedTask = repository.create({ requestId: 'create-direct', objective: 'Immediate journal task' });
    assert.throws(() => repository.createRun(unrelatedTask.id, {
      requestId: 'direct-during-queue', objective: 'Immediate journal task',
    }), /queued task is being dispatched/);

    repository.recordProjection(firstTask.id, projection('first-root', 'running'));
    assert.equal(queue.snapshot().active?.run.state, 'running');
    repository.recordProjection(firstTask.id, projection('first-root', 'completed'));
    assert.equal(queue.snapshot().active, null);
    assert.equal(queue.claimNext()?.run.id, second.id);
  });
});

test('queue FIFO uses durable insertion order when run timestamps tie', () => {
  const directory = mkdtempSync(join(tmpdir(), 'computer-use-task-queue-tied-clock-'));
  const databasePath = join(directory, 'task-history.sqlite');
  const ids = ['task-first', 'message-first', 'task-second', 'message-second', 'z-run-first', 'a-run-second', 'event-first'];
  const repository = new TaskRepository(databasePath, {
    clock: () => 1_000,
    idFactory: () => {
      const id = ids.shift();
      if (!id) throw new Error('Unexpected generated id.');
      return id;
    },
  });
  try {
    const queue = new DurableTaskQueue(repository);
    const firstTask = repository.create({ requestId: 'tie-create-first', objective: 'First queued task' });
    const secondTask = repository.create({ requestId: 'tie-create-second', objective: 'Second queued task' });
    const first = queue.enqueue(firstTask.id, { requestId: 'tie-run-first', objective: 'First queued task' });
    const second = queue.enqueue(secondTask.id, { requestId: 'tie-run-second', objective: 'Second queued task' });

    assert.equal(first.createdAt, second.createdAt);
    assert.ok(first.id > second.id, 'the generated IDs sort opposite to FIFO order');
    assert.deepEqual(queue.snapshot().queued.map(entry => entry.run.id), [first.id, second.id]);
    assert.equal(queue.claimNext()?.run.id, first.id);
    repository.markRunFailed(firstTask.id, first.id, 'dispatch_failed');
    assert.equal(queue.claimNext()?.run.id, second.id);
  } finally {
    repository.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an immediate run blocks queue claims until direct recovery retires it', () => {
  withStore((repository, queue) => {
    const immediateTask = repository.create({ requestId: 'create-immediate', objective: 'Immediate run' });
    const queuedTask = repository.create({ requestId: 'create-later-queued', objective: 'Later queued run' });
    const immediate = repository.createRun(immediateTask.id, { requestId: 'run-immediate', objective: 'Immediate run' });
    const queued = queue.enqueue(queuedTask.id, { requestId: 'run-later-queued', objective: 'Later queued run' });

    assert.equal(queue.claimNext(), null);
    assert.equal(repository.recoverInterrupted(), 1);
    assert.equal(repository.get(immediateTask.id)?.runs[0]?.state, 'interrupted');
    assert.deepEqual(queue.snapshot().queued.map(entry => entry.run.id), [queued.id]);
    const claim = queue.claimNext();
    assert.equal(claim?.run.id, queued.id);
    assert.notEqual(claim?.run.id, immediate.id);
    assert.equal(queue.claimNext(), null);
  });
});

test('restart interrupts a claimed run without replay and retains never-claimed FIFO entries', () => {
  const directory = mkdtempSync(join(tmpdir(), 'computer-use-task-queue-recovery-'));
  const databasePath = join(directory, 'task-history.sqlite');
  let sequence = 0;
  const repository = new TaskRepository(databasePath, { idFactory: () => `recovery-id-${++sequence}` });
  const queue = new DurableTaskQueue(repository);
  const firstTask = repository.create({ requestId: 'create-claimed', objective: 'Claimed' });
  const secondTask = repository.create({ requestId: 'create-pending', objective: 'Pending' });
  const claimed = queue.enqueue(firstTask.id, { requestId: 'run-claimed', objective: 'Claimed' });
  const pending = queue.enqueue(secondTask.id, { requestId: 'run-pending', objective: 'Pending' });
  queue.claimNext();
  repository.close();

  const reopened = new TaskRepository(databasePath);
  try {
    const resumedQueue = new DurableTaskQueue(reopened);
    assert.equal(reopened.recoverInterrupted(), 0, 'legacy direct-run recovery does not consume queue-owned work');
    assert.equal(resumedQueue.claimNext(), null, 'stale claimed work blocks further dispatch until it is resolved');
    assert.equal(resumedQueue.recoverAfterRestart(), 1);
    assert.equal(resumedQueue.recoverAfterRestart(), 0);
    assert.equal(reopened.get(firstTask.id)?.runs[0]?.state, 'interrupted');
    assert.deepEqual(resumedQueue.snapshot().queued.map(entry => entry.run.id), [pending.id]);
    const resumedClaim = resumedQueue.claimNext();
    assert.equal(resumedClaim?.run.id, pending.id);
    assert.notEqual(resumedClaim?.run.id, claimed.id);
    assert.equal(resumedQueue.claimNext(), null);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('version-one task history migrates run ownership without losing existing rows', () => {
  const directory = mkdtempSync(join(tmpdir(), 'computer-use-task-queue-migration-'));
  const databasePath = join(directory, 'task-history.sqlite');
  const legacy = new DatabaseSync(databasePath);
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA user_version = 1;
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, create_request_id TEXT NOT NULL UNIQUE, create_objective TEXT NOT NULL,
      title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      request_id TEXT UNIQUE, role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL UNIQUE, root_task_id TEXT,
      state TEXT NOT NULL CHECK (state IN ('draft', 'compiling_goal', 'awaiting_confirmation', 'needs_input', 'ready', 'running', 'waiting_evidence', 'waiting_plan', 'pausing', 'suspended', 'needs_revalidation', 'cancelling', 'completed', 'failed', 'unverified', 'expired', 'cancelled', 'interrupted', 'queued')),
      objective TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      model_json TEXT, last_root_json TEXT, failure_reason TEXT
    );
    CREATE TABLE run_events (
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
      id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, created_at INTEGER NOT NULL,
      data_json TEXT NOT NULL, PRIMARY KEY (run_id, seq)
    );
    INSERT INTO tasks VALUES ('legacy-task', 'legacy-create', 'Keep my history', 'Keep my history', 1, 1, 0);
    INSERT INTO messages VALUES ('legacy-message', 'legacy-task', 'task-create:legacy-create', 'user', 'Keep my history', 1);
    INSERT INTO runs VALUES ('legacy-run', 'legacy-task', 'legacy-run-request', NULL, 'queued', 'Keep my history', 2, 2, NULL, NULL, NULL);
    INSERT INTO run_events VALUES ('legacy-run', 1, 'legacy-event', 'failed', 2, '{"reason":"dispatch_failed"}');
  `);
  legacy.close();
  try {
    const migrated = new TaskRepository(databasePath);
    try {
      const record = migrated.get('legacy-task');
      assert.equal(record?.runs[0]?.id, 'legacy-run');
      assert.equal(record?.runs[0]?.state, 'queued');
      assert.equal(record?.runs[0]?.events[0]?.id, 'legacy-event');
      assert.equal(migrated.claimNextQueuedRun(), null, 'pre-migration runs remain immediate TaskJournal-owned work');
      const metadata = new DatabaseSync(databasePath);
      try {
        assert.equal(Number((metadata.prepare('PRAGMA user_version').get() as Record<string, unknown>)['user_version']), 2);
      } finally { metadata.close(); }
    } finally { migrated.close(); }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
