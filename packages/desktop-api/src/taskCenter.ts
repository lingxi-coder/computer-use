import type { RootState } from './generated/envelope.js';

/** Safe provider/model labels captured when a run starts. Never include a route or credential. */
export interface TaskModelSnapshot {
  providerId: string;
  providerLabel: string;
  modelId: string;
  modelLabel: string;
}

export interface TaskMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: number;
}

export type TaskRunState = RootState | 'interrupted' | 'queued' | 'dispatching';

export type TaskRunFailureReason = 'cancelled' | 'dispatch_failed' | 'host_error' | 'validation_error' | 'rejected' | 'unknown';

export type TaskEventData =
  | {
      rootTaskId: string;
      state: RootState;
      headline: string;
      rootEpoch: number;
      taskRevision: number;
      attemptsUsed: number;
      attemptsMax: number;
    }
  | { reason: TaskRunFailureReason };

export interface TaskEvent {
  seq: number;
  id: string;
  type: 'root_started' | 'root_updated' | 'root_finished' | 'interrupted' | 'failed';
  createdAt: number;
  data: TaskEventData;
}

export interface RunRecord {
  id: string;
  rootTaskId: string | null;
  state: TaskRunState;
  objective: string;
  createdAt: number;
  updatedAt: number;
  model: TaskModelSnapshot | null;
  events: TaskEvent[];
}

export interface TaskRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  messages: TaskMessage[];
  runs: RunRecord[];
}

/** Compact latest-run data for history rows; full events/messages are loaded only for the selected task. */
export interface TaskHistoryRunSummary {
  state: TaskRunState;
  createdAt: number;
  updatedAt: number;
  objectivePreview: string;
  model: TaskModelSnapshot | null;
}

/** Bounded row data for history lists and paginated searches. */
export interface TaskHistorySummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  preview: string;
  runsCount: number;
  latestRun: TaskHistoryRunSummary | null;
}

export interface TaskCenterSnapshot {
  activeTaskId: string | null;
  tasks: TaskHistorySummary[];
}

export type TaskHistoryFilter = 'all' | 'active' | 'completed' | 'archived';

/** Request for one bounded slice of the searchable task history. */
export interface TaskHistoryPageRequest {
  query?: string;
  filter?: TaskHistoryFilter;
  cursor?: string | null;
  limit?: number;
}

/** A page uses an opaque keyset cursor and reports whether another slice exists. */
export interface TaskHistoryPage {
  activeTaskId: string | null;
  tasks: TaskHistorySummary[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** Main-owned durable queue view; claiming a run marks it dispatching before any execution begins. */
export interface TaskQueueEntry {
  taskId: string;
  run: RunRecord;
}

export interface TaskQueueSnapshot {
  queued: TaskQueueEntry[];
  active: TaskQueueEntry | null;
}

/** Main-owned product queue controls and its currently reserved dispatch. */
export interface ProductTaskQueueSnapshot {
  paused: boolean;
  reason: string | null;
  queued: TaskQueueEntry[];
  active: TaskQueueEntry | null;
}

export interface TaskCreateRequest {
  requestId: string;
  objective: string;
}

export interface TaskRunCreateRequest {
  requestId: string;
  objective: string;
  model?: TaskModelSnapshot;
}

export interface TaskMessageCreateRequest {
  role: TaskMessage['role'];
  content: string;
  requestId?: string;
}

