import { Channels } from '../shared/channels.js';
import type { WorkflowDraftValidation, WorkflowJsonValue } from '@computer-use/desktop-api';
import { isTrustedSender, type IpcMainLike, type TrustedOrigins } from './ipc.js';
import { WorkflowStore } from './workflows/store.js';
import type { WorkflowCapabilityRegistry } from './workflows/types.js';
import { validateWorkflow } from './workflows/validate.js';

const WORKFLOW_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

function validateId(value: unknown): string {
  if (typeof value !== 'string' || !WORKFLOW_ID.test(value)) throw new Error('Invalid workflow draft identifier.');
  return value;
}

function validateRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error('Invalid workflow draft revision.');
  return value as number;
}

function safeCapabilities(registry: WorkflowCapabilityRegistry): WorkflowCapabilityRegistry {
  return Object.freeze(Object.fromEntries(Object.entries(registry).map(([id, capability]) => [id, Object.freeze({
    id: capability.id,
    kind: capability.kind,
    inputs: Object.freeze({ ...capability.inputs }),
    output: capability.output,
  })])));
}

function notifyDraftsChanged(changed: () => void): void {
  try { changed(); } catch { /* Persistence already committed; the next list read can recover the view. */ }
}

/** Safe CRUD and validation only; it never runs, trials, or publishes a workflow. */
export function registerWorkflowDraftIpc(
  ipc: IpcMainLike,
  trusted: TrustedOrigins,
  store: WorkflowStore,
  changed: () => void,
  capabilityRegistry: WorkflowCapabilityRegistry = Object.freeze({}),
): () => void {
  const handlers: Record<string, { count: number; invoke: (...args: unknown[]) => unknown }> = {
    [Channels.workflowDrafts]: { count: 0, invoke: () => store.listDrafts() },
    [Channels.createWorkflowDraft]: {
      count: 1,
      invoke: (definition) => {
        const draft = store.createDraft(definition as WorkflowJsonValue);
        notifyDraftsChanged(changed);
        return draft;
      },
    },
    [Channels.saveWorkflowDraft]: {
      count: 3,
      invoke: (id, revision, definition) => {
        const draft = store.saveDraft(validateId(id), validateRevision(revision), definition as WorkflowJsonValue);
        notifyDraftsChanged(changed);
        return draft;
      },
    },
    [Channels.deleteWorkflowDraft]: {
      count: 2,
      invoke: (id, revision) => {
        store.deleteDraft(validateId(id), validateRevision(revision));
        notifyDraftsChanged(changed);
      },
    },
    [Channels.validateWorkflowDraft]: {
      count: 1,
      invoke: (definition) => {
        const result = validateWorkflow(definition, capabilityRegistry);
        const response: WorkflowDraftValidation = {
          valid: result.ok,
          issues: result.issues,
          capabilities: safeCapabilities(capabilityRegistry),
        };
        return response;
      },
    },
  };

  for (const [channel, handler] of Object.entries(handlers)) {
    ipc.handle(channel, (event, ...args) => {
      if (!isTrustedSender(event.senderFrame?.url, trusted)) throw new Error('refused: untrusted sender');
      if (args.length !== handler.count) throw new Error('Invalid workflow command arguments.');
      return handler.invoke(...args);
    });
  }
  return () => { for (const channel of Object.keys(handlers)) ipc.removeHandler(channel); };
}
