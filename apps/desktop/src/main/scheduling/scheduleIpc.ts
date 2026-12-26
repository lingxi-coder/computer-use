import { randomUUID } from 'node:crypto';
import type {
  ScheduleClaimDisposition as ApiScheduleClaimDisposition,
  ScheduleCreateRequest,
  ScheduleDefinition as ApiScheduleDefinition,
  ScheduleOccurrence as ApiScheduleOccurrence,
  SchedulePreviewRequest,
  ScheduleRecurrence as ApiScheduleRecurrence,
  ScheduleSnapshot,
  ScheduleTriggerHistoryEntry,
  ScheduleTriggerOutcome as ApiScheduleTriggerOutcome,
  ScheduleWorkflowVersionSummary,
} from '@computer-use/desktop-api';
import type { WorkflowVersionRecord } from '../workflows/store.js';
import { isTrustedSender, type IpcEventLike, type IpcMainLike, type TrustedOrigins } from '../ipc.js';
import { Channels } from '../../shared/channels.js';
import type { StoredScheduleTrigger } from './durableScheduleStore.js';
import { previewSchedule, validateSchedule, type ScheduleDefinition, type ScheduleOccurrence } from './scheduleEngine.js';
import type { ScheduleServiceSnapshot } from './service.js';

const WORKFLOW_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const SCHEDULE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const MAX_HISTORY_LIMIT = 100;
const MAX_PREVIEW_COUNT = 3;

interface ScheduleServicePort {
  snapshot(): ScheduleServiceSnapshot;
  list(): ScheduleDefinition[];
  activate(schedule: unknown): Promise<ScheduleDefinition>;
  setActive(id: string, active: boolean): Promise<ScheduleDefinition>;
  triggerHistory(scheduleId?: string, limit?: number): Promise<StoredScheduleTrigger[]>;
}

interface ScheduleWorkflowStorePort {
  listAllVersions(limit?: number): WorkflowVersionRecord[];
}

interface ScheduleWorkflowGatePort {
  validateScheduledVersion(id: string, version: number): void;
}

export interface ScheduleIpcOptions {
  readonly isDispatchPaused: () => boolean;
  /** Main owns this callback and must clear its user-Stop latch before resuming the timer. */
  readonly onResumeDispatch: () => Promise<void>;
  readonly changed: (snapshot: ScheduleSnapshot) => void;
  readonly now?: () => number;
}

export interface ScheduleIpcRegistration {
  unregister(): void;
  publish(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  return keys.every(key => typeof key === 'string' && allowed.has(key))
    && required.every(key => Object.hasOwn(value, key));
}

function parseWorkflowId(value: unknown): string {
  if (typeof value !== 'string' || !WORKFLOW_ID.test(value)) throw new Error('Invalid workflow identifier.');
  return value;
}

function parseScheduleId(value: unknown): string {
  if (typeof value !== 'string' || !SCHEDULE_ID.test(value)) throw new Error('Invalid schedule identifier.');
  return value;
}

function parsePositiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`Invalid ${label}.`);
  return value as number;
}

function parseEpoch(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 8_640_000_000_000_000) {
    throw new Error(`Invalid ${label}.`);
  }
  return value as number;
}

function parseTime(value: unknown): { hour: number; minute: number } {
  if (!exactKeys(value, ['hour', 'minute'])
    || !Number.isInteger(value.hour) || (value.hour as number) < 0 || (value.hour as number) > 23
    || !Number.isInteger(value.minute) || (value.minute as number) < 0 || (value.minute as number) > 59) {
    throw new Error('Invalid local schedule time.');
  }
  return { hour: value.hour as number, minute: value.minute as number };
}

function parseRecurrence(value: unknown): ScheduleDefinition['recurrence'] {
  if (!isRecord(value)) throw new Error('Invalid schedule recurrence.');
  if (value.kind === 'once' && exactKeys(value, ['kind', 'atMs'])) {
    return { kind: 'once', at_ms: parseEpoch(value.atMs, 'one-time schedule') };
  }
  if (value.kind === 'interval' && exactKeys(value, ['kind', 'everyMs', 'anchorMs'])) {
    return {
      kind: 'interval',
      every_ms: parseEpoch(value.everyMs, 'schedule interval'),
      anchor_ms: parseEpoch(value.anchorMs, 'schedule anchor'),
    };
  }
  if (value.kind === 'daily' && exactKeys(value, ['kind', 'time', 'timeZone'], ['startDate'])) {
    if (typeof value.timeZone !== 'string' || value.timeZone.length === 0 || value.timeZone.length > 128) {
      throw new Error('Invalid IANA time zone.');
    }
    if (value.startDate !== undefined && typeof value.startDate !== 'string') throw new Error('Invalid schedule start date.');
    return {
      kind: 'daily', time: parseTime(value.time), time_zone: value.timeZone,
      ...(value.startDate === undefined ? {} : { start_date: value.startDate }),
    };
  }
  if (value.kind === 'weekly' && exactKeys(value, ['kind', 'weekdays', 'time', 'timeZone'], ['startDate'])) {
    if (typeof value.timeZone !== 'string' || value.timeZone.length === 0 || value.timeZone.length > 128
      || !Array.isArray(value.weekdays) || value.weekdays.length < 1 || value.weekdays.length > 7
      || value.weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)
      || new Set(value.weekdays).size !== value.weekdays.length) {
      throw new Error('Invalid weekly schedule.');
    }
    if (value.startDate !== undefined && typeof value.startDate !== 'string') throw new Error('Invalid schedule start date.');
    return {
      kind: 'weekly', weekdays: value.weekdays as number[], time: parseTime(value.time), time_zone: value.timeZone,
      ...(value.startDate === undefined ? {} : { start_date: value.startDate }),
    };
  }
  throw new Error('Invalid schedule recurrence.');
}

