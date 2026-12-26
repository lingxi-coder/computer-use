export interface RetainedWindow {
  hide(): void;
  on(event: 'close', listener: (event: { preventDefault(): void }) => void): unknown;
}

export interface ShutdownWindow {
  isDestroyed(): boolean;
  destroy(): void;
}

export type ShutdownFailureStage =
  | 'task_queue_pause'
  | 'stop_bridge_dispose'
  | 'global_shortcut_unregister'
  | 'schedule_service_close'
  | 'workflow_service_shutdown'
  | 'provider_settings_shutdown'
  | 'model_access_shutdown'
  | 'supervisor_stop'
  | 'task_history_interrupt'
  | 'main_window_destroy'
  | 'task_history_ipc_retire'
  | 'task_repository_close'
  | 'workflow_run_store_close'
  | 'workflow_store_close'
  | 'tray_destroy';

export interface ShutdownResult {
  status: 'clean' | 'unconfirmed';
  exitCode: 0 | 1;
  failedStages: readonly ShutdownFailureStage[];
}

/** Main's shutdown result contains only safe stage codes, never exception text. */
export class ShutdownOutcome {
  private readonly failures = new Set<ShutdownFailureStage>();

  fail(stage: ShutdownFailureStage): void { this.failures.add(stage); }

  snapshot(): ShutdownResult {
    const failedStages = [...this.failures];
    return Object.freeze({
      status: failedStages.length === 0 ? 'clean' : 'unconfirmed',
      exitCode: failedStages.length === 0 ? 0 : 1,
      failedStages: Object.freeze(failedStages),
    });
  }
}

/** A failed independent cleanup stage is recorded without skipping later Stop/cleanup work. */
export async function attemptShutdownStep(
  outcome: ShutdownOutcome,
  stage: ShutdownFailureStage,
  action: () => void | Promise<void>,
): Promise<boolean> {
  try {
    await action();
    return true;
  } catch {
    outcome.fail(stage);
    return false;
  }
}

/** Closing the console keeps its renderer and the independent stop controls alive. */
export function hideWindowOnClose(window: RetainedWindow, isQuitting: () => boolean): void {
  window.on('close', (event) => {
    if (isQuitting()) return;
    event.preventDefault();
    window.hide();
  });
}

export interface TaskHistoryShutdownResult {
  stopConfirmed: boolean;
  interruptionAttempted: boolean;
  interruptionPersisted: boolean;
  windowDestroyed: boolean;
  historyIpcRetired: boolean;
  repositoryClosed: boolean;
}

/** Attempt interruption even after an uncertain Stop; keep live history open until both finish. */
export async function stopInterruptDestroyAndCloseHistory(
  window: ShutdownWindow | null,
  stop: () => void | Promise<void>,
  interruptTaskHistory: () => void,
  retireHistoryIpc: () => void,
  closeHistoryRepository: () => void,
): Promise<TaskHistoryShutdownResult> {
  const result: TaskHistoryShutdownResult = {
    stopConfirmed: false,
    interruptionAttempted: false,
    interruptionPersisted: false,
    windowDestroyed: false,
    historyIpcRetired: false,
    repositoryClosed: false,
  };
  try {
    await stop();
    result.stopConfirmed = true;
  } catch {
    // The interruption record is still attempted, but uncertain Stop keeps
    // the renderer and repository intact until the app exits for recovery.
  }
  result.interruptionAttempted = true;
  try {
    interruptTaskHistory();
    result.interruptionPersisted = true;
  } catch {
    return result;
  }
  if (!result.stopConfirmed) return result;

  try {
    if (window && !window.isDestroyed()) window.destroy();
    result.windowDestroyed = true;
  } catch {
    return result;
  }
  try {
    retireHistoryIpc();
    result.historyIpcRetired = true;
  } catch {
    return result;
  }
  try {
    closeHistoryRepository();
    result.repositoryClosed = true;
  } catch {
    return result;
  }
  return result;
}
