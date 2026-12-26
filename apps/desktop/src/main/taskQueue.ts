import type { TaskQueueEntry, TaskQueueSnapshot, TaskRunCreateRequest, RunRecord } from '@computer-use/desktop-api';
import type { TaskRepository } from './taskRepository.js';

/**
 * Persistent FIFO for runs that must be explicitly claimed before dispatch.
 * Claiming is at-most-once: an unconfirmed dispatch stays interrupted after
 * recovery and is never returned to the pending queue automatically.
 */
export class DurableTaskQueue {
  constructor(private readonly repository: TaskRepository) {}

  enqueue(taskId: string, request: TaskRunCreateRequest): RunRecord {
    return this.repository.createQueuedRun(taskId, request);
  }

  claimNext(): TaskQueueEntry | null {
    return this.repository.claimNextQueuedRun();
  }

  cancelPending(taskId: string, runId: string): RunRecord | null {
    return this.repository.cancelQueuedRun(taskId, runId);
  }

  snapshot(): TaskQueueSnapshot {
    return this.repository.taskQueueSnapshot();
  }

  recoverAfterRestart(): number {
    return this.repository.recoverQueueInterrupted();
  }
}
