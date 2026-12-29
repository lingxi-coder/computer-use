export type LocalTime = { hour: number; minute: number };

export type ScheduleRecurrence =
  | { kind: 'once'; at_ms: number }
  | { kind: 'interval'; every_ms: number; anchor_ms: number }
  | { kind: 'daily'; time: LocalTime; time_zone: string; start_date?: string }
  | { kind: 'weekly'; weekdays: number[]; time: LocalTime; time_zone: string; start_date?: string };

export interface ScheduleDefinition {
  id: string;
  version: number;
  workflow_id: string;
  workflow_version: number;
  active: boolean;
  recurrence: ScheduleRecurrence;
}

export interface ScheduleOccurrence {
  schedule_id: string;
  schedule_version: number;
  workflow_id: string;
  workflow_version: number;
  fire_time_ms: number;
  trigger_key: string;
}

export type ScheduleClaimDisposition = 'ready' | 'missed' | 'workflow_active';
export type ScheduleTriggerOutcome = 'fired' | 'missed' | 'workflow_active' | 'dispatch_failed' | 'stale';
export type ScheduleDispatchAcknowledgement = 'accepted' | 'workflow_active' | 'stale';

/**
 * Implementations must atomically persist schedule saves and unique trigger
 * claims. A claim key is stable across restarts: schedule id + version + fire
 * time. Claims are written before dispatch so a restart cannot replay work.
 */
export interface ScheduleStore {
  listSchedules(): Promise<ScheduleDefinition[]>;
  saveSchedule(schedule: ScheduleDefinition): Promise<void>;
  claimTrigger(claim: ScheduleTriggerClaim): Promise<boolean>;
  settleTrigger(triggerKey: string, outcome: ScheduleTriggerOutcome, settledAtMs: number): Promise<void>;
}

export interface ScheduleTriggerClaim extends ScheduleOccurrence {
  claimed_at_ms: number;
  disposition: ScheduleClaimDisposition;
}

export interface ScheduleEnginePorts {
  store: ScheduleStore;
  now(): number;
  isWorkflowActive(workflowId: string): boolean | Promise<boolean>;
  /**
   * Workflow admission port. It must synchronously check `isCurrent` and
   * atomically reserve the workflow slot before its first await. Return
   * `accepted` only after that reservation succeeds; return `workflow_active`
   * if a competing manual/scheduled run reserved the slot first, or `stale` if
   * this schedule generation is no longer current. Once accepted, later pause
   * or disable operations cannot revoke the admitted run's outcome.
   */
  onFire(
    occurrence: ScheduleOccurrence,
    isCurrent: () => boolean,
  ): ScheduleDispatchAcknowledgement | Promise<ScheduleDispatchAcknowledgement>;
  /** Due triggers later than this are consumed as missed and never burst on resume. */
  max_lateness_ms?: number;
}

export type ScheduleTickResult = ScheduleOccurrence & {
  status: 'fired' | 'missed' | 'workflow_active' | 'duplicate' | 'dispatch_failed' | 'stale';
};

export const MAX_SCHEDULES = 128;
const MAX_ID_LENGTH = 128;
const MIN_INTERVAL_MS = 60_000;
const MAX_INTERVAL_MS = 365 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_LATENESS_MS = 60_000;
const MAX_LOCAL_DATE_SCAN_DAYS = 370;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

interface LocalDate { year: number; month: number; day: number }

