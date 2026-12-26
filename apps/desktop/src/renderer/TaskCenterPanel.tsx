import React, { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type {
  TaskCenterSnapshot,
  TaskHistoryFilter,
  TaskHistoryPage,
  TaskHistoryPageRequest,
  TaskHistorySummary,
  TaskRecord,
  TaskRunState,
} from '@computer-use/desktop-api';

void React;

export type TaskFilter = TaskHistoryFilter;
type TaskRun = TaskRecord['runs'][number];

export interface LoadedHistoryPage {
  key: string;
  page: TaskHistoryPage;
  loadedMore: boolean;
}

const ACTIVE_RUN_STATES = new Set<TaskRunState>([
  'draft', 'compiling_goal', 'awaiting_confirmation', 'needs_input', 'ready', 'running',
  'waiting_evidence', 'waiting_plan', 'pausing', 'suspended', 'needs_revalidation', 'cancelling',
  'queued', 'dispatching',
]);

const RUN_STATE_LABELS: Record<TaskRunState, string> = {
  draft: 'Draft',
  compiling_goal: 'Preparing',
  awaiting_confirmation: 'Needs confirmation',
  needs_input: 'Needs input',
  ready: 'Ready',
  running: 'Running',
  waiting_evidence: 'Waiting for evidence',
  waiting_plan: 'Planning',
  pausing: 'Pausing',
  suspended: 'Paused',
  needs_revalidation: 'Needs review',
  cancelling: 'Stopping',
  completed: 'Completed',
  failed: 'Failed',
  unverified: 'Unverified',
  expired: 'Expired',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
  queued: 'Queued',
  dispatching: 'Starting',
};

function latestRun(task: TaskRecord): TaskRun | undefined {
  return task.runs.reduce<TaskRun | undefined>((latest, run) => (
    !latest || run.createdAt >= latest.createdAt ? run : latest
  ), undefined);
}

export function taskState(task: TaskRecord | TaskHistorySummary): { label: string; active: boolean; tone: 'active' | 'complete' | 'muted' | 'error' } {
  if (task.archived) return { label: 'Archived', active: false, tone: 'muted' };
  const run = 'latestRun' in task ? task.latestRun : latestRun(task);
  if (!run) return { label: 'No runs', active: false, tone: 'muted' };
  const label = RUN_STATE_LABELS[run.state] ?? 'Unknown';
  if (ACTIVE_RUN_STATES.has(run.state)) return { label, active: true, tone: 'active' };
  if (run.state === 'completed') return { label, active: false, tone: 'complete' };
  if (run.state === 'failed' || run.state === 'unverified' || run.state === 'expired') {
    return { label, active: false, tone: 'error' };
  }
  return { label, active: false, tone: 'muted' };
}

export function taskIsActive(task: Pick<TaskRecord, 'id'> | Pick<TaskHistorySummary, 'id'>, activeTaskId: string | null): boolean {
  return activeTaskId !== null && task.id === activeTaskId;
}

export function decideHistorySnapshotUpdate<T extends LoadedHistoryPage>(
  current: T | null,
  requestedKey: string,
): { refreshFirstPage: boolean; preserve: T | null; showRefreshNotice: boolean } {
  if (current?.key === requestedKey && current.loadedMore) {
    return { refreshFirstPage: false, preserve: current, showRefreshNotice: true };
  }
  return { refreshFirstPage: true, preserve: null, showRefreshNotice: false };
}

export function filterTaskHistory(tasks: readonly TaskRecord[], filter: TaskFilter, query: string): TaskRecord[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  return tasks.filter((task) => {
    const state = taskState(task);
    if (filter === 'active' && !state.active) return false;
    if (filter === 'completed' && state.label !== 'Completed') return false;
    if (filter === 'archived' && !task.archived) return false;
    if (filter !== 'all' && filter !== 'archived' && task.archived) return false;
    if (!normalizedQuery) return true;
    const searchable = [task.title, ...task.messages.map((message) => message.content), ...task.runs.map((run) => run.objective)]
      .join('\n').toLocaleLowerCase();
    return searchable.includes(normalizedQuery);
  });
}

function formatDate(value: number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function isoDate(value: number): string | undefined {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function taskPreview(task: TaskRecord | TaskHistorySummary): string {
  if ('preview' in task) return task.preview;
  const lastMessage = task.messages[task.messages.length - 1];
  return lastMessage?.content ?? latestRun(task)?.objective ?? task.title;
}

function runEventText(run: TaskRun): string[] {
  return run.events.slice(-5).map((event) => {
    if (event.type === 'failed') {
      const reason = 'reason' in event.data ? event.data.reason.replace(/_/g, ' ') : 'unknown';
      return `Run stopped: ${reason}`;
    }
    if ('headline' in event.data) return event.data.headline;
    if (event.type === 'interrupted') return 'Run interrupted';
    return event.type === 'root_started' ? 'Run started' : 'Run updated';
  });
}

export function TaskCenterPanel({
  snapshot,
  loadError,
  loadTask,
  renameTask,
  archiveTask,
  deleteTask,
  enqueueContinuation,
  canCreateFromHistory,
  activeRootTaskId,
  liveRunInspector,
  composer,
  loadTaskHistory,
}: {
  snapshot: TaskCenterSnapshot | null;
  loadError: string | null;
  loadTaskHistory(request: TaskHistoryPageRequest): Promise<TaskHistoryPage>;
  loadTask(id: string): Promise<TaskRecord | null>;
  renameTask(id: string, title: string): Promise<void>;
  archiveTask(id: string, archived: boolean): Promise<void>;
  deleteTask(id: string): Promise<void>;
  enqueueContinuation(text: string, taskId: string): Promise<void>;
  canCreateFromHistory: boolean;
  activeRootTaskId: string | null;
  liveRunInspector: ReactNode;
  composer: ReactNode;
}) {
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() => snapshot?.activeTaskId
    ?? snapshot?.tasks.find((task) => !task.archived)?.id
    ?? snapshot?.tasks[0]?.id
    ?? null);
  const [selectedDetail, setSelectedDetail] = useState<TaskRecord | null>(null);
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [query, setQuery] = useState('');
  const [historyResult, setHistoryResult] = useState<LoadedHistoryPage | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [liveRefresh, setLiveRefresh] = useState(0);
  const [historyNeedsRefresh, setHistoryNeedsRefresh] = useState(false);
  const [progressOpen, setProgressOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [continuationNotice, setContinuationNotice] = useState<string | null>(null);
  const [continuationText, setContinuationText] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [titleOverrides, setTitleOverrides] = useState<Record<string, string>>({});
  const [deleteArmed, setDeleteArmed] = useState(false);
  const detailGeneration = useRef(0);
  const historyGeneration = useRef(0);
  const loadTaskHistoryRef = useRef(loadTaskHistory);
  const loadTaskRef = useRef(loadTask);
  const historyResultRef = useRef(historyResult);
  const historyKeyRef = useRef('');
  const lastSnapshot = useRef(snapshot);
  const lastObservedHistoryRefresh = useRef(historyRefresh);
  const autoSelectionDone = useRef(false);
  const userSelectedTask = useRef(false);

  const normalizedQuery = query.trim();
  const historyKey = `${filter}\u0000${normalizedQuery}`;
  historyKeyRef.current = historyKey;
  historyResultRef.current = historyResult;
  const matchingHistoryResult = historyResult?.key === historyKey ? historyResult : null;
  const taskPageFallback = filter === 'all' && normalizedQuery === '' ? snapshot?.tasks ?? [] : [];
  const tasks = matchingHistoryResult?.page.tasks ?? taskPageFallback;
  const selectedSummary = tasks.find((task) => task.id === selectedTaskId) ?? null;
  useEffect(() => {
    loadTaskHistoryRef.current = loadTaskHistory;
  }, [loadTaskHistory]);
  useEffect(() => {
    loadTaskRef.current = loadTask;
  }, [loadTask]);
  useEffect(() => {
    const generation = ++historyGeneration.current;
    setHistoryResult(null);
    setHistoryError(null);
    setHistoryNeedsRefresh(false);
    setHistoryLoading(true);
    const timer = setTimeout(() => {
      void loadTaskHistoryRef.current({ query: normalizedQuery, filter }).then((page) => {
        if (generation === historyGeneration.current) setHistoryResult({ key: historyKey, page, loadedMore: false });
      }).catch((failure: unknown) => {
        if (generation === historyGeneration.current) {
          setHistoryError(failure instanceof Error ? failure.message : 'Task history could not be loaded.');
        }
      }).finally(() => {
        if (generation === historyGeneration.current) setHistoryLoading(false);
      });
    }, normalizedQuery ? 180 : 0);
    return () => {
      clearTimeout(timer);
      if (historyGeneration.current === generation) historyGeneration.current += 1;
    };
  }, [filter, historyKey, historyRefresh, liveRefresh, normalizedQuery]);
  useEffect(() => {
    if (lastSnapshot.current === snapshot) return;
    const previousSnapshot = lastSnapshot.current;
    lastSnapshot.current = snapshot;
    if (!previousSnapshot || !snapshot) return;
    if (lastObservedHistoryRefresh.current !== historyRefresh) return;
    const current = historyResultRef.current;
    const decision = decideHistorySnapshotUpdate(current, historyKeyRef.current);
    if (decision.showRefreshNotice) setHistoryNeedsRefresh(true);
    else if (decision.refreshFirstPage) setLiveRefresh((value) => value + 1);
  }, [historyRefresh, snapshot]);
  useEffect(() => {
    lastObservedHistoryRefresh.current = historyRefresh;
  }, [historyRefresh]);
  useEffect(() => {
    setContinuationText('');
    setContinuationNotice(null);
  }, [selectedTaskId]);
  useEffect(() => {
    if (!snapshot) return;
    const activeTask = snapshot.activeTaskId
      ? tasks.find((task) => task.id === snapshot.activeTaskId)
      : undefined;
    if (!autoSelectionDone.current) {
      if (!activeTask && tasks.length === 0) return;
      autoSelectionDone.current = true;
      setSelectedTaskId(activeTask?.id ?? tasks.find((task) => !task.archived)?.id ?? tasks[0]?.id ?? null);
    } else if (!userSelectedTask.current && activeTask) {
      setSelectedTaskId(activeTask.id);
    }
  }, [activeRootTaskId, snapshot, tasks]);

  const visibleTasks = tasks;

  const selectedTask = selectedDetail?.id === selectedTaskId ? selectedDetail : null;
  const selectedSummaryUpdatedAt = selectedSummary?.updatedAt ?? null;
  useEffect(() => {
    if (!selectedTaskId) return;
    const detailIsCurrent = selectedTask?.id === selectedTaskId
      && (selectedSummaryUpdatedAt === null || selectedTask.updatedAt >= selectedSummaryUpdatedAt);
    if (detailIsCurrent) return;
    const generation = ++detailGeneration.current;
    setDetailLoading(true);
    void loadTaskRef.current(selectedTaskId).then((task) => {
      if (generation === detailGeneration.current) setSelectedDetail(task);
    }).catch(() => {
      if (generation === detailGeneration.current) setActionError('This task could not be loaded.');
    }).finally(() => {
      if (generation === detailGeneration.current) setDetailLoading(false);
    });
  }, [selectedSummaryUpdatedAt, selectedTask, selectedTaskId]);
  const selectedRow = selectedSummary ?? selectedTask;
  const selectedState = selectedRow ? taskState(selectedRow) : null;
  const selectedArchived = selectedRow?.archived ?? selectedTask?.archived ?? false;
  const displayTitle = selectedRow
    ? titleOverrides[selectedRow.id] ?? selectedRow.title
    : '';
  const selectedRun = selectedTask ? latestRun(selectedTask) : undefined;
  const selectedRunSummary = selectedSummary?.latestRun;
  const selectedIsLive = Boolean(selectedTaskId && taskIsActive({ id: selectedTaskId }, snapshot?.activeTaskId ?? null));

  const enqueueContinuationTask = (): void => {
    if (!selectedRow || !canCreateFromHistory || selectedArchived || selectedState?.active
      || actionBusy || continuationText.trim() === '') return;
    const text = continuationText.trim();
    setActionBusy(true);
    setActionError(null);
    setContinuationNotice(null);
    void enqueueContinuation(text, selectedRow.id).then(() => {
      setContinuationText('');
      setContinuationNotice('New instruction added to this task’s queue.');
      setHistoryRefresh((value) => value + 1);
    }).catch((failure: unknown) => {
      setActionError(failure instanceof Error ? failure.message : 'The new instruction could not be queued.');
    }).finally(() => setActionBusy(false));
  };

  const selectTask = (id: string): void => {
    userSelectedTask.current = true;
    ++detailGeneration.current;
    setSelectedTaskId(id);
    setSelectedDetail(null);
    setActionError(null);
    setContinuationNotice(null);
    setContinuationText('');
    setDeleteArmed(false);
    setRenaming(false);
    setDetailLoading(true);
  };

  const loadMoreHistory = (): void => {
    const page = matchingHistoryResult?.page;
    if (!page?.hasMore || !page.nextCursor || historyLoading) return;
    const generation = historyGeneration.current;
    if (matchingHistoryResult) {
      const pagingState = { ...matchingHistoryResult, loadedMore: true };
      historyResultRef.current = pagingState;
      setHistoryResult(pagingState);
    }
    setHistoryLoading(true);
    setHistoryError(null);
    void loadTaskHistoryRef.current({ query: normalizedQuery, filter, cursor: page.nextCursor }).then((nextPage) => {
      if (generation !== historyGeneration.current) return;
      setHistoryResult((current) => {
        if (!current || current.key !== historyKey) return current;
        const seen = new Set(current.page.tasks.map((task) => task.id));
        return {
          key: current.key,
          loadedMore: true,
          page: {
            ...nextPage,
            tasks: [...current.page.tasks, ...nextPage.tasks.filter((task) => !seen.has(task.id))],
          },
        };
      });
    }).catch((failure: unknown) => {
      if (generation === historyGeneration.current) {
        setHistoryError(failure instanceof Error ? failure.message : 'More task history could not be loaded.');
      }
    }).finally(() => {
      if (generation === historyGeneration.current) setHistoryLoading(false);
    });
  };

  const submitRename = (event: FormEvent): void => {
    event.preventDefault();
    if (!selectedRow || actionBusy || titleDraft.trim() === '') return;
    const title = titleDraft.trim();
    setActionBusy(true);
    setActionError(null);
    void renameTask(selectedRow.id, title).then(() => {
      setTitleOverrides((current) => ({ ...current, [selectedRow.id]: title }));
      setHistoryRefresh((value) => value + 1);
      setRenaming(false);
    }).catch(() => setActionError('The task title could not be updated.')).finally(() => setActionBusy(false));
  };

  const toggleArchive = (): void => {
    if (!selectedRow || actionBusy || selectedIsLive) return;
    setActionBusy(true);
    setActionError(null);
    void archiveTask(selectedRow.id, !selectedArchived)
      .then(() => setHistoryRefresh((value) => value + 1))
      .catch(() => setActionError('The task archive state could not be updated.'))
      .finally(() => setActionBusy(false));
  };

  const confirmDelete = (): void => {
    if (!selectedRow || actionBusy || selectedIsLive) return;
    setActionBusy(true);
    setActionError(null);
    void deleteTask(selectedRow.id).then(() => {
      ++detailGeneration.current;
      setSelectedTaskId(null);
      setSelectedDetail(null);
      setDeleteArmed(false);
      setHistoryRefresh((value) => value + 1);
    }).catch(() => setActionError('The task could not be deleted.')).finally(() => setActionBusy(false));
  };

  return <div className="task-center" aria-label="Task center">
    <div className="task-center-layout">
      <aside className="task-center-history" aria-label="Task history">
        <div className="task-center-history-heading">
          <h2>History</h2>
          <span>{visibleTasks.length}</span>
        </div>
        <label className="task-center-search">
          <span className="sr-only">Search task history</span>
          <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m13 13 4 4" /></svg>
          <input type="search" aria-label="Search task history" placeholder="Search tasks" value={query}
            onChange={(event) => setQuery(event.target.value)} />
        </label>
        <div className="task-center-filters" role="group" aria-label="Filter task history">
          {([
            ['all', 'All'], ['active', 'Active'], ['completed', 'Completed'], ['archived', 'Archived'],
          ] as const).map(([value, label]) => <button key={value} type="button" aria-pressed={filter === value}
            onClick={() => setFilter(value)}>{label}</button>)}
        </div>
        {loadError ? <p className="task-center-error" role="alert">{loadError}</p> : null}
        {historyError ? <p className="task-center-error" role="alert">{historyError}</p> : null}
        {snapshot === null && !loadError ? <p className="task-center-empty" role="status">Loading task history…</p> : null}
        {visibleTasks.length === 0 && historyLoading ? <p className="task-center-empty" role="status">
          {normalizedQuery ? 'Searching task history…' : 'Loading task history…'}
        </p> : null}
        {visibleTasks.length === 0 && !historyLoading && !historyError ? <p className="task-center-empty">
          {normalizedQuery ? 'No tasks match this search.' : filter === 'archived' ? 'No archived tasks.' : filter === 'active'
            ? 'No active tasks.' : filter === 'completed' ? 'No completed tasks yet.' : 'Your tasks will appear here.'}
        </p> : null}
        <div className="task-center-task-list" role="list">
          {visibleTasks.map((task) => {
            const state = taskState(task);
            const title = titleOverrides[task.id] ?? task.title;
            return <div key={task.id} role="listitem"><button type="button"
              className="task-center-task-row" data-selected={task.id === selectedTaskId}
              aria-current={task.id === selectedTaskId ? 'true' : undefined}
              onClick={() => selectTask(task.id)}>
              <span className="task-center-task-row-top">
                <strong>{title}</strong>
                <span className={`task-center-status task-center-status-${state.tone}`}>{state.label}</span>
              </span>
              <span className="task-center-task-preview">{taskPreview(task)}</span>
              <time dateTime={isoDate(task.updatedAt)}>{formatDate(task.updatedAt)}</time>
            </button></div>;
          })}
        </div>
        <div className="task-center-history-footer">
          {historyNeedsRefresh ? <>
            <span role="status">New task activity is available.</span>
            <button type="button" disabled={historyLoading} onClick={() => setHistoryRefresh((value) => value + 1)}>
              Refresh history
            </button>
          </> : null}
          {matchingHistoryResult?.page.hasMore ? <button type="button" disabled={historyLoading} onClick={loadMoreHistory}>
            {historyLoading ? 'Loading…' : 'Load more'}
          </button> : null}
          {historyError ? <button type="button" disabled={historyLoading} onClick={() => setHistoryRefresh((value) => value + 1)}>
            Retry
          </button> : null}
        </div>
      </aside>

      <section className="task-center-conversation" aria-label="Task conversation" data-empty={!selectedRow}>
        <div className="task-center-conversation-header">
          {selectedRow ? <>
            <div className="task-center-title-block">
              {renaming ? <form className="task-center-rename" onSubmit={submitRename}>
                <input aria-label="Task title" autoFocus value={titleDraft} disabled={actionBusy}
                  onChange={(event) => setTitleDraft(event.target.value)} />
                <button type="submit" disabled={actionBusy || !titleDraft.trim()}>Save</button>
                <button type="button" disabled={actionBusy} onClick={() => setRenaming(false)}>Cancel</button>
              </form> : <>
                <h2>{displayTitle}</h2>
                <div className="task-center-title-meta">
                  <span className={`task-center-status task-center-status-${selectedState!.tone}`}>{selectedState!.label}</span>
                  <time dateTime={isoDate(selectedRow.updatedAt)}>{formatDate(selectedRow.updatedAt)}</time>
                </div>
              </>}
            </div>
            <div className="task-center-actions">
              {!renaming ? <button type="button" disabled={actionBusy} onClick={() => {
                setTitleDraft(displayTitle);
                setRenaming(true);
                setDeleteArmed(false);
              }}>Rename</button> : null}
              <button type="button" disabled={actionBusy || selectedIsLive} onClick={toggleArchive}>
                {selectedArchived ? 'Restore' : 'Archive'}
              </button>
              {deleteArmed ? <div className="task-center-delete-confirm" role="group" aria-label="Confirm delete task">
                <span>Delete this task?</span>
                <button type="button" className="task-center-danger" disabled={actionBusy || selectedIsLive} onClick={confirmDelete}>Delete</button>
                <button type="button" disabled={actionBusy} onClick={() => setDeleteArmed(false)}>Cancel</button>
              </div> : <button type="button" disabled={actionBusy || selectedIsLive} onClick={() => setDeleteArmed(true)}>Delete</button>}
            </div>
          </> : <div className="task-center-title-block"><h2>New task</h2><span>Start a task with the current model and scope controls below.</span></div>}
        </div>

        {actionError ? <p className="task-center-error" role="alert">{actionError}</p> : null}
        <details className="task-center-inspector" aria-label="Task progress and details" open={progressOpen}
          onToggle={(event) => setProgressOpen(event.currentTarget.open)}>
          <summary className="task-center-inspector-summary">
            <span>Progress and details</span>
            <span className={`task-center-live-indicator${snapshot?.activeTaskId ? ' is-active' : ''}`}>
              {activeRootTaskId ? 'Running' : snapshot?.activeTaskId ? 'Queued' : 'No active task'}
            </span>
            <span className={`task-center-status task-center-status-${selectedState?.tone ?? 'muted'}`}>
              {selectedState?.label ?? 'No task selected'}
            </span>
          </summary>
          <div className="task-center-inspector-content">
            <section className="task-center-inspector-card task-center-live-inspector">
              <div className="task-center-inspector-heading">
                <h2>Live progress</h2>
                <span className={`task-center-live-indicator${snapshot?.activeTaskId ? ' is-active' : ''}`}>
                  {activeRootTaskId ? 'Live' : snapshot?.activeTaskId ? 'Queued' : 'Idle'}
                </span>
              </div>
              {snapshot?.activeTaskId && !activeRootTaskId
                ? <p className="task-center-inspector-empty">A task is queued for launch.</p>
                : liveRunInspector}
            </section>
            <section className="task-center-inspector-card" aria-label="Selected task details">
              <h2>Task details</h2>
              {selectedRow ? <>
                <dl className="task-center-facts">
                  <div><dt>Status</dt><dd>{selectedState?.label}</dd></div>
                  <div><dt>Created</dt><dd>{formatDate(selectedRow.createdAt)}</dd></div>
                  <div><dt>Updated</dt><dd>{formatDate(selectedRow.updatedAt)}</dd></div>
                  <div><dt>Runs</dt><dd>{selectedSummary?.runsCount ?? selectedTask?.runs.length ?? 0}</dd></div>
                </dl>
                {(selectedRunSummary?.model ?? selectedRun?.model) ? <div className="task-center-model-fact">
                  <span>Last run model</span><strong>{(selectedRunSummary?.model ?? selectedRun?.model)?.providerLabel}</strong>
                  <small>{(selectedRunSummary?.model ?? selectedRun?.model)?.modelLabel}</small>
                </div> : null}
              </> : <p className="task-center-inspector-empty">Choose a task to inspect its saved details.</p>}
              {snapshot?.activeTaskId && !selectedIsLive ? <p className="task-center-inspector-note">A different task is active. Its controls stay here.</p> : null}
            </section>
          </div>
        </details>
        <div className={`task-center-message-scroll${selectedRow ? '' : ' is-empty'}`} aria-live="polite" aria-busy={detailLoading}>
          {selectedTask ? <>
            {selectedTask.messages.length > 0 ? <ol className="task-center-messages" aria-label="Conversation messages">
              {selectedTask.messages.map((message) => <li key={message.id} className={`task-center-message task-center-message-${message.role}`}>
                <span className="task-center-message-role">{message.role === 'user' ? 'You' : message.role === 'assistant' ? 'Computer Use' : 'Update'}</span>
                <p>{message.content}</p>
                <time dateTime={isoDate(message.createdAt)}>{formatDate(message.createdAt)}</time>
              </li>)}
            </ol> : <div className="task-center-empty-thread"><span aria-hidden="true">◌</span><p>No conversation messages were saved for this task.</p></div>}
            {selectedTask.runs.length > 0 ? <section className="task-center-runs" aria-label="Task runs">
              {selectedTask.runs.map((run) => <article key={run.id} className="task-center-run-card">
                <div className="task-center-run-heading">
                  <strong>{RUN_STATE_LABELS[run.state] ?? 'Unknown run'}</strong>
                  <time dateTime={isoDate(run.updatedAt)}>{formatDate(run.updatedAt)}</time>
                </div>
                <p>{run.objective}</p>
                {run.model ? <small>{run.model.providerLabel} · {run.model.modelLabel}</small> : null}
                {run.id === selectedRun?.id && !selectedIsLive && runEventText(run).length > 0 ? <ul>
                  {runEventText(run).map((event, index) => <li key={`${run.id}:${index}`}>{event}</li>)}
                </ul> : null}
              </article>)}
            </section> : null}
          </> : selectedRow ? <p className="task-center-empty" role="status">Loading task details…</p> : null}
        </div>

        {selectedRow && !selectedArchived ? <form className="task-center-continue" onSubmit={(event) => { event.preventDefault(); enqueueContinuationTask(); }}>
          <label htmlFor="task-center-continuation">Continue this task with a new instruction</label>
          <textarea id="task-center-continuation" value={continuationText} rows={2}
            placeholder="Describe the next step. The previous request is not replayed."
            disabled={!canCreateFromHistory || actionBusy || Boolean(selectedState?.active)}
            onChange={(event) => setContinuationText(event.target.value)} />
          <div><span>{continuationNotice ?? (selectedState?.active ? 'This task already has an unfinished run.' : 'The instruction will be added as a new queued run.')}</span>
            <button type="submit" disabled={!canCreateFromHistory || actionBusy || selectedArchived || Boolean(selectedState?.active) || !continuationText.trim()}>
              {actionBusy ? 'Adding…' : 'Continue in queue'}
            </button>
          </div>
        </form> : null}

        <section className="task-center-composer" aria-label="Create a new task">
          {selectedRow ? <div className="task-center-composer-heading"><strong>New task</strong><span>Creates a separate task in history.</span></div> : null}
          {composer}
        </section>
      </section>
    </div>
  </div>;
}
