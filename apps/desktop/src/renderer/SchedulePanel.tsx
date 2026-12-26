import React, { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type {
  DesktopApi,
  ScheduleOccurrence,
  ScheduleRecurrence,
  ScheduleSnapshot,
  ScheduleTriggerHistoryEntry,
} from '@computer-use/desktop-api';

void React;

export type SchedulePanelApi = Pick<DesktopApi,
  'scheduleSnapshot' | 'createSchedule' | 'previewSchedule' | 'setScheduleActive'
  | 'scheduleHistory' | 'resumeScheduleDispatch' | 'onSchedules'>;

type RecurrenceKind = ScheduleRecurrence['kind'];

const WEEKDAYS = [
  { value: 0, label: 'Sun' }, { value: 1, label: 'Mon' }, { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' }, { value: 4, label: 'Thu' }, { value: 5, label: 'Fri' }, { value: 6, label: 'Sat' },
] as const;

function localDateTimeValue(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function parseLocalDateTime(value: string): number | null {
  if (!value) return null;
  const timestamp = new Date(value).getTime();
  return Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null;
}

function formatDate(timestamp: number): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? 'Invalid time'
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function formatTime(value: { hour: number; minute: number }): string {
  return `${String(value.hour).padStart(2, '0')}:${String(value.minute).padStart(2, '0')}`;
}

export function scheduleRecurrenceSummary(recurrence: ScheduleRecurrence): string {
  if (recurrence.kind === 'once') return `Once · ${formatDate(recurrence.atMs)}`;
  if (recurrence.kind === 'interval') {
    const minutes = recurrence.everyMs / 60_000;
    return `Every ${minutes} minute${minutes === 1 ? '' : 's'} · starts ${formatDate(recurrence.anchorMs)}`;
  }
  if (recurrence.kind === 'daily') return `Daily at ${formatTime(recurrence.time)} · ${recurrence.timeZone}`;
  const days = recurrence.weekdays.map(day => WEEKDAYS.find(item => item.value === day)?.label ?? '').join(', ');
  return `${days} at ${formatTime(recurrence.time)} · ${recurrence.timeZone}`;
}

export function scheduleTriggerLabel(trigger: ScheduleTriggerHistoryEntry): string {
  return trigger.outcome ?? 'Pending';
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length < 200 ? error.message : fallback;
}

function makeRecurrence(
  kind: RecurrenceKind,
  oneTime: string,
  everyMinutes: number,
  anchor: string,
  dailyTime: string,
  timeZone: string,
  weekdays: readonly number[],
): ScheduleRecurrence | null {
  if (kind === 'once') {
    const atMs = parseLocalDateTime(oneTime);
    return atMs === null ? null : { kind, atMs };
  }
  if (kind === 'interval') {
    const anchorMs = parseLocalDateTime(anchor);
    if (anchorMs === null || !Number.isSafeInteger(everyMinutes) || everyMinutes < 1 || everyMinutes > 525_600) return null;
    return { kind, everyMs: everyMinutes * 60_000, anchorMs };
  }
  const [hourText, minuteText] = dailyTime.split(':');
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59
    || !timeZone.trim()) return null;
  const time = { hour, minute };
  return kind === 'daily'
    ? { kind, time, timeZone: timeZone.trim() }
    : weekdays.length > 0
      ? { kind, weekdays: [...weekdays].sort((a, b) => a - b), time, timeZone: timeZone.trim() }
      : null;
}

export function SchedulePanel({ api }: { api: SchedulePanelApi }) {
  const [snapshot, setSnapshot] = useState<ScheduleSnapshot | null>(null);
  const [triggers, setTriggers] = useState<readonly ScheduleTriggerHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [workflowKey, setWorkflowKey] = useState('');
  const [kind, setKind] = useState<RecurrenceKind>('once');
  const [oneTime, setOneTime] = useState(() => localDateTimeValue(Date.now() + 60 * 60_000));
  const [everyMinutes, setEveryMinutes] = useState(60);
  const [anchor, setAnchor] = useState(() => localDateTimeValue(Date.now() + 60_000));
  const [dailyTime, setDailyTime] = useState('09:00');
  const [timeZone, setTimeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [weekdays, setWeekdays] = useState<readonly number[]>([1, 2, 3, 4, 5]);
  const [previewItems, setPreviewItems] = useState<readonly ScheduleOccurrence[] | null>(null);
  const [historyScheduleId, setHistoryScheduleId] = useState('');
  const [pendingScheduleId, setPendingScheduleId] = useState<string | null>(null);

  const reload = useCallback(async (showLoading = false): Promise<void> => {
    if (showLoading) setLoading(true);
    try {
      const next = await api.scheduleSnapshot();
      setSnapshot(next);
      setTriggers(next.triggers);
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError, 'Schedules could not be loaded.'));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    let current = true;
    let receivedChange = false;
    const unsubscribe = api.onSchedules(next => {
      if (!current) return;
      receivedChange = true;
      setSnapshot(next);
      setTriggers(next.triggers);
      setError(null);
    });
    void api.scheduleSnapshot().then(next => {
      if (!current || receivedChange) return;
      setSnapshot(next);
      setTriggers(next.triggers);
      setError(null);
    }).catch(loadError => {
      if (current && !receivedChange) setError(errorMessage(loadError, 'Schedules could not be loaded.'));
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; unsubscribe(); };
  }, [api]);

  const selectedWorkflow = useMemo(() => {
    const versions = snapshot?.workflowVersions ?? [];
    return versions.find(item => `${item.workflowId}@${item.version}` === workflowKey) ?? versions[0] ?? null;
  }, [snapshot?.workflowVersions, workflowKey]);

  const recurrence = makeRecurrence(kind, oneTime, everyMinutes, anchor, dailyTime, timeZone, weekdays);
  const request = selectedWorkflow && recurrence
    ? { workflowId: selectedWorkflow.workflowId, workflowVersion: selectedWorkflow.version, recurrence }
    : null;

  const refreshHistory = useCallback(async (): Promise<void> => {
    try {
      const next = await api.scheduleHistory(historyScheduleId || undefined, 50);
      setTriggers(next);
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError, 'Trigger history could not be loaded.'));
    }
  }, [api, historyScheduleId]);

  const preview = async (): Promise<void> => {
    if (!request || busy) return;
    setBusy(true); setError(null); setNotice(null); setPreviewItems(null);
    try {
      setPreviewItems(await api.previewSchedule(request));
    } catch (previewError) {
      setError(errorMessage(previewError, 'This schedule could not be previewed.'));
    } finally { setBusy(false); }
  };

  const create = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!request || !snapshot?.available || busy) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const created = await api.createSchedule(request);
      setNotice(`Scheduled ${created.workflowId} v${created.workflowVersion}.`);
      setPreviewItems(null);
      await reload();
    } catch (createError) {
      setError(errorMessage(createError, 'The schedule could not be created.'));
    } finally { setBusy(false); }
  };

  const toggleSchedule = async (id: string, active: boolean): Promise<void> => {
    if (pendingScheduleId || busy) return;
    setPendingScheduleId(id); setError(null); setNotice(null);
    try {
      await api.setScheduleActive(id, active);
      setNotice(active ? 'Schedule enabled.' : 'Schedule disabled.');
      await reload();
    } catch (toggleError) {
      setError(errorMessage(toggleError, 'The schedule status could not be changed.'));
    } finally { setPendingScheduleId(null); }
  };

  const resumeDispatch = async (): Promise<void> => {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      await api.resumeScheduleDispatch();
      setNotice('Scheduled dispatch resumed.');
      await reload();
    } catch (resumeError) {
      setError(errorMessage(resumeError, 'Schedule dispatch could not be resumed.'));
    } finally { setBusy(false); }
  };

  const onKindChange = (value: string): void => {
    if (value !== 'once' && value !== 'interval' && value !== 'daily' && value !== 'weekly') return;
    setKind(value);
    setPreviewItems(null);
  };

  const toggleWeekday = (day: number): void => {
    setWeekdays(current => current.includes(day)
      ? current.filter(value => value !== day)
      : [...current, day].sort((a, b) => a - b));
    setPreviewItems(null);
  };

  return (
    <section className="schedule-workspace" aria-label="Schedules">
      <header className="schedule-heading">
        <div>
          <h1>Schedules</h1>
          <p>Run a certified workflow version on a bounded local schedule.</p>
        </div>
        <button type="button" className="schedule-refresh" disabled={loading} onClick={() => void reload(true)}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </header>

      {snapshot?.dispatchPaused ? (
        <div className="schedule-stop-banner" role="status">
          <div><strong>Scheduled dispatch is stopped.</strong><span>Schedules remain saved and will wait until you explicitly resume.</span></div>
          <button type="button" disabled={busy} onClick={() => void resumeDispatch()}>Resume schedules</button>
        </div>
      ) : null}
      {error ? <p className="schedule-message is-error" role="alert">{error}</p> : null}
      {notice ? <p className="schedule-message is-notice" role="status">{notice}</p> : null}
      {snapshot?.reason && !snapshot.available ? <p className="schedule-message" role="status">{snapshot.reason}</p> : null}

      <div className="schedule-grid">
        <section className="schedule-card schedule-editor" aria-labelledby="schedule-editor-title">
          <div className="schedule-card-heading">
            <div><h2 id="schedule-editor-title">New schedule</h2><p>Choose a published version with a current trial binding.</p></div>
          </div>
          {snapshot?.workflowVersions.length ? (
            <form onSubmit={event => void create(event)}>
              <label className="schedule-field">
                <span>Published workflow version</span>
                <select value={selectedWorkflow ? `${selectedWorkflow.workflowId}@${selectedWorkflow.version}` : ''}
                  disabled={busy || !snapshot.available}
                  onChange={event => { setWorkflowKey(event.target.value); setPreviewItems(null); }}>
                  {snapshot.workflowVersions.map(item => (
                    <option key={`${item.workflowId}@${item.version}`} value={`${item.workflowId}@${item.version}`}>
                      {item.workflowId} · v{item.version}
                    </option>
                  ))}
                </select>
              </label>

              <label className="schedule-field">
                <span>Repeat</span>
                <select value={kind} disabled={busy || !snapshot.available} onChange={event => onKindChange(event.target.value)}>
                  <option value="once">Once</option>
                  <option value="interval">At an interval</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                </select>
              </label>

              {kind === 'once' ? <label className="schedule-field">
                <span>Run at · local time</span>
                <input type="datetime-local" value={oneTime} min={localDateTimeValue(Date.now() + 60_000)}
                  onChange={event => { setOneTime(event.target.value); setPreviewItems(null); }} />
              </label> : null}
              {kind === 'interval' ? <>
                <label className="schedule-field">
                  <span>Repeat every</span>
                  <div className="schedule-inline-input"><input type="number" min={1} max={525_600} step={1} value={everyMinutes}
                    onChange={event => { setEveryMinutes(Number(event.target.value)); setPreviewItems(null); }} /><span>minutes</span></div>
                </label>
                <label className="schedule-field">
                  <span>First run · local time</span>
                  <input type="datetime-local" value={anchor}
                    onChange={event => { setAnchor(event.target.value); setPreviewItems(null); }} />
                </label>
              </> : null}
              {kind === 'daily' || kind === 'weekly' ? <>
                {kind === 'weekly' ? <fieldset className="schedule-weekdays">
                  <legend>Days</legend>
                  <div>{WEEKDAYS.map(day => <label key={day.value}>
                    <input type="checkbox" checked={weekdays.includes(day.value)} onChange={() => toggleWeekday(day.value)} />
                    <span>{day.label}</span>
                  </label>)}</div>
                </fieldset> : null}
                <label className="schedule-field">
                  <span>Time</span>
                  <input type="time" value={dailyTime} onChange={event => { setDailyTime(event.target.value); setPreviewItems(null); }} />
                </label>
                <label className="schedule-field">
                  <span>IANA time zone</span>
                  <input type="text" maxLength={128} value={timeZone} placeholder="America/Los_Angeles"
                    onChange={event => { setTimeZone(event.target.value); setPreviewItems(null); }} />
                </label>
                <p className="schedule-hint">Times follow this zone. Nonexistent local times during daylight-saving changes are skipped.</p>
              </> : null}

              {!snapshot.available ? <p className="schedule-hint">Scheduling is unavailable until Main finishes initialization.</p> : null}
              {snapshot.dispatchPaused ? <p className="schedule-hint">Creating a schedule will not resume dispatch after Stop.</p> : null}
              <div className="schedule-actions">
                <button type="button" disabled={!request || busy || !snapshot.available} onClick={() => void preview()}>Preview next 3</button>
                <button type="submit" className="primary" disabled={!request || busy || !snapshot.available}>{busy ? 'Saving…' : 'Create schedule'}</button>
              </div>
              {previewItems ? <div className="schedule-preview" aria-live="polite">
                <strong>Next occurrences</strong>
                {previewItems.length === 0 ? <p>No upcoming occurrence was found.</p> : <ol>
                  {previewItems.map(item => <li key={item.triggerKey}>{formatDate(item.fireTimeMs)}</li>)}
                </ol>}
              </div> : null}
            </form>
          ) : (
            <p className="schedule-empty">No published workflow versions are currently certified for this environment. Publish a version after a completed trial.</p>
          )}
        </section>

        <section className="schedule-card schedule-existing" aria-labelledby="schedule-list-title">
          <div className="schedule-card-heading">
            <div><h2 id="schedule-list-title">Your schedules</h2><p>Each trigger stays pinned to its published version.</p></div>
            <span className="schedule-count">{snapshot?.schedules.length ?? 0}</span>
          </div>
          {snapshot?.schedules.length ? <ul className="schedule-list">
            {snapshot.schedules.map(schedule => <li key={schedule.id} className="schedule-row">
              <div className="schedule-row-copy">
                <div className="schedule-row-title"><strong>{schedule.workflowId} · v{schedule.workflowVersion}</strong>
                  <span className={`schedule-state${schedule.active ? ' is-active' : ''}`}>{schedule.active ? 'Enabled' : 'Disabled'}</span></div>
                <p>{scheduleRecurrenceSummary(schedule.recurrence)}</p>
                <small>Schedule version {schedule.version}</small>
              </div>
              <button type="button" disabled={pendingScheduleId !== null || busy} onClick={() => void toggleSchedule(schedule.id, !schedule.active)}>
                {pendingScheduleId === schedule.id ? 'Saving…' : schedule.active ? 'Disable' : 'Enable'}
              </button>
            </li>)}
          </ul> : <p className="schedule-empty">No schedules yet. Create one from a certified workflow version.</p>}
        </section>
      </div>

      <section className="schedule-card schedule-triggers" aria-labelledby="schedule-trigger-title">
        <div className="schedule-card-heading">
          <div><h2 id="schedule-trigger-title">Trigger history</h2><p>Recent claims are durable and never replayed after restart.</p></div>
          <div className="schedule-history-actions">
            <label className="schedule-history-filter"><span className="sr-only">Filter trigger history</span>
              <select value={historyScheduleId} onChange={event => { setHistoryScheduleId(event.target.value); setTriggers([]); }}>
                <option value="">All schedules</option>
                {(snapshot?.schedules ?? []).map(schedule => <option key={schedule.id} value={schedule.id}>{schedule.workflowId} · v{schedule.workflowVersion}</option>)}
              </select>
            </label>
            <button type="button" className="schedule-refresh" onClick={() => void refreshHistory()}>Refresh history</button>
          </div>
        </div>
        {triggers.length === 0 ? <p className="schedule-empty">No trigger history yet.</p> : <div className="schedule-table-scroll">
          <table className="schedule-table">
            <thead><tr><th scope="col">Workflow</th><th scope="col">Scheduled for</th><th scope="col">Outcome</th><th scope="col">Claim status</th></tr></thead>
            <tbody>{triggers.map(trigger => <tr key={trigger.triggerKey}>
              <td>{trigger.workflowId} · v{trigger.workflowVersion}</td>
              <td>{formatDate(trigger.fireTimeMs)}</td>
              <td><span className={`schedule-outcome schedule-outcome-${trigger.outcome ?? 'pending'}`}>{scheduleTriggerLabel(trigger)}</span></td>
              <td>{trigger.disposition.replace(/_/g, ' ')}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </section>
    </section>
  );
}

