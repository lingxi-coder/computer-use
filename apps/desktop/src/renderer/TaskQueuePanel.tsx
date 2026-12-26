import React, { useState } from 'react';
import type { ProductTaskQueueSnapshot, TaskQueueEntry } from '@computer-use/desktop-api';

void React;

function QueueEntry({ entry, active, busy, cancel }: {
  entry: TaskQueueEntry;
  active: boolean;
  busy: boolean;
  cancel?(): void;
}) {
  return <li className="task-queue-entry" data-active={active}>
    <div className="task-queue-entry-copy">
      <strong>{entry.run.objective}</strong>
      <span>{active ? 'Dispatching' : 'Waiting'} · <code>{entry.run.id}</code></span>
    </div>
    {cancel ? <button type="button" aria-label={`Cancel queued task ${entry.run.id}`} disabled={busy} onClick={cancel}>Cancel</button> : null}
  </li>;
}

export function TaskQueuePanel({
  snapshot,
  loadError,
  reload,
  pause,
  resume,
  cancel,
}: {
  snapshot: ProductTaskQueueSnapshot | null;
  loadError: string | null;
  reload(): Promise<ProductTaskQueueSnapshot>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  cancel(taskId: string, runId: string): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const runAction = async (action: () => Promise<void>, confirmation: string): Promise<void> => {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      await action();
      setNotice(confirmation);
      try { await reload(); } catch { /* The subscribed state or next refresh can recover the view. */ }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The task queue could not be updated.');
    } finally { setBusy(false); }
  };

  return <section className="task-queue-panel" aria-label="Task queue">
    <header className="task-queue-heading">
      <div><h3>Queue</h3><span>{snapshot ? `${snapshot.queued.length} waiting` : 'Loading'}</span></div>
      {snapshot ? <button type="button" disabled={busy} onClick={() => void runAction(
        snapshot.paused ? resume : pause,
        snapshot.paused ? 'Queue resumed.' : 'Queue paused.',
      )}>{snapshot.paused ? 'Resume queue' : 'Pause queue'}</button> : null}
    </header>
    {snapshot?.paused ? <p className="task-queue-reason" role="status">Paused{snapshot.reason ? ` · ${snapshot.reason}` : ''}</p> : null}
    {!snapshot && !loadError ? <p className="task-queue-muted" role="status">Loading queue status…</p> : null}
    {loadError ? <p className="task-queue-error" role="alert">{loadError}</p> : null}
    {error ? <p className="task-queue-error" role="alert">{error}</p> : null}
    {notice ? <p className="task-queue-notice" role="status">{notice}</p> : null}
    {snapshot?.active ? <div className="task-queue-active"><strong>Active dispatch</strong>
      <QueueEntry entry={snapshot.active} active busy={busy} />
    </div> : null}
    {snapshot && snapshot.queued.length > 0 ? <ol className="task-queue-list" aria-label="Queued tasks">
      {snapshot.queued.map((entry) => <QueueEntry key={`${entry.taskId}:${entry.run.id}`} entry={entry} active={false} busy={busy}
        cancel={() => void runAction(() => cancel(entry.taskId, entry.run.id), 'Queued task cancelled.')} />)}
    </ol> : snapshot ? <p className="task-queue-muted">No queued tasks.</p> : null}
    <button type="button" className="task-queue-refresh" disabled={busy} onClick={() => void runAction(async () => { await reload(); }, 'Queue status refreshed.')}>Refresh queue</button>
  </section>;
}