function parseCreateRequest(value: unknown): ScheduleCreateRequest {
  if (!exactKeys(value, ['workflowId', 'workflowVersion', 'recurrence'])) throw new Error('Invalid schedule request.');
  return {
    workflowId: parseWorkflowId(value.workflowId),
    workflowVersion: parsePositiveInteger(value.workflowVersion, 'workflow version'),
    recurrence: toPublicRecurrence(parseRecurrence(value.recurrence)),
  };
}

function toPublicRecurrence(recurrence: ScheduleDefinition['recurrence']): ApiScheduleRecurrence {
  if (recurrence.kind === 'once') return { kind: 'once', atMs: recurrence.at_ms };
  if (recurrence.kind === 'interval') return { kind: 'interval', everyMs: recurrence.every_ms, anchorMs: recurrence.anchor_ms };
  if (recurrence.kind === 'daily') return {
    kind: 'daily', time: recurrence.time, timeZone: recurrence.time_zone,
    ...(recurrence.start_date === undefined ? {} : { startDate: recurrence.start_date }),
  };
  return {
    kind: 'weekly', weekdays: recurrence.weekdays, time: recurrence.time, timeZone: recurrence.time_zone,
    ...(recurrence.start_date === undefined ? {} : { startDate: recurrence.start_date }),
  };
}

function toInternalRecurrence(recurrence: ApiScheduleRecurrence): ScheduleDefinition['recurrence'] {
  if (recurrence.kind === 'once') return { kind: 'once', at_ms: recurrence.atMs };
  if (recurrence.kind === 'interval') return { kind: 'interval', every_ms: recurrence.everyMs, anchor_ms: recurrence.anchorMs };
  if (recurrence.kind === 'daily') return {
    kind: 'daily', time: { hour: recurrence.time.hour, minute: recurrence.time.minute }, time_zone: recurrence.timeZone,
    ...(recurrence.startDate === undefined ? {} : { start_date: recurrence.startDate }),
  };
  return {
    kind: 'weekly', weekdays: [...recurrence.weekdays], time: { hour: recurrence.time.hour, minute: recurrence.time.minute },
    time_zone: recurrence.timeZone, ...(recurrence.startDate === undefined ? {} : { start_date: recurrence.startDate }),
  };
}

function toPublicSchedule(schedule: ScheduleDefinition): ApiScheduleDefinition {
  return {
    id: schedule.id,
    version: schedule.version,
    workflowId: schedule.workflow_id,
    workflowVersion: schedule.workflow_version,
    active: schedule.active,
    recurrence: toPublicRecurrence(schedule.recurrence),
  };
}

function toPublicOccurrence(value: ScheduleOccurrence): ApiScheduleOccurrence {
  return {
    scheduleId: value.schedule_id,
    scheduleVersion: value.schedule_version,
    workflowId: value.workflow_id,
    workflowVersion: value.workflow_version,
    fireTimeMs: value.fire_time_ms,
    triggerKey: value.trigger_key,
  };
}

function toPublicTrigger(value: StoredScheduleTrigger): ScheduleTriggerHistoryEntry {
  return {
    ...toPublicOccurrence(value),
    claimedAtMs: value.claimed_at_ms,
    disposition: value.disposition as ApiScheduleClaimDisposition,
    outcome: value.outcome as ApiScheduleTriggerOutcome | null,
    settledAtMs: value.settled_at_ms,
  };
}

function eligibleVersion(
  value: WorkflowVersionRecord,
  workflowGate: ScheduleWorkflowGatePort,
): ScheduleWorkflowVersionSummary | null {
  if (!value.executionBinding || !value.executionParameters) return null;
  try {
    workflowGate.validateScheduledVersion(value.workflowId, value.version);
    return { workflowId: value.workflowId, version: value.version, createdAt: value.createdAt };
  } catch {
    return null;
  }
}

