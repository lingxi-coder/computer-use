import { randomUUID } from 'node:crypto';
import { Channels } from '../shared/channels.js';
import { isTrustedSender, type IpcMainLike, type TrustedOrigins } from './ipc.js';
import type { ProductTaskQueue } from './productTaskQueue.js';
import type { TaskRepository } from './taskRepository.js';

export function registerTaskQueueIpc(ipc: IpcMainLike, trusted: TrustedOrigins, repository: TaskRepository,
  queue: ProductTaskQueue, requireTaskModel: () => void, changed: () => void): () => void {
  const identifier = (value: unknown): string => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new Error('Invalid task identifier.');
    return value;
  };
  const notify = () => { try { changed(); } catch { /* Durable state survives renderer replacement. */ } };
  const handlers: Record<string, { count: number; invoke: (...args: unknown[]) => unknown }> = {
    [Channels.taskQueue]: { count: 0, invoke: () => queue.snapshot() },
    [Channels.enqueueTask]: { count: 2, invoke: (text, existingId) => {
      if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 8_192
        || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) throw new Error('Invalid task request.');
      requireTaskModel();
      const requestId = randomUUID();
      repository.atomicQueueMutation(() => {
      const taskId = existingId === undefined ? repository.create({ requestId, objective: text }).id : identifier(existingId);
      if (existingId !== undefined) {
        const task = repository.get(taskId);
        if (!task || task.archived) throw new Error('The task is unavailable.');
        // A continuation is a fresh instruction, never an automatic replay of an interrupted input.
        repository.appendMessage(taskId, { role: 'user', content: text, requestId });
      }
      queue.enqueue(taskId, { requestId, objective: text });
      });
      notify();
    } },
    [Channels.resumeTaskQueue]: { count: 0, invoke: () => { requireTaskModel(); queue.resume(); notify(); } },
    [Channels.pauseTaskQueue]: { count: 0, invoke: () => { queue.pause(); notify(); } },
    [Channels.cancelQueuedTask]: { count: 2, invoke: (taskId, runId) => {
      if (!queue.cancelPending(identifier(taskId), identifier(runId))) throw new Error('Only pending queue entries can be cancelled here. Use Stop for active work.');
      notify();
    } },
  };
  for (const [channel, handler] of Object.entries(handlers)) ipc.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event.senderFrame?.url, trusted)) throw new Error('refused: untrusted sender');
    if (args.length !== handler.count) throw new Error('Invalid task queue arguments.');
    return handler.invoke(...args);
  });
  return () => { for (const channel of Object.keys(handlers)) ipc.removeHandler(channel); };
}
