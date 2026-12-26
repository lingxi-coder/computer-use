import { randomUUID } from 'node:crypto';
import type { ProviderSettingsSnapshot, TaskModelSnapshot, UiProjection, TaskQueueEntry } from '@computer-use/desktop-api';
import { TaskAdmissionError } from './taskAdmission.js';
import type { TaskRepository } from './taskRepository.js';

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'expired', 'unverified']);

/** Journals real Host state; it never manufactures successful execution. */
export class TaskJournal {
  private active: { taskId: string; runId: string; previousRoot: string | null; rootId: string | null; pendingProjection: UiProjection | null; projectionRevision: number } | null = null;
  private admissionTimer: ReturnType<typeof setTimeout> | null = null;
  private admissionUnconfirmed = false;
  constructor(private readonly repository: TaskRepository, private readonly changed: () => void,
    private readonly stopUnconfirmed: () => void = () => {}, private readonly admissionTimeoutMs = 15_000) {}


  get activeTaskId(): string | null { return this.active?.taskId ?? null; }

  submit(objective: string, projection: UiProjection | null, settings: ProviderSettingsSnapshot | undefined,
    dispatch: () => void | Promise<void | UiProjection>): void | Promise<void> {
    if (this.admissionUnconfirmed) throw new Error('Task submission was not acknowledged. Restart Computer Use before starting another task.');
    if (this.active || (projection?.root && !TERMINAL.has(projection.root.state))) {
      throw new Error('Finish or stop the current task before starting another task.');
    }
    const requestId = randomUUID();
    const task = this.repository.create({ requestId, objective });
    const selection = settings?.selected;
    const connection = settings?.connections.find(item => item.id === selection?.connection_id);
    const provider = settings?.providers.find(item => item.id === connection?.provider_id);
    const model: TaskModelSnapshot | undefined = selection && provider ? {
      providerId: provider.id, providerLabel: provider.label, modelId: selection.model,
      modelLabel: connection?.models.find(item => item.id === selection.model)?.label ?? selection.model,
    } : undefined;
    const run = this.repository.createRun(task.id, { requestId, objective, ...(model ? { model } : {}) });
    return this.trackSubmission(task.id, run.id, projection, dispatch);
  }

  submitQueued(entry: TaskQueueEntry, projection: UiProjection | null,
    dispatch: () => void | Promise<void | UiProjection>): Promise<void> {
    if (this.admissionUnconfirmed || this.active || (projection?.root && !TERMINAL.has(projection.root.state))) {
      throw new Error('Task execution is not available.');
    }
    const saved = this.repository.get(entry.taskId)?.runs.find(run => run.id === entry.run.id);
    if (!saved || saved.state !== 'dispatching' || saved.rootTaskId !== null) throw new Error('Task queue claim is invalid.');
    return this.trackSubmission(entry.taskId, entry.run.id, projection, dispatch);
  }

  private trackSubmission(taskId: string, runId: string, projection: UiProjection | null,
    dispatch: () => void | Promise<void | UiProjection>): Promise<void> {
    const task = { id: taskId }; const run = { id: runId };
    this.active = { taskId: task.id, runId: run.id, previousRoot: projection?.root?.root_task_id ?? null, rootId: null, pendingProjection: null, projectionRevision: -1 };
    this.admissionTimer = setTimeout(() => {
      if (this.active?.runId !== run.id || this.active.rootId !== null) return;
      this.admissionTimer = null;
      try { this.fenceUnconfirmed(task.id); }
      catch { /* next startup retries durable recovery */ }
      this.notify();
    }, this.admissionTimeoutMs);
    this.admissionTimer.unref();
    this.notify();
    const failed = (error: unknown): never => {
      if (this.active?.taskId === task.id && this.active.runId === run.id) {
        this.clearAdmissionTimer();
        if (error instanceof TaskAdmissionError && error.outcome === 'unconfirmed') {
          this.fenceUnconfirmed(task.id);
        } else {
          this.repository.markRunFailed(task.id, run.id, error instanceof TaskAdmissionError ? 'rejected' : 'dispatch_failed');
          this.active = null;
        }
      }
      this.notify();
      throw error;
    };
    let result: void | Promise<void | UiProjection> = undefined;
    try { result = dispatch(); } catch (error) { failed(error); }
    if (!result) return failed(new TaskAdmissionError('unconfirmed', 'Host did not return task admission acknowledgement.'));
    return result.then(accepted => {
      const active = this.active;
      if (!active || active.runId !== run.id) return;
      if (!accepted?.root || accepted.root.root_task_id === active.previousRoot) {
        throw new TaskAdmissionError('unconfirmed', 'Host task admission reply was invalid.');
      }
      this.clearAdmissionTimer();
      active.rootId = accepted.root.root_task_id;
      const pending = active.pendingProjection;
      active.pendingProjection = null;
      // A newer ordinary projection may already have arrived in the same pipe chunk.
      this.observe(accepted);
      if (pending?.root?.root_task_id === accepted.root.root_task_id
        && pending.revision > accepted.revision) this.observe(pending);
    }).catch(error => failed(error instanceof TaskAdmissionError ? error
      : new TaskAdmissionError('unconfirmed', 'Task admission could not be confirmed.')));
  }

  observe(projection: UiProjection): void {
    const active = this.active;
    const root = projection.root;
    if (!active || !root || root.root_task_id === active.previousRoot) return;
    if (!active.rootId) {
      if (!active.pendingProjection || projection.revision > active.pendingProjection.revision) active.pendingProjection = projection;
      return;
    }
    if (root.root_task_id !== active.rootId || projection.revision <= active.projectionRevision) return;
    const updated = this.repository.recordProjection(active.taskId, projection);
    active.projectionRevision = projection.revision;
    if (TERMINAL.has(root.state)) this.active = null;
    if (updated) this.notify();
  }

  private fenceUnconfirmed(taskId: string): void {
    this.admissionUnconfirmed = true;
    try { this.stopUnconfirmed(); }
    catch { /* admission stays closed until the session retires */ }
    finally {
      try {
        this.repository.recoverInterrupted();
        this.repository.recoverQueueInterrupted();
        this.repository.appendMessage(taskId, { role: 'system', content: 'Task submission was not acknowledged. A stop was requested. Restart Computer Use before starting another task.' });
      } finally { this.active = null; }
    }
  }

  interrupt(): void {
    this.clearAdmissionTimer();
    this.admissionUnconfirmed = false;
    try { this.repository.recoverInterrupted(); this.repository.recoverQueueInterrupted(); }
    finally { this.active = null; }
    this.notify();
  }

  private clearAdmissionTimer(): void {
    if (this.admissionTimer) clearTimeout(this.admissionTimer);
    this.admissionTimer = null;
  }

  private notify(): void {
    // Renderer delivery is best effort and must not change execution admission.
    try { this.changed(); } catch { /* a new renderer will reload the durable snapshot */ }
  }
}
