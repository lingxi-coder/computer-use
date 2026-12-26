/** Safe schedule contracts. Scheduled runs use only a published workflow's certified parameters. */
export type ScheduleTime = { readonly hour: number; readonly minute: number };

export type ScheduleRecurrence =
  | { readonly kind: 'once'; readonly atMs: number }
  | { readonly kind: 'interval'; readonly everyMs: number; readonly anchorMs: number }
  | { readonly kind: 'daily'; readonly time: ScheduleTime; readonly timeZone: string; readonly startDate?: string }
  | { readonly kind: 'weekly'; readonly weekdays: readonly number[]; readonly time: ScheduleTime; readonly timeZone: string; readonly startDate?: string };

export interface ScheduleDefinition {
  readonly id: string;
  readonly version: number;
  readonly workflowId: string;
  readonly workflowVersion: number;
  readonly active: boolean;
  readonly recurrence: ScheduleRecurrence;
}

export interface ScheduleOccurrence {
  readonly scheduleId: string;
  readonly scheduleVersion: number;
  readonly workflowId: string;
  readonly workflowVersion: number;
  readonly fireTimeMs: number;
  readonly triggerKey: string;
}

export type ScheduleClaimDisposition = 'ready' | 'missed' | 'workflow_active';
export type ScheduleTriggerOutcome = 'fired' | 'missed' | 'workflow_active' | 'dispatch_failed' | 'stale';

export interface ScheduleTriggerHistoryEntry extends ScheduleOccurrence {
  readonly claimedAtMs: number;
  readonly disposition: ScheduleClaimDisposition;
  readonly outcome: ScheduleTriggerOutcome | null;
  readonly settledAtMs: number | null;
}

export interface ScheduleWorkflowVersionSummary {
  readonly workflowId: string;
  readonly version: number;
  readonly createdAt: number;
}

export interface ScheduleSnapshot {
  readonly available: boolean;
  readonly dispatchPaused: boolean;
  readonly schedules: readonly ScheduleDefinition[];
  readonly workflowVersions: readonly ScheduleWorkflowVersionSummary[];
  readonly triggers: readonly ScheduleTriggerHistoryEntry[];
  readonly reason: string | null;
}

export interface ScheduleCreateRequest {
  readonly workflowId: string;
  readonly workflowVersion: number;
  readonly recurrence: ScheduleRecurrence;
}

export type SchedulePreviewRequest = ScheduleCreateRequest;