function safeSnapshot(
  service: ScheduleServicePort,
  workflowStore: ScheduleWorkflowStorePort,
  workflowGate: ScheduleWorkflowGatePort,
  isDispatchPaused: () => boolean,
): ScheduleSnapshot {
  const serviceState = service.snapshot();
  const workflowVersions = workflowStore.listAllVersions(200)
    .map(version => eligibleVersion(version, workflowGate))
    .filter((version): version is ScheduleWorkflowVersionSummary => version !== null);
  return {
    available: serviceState.started && !serviceState.closed,
    dispatchPaused: isDispatchPaused(),
    schedules: serviceState.started && !serviceState.closed ? service.list().map(toPublicSchedule) : [],
    workflowVersions,
    triggers: [],
    reason: serviceState.closed ? 'Scheduling is shutting down.'
      : !serviceState.started ? 'Scheduling is starting.'
        : serviceState.lastTimerError ? 'A schedule check failed. Refresh the history to inspect recent triggers.' : null,
  };
}

function safeHistory(values: readonly StoredScheduleTrigger[]): ScheduleTriggerHistoryEntry[] {
  return values.map(toPublicTrigger);
}

function noArgs(args: unknown[]): void {
  if (args.length !== 0) throw new Error('Invalid schedule command arguments.');
}

export function registerScheduleIpc(
  ipc: IpcMainLike,
  trusted: TrustedOrigins,
  service: ScheduleServicePort,
  workflowStore: ScheduleWorkflowStorePort,
  workflowGate: ScheduleWorkflowGatePort,
  options: ScheduleIpcOptions,
): ScheduleIpcRegistration {
  const snapshot = async (): Promise<ScheduleSnapshot> => {
    const value = safeSnapshot(service, workflowStore, workflowGate, options.isDispatchPaused);
    const triggers = safeHistory(await service.triggerHistory(undefined, 100));
    return { ...value, triggers };
  };
  const publish = async (): Promise<void> => {
    try { options.changed(await snapshot()); } catch { /* A later snapshot call can recover Main state. */ }
  };
  const validatePinnedVersion = (workflowId: string, version: number): void => {
    workflowGate.validateScheduledVersion(workflowId, version);
  };

  const handlers: Record<string, { count: number; invoke: (...args: unknown[]) => unknown }> = {
    [Channels.scheduleSnapshot]: { count: 0, invoke: () => snapshot() },
    [Channels.createSchedule]: {
      count: 1,
      invoke: async value => {
        const request = parseCreateRequest(value);
        validatePinnedVersion(request.workflowId, request.workflowVersion);
        const internal = validateSchedule({
          id: randomUUID(), version: 1, workflow_id: request.workflowId,
          workflow_version: request.workflowVersion, active: true,
          recurrence: toInternalRecurrence(request.recurrence),
        });
        const result = await service.activate(internal);
        await publish();
        return toPublicSchedule(result);
      },
    },
    [Channels.previewSchedule]: {
      count: 1,
      invoke: value => {
        const request = parseCreateRequest(value) as SchedulePreviewRequest;
        validatePinnedVersion(request.workflowId, request.workflowVersion);
        const internal = validateSchedule({
          id: 'schedule-preview', version: 1, workflow_id: request.workflowId,
          workflow_version: request.workflowVersion, active: true,
          recurrence: toInternalRecurrence(request.recurrence),
        });
        return previewSchedule(internal, (options.now ?? Date.now)(), MAX_PREVIEW_COUNT).map(toPublicOccurrence);
      },
    },
    [Channels.setScheduleActive]: {
      count: 2,
      invoke: async (id, active) => {
        const scheduleId = parseScheduleId(id);
        if (typeof active !== 'boolean') throw new Error('Invalid schedule status.');
        const current = service.list().find(schedule => schedule.id === scheduleId);
        if (!current) throw new Error('The schedule is unavailable.');
        if (active) validatePinnedVersion(current.workflow_id, current.workflow_version);
        const result = await service.setActive(scheduleId, active);
        await publish();
        return toPublicSchedule(result);
      },
    },
    [Channels.scheduleHistory]: {
      count: 2,
      invoke: (scheduleId, limit) => {
        const parsedScheduleId = scheduleId === undefined ? undefined : parseScheduleId(scheduleId);
        const parsedLimit = limit === undefined ? 100 : limit;
        if (!Number.isSafeInteger(parsedLimit) || (parsedLimit as number) < 1 || (parsedLimit as number) > MAX_HISTORY_LIMIT) {
          throw new Error('Invalid schedule history limit.');
        }
        return service.triggerHistory(parsedScheduleId, parsedLimit as number).then(safeHistory);
      },
    },
    [Channels.resumeScheduleDispatch]: {
      count: 0,
      invoke: async () => {
        if (!options.isDispatchPaused()) throw new Error('Schedule dispatch is not paused.');
        await options.onResumeDispatch();
        await publish();
      },
    },
  };

  for (const [channel, handler] of Object.entries(handlers)) {
    ipc.handle(channel, (event: IpcEventLike, ...args: unknown[]) => {
      if (!isTrustedSender(event.senderFrame?.url, trusted)) throw new Error('refused: untrusted sender');
      if (args.length !== handler.count) noArgs(args);
      return handler.invoke(...args);
    });
  }
  return {
    unregister: () => { for (const channel of Object.keys(handlers)) ipc.removeHandler(channel); },
    publish,
  };
}

