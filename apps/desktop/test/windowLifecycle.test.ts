import assert from 'node:assert/strict';
import { test } from 'node:test';

import { attemptShutdownStep, hideWindowOnClose, ShutdownOutcome, stopInterruptDestroyAndCloseHistory,
  type RetainedWindow, type ShutdownWindow } from '../src/main/windowLifecycle.js';

class Window implements RetainedWindow, ShutdownWindow {
  hidden = false;
  destroyed = false;
  private closing: ((event: { preventDefault(): void }) => void) | null = null;

  on(_event: 'close', listener: (event: { preventDefault(): void }) => void): void {
    this.closing = listener;
  }

  hide(): void { this.hidden = true; }
  isDestroyed(): boolean { return this.destroyed; }
  destroy(): void { this.destroyed = true; }

  close(): void {
    let prevented = false;
    this.closing?.({ preventDefault: () => { prevented = true; } });
    if (!prevented) this.destroyed = true;
  }

  show(): void {
    if (this.destroyed) throw new Error('Object has been destroyed');
    this.hidden = false;
  }

  send(): void {
    if (this.destroyed) throw new Error('Object has been destroyed');
  }
}

test('closing the console hides it, preserves projection delivery and allows it to reopen', () => {
  const window = new Window();
  hideWindowOnClose(window, () => false);
  window.close();
  assert.equal(window.hidden, true);
  assert.equal(window.destroyed, false);
  assert.doesNotThrow(() => window.send());
  assert.doesNotThrow(() => window.show());
  assert.equal(window.hidden, false);
  window.close();
  assert.equal(window.destroyed, false, 'repeated closes still retain the window');
});

test('quitting allows the retained window to close normally', () => {
  let quitting = false;
  const window = new Window();
  hideWindowOnClose(window, () => quitting);
  window.close();
  quitting = true;
  window.close();
  assert.equal(window.destroyed, true);
});

test('quit awaits Stop and durable interruption before destroying renderer, retiring IPC, and closing history', async () => {
  const window = new Window();
  const events: string[] = [];
  let releaseStop!: () => void;
  const stopCompletion = new Promise<void>(resolve => { releaseStop = resolve; });
  const shutdown = stopInterruptDestroyAndCloseHistory(window, () => {
    events.push('stop_started');
    return stopCompletion;
  }, () => {
    assert.deepEqual(events, ['stop_started']);
    events.push('history_interrupted');
  }, () => {
    assert.equal(window.destroyed, true);
    events.push('history_ipc_retired');
  }, () => {
    assert.deepEqual(events, ['stop_started', 'history_interrupted', 'history_ipc_retired']);
    events.push('history_repository_closed');
  });

  await Promise.resolve();
  assert.equal(window.destroyed, false);
  assert.deepEqual(events, ['stop_started']);
  releaseStop();
  const result = await shutdown;
  assert.equal(window.destroyed, true);
  assert.deepEqual(events, ['stop_started', 'history_interrupted', 'history_ipc_retired', 'history_repository_closed']);
  assert.deepEqual(result, {
    stopConfirmed: true,
    interruptionAttempted: true,
    interruptionPersisted: true,
    windowDestroyed: true,
    historyIpcRetired: true,
    repositoryClosed: true,
  });
});

test('failed Stop still attempts durable interruption but leaves renderer and history open', async () => {
  const window = new Window();
  const events: string[] = [];
  const result = await stopInterruptDestroyAndCloseHistory(window, async () => { throw new Error('stop failed'); }, () => {
    events.push('interrupted');
  }, () => {
    events.push('retired');
  }, () => {
    events.push('closed');
  });
  assert.deepEqual(events, ['interrupted']);
  assert.equal(window.destroyed, false);
  assert.deepEqual(result, {
    stopConfirmed: false,
    interruptionAttempted: true,
    interruptionPersisted: true,
    windowDestroyed: false,
    historyIpcRetired: false,
    repositoryClosed: false,
  });
});

test('failed durable interruption keeps renderer, IPC, and repository available', async () => {
  const window = new Window();
  const events: string[] = [];
  const result = await stopInterruptDestroyAndCloseHistory(window, async () => { events.push('stopped'); }, () => {
    events.push('interrupt_attempted');
    throw new Error('database failure');
  }, () => events.push('retired'), () => events.push('closed'));
  assert.deepEqual(events, ['stopped', 'interrupt_attempted']);
  assert.equal(window.destroyed, false);
  assert.equal(result.stopConfirmed, true);
  assert.equal(result.interruptionAttempted, true);
  assert.equal(result.interruptionPersisted, false);
  assert.equal(result.historyIpcRetired, false);
  assert.equal(result.repositoryClosed, false);
});

test('shutdown outcome is nonzero after any failed stage and later independent cleanup still runs', async () => {
  const outcome = new ShutdownOutcome();
  const attempted: string[] = [];
  await Promise.all([
    attemptShutdownStep(outcome, 'schedule_service_close', async () => {
      attempted.push('schedule');
      throw new Error('schedule failure');
    }),
    attemptShutdownStep(outcome, 'workflow_service_shutdown', async () => {
      attempted.push('workflow');
    }),
  ]);
  const result = outcome.snapshot();
  assert.deepEqual(attempted.sort(), ['schedule', 'workflow']);
  assert.deepEqual(result, {
    status: 'unconfirmed',
    exitCode: 1,
    failedStages: ['schedule_service_close'],
  });
  assert.equal(new ShutdownOutcome().snapshot().exitCode, 0);
});
