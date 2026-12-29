import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import {
  MAX_SCHEDULES,
  validateSchedule,
  type ScheduleDefinition,
  type ScheduleStore,
  type ScheduleTriggerClaim,
  type ScheduleClaimDisposition,
  type ScheduleTriggerOutcome,
} from './scheduleEngine.js';

export interface StoredScheduleTrigger extends ScheduleTriggerClaim {
  outcome: ScheduleTriggerOutcome | null;
  settled_at_ms: number | null;
}

const DISPOSITIONS = new Set<ScheduleClaimDisposition>(['ready', 'missed', 'workflow_active']);
const OUTCOMES = new Set<ScheduleTriggerOutcome>(['fired', 'missed', 'workflow_active', 'dispatch_failed', 'stale']);
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TRIGGER_HISTORY_LIMIT = 500;

function validTime(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

function validateClaim(value: unknown): ScheduleTriggerClaim {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid schedule trigger claim.');
  const row = value as Record<string, unknown>;
  const keys = ['schedule_id', 'schedule_version', 'workflow_id', 'workflow_version', 'fire_time_ms', 'trigger_key', 'claimed_at_ms', 'disposition'];
  if (Object.keys(row).length !== keys.length || keys.some((key) => !(key in row))
    || typeof row.schedule_id !== 'string' || !ID_PATTERN.test(row.schedule_id)
    || typeof row.workflow_id !== 'string' || !ID_PATTERN.test(row.workflow_id)
    || !Number.isSafeInteger(row.schedule_version) || (row.schedule_version as number) < 1
    || !Number.isSafeInteger(row.workflow_version) || (row.workflow_version as number) < 1
    || !validTime(row.fire_time_ms as number) || !validTime(row.claimed_at_ms as number)
    || typeof row.trigger_key !== 'string' || row.trigger_key !== `${row.schedule_id}:${row.schedule_version}:${row.fire_time_ms}`
    || !DISPOSITIONS.has(row.disposition as ScheduleClaimDisposition)) {
    throw new Error('Invalid schedule trigger claim.');
  }
  return {
    schedule_id: row.schedule_id,
    schedule_version: row.schedule_version as number,
    workflow_id: row.workflow_id,
    workflow_version: row.workflow_version as number,
    fire_time_ms: row.fire_time_ms as number,
    trigger_key: row.trigger_key,
    claimed_at_ms: row.claimed_at_ms as number,
    disposition: row.disposition as ScheduleClaimDisposition,
  };
}

/**
 * SQLite-backed durable schedule definitions and at-most-once trigger claims.
 * The caller owns the database path and lifecycle; this store never starts a
 * workflow or reads provider credentials.
 */
export class SQLiteScheduleStore implements ScheduleStore {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    if (typeof path !== 'string' || !isAbsolute(path) || Buffer.byteLength(path, 'utf8') > 4096) {
      throw new Error('Schedule storage requires an absolute database path.');
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.database = new DatabaseSync(path);
    try {
      this.database.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY NOT NULL,
        version INTEGER NOT NULL CHECK(version >= 1),
        definition_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS schedule_trigger_claims (
        trigger_key TEXT PRIMARY KEY NOT NULL,
        schedule_id TEXT NOT NULL,
        schedule_version INTEGER NOT NULL CHECK(schedule_version >= 1),
        workflow_id TEXT NOT NULL,
        workflow_version INTEGER NOT NULL CHECK(workflow_version >= 1),
        fire_time_ms INTEGER NOT NULL CHECK(fire_time_ms >= 0),
        claimed_at_ms INTEGER NOT NULL CHECK(claimed_at_ms >= 0),
        disposition TEXT NOT NULL CHECK(disposition IN ('ready', 'missed', 'workflow_active')),
        outcome TEXT CHECK(outcome IS NULL OR outcome IN ('fired', 'missed', 'workflow_active', 'dispatch_failed', 'stale')),
        settled_at_ms INTEGER CHECK(settled_at_ms IS NULL OR settled_at_ms >= 0),
        CHECK(trigger_key = schedule_id || ':' || schedule_version || ':' || fire_time_ms)
      );
      CREATE INDEX IF NOT EXISTS schedule_trigger_claims_schedule
        ON schedule_trigger_claims(schedule_id, schedule_version, fire_time_ms);
      `);
      chmodSync(path, 0o600);
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  async listSchedules(): Promise<ScheduleDefinition[]> {
    const rows = this.database.prepare('SELECT definition_json FROM schedules ORDER BY id').all();
    return rows.map((row) => validateSchedule(JSON.parse(String(row['definition_json']))));
  }

  async saveSchedule(value: ScheduleDefinition): Promise<void> {
    const schedule = validateSchedule(value);
    const definition = JSON.stringify(schedule);
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const current = this.database.prepare('SELECT version, definition_json FROM schedules WHERE id = ?').get(schedule.id);
      if (current) {
        const currentVersion = Number(current['version']);
        if (schedule.version < currentVersion) throw new Error('Schedule versions must increase.');
        if (schedule.version === currentVersion) {
          if (String(current['definition_json']) !== definition) {
            throw new Error('A schedule definition cannot change without a new version.');
          }
          this.database.exec('COMMIT');
          return;
        }
        this.database.prepare('UPDATE schedules SET version = ?, definition_json = ? WHERE id = ?')
          .run(schedule.version, definition, schedule.id);
      } else {
        // Concurrent activations can all pass the engine's in-memory check
        // before the saved definitions are published. Enforce the same limit
        // under the write transaction so the store always reopens.
        if (this.database.prepare('SELECT 1 FROM schedules LIMIT 1 OFFSET ?').get(MAX_SCHEDULES - 1)) {
          throw new Error('The schedule limit has been reached.');
        }
        this.database.prepare('INSERT INTO schedules (id, version, definition_json) VALUES (?, ?, ?)')
          .run(schedule.id, schedule.version, definition);
      }
      this.database.exec('COMMIT');
    } catch (error) {
      if (this.database.isTransaction) this.database.exec('ROLLBACK');
      throw error;
    }
  }

  async claimTrigger(value: ScheduleTriggerClaim): Promise<boolean> {
    const claim = validateClaim(value);
    const result = this.database.prepare(`
      INSERT INTO schedule_trigger_claims (
        trigger_key, schedule_id, schedule_version, workflow_id, workflow_version,
        fire_time_ms, claimed_at_ms, disposition
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(trigger_key) DO NOTHING
    `).run(
      claim.trigger_key, claim.schedule_id, claim.schedule_version, claim.workflow_id,
      claim.workflow_version, claim.fire_time_ms, claim.claimed_at_ms, claim.disposition,
    );
    if (Number(result.changes) === 1) return true;
    const existing = this.database.prepare(`
      SELECT schedule_id, schedule_version, workflow_id, workflow_version, fire_time_ms
      FROM schedule_trigger_claims WHERE trigger_key = ?
    `).get(claim.trigger_key);
    if (!existing
      || existing['schedule_id'] !== claim.schedule_id
      || Number(existing['schedule_version']) !== claim.schedule_version
      || existing['workflow_id'] !== claim.workflow_id
      || Number(existing['workflow_version']) !== claim.workflow_version
      || Number(existing['fire_time_ms']) !== claim.fire_time_ms) {
      throw new Error('A trigger key conflicts with a different schedule occurrence.');
    }
    return false;
  }

  async settleTrigger(triggerKey: string, outcome: ScheduleTriggerOutcome, settledAtMs: number): Promise<void> {
    if (typeof triggerKey !== 'string' || triggerKey.length > 256
      || !OUTCOMES.has(outcome) || !validTime(settledAtMs)) {
      throw new Error('Invalid schedule trigger outcome.');
    }
    const result = this.database.prepare(`
      UPDATE schedule_trigger_claims
      SET outcome = ?, settled_at_ms = ?
      WHERE trigger_key = ? AND outcome IS NULL
    `).run(outcome, settledAtMs, triggerKey);
    if (Number(result.changes) === 1) return;
    const current = this.database.prepare('SELECT outcome FROM schedule_trigger_claims WHERE trigger_key = ?').get(triggerKey);
    if (!current) throw new Error('The schedule trigger has no durable claim.');
    if (current['outcome'] !== outcome) throw new Error('The schedule trigger already has a different outcome.');
  }

  async listTriggerClaims(scheduleId?: string): Promise<StoredScheduleTrigger[]> {
    if (scheduleId !== undefined && !ID_PATTERN.test(scheduleId)) throw new Error('Invalid schedule id.');
    const rows = scheduleId === undefined
      ? this.database.prepare('SELECT * FROM schedule_trigger_claims ORDER BY claimed_at_ms, trigger_key').all()
      : this.database.prepare('SELECT * FROM schedule_trigger_claims WHERE schedule_id = ? ORDER BY claimed_at_ms, trigger_key').all(scheduleId);
    return rows.map((row) => ({
      schedule_id: String(row['schedule_id']),
      schedule_version: Number(row['schedule_version']),
      workflow_id: String(row['workflow_id']),
      workflow_version: Number(row['workflow_version']),
      fire_time_ms: Number(row['fire_time_ms']),
      trigger_key: String(row['trigger_key']),
      claimed_at_ms: Number(row['claimed_at_ms']),
      disposition: row['disposition'] as ScheduleClaimDisposition,
      outcome: row['outcome'] === null ? null : row['outcome'] as ScheduleTriggerOutcome,
      settled_at_ms: row['settled_at_ms'] === null ? null : Number(row['settled_at_ms']),
    }));
  }

  async listTriggerHistory(scheduleId?: string, limit = 100): Promise<StoredScheduleTrigger[]> {
    if (scheduleId !== undefined && !ID_PATTERN.test(scheduleId)) throw new Error('Invalid schedule id.');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TRIGGER_HISTORY_LIMIT) {
      throw new Error('Invalid schedule history limit.');
    }
    const rows = scheduleId === undefined
      ? this.database.prepare(`
        SELECT * FROM schedule_trigger_claims
        ORDER BY claimed_at_ms DESC, trigger_key DESC LIMIT ?
      `).all(limit)
      : this.database.prepare(`
        SELECT * FROM schedule_trigger_claims WHERE schedule_id = ?
        ORDER BY claimed_at_ms DESC, trigger_key DESC LIMIT ?
      `).all(scheduleId, limit);
    return rows.map((row) => ({
      schedule_id: String(row['schedule_id']),
      schedule_version: Number(row['schedule_version']),
      workflow_id: String(row['workflow_id']),
      workflow_version: Number(row['workflow_version']),
      fire_time_ms: Number(row['fire_time_ms']),
      trigger_key: String(row['trigger_key']),
      claimed_at_ms: Number(row['claimed_at_ms']),
      disposition: row['disposition'] as ScheduleClaimDisposition,
      outcome: row['outcome'] === null ? null : row['outcome'] as ScheduleTriggerOutcome,
      settled_at_ms: row['settled_at_ms'] === null ? null : Number(row['settled_at_ms']),
    }));
  }

  close(): void {
    this.database.close();
  }
}