function validEpoch(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

function utcDate(date: LocalDate): Date {
  const result = new Date(0);
  result.setUTCFullYear(date.year, date.month - 1, date.day);
  result.setUTCHours(0, 0, 0, 0);
  return result;
}

function dateString(date: LocalDate): string {
  return `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
}

function parseDate(value: string): LocalDate | null {
  if (!DATE_PATTERN.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = utcDate({ year, month, day });
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) return null;
  return { year, month, day };
}

function addDays(date: LocalDate, amount: number): LocalDate {
  const value = utcDate(date);
  value.setUTCDate(value.getUTCDate() + amount);
  return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() };
}

function compareDate(left: LocalDate, right: LocalDate): number {
  return dateString(left).localeCompare(dateString(right));
}

function validateTimeZone(value: string): void {
  if (value.length === 0 || value.length > 128) throw new Error('invalid schedule time zone');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0);
  } catch {
    throw new Error('invalid schedule time zone');
  }
}

export function validateSchedule(value: unknown): ScheduleDefinition {
  const invalid = () => new Error('Invalid schedule definition.');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const row = value as Record<string, unknown>;
  const allowed = new Set(['id', 'version', 'workflow_id', 'workflow_version', 'active', 'recurrence']);
  if (Object.keys(row).length !== allowed.size || Object.keys(row).some((key) => !allowed.has(key))) throw invalid();
  if (typeof row.id !== 'string' || !ID_PATTERN.test(row.id) || row.id.length > MAX_ID_LENGTH
    || typeof row.workflow_id !== 'string' || !ID_PATTERN.test(row.workflow_id)
    || !Number.isSafeInteger(row.workflow_version) || (row.workflow_version as number) < 1
    || !Number.isSafeInteger(row.version) || (row.version as number) < 1
    || typeof row.active !== 'boolean' || !row.recurrence || typeof row.recurrence !== 'object'
    || Array.isArray(row.recurrence)) throw invalid();

  const recurrence = row.recurrence as Record<string, unknown>;
  let validatedRecurrence: ScheduleRecurrence;
  if (recurrence.kind === 'once') {
    if (Object.keys(recurrence).length !== 2 || !validEpoch(recurrence.at_ms as number)) throw invalid();
    validatedRecurrence = { kind: 'once', at_ms: recurrence.at_ms as number };
  } else if (recurrence.kind === 'interval') {
    if (Object.keys(recurrence).length !== 3 || !Number.isSafeInteger(recurrence.every_ms)
      || (recurrence.every_ms as number) < MIN_INTERVAL_MS || (recurrence.every_ms as number) > MAX_INTERVAL_MS
      || !validEpoch(recurrence.anchor_ms as number)) throw invalid();
    validatedRecurrence = {
      kind: 'interval', every_ms: recurrence.every_ms as number, anchor_ms: recurrence.anchor_ms as number,
    };
  } else if (recurrence.kind === 'daily' || recurrence.kind === 'weekly') {
    const isWeekly = recurrence.kind === 'weekly';
    const requiredKeys = isWeekly ? ['kind', 'weekdays', 'time', 'time_zone'] : ['kind', 'time', 'time_zone'];
    const allowedKeys = new Set([...requiredKeys, 'start_date']);
    if (requiredKeys.some((key) => !(key in recurrence))
      || Object.keys(recurrence).some((key) => !allowedKeys.has(key))) throw invalid();
    const time = recurrence.time as Record<string, unknown>;
    if (!time || typeof time !== 'object' || Array.isArray(time) || Object.keys(time).length !== 2
      || !Number.isInteger(time.hour) || (time.hour as number) < 0 || (time.hour as number) > 23
      || !Number.isInteger(time.minute) || (time.minute as number) < 0 || (time.minute as number) > 59
      || typeof recurrence.time_zone !== 'string') throw invalid();
    validateTimeZone(recurrence.time_zone);
    let startDate: string | undefined;
    if (recurrence.start_date !== undefined) {
      if (typeof recurrence.start_date !== 'string' || parseDate(recurrence.start_date) === null) throw invalid();
      startDate = recurrence.start_date;
    }
    const localTime: LocalTime = { hour: time.hour as number, minute: time.minute as number };
    if (isWeekly) {
      if (!Array.isArray(recurrence.weekdays) || recurrence.weekdays.length < 1 || recurrence.weekdays.length > 7
        || recurrence.weekdays.some((day) => !Number.isInteger(day) || (day as number) < 0 || (day as number) > 6)
        || new Set(recurrence.weekdays).size !== recurrence.weekdays.length) throw invalid();
      validatedRecurrence = {
        kind: 'weekly', weekdays: [...(recurrence.weekdays as number[])].sort((a, b) => a - b),
        time: localTime, time_zone: recurrence.time_zone, ...(startDate ? { start_date: startDate } : {}),
      };
    } else {
      validatedRecurrence = {
        kind: 'daily', time: localTime, time_zone: recurrence.time_zone,
        ...(startDate ? { start_date: startDate } : {}),
      };
    }
  } else {
    throw invalid();
  }

  return {
    id: row.id,
    version: row.version as number,
    workflow_id: row.workflow_id,
    workflow_version: row.workflow_version as number,
    active: row.active,
    recurrence: validatedRecurrence,
  };
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
}

function partsAt(epochMs: number, format: Intl.DateTimeFormat): LocalDate & LocalTime {
  const values = Object.fromEntries(format.formatToParts(epochMs)
    .filter((part) => part.type !== 'literal')
    .map((part) => [part.type, Number(part.value)]));
  return {
    year: values.year!, month: values.month!, day: values.day!,
    hour: values.hour!, minute: values.minute!,
  };
}

function localTimeMatches(epochMs: number, date: LocalDate, time: LocalTime, format: Intl.DateTimeFormat): boolean {
  const parts = partsAt(epochMs, format);
  return parts.year === date.year && parts.month === date.month && parts.day === date.day
    && parts.hour === time.hour && parts.minute === time.minute;
}

/** Returns all wall-clock matches. A gap has zero matches; a fold has two. */
function localDateTimeInstants(date: LocalDate, time: LocalTime, timeZone: string): number[] {
  const format = formatter(timeZone);
  const wallClockMs = Date.UTC(date.year, date.month - 1, date.day, time.hour, time.minute);
  const offsets = new Set<number>();
  // A local offset is constant over ordinary windows. Sampling both sides of
  // the target captures the before/after offsets around a DST transition.
  for (let delta = -36 * 60; delta <= 36 * 60; delta += 180) {
    const instant = wallClockMs + delta * 60_000;
    const local = partsAt(instant, format);
    const wallAtInstant = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);
    offsets.add(wallAtInstant - Math.floor(instant / 60_000) * 60_000);
  }
  const matches = new Set<number>();
  for (const offset of offsets) {
    const candidate = wallClockMs - offset;
    if (localTimeMatches(candidate, date, time, format)) matches.add(candidate);
  }
  return [...matches].sort((a, b) => a - b);
}

function localDateAt(epochMs: number, timeZone: string): LocalDate {
  const local = partsAt(epochMs, formatter(timeZone));
  return { year: local.year, month: local.month, day: local.day };
}

function occurrence(schedule: ScheduleDefinition, fireTimeMs: number): ScheduleOccurrence {
  return {
    schedule_id: schedule.id,
    schedule_version: schedule.version,
    workflow_id: schedule.workflow_id,
    workflow_version: schedule.workflow_version,
    fire_time_ms: fireTimeMs,
    trigger_key: `${schedule.id}:${schedule.version}:${fireTimeMs}`,
  };
}

function recurrenceCandidates(
  schedule: ScheduleDefinition,
  startDate: LocalDate,
  dayCount: number,
  afterMs = Number.NEGATIVE_INFINITY,
  resultLimit = MAX_LOCAL_DATE_SCAN_DAYS,
): number[] {
  const recurrence = schedule.recurrence;
  if (recurrence.kind !== 'daily' && recurrence.kind !== 'weekly') return [];
  const firstAllowed = recurrence.start_date ? parseDate(recurrence.start_date)! : null;
  const weekdays = recurrence.kind === 'weekly' ? new Set(recurrence.weekdays) : null;
  const result: number[] = [];
  for (let offset = 0; offset < dayCount; offset += 1) {
    const date = addDays(startDate, offset);
    if (firstAllowed && compareDate(date, firstAllowed) < 0) continue;
    if (weekdays && !weekdays.has(utcDate(date).getUTCDay())) continue;
    // Ambiguous wall times deliberately select the earlier instant so one
    // repeated clock time produces exactly one occurrence.
    const instant = localDateTimeInstants(date, recurrence.time, recurrence.time_zone)[0];
    if (instant !== undefined && instant > afterMs) result.push(instant);
    if (result.length >= resultLimit) break;
  }
  return result;
}

function nextRecurringOccurrences(schedule: ScheduleDefinition, afterMs: number, count: number): number[] {
  const recurrence = schedule.recurrence;
  if (recurrence.kind === 'once') return recurrence.at_ms > afterMs ? [recurrence.at_ms].slice(0, count) : [];
  if (recurrence.kind === 'interval') {
    const nextIndex = Math.max(0, Math.floor((afterMs - recurrence.anchor_ms) / recurrence.every_ms) + 1);
    const first = recurrence.anchor_ms + nextIndex * recurrence.every_ms;
    return Array.from({ length: count }, (_, index) => first + index * recurrence.every_ms).filter(validEpoch);
  }

  const localAfter = localDateAt(afterMs, recurrence.time_zone);
  const firstAllowed = recurrence.start_date ? parseDate(recurrence.start_date) : null;
  const localStart = firstAllowed && compareDate(firstAllowed, localAfter) > 0 ? firstAllowed : localAfter;
  const candidates = recurrenceCandidates(schedule, localStart, MAX_LOCAL_DATE_SCAN_DAYS, afterMs, count);
  return candidates.slice(0, count);
}

function latestDueOccurrence(schedule: ScheduleDefinition, nowMs: number): number | null {
  const recurrence = schedule.recurrence;
  if (recurrence.kind === 'once') return recurrence.at_ms <= nowMs ? recurrence.at_ms : null;
  if (recurrence.kind === 'interval') {
    if (recurrence.anchor_ms > nowMs) return null;
    const index = Math.floor((nowMs - recurrence.anchor_ms) / recurrence.every_ms);
    return recurrence.anchor_ms + index * recurrence.every_ms;
  }
  const localToday = localDateAt(nowMs, recurrence.time_zone);
  const start = addDays(localToday, -7);
  const candidates = recurrenceCandidates(schedule, start, 8).filter((candidate) => candidate <= nowMs);
  return candidates.length > 0 ? Math.max(...candidates) : null;
}

export function previewSchedule(
  value: unknown,
  afterMs: number,
  count = 3,
): ScheduleOccurrence[] {
  const schedule = validateSchedule(value);
  if (!validEpoch(afterMs) || !Number.isInteger(count) || count < 0 || count > 3) {
    throw new Error('Invalid schedule preview request.');
  }
  if (!schedule.active || count === 0) return [];
  return nextRecurringOccurrences(schedule, afterMs, count).map((time) => occurrence(schedule, time));
}

export class ScheduleEngine {
  private readonly schedules = new Map<string, ScheduleDefinition>();
  private readonly suppressThroughMs = new Map<string, number>();
  private tickPromise: Promise<ScheduleTickResult[]> | null = null;
  private readonly maxLatenessMs: number;

  constructor(private readonly ports: ScheduleEnginePorts) {
    this.maxLatenessMs = ports.max_lateness_ms ?? DEFAULT_MAX_LATENESS_MS;
    if (!Number.isSafeInteger(this.maxLatenessMs) || this.maxLatenessMs < 0 || this.maxLatenessMs > 24 * 60 * 60 * 1000) {
      throw new Error('Invalid schedule lateness bound.');
    }
  }

  async initialize(): Promise<void> {
    const values = await this.ports.store.listSchedules();
    if (!Array.isArray(values) || values.length > MAX_SCHEDULES) throw new Error('The schedule store exceeds its limit.');
    const checked = values.map(validateSchedule);
    if (new Set(checked.map((schedule) => schedule.id)).size !== checked.length) {
      throw new Error('The schedule store contains duplicate identifiers.');
    }
    this.schedules.clear();
    this.suppressThroughMs.clear();
    const initializedAtMs = this.readClock();
    for (const schedule of checked) {
      this.schedules.set(schedule.id, schedule);
      if (schedule.active) this.suppressThroughMs.set(schedule.id, initializedAtMs);
    }
  }

  list(): ScheduleDefinition[] {
    return [...this.schedules.values()].map((schedule) => structuredClone(schedule));
  }

  async activate(value: unknown): Promise<ScheduleDefinition> {
    const schedule = validateSchedule(value);
    if (!schedule.active) throw new Error('A schedule must be active when activated.');
    const current = this.schedules.get(schedule.id);
    if (!current && this.schedules.size >= MAX_SCHEDULES) throw new Error('The schedule limit has been reached.');
    if (current && schedule.version <= current.version) throw new Error('Schedule versions must increase.');
    await this.ports.store.saveSchedule(schedule);
    this.schedules.set(schedule.id, schedule);
    this.suppressThroughMs.delete(schedule.id);
    return structuredClone(schedule);
  }

  async setActive(id: string, active: boolean): Promise<ScheduleDefinition> {
    const current = this.schedules.get(id);
    if (!current) throw new Error('The schedule is unavailable.');
    if (current.active === active) return structuredClone(current);
    const next = validateSchedule({ ...current, version: current.version + 1, active });
    await this.ports.store.saveSchedule(next);
    this.schedules.set(id, next);
    if (active) this.suppressThroughMs.set(id, this.readClock());
    else this.suppressThroughMs.delete(id);
    return structuredClone(next);
  }

  preview(id: string, afterMs = this.readClock(), count = 3): ScheduleOccurrence[] {
    const schedule = this.schedules.get(id);
    if (!schedule) throw new Error('The schedule is unavailable.');
    return previewSchedule(schedule, afterMs, count);
  }

  tick(): Promise<ScheduleTickResult[]> {
    if (this.tickPromise) return this.tickPromise;
    const run = this.processDue();
    this.tickPromise = run;
    const clear = (): void => {
      if (this.tickPromise === run) this.tickPromise = null;
    };
    void run.then(clear, clear);
    return run;
  }

  private async processDue(): Promise<ScheduleTickResult[]> {
    const now = this.readClock();
    const results: ScheduleTickResult[] = [];
    for (const schedule of this.schedules.values()) {
      if (!schedule.active) continue;
      const fireTime = latestDueOccurrence(schedule, now);
      if (fireTime === null) continue;
      const fire = occurrence(schedule, fireTime);
      const lateness = now - fireTime;
      const suppressionFloor = this.suppressThroughMs.get(schedule.id);
      const isSuppressed = suppressionFloor !== undefined && fireTime <= suppressionFloor;
      const disposition: ScheduleClaimDisposition = isSuppressed || lateness > this.maxLatenessMs
        ? 'missed'
        : await this.ports.isWorkflowActive(schedule.workflow_id) ? 'workflow_active' : 'ready';
      if (!this.isCurrent(schedule)) {
        results.push({ ...fire, status: 'stale' });
        continue;
      }
      const claim: ScheduleTriggerClaim = { ...fire, claimed_at_ms: now, disposition };
      const claimed = await this.ports.store.claimTrigger(claim);
      if (!claimed) {
        results.push({ ...fire, status: 'duplicate' });
        await this.consumeOneShot(schedule);
        continue;
      }

      // A schedule may have been replaced while the durable claim was pending.
      if (!this.isCurrent(schedule)) {
        await this.ports.store.settleTrigger(fire.trigger_key, 'stale', this.readClock());
        results.push({ ...fire, status: 'stale' });
        continue;
      }
      let outcome: ScheduleTriggerOutcome;
      if (disposition === 'missed') {
        outcome = 'missed';
        results.push({ ...fire, status: 'missed' });
      } else if (disposition === 'workflow_active') {
        outcome = 'workflow_active';
        results.push({ ...fire, status: 'workflow_active' });
      } else {
        try {
          const acknowledgement = await this.ports.onFire(fire, () => this.isCurrent(schedule));
          if (acknowledgement === 'accepted') outcome = 'fired';
          else if (acknowledgement === 'workflow_active') outcome = 'workflow_active';
          else if (acknowledgement === 'stale') outcome = 'stale';
          else throw new Error('The workflow admission port returned an invalid acknowledgement.');
          results.push({ ...fire, status: outcome });
        } catch {
          outcome = 'dispatch_failed';
          results.push({ ...fire, status: outcome });
        }
      }
      await this.ports.store.settleTrigger(fire.trigger_key, outcome, this.readClock());

      // A one-shot is consumed after any durable claim. Bump the version so
      // the persisted definition remains immutable within each version.
      await this.consumeOneShot(schedule);
    }
    return results;
  }

  private readClock(): number {
    const now = this.ports.now();
    if (!validEpoch(now)) throw new Error('The scheduler clock returned an invalid time.');
    return now;
  }

  private isCurrent(schedule: ScheduleDefinition): boolean {
    return this.schedules.get(schedule.id) === schedule && schedule.active;
  }

  private async consumeOneShot(schedule: ScheduleDefinition): Promise<void> {
    if (schedule.recurrence.kind !== 'once' || !this.isCurrent(schedule)) return;
    const completed = { ...schedule, version: schedule.version + 1, active: false };
    await this.ports.store.saveSchedule(completed);
    if (this.isCurrent(schedule)) {
      this.schedules.set(schedule.id, completed);
      this.suppressThroughMs.delete(schedule.id);
    }
  }
}
