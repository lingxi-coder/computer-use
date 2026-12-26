import type { Envelope, UiProjection } from '@computer-use/desktop-api';

/** Only an explicit Host rejection proves that no task was admitted. */
export class TaskAdmissionError extends Error {
  constructor(readonly outcome: 'rejected' | 'unconfirmed', message: string) { super(message); }
}

/** Binds an admission reply to both its envelope ID and its exact Host process. */
export class TaskAdmissionTracker {
  private fenced = false;
  private pending: { id: string; host: object; previousRoot: string | null;
    resolve: (projection: UiProjection) => void; reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout> } | null = null;
  constructor(private readonly timeoutMs = 10_000) {}
  get busy(): boolean { return this.pending !== null || this.fenced; }

  wait(id: string, host: object, previousRoot: string | null): Promise<UiProjection> {
    if (this.fenced) throw new Error('Task admission is unconfirmed. Restart the session before submitting again.');
    if (this.pending) throw new Error('Another task submission is awaiting admission.');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(host, 'Host task admission timed out.'), this.timeoutMs);
      timer.unref();
      this.pending = { id, host, previousRoot, resolve, reject, timer };
    });
  }

  receive(host: object, envelope: Envelope): boolean {
    const pending = this.pending;
    if (!pending || pending.host !== host || envelope.in_reply_to !== pending.id) return false;
    const message = envelope.message;
    if (message.type === 'ui_projection' && message.payload.root
      && message.payload.root.root_task_id !== pending.previousRoot) {
      this.clear(); pending.resolve(message.payload);
    } else if (message.type === 'command_ack' && !message.payload.accepted
      && message.payload.reason === 'task_admission_rejected') {
      this.clear(); pending.reject(new TaskAdmissionError('rejected', 'The Host refused this task.'));
    } else {
      this.fail(host, 'Host task admission reply was invalid.');
    }
    return true;
  }

  fail(host: object, message: string): void {
    const pending = this.pending;
    if (!pending || pending.host !== host) return;
    this.fenced = true;
    this.clear(); pending.reject(new TaskAdmissionError('unconfirmed', message));
  }
  private clear(): void { if (this.pending) clearTimeout(this.pending.timer); this.pending = null; }
}
