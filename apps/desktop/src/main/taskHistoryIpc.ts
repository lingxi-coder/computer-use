import { Channels } from '../shared/channels.js';
import { isTrustedSender, type IpcMainLike, type TrustedOrigins } from './ipc.js';
import type { TaskRepository } from './taskRepository.js';

export interface TaskHistoryIpcRegistration {
  /** Stop touching the repository and answer trusted late requests as unavailable. */
  retire(): void;
  /** Remove IPC handlers after the owning Electron process is done with them. */
  removeHandlers(): void;
}

export function registerTaskHistoryIpc(ipc: IpcMainLike, trusted: TrustedOrigins, repository: TaskRepository,
  changed: () => void, activeTaskId: () => string | null = () => null): TaskHistoryIpcRegistration {
  const id = (value: unknown): string => {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw new Error('Invalid task identifier.');
    return value;
  };
  const handlers: Record<string, { count: number; invoke: (...args: unknown[]) => unknown }> = {
    [Channels.taskHistory]: { count: 0, invoke: () => ({ ...repository.listSummaries(), activeTaskId: activeTaskId() }) },
    [Channels.taskHistoryPage]: { count: 1, invoke: value => ({ ...repository.historyPage(value), activeTaskId: activeTaskId() }) },
    [Channels.taskDetail]: { count: 1, invoke: value => repository.get(id(value)) },
    [Channels.renameTask]: { count: 2, invoke: (value, title) => {
      if (typeof title !== 'string' || !title.trim() || Buffer.byteLength(title) > 512 || /\p{Cc}/u.test(title)) throw new Error('Invalid task title.');
      repository.rename(id(value), title.trim()); changed();
    } },
    [Channels.archiveTask]: { count: 2, invoke: (value, archived) => {
      if (typeof archived !== 'boolean') throw new Error('Invalid archive flag.');
      const taskId = id(value);
      if (archived && taskId === activeTaskId()) throw new Error('Stop the active task before archiving it.');
      repository.archive(taskId, archived); changed();
    } },
    [Channels.deleteTask]: { count: 1, invoke: value => {
      const taskId = id(value);
      if (taskId === activeTaskId()) throw new Error('Stop the active task before deleting it.');
      repository.delete(taskId); changed();
    } },
  };
  let retired = false;
  let removed = false;
  for (const [channel, handler] of Object.entries(handlers)) ipc.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event.senderFrame?.url, trusted)) throw new Error('refused: untrusted sender');
    if (args.length !== handler.count) throw new Error('Invalid task command arguments.');
    if (retired) throw new Error('Task history is unavailable during shutdown.');
    return handler.invoke(...args);
  });
  return {
    retire: () => { retired = true; },
    removeHandlers: () => {
      if (removed) return;
      removed = true;
      for (const channel of Object.keys(handlers)) ipc.removeHandler(channel);
    },
  };
}
