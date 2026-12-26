import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  WorkflowArgument,
  WorkflowCapabilityRegistry,
  WorkflowDefinition,
  WorkflowDraftRecord,
  WorkflowDraftValidation,
  WorkflowExecutionSnapshot,
  WorkflowJsonValue,
  WorkflowParameterValues,
  WorkflowPredicate,
  WorkflowPublishedVersionSummary,
  WorkflowRunSnapshot,
  WorkflowStep,
  WorkflowValidationIssue,
  WorkflowValueType,
} from '@computer-use/desktop-api';

void React;

const VALUE_TYPES: readonly WorkflowValueType[] = ['string', 'number', 'boolean', 'json'];
const CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  host_status: 'Current task status',
  run_scoped_task: 'Run a task in one window',
};

const STEP_KINDS: readonly WorkflowStep['kind'][] = ['observe', 'action', 'wait', 'confirm', 'verify', 'condition', 'loop', 'foreach', 'try', 'output'];

interface WorkflowLoopScope {
  readonly stepId: string;
  readonly itemType: WorkflowValueType;
}

export function emptyWorkflowDefinition(id: string): WorkflowDefinition {
  return {
    id,
    version: 1,
    parameters: {},
    outputs: {},
    limits: { maxStepExecutions: 32, maxActionExecutions: 16, maxWaitMs: 2_000 },
    steps: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isValueType(value: unknown): value is WorkflowValueType {
  return typeof value === 'string' && VALUE_TYPES.includes(value as WorkflowValueType);
}

function isTypeMap(value: unknown): value is Record<string, WorkflowValueType> {
  return isRecord(value) && Object.values(value).every(isValueType);
}

function isArgument(value: unknown): value is WorkflowArgument {
  if (!isRecord(value)) return false;
  if (value['kind'] === 'literal') return Object.prototype.hasOwnProperty.call(value, 'value');
  const reference = value['reference'];
  return value['kind'] === 'reference' && isRecord(reference)
    && ((reference['kind'] === 'parameter' && typeof reference['name'] === 'string')
      || ((reference['kind'] === 'stepOutput' || reference['kind'] === 'loopItem' || reference['kind'] === 'loopIndex')
        && typeof reference['stepId'] === 'string'));
}

function isArgumentMap(value: unknown): value is Record<string, WorkflowArgument> {
  return isRecord(value) && Object.values(value).every(isArgument);
}

function isPredicate(value: unknown): value is WorkflowPredicate {
  return isRecord(value) && value['op'] === 'equals' && isArgument(value['left']) && isArgument(value['right']);
}

function isStep(value: unknown): value is WorkflowStep {
  if (!isRecord(value) || typeof value['id'] !== 'string') return false;
  switch (value['kind']) {
    case 'observe':
    case 'action': return typeof value['capability'] === 'string' && isArgumentMap(value['arguments']);
    case 'wait': return typeof value['durationMs'] === 'number';
    case 'confirm': return typeof value['prompt'] === 'string' && isArgumentMap(value['context']);
    case 'verify': return isPredicate(value['predicate']);
    case 'condition': {
      const unknownArm = value['onUnknown'];
      return isPredicate(value['predicate']) && Array.isArray(value['then']) && value['then'].every(isStep)
        && Array.isArray(value['else']) && value['else'].every(isStep) && isRecord(unknownArm)
        && unknownArm['kind'] === 'wait' && typeof unknownArm['durationMs'] === 'number';
    }
    case 'loop': return typeof value['iterations'] === 'number'
      && Array.isArray(value['steps']) && value['steps'].every(isStep);
    case 'foreach': return isArgument(value['items']) && isValueType(value['itemType'])
      && typeof value['maxItems'] === 'number' && Array.isArray(value['steps']) && value['steps'].every(isStep);
    case 'try': return Array.isArray(value['steps']) && value['steps'].every(isStep)
      && Array.isArray(value['onFailure']) && value['onFailure'].every(isStep);
    case 'output': return typeof value['name'] === 'string' && isArgument(value['value']);
    default: return false;
  }
}

function asWorkflowDefinition(value: WorkflowJsonValue): WorkflowDefinition | null {
  if (!isRecord(value) || typeof value['id'] !== 'string' || typeof value['version'] !== 'number'
    || !isTypeMap(value['parameters']) || !isTypeMap(value['outputs']) || !isRecord(value['limits'])
    || typeof value['limits']['maxStepExecutions'] !== 'number'
    || typeof value['limits']['maxActionExecutions'] !== 'number'
    || typeof value['limits']['maxWaitMs'] !== 'number'
    || !Array.isArray(value['steps']) || !value['steps'].every(isStep)) return null;
  return JSON.parse(JSON.stringify(value)) as WorkflowDefinition;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

function editorId(prefix: string): string {
  const suffix = globalThis.crypto?.randomUUID?.().replace(/-/g, '').slice(0, 16)
    ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${suffix}`;
}

function nextName(values: Readonly<Record<string, unknown>>, prefix: string): string {
  let index = 1;
  while (Object.prototype.hasOwnProperty.call(values, `${prefix}${index}`)) index += 1;
  return `${prefix}${index}`;
}

function emptyArgument(): WorkflowArgument {
  return { kind: 'literal', value: '' };
}

function emptyPredicate(): WorkflowPredicate {
  return { op: 'equals', left: emptyArgument(), right: emptyArgument() };
}

function defaultStep(kind: WorkflowStep['kind']): WorkflowStep {
  const id = editorId('step');
  switch (kind) {
    case 'observe':
    case 'action': return { kind, id, capability: '', arguments: {} };
    case 'wait': return { kind, id, durationMs: 1_000 };
    case 'confirm': return { kind, id, prompt: '', context: {} };
    case 'verify': return { kind, id, predicate: emptyPredicate() };
    case 'condition': return {
      kind, id, predicate: emptyPredicate(), then: [], else: [], onUnknown: { kind: 'wait', durationMs: 1_000 },
    };
    case 'loop': return { kind, id, iterations: 1, steps: [{ kind: 'wait', id: editorId('step'), durationMs: 1_000 }] };
    case 'foreach': return {
      kind, id, items: { kind: 'literal', value: [] }, itemType: 'string', maxItems: 100,
      steps: [{ kind: 'wait', id: editorId('step'), durationMs: 1_000 }],
    };
    case 'try': return {
      kind, id,
      steps: [{ kind: 'wait', id: editorId('step'), durationMs: 1_000 }],
      onFailure: [{ kind: 'wait', id: editorId('step'), durationMs: 1_000 }],
    };
    case 'output': return { kind, id, name: 'result', value: emptyArgument() };
  }
}

function issuesForPath(issues: readonly WorkflowValidationIssue[], path: string): WorkflowValidationIssue[] {
  return issues.filter((issue) => issue.path === path || issue.path.startsWith(`${path}.`) || issue.path.startsWith(`${path}[`));
}

export async function discardWorkflowDraftEditsAndContinue(
  targetId: string,
  drafts: readonly WorkflowDraftRecord[],
  createDraft: () => Promise<void>,
  openDraft: (draft: WorkflowDraftRecord) => void,
): Promise<void> {
  if (targetId === '__new__') {
    await createDraft();
    return;
  }
  const target = drafts.find((draft) => draft.id === targetId);
  if (target !== undefined) openDraft(target);
}

export function workflowHasUnsavedEdits(
  definition: WorkflowDefinition | null,
  baseDefinition: WorkflowDefinition | null,
  fieldErrors: Readonly<Record<string, string>>,
): boolean {
  return Object.keys(fieldErrors).length > 0
    || Boolean(definition && baseDefinition && stableJson(definition) !== stableJson(baseDefinition));
}

export function workflowDraftReadyForRuntime(input: {
  hasSavedDraft: boolean;
  validationValid: boolean;
  validationBusy: boolean;
  dirty: boolean;
  staleRevision: boolean;
  hasFieldErrors: boolean;
  baseRevision: number | null;
  savedRevision: number | null;
}): boolean {
  return input.hasSavedDraft && input.validationValid && !input.validationBusy && !input.dirty
    && !input.staleRevision && !input.hasFieldErrors && input.baseRevision !== null
    && input.savedRevision === input.baseRevision;
}

export function workflowHasStoppableRun(execution: WorkflowExecutionSnapshot | null, workflowId: string): boolean {
  return Boolean(execution?.activeWorkflowIds.includes(workflowId)
    && execution.runs.some((run) => run.workflowId === workflowId && run.finishedAt === undefined));
}

function isJsonValue(value: unknown, depth = 0, budget = { nodes: 0, bytes: 0 }): value is WorkflowJsonValue {
  if (depth > 24 || ++budget.nodes > 2_048) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'string') {
    budget.bytes += new TextEncoder().encode(value).byteLength;
    return budget.bytes <= 64 * 1024;
  }
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 1_024 && value.every((item) => isJsonValue(item, depth + 1, budget));
  if (!isRecord(value) || Object.keys(value).length > 1_024) return false;
  return Object.entries(value).every(([key, item]) => {
    budget.bytes += new TextEncoder().encode(key).byteLength;
    return budget.bytes <= 64 * 1024 && isJsonValue(item, depth + 1, budget);
  });
}

export function parseWorkflowParameterInputs(
  schema: Readonly<Record<string, WorkflowValueType>>,
  raw: Readonly<Record<string, string>>,
): { values: WorkflowParameterValues | null; errors: Readonly<Record<string, string>> } {
  const values = Object.create(null) as Record<string, WorkflowJsonValue>;
  const errors: Record<string, string> = {};
  for (const [name, type] of Object.entries(schema)) {
    const input = raw[name] ?? '';
    try {
      let parsed: WorkflowJsonValue;
      if (type === 'string') parsed = input;
      else if (type === 'number') {
        if (input.trim() === '') throw new Error('Enter a number.');
        const number = Number(input);
        if (!Number.isFinite(number)) throw new Error('Enter a finite number.');
        parsed = number;
      } else if (type === 'boolean') {
        if (input !== 'true' && input !== 'false') throw new Error('Choose true or false.');
        parsed = input === 'true';
      } else {
        parsed = JSON.parse(input) as WorkflowJsonValue;
        if (!isJsonValue(parsed)) throw new Error('Enter a JSON value.');
      }
      Object.defineProperty(values, name, { value: parsed, enumerable: true, configurable: false, writable: false });
    } catch (failure) {
      errors[name] = failure instanceof Error ? failure.message : 'Enter a value that matches this type.';
    }
  }
  return { values: Object.keys(errors).length === 0 ? values : null, errors };
}

function defaultParameterInputs(schema: Readonly<Record<string, WorkflowValueType>>): Record<string, string> {
  const raw: Record<string, string> = {};
  for (const [name, type] of Object.entries(schema)) {
    Object.defineProperty(raw, name, {
      value: type === 'boolean' ? 'false' : type === 'json' ? 'null' : '',
      enumerable: true, configurable: true, writable: true,
    });
  }
  return raw;
}

export function workflowDraftOpenAction(
  dirty: boolean,
  currentId: string | null,
  targetId: string,
  staleRevision: boolean,
): 'stay' | 'confirm' | 'open' {
  if (currentId === targetId && !staleRevision) return 'stay';
  return dirty ? 'confirm' : 'open';
}

function IssueList({ issues }: { issues: readonly WorkflowValidationIssue[] }) {
  if (issues.length === 0) return null;
  return <ul className="workflow-issues">
    {issues.map((issue, index) => <li key={`${issue.path}:${issue.code}:${index}`}>
      {issue.path ? <code>{issue.path}</code> : null}<span>{issue.message}</span>
    </li>)}
  </ul>;
}

export function WorkflowDraftPanel({
  drafts,
  loadError,
  reloadDrafts,
  createDraft,
  saveDraft,
  deleteDraft,
  validateDraft,
  execution,
  executionError,
  reloadExecution,
  listVersions,
  trial,
  publish,
  execute,
  stopWorkflow,
}: {
  drafts: readonly WorkflowDraftRecord[] | null;
  loadError: string | null;
  reloadDrafts(): Promise<readonly WorkflowDraftRecord[]>;
  createDraft(definition: WorkflowJsonValue): Promise<WorkflowDraftRecord>;
  saveDraft(id: string, expectedRevision: number, definition: WorkflowJsonValue): Promise<WorkflowDraftRecord>;
  deleteDraft(id: string, expectedRevision: number): Promise<void>;
  validateDraft(definition: WorkflowJsonValue): Promise<WorkflowDraftValidation>;
  execution: WorkflowExecutionSnapshot | null;
  executionError: string | null;
  reloadExecution(): Promise<WorkflowExecutionSnapshot>;
  listVersions(id: string): Promise<readonly WorkflowPublishedVersionSummary[]>;
  trial(id: string, expectedRevision: number, parameters: WorkflowParameterValues): Promise<WorkflowRunSnapshot>;
  publish(id: string, expectedRevision: number, parameters: WorkflowParameterValues): Promise<WorkflowPublishedVersionSummary>;
  execute(id: string, version: number, parameters: WorkflowParameterValues): Promise<WorkflowRunSnapshot>;
  stopWorkflow(id: string): Promise<void>;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(() => drafts?.[0]?.id ?? null);
  const [definition, setDefinition] = useState<WorkflowDefinition | null>(() => drafts?.[0] ? asWorkflowDefinition(drafts[0].definition) : null);
  const [validation, setValidation] = useState<WorkflowDraftValidation | null>(null);
  const [validatedDefinitionKey, setValidatedDefinitionKey] = useState<string | null>(null);
  const [validationBusy, setValidationBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [pendingOpenId, setPendingOpenId] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [baseDefinition, setBaseDefinition] = useState<WorkflowDefinition | null>(() => drafts?.[0] ? asWorkflowDefinition(drafts[0].definition) : null);
  const [baseRevision, setBaseRevision] = useState<number | null>(() => drafts?.[0]?.revision ?? null);
  const [activeDraft, setActiveDraft] = useState<WorkflowDraftRecord | null>(() => drafts?.[0] ?? null);
  const validationGeneration = useRef(0);
  const selectedDraft = drafts?.find((draft) => draft.id === selectedId)
    ?? (activeDraft?.id === selectedId ? activeDraft : null);
  const dirty = workflowHasUnsavedEdits(definition, baseDefinition, fieldErrors);
  const staleRevision = Boolean(selectedDraft && baseRevision !== null && selectedDraft.revision !== baseRevision);
  const runtimeDraftReady = workflowDraftReadyForRuntime({
    hasSavedDraft: Boolean(selectedDraft && definition),
    validationValid: validation?.valid === true && validatedDefinitionKey === stableJson(definition),
    validationBusy,
    dirty,
    staleRevision,
    hasFieldErrors: Object.keys(fieldErrors).length > 0,
    baseRevision,
    savedRevision: selectedDraft?.revision ?? null,
  });

  useEffect(() => {
    if (!drafts) return;
    if (selectedId && !drafts.some((draft) => draft.id === selectedId)) {
      const next = drafts[0];
      setSelectedId(next?.id ?? null);
      const parsed = next ? asWorkflowDefinition(next.definition) : null;
      setDefinition(parsed);
      setBaseDefinition(parsed);
      setBaseRevision(next?.revision ?? null);
      setActiveDraft(next ?? null);
      setFieldErrors({});
      setDeleteArmed(false);
      return;
    }
    if (!selectedId && drafts.length > 0) {
      const first = drafts[0];
      if (first) {
        const parsed = asWorkflowDefinition(first.definition);
        setSelectedId(first.id);
        setDefinition(parsed);
        setBaseDefinition(parsed);
        setBaseRevision(first.revision);
        setActiveDraft(first);
        setFieldErrors({});
      }
    }
  }, [drafts, selectedId]);

  useEffect(() => {
    const generation = ++validationGeneration.current;
    if (!definition || !selectedId) {
      setValidation(null);
      setValidatedDefinitionKey(null);
      setValidationBusy(false);
      return;
    }
    const definitionKey = stableJson(definition);
    setValidatedDefinitionKey(null);
    setValidationBusy(true);
    const timer = window.setTimeout(() => {
      void validateDraft(definition as unknown as WorkflowJsonValue).then((result) => {
        if (generation === validationGeneration.current) {
          setValidation(result);
          setValidatedDefinitionKey(definitionKey);
        }
      }).catch((failure: unknown) => {
        if (generation === validationGeneration.current) {
          setValidation({ valid: false, issues: [{ path: 'workflow', code: 'validation_unavailable', message: failure instanceof Error ? failure.message : 'Workflow validation is unavailable.' }], capabilities: {} } as WorkflowDraftValidation);
          setValidatedDefinitionKey(definitionKey);
        }
      }).finally(() => {
        if (generation === validationGeneration.current) setValidationBusy(false);
      });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [definition, selectedId, validateDraft]);

  useEffect(() => () => { validationGeneration.current += 1; }, []);

  const setFieldError = useCallback((key: string, value: string | null): void => {
    setFieldErrors((current) => {
      if (value === null) {
        if (!Object.prototype.hasOwnProperty.call(current, key)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      }
      if (current[key] === value) return current;
      return { ...current, [key]: value };
    });
  }, []);

  const loadDraft = (draft: WorkflowDraftRecord): void => {
    const parsed = asWorkflowDefinition(draft.definition);
    setSelectedId(draft.id);
    setActiveDraft(draft);
    setDefinition(parsed);
    setBaseDefinition(parsed);
    setBaseRevision(draft.revision);
    setError(parsed ? null : 'This saved draft has an unsupported shape. It can still be deleted or replaced.');
    setNotice(null);
    setDeleteArmed(false);
    setFieldErrors({});
  };

  const openDraft = (draft: WorkflowDraftRecord): void => {
    const action = workflowDraftOpenAction(dirty, selectedId, draft.id, staleRevision);
    if (action === 'stay') return;
    if (action === 'confirm') {
      setPendingOpenId(draft.id);
      return;
    }
    loadDraft(draft);
  };

  const createNewDraft = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const initial = emptyWorkflowDefinition(editorId('workflow'));
      const created = await createDraft(initial as unknown as WorkflowJsonValue);
      const parsed = asWorkflowDefinition(created.definition);
      setActiveDraft(created);
      setSelectedId(created.id);
      setDefinition(parsed);
      setBaseDefinition(parsed);
      setBaseRevision(created.revision);
      setDeleteArmed(false);
      setFieldErrors({});
      setNotice('Draft created. Save it before starting a trial.');
      void reloadDrafts().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : 'Draft created, but the saved list could not be refreshed.'));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The workflow draft could not be created.');
    } finally {
      setBusy(false);
    }
  };

  const startNewDraft = async (): Promise<void> => {
    if (dirty) {
      setPendingOpenId('__new__');
      return;
    }
    await createNewDraft();
  };

  const updateDefinition = (update: (current: WorkflowDefinition) => WorkflowDefinition): void => {
    setDefinition((current) => current ? update(current) : current);
    setNotice(null);
    setError(null);
  };

  const saveCurrentDraft = async (): Promise<void> => {
    if (!definition || !selectedDraft || baseRevision === null || staleRevision || !dirty || Object.keys(fieldErrors).length > 0 || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await saveDraft(selectedDraft.id, baseRevision, definition as unknown as WorkflowJsonValue);
      const parsed = asWorkflowDefinition(saved.definition);
      setActiveDraft(saved);
      setDefinition(parsed);
      setBaseDefinition(parsed);
      setBaseRevision(saved.revision);
      setNotice(`Saved revision ${saved.revision}. Start a trial to prepare this exact revision for publication.`);
      void reloadDrafts().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : 'Draft saved, but the saved list could not be refreshed.'));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The draft could not be saved. Refresh and compare revisions.');
    } finally {
      setBusy(false);
    }
  };

  const removeCurrentDraft = async (): Promise<void> => {
    if (!selectedDraft || baseRevision === null || staleRevision || busy) return;
    setBusy(true);
    setError(null);
    try {
      await deleteDraft(selectedDraft.id, baseRevision);
      setSelectedId(null);
      setDefinition(null);
      setBaseDefinition(null);
      setBaseRevision(null);
      setActiveDraft(null);
      setFieldErrors({});
      setDeleteArmed(false);
      setNotice('Draft deleted. Published snapshots, if any, are retained by Main.');
      void reloadDrafts().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : 'Draft deleted, but the saved list could not be refreshed.'));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The workflow draft could not be deleted.');
    } finally {
      setBusy(false);
    }
  };

  const confirmPendingOpen = (): void => {
    const target = pendingOpenId;
    setPendingOpenId(null);
    if (target) void discardWorkflowDraftEditsAndContinue(target, drafts ?? [], async () => {
      setSelectedId(null);
      setDefinition(null);
      setBaseDefinition(null);
      setBaseRevision(null);
      setActiveDraft(null);
      setFieldErrors({});
      await createNewDraft();
    }, loadDraft);
  };

  const refreshDrafts = (): void => {
    setError(null);
    void reloadDrafts().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : 'Drafts could not be refreshed.'));
  };

  const allIssues = validation?.issues ?? [];
  const localFieldErrors = Object.entries(fieldErrors);

  return <div className="workflow-draft-workspace" aria-label="Workflow drafts">
    <header className="workflow-draft-heading">
      <div><h1>Workflows</h1><p>Test saved drafts, publish immutable versions, and run a selected version.</p></div>
      <button type="button" className="primary" disabled={busy || drafts === null} onClick={() => void startNewDraft()}>New draft</button>
    </header>

    <div className="workflow-draft-layout">
      <aside className="workflow-draft-list" aria-label="Saved workflow drafts">
        <div className="workflow-draft-list-heading"><h2>Drafts</h2><span>{drafts?.length ?? 0}</span></div>
        {loadError ? <p className="workflow-error" role="alert">{loadError}</p> : null}
        {drafts === null && !loadError ? <p className="workflow-muted" role="status">Loading workflow drafts…</p> : null}
        {drafts?.length === 0 ? <p className="workflow-muted">No drafts yet.</p> : null}
        <div className="workflow-draft-rows" role="list">
          {(drafts ?? []).map((draft) => <button key={draft.id} type="button" role="listitem"
            data-selected={draft.id === selectedId} onClick={() => openDraft(draft)} disabled={busy}>
            <strong>{draft.id}</strong><span>Revision {draft.revision}</span>
          </button>)}
        </div>
        <button type="button" className="workflow-refresh" disabled={busy} onClick={refreshDrafts}>Refresh drafts</button>
      </aside>

      <main className="workflow-draft-editor" aria-label="Workflow draft editor">
        {pendingOpenId ? <div className="workflow-confirm-bar" role="group" aria-label="Discard unsaved changes">
          <span>Discard unsaved edits and {pendingOpenId === '__new__' ? 'create a new draft' : 'open another draft'}?</span>
          <button type="button" disabled={busy} onClick={confirmPendingOpen}>Discard and continue</button>
          <button type="button" disabled={busy} onClick={() => setPendingOpenId(null)}>Keep editing</button>
        </div> : null}
        {error ? <p className="workflow-error" role="alert">{error}</p> : null}
        {notice ? <p className="workflow-notice" role="status">{notice}</p> : null}
        {selectedId ? <WorkflowRuntimeControls
          workflowId={selectedId}
          draftRevision={baseRevision}
          draftParameters={definition?.parameters ?? {}}
          draftReady={runtimeDraftReady}
          execution={execution}
          executionError={executionError}
          reloadExecution={reloadExecution}
          listVersions={listVersions}
          trial={trial}
          publish={publish}
          execute={execute}
          stopWorkflow={stopWorkflow}
        /> : null}
        {!definition && selectedDraft ? <div className="workflow-unsupported-draft">
          <p className="workflow-error" role="alert">This saved draft shape is not supported by the editor. It can be deleted, but its contents were left unchanged.</p>
          {deleteArmed ? <span className="workflow-delete-confirm" role="group" aria-label="Confirm delete workflow draft">
            <span>Delete this draft?</span>
            <button type="button" className="workflow-danger" disabled={busy || staleRevision} onClick={() => void removeCurrentDraft()}>Delete</button>
            <button type="button" disabled={busy} onClick={() => setDeleteArmed(false)}>Cancel</button>
          </span> : <button type="button" disabled={busy || staleRevision} onClick={() => setDeleteArmed(true)}>Delete unsupported draft</button>}
        </div> : null}
        {!definition ? <div className="workflow-empty-editor">
          <span aria-hidden="true">⌘</span><h2>Open or create a draft</h2><p>Draft changes are saved explicitly and validated by Main.</p>
        </div> : <>
          <div className="workflow-editor-toolbar">
            <div><span className="workflow-eyebrow">Workflow ID</span><strong>{definition.id}</strong></div>
            <div className="workflow-revision">Revision {baseRevision ?? selectedDraft?.revision ?? '—'} {staleRevision ? <span>Newer revision available</span> : dirty ? <span>Unsaved changes</span> : <span>Saved</span>}</div>
            <div className="workflow-editor-actions">
              <button type="button" disabled={!dirty || busy || staleRevision || localFieldErrors.length > 0} onClick={() => void saveCurrentDraft()}>Save draft</button>
              {selectedDraft ? deleteArmed ? <span className="workflow-delete-confirm" role="group" aria-label="Confirm delete workflow draft">
                <span>Delete this draft?</span>
                <button type="button" className="workflow-danger" disabled={busy || staleRevision} onClick={() => void removeCurrentDraft()}>Delete</button>
                <button type="button" disabled={busy} onClick={() => setDeleteArmed(false)}>Cancel</button>
              </span> : <button type="button" disabled={busy || staleRevision} onClick={() => setDeleteArmed(true)}>Delete</button> : null}
            </div>
          </div>
          {staleRevision ? <p className="workflow-error" role="alert">A newer revision is saved. Reopen this draft before editing, saving, or deleting to avoid overwriting someone else’s changes.</p> : null}

          <div className="workflow-validation-card" aria-live="polite" aria-busy={validationBusy}>
            <div className="workflow-validation-heading">
              <div><h2>Validation</h2><span>{validationBusy ? 'Checking current draft…' : validation?.valid ? 'Current definition passes structural checks.' : `${allIssues.length} issue${allIssues.length === 1 ? '' : 's'}`}</span></div>
              <span className={`workflow-validation-badge${validation?.valid ? ' is-valid' : ''}`}>{validation?.valid ? 'Valid' : 'Needs edits'}</span>
            </div>
            {validation && Object.keys(validation.capabilities).length === 0
              ? <p className="workflow-muted">No host capabilities are registered yet. Observe/action steps cannot validate until Main provides a trusted capability registry.</p>
              : null}
            {localFieldErrors.length > 0 ? <ul className="workflow-local-errors">
              {localFieldErrors.map(([path, message]) => <li key={path}><code>{path}</code> {message}</li>)}
            </ul> : null}
            <IssueList issues={allIssues} />
          </div>

          <div className="workflow-definition-form">
            <section className="workflow-definition-section">
              <div className="workflow-section-heading"><div><h2>Inputs and outputs</h2><p>References are checked against these declared types.</p></div></div>
              <TypeMapEditor label="Parameters" values={definition.parameters} onChange={(parameters) => updateDefinition((current) => ({ ...current, parameters }))} />
              <TypeMapEditor label="Outputs" values={definition.outputs} onChange={(outputs) => updateDefinition((current) => ({ ...current, outputs }))} />
              <div className="workflow-limits">
                <label>Step budget<input type="number" min={1} max={512} value={definition.limits.maxStepExecutions}
                  onChange={(event) => updateDefinition((current) => ({ ...current, limits: { ...current.limits, maxStepExecutions: Number(event.target.value) } }))} /></label>
                <label>Action budget<input type="number" min={1} max={128} value={definition.limits.maxActionExecutions}
                  onChange={(event) => updateDefinition((current) => ({ ...current, limits: { ...current.limits, maxActionExecutions: Number(event.target.value) } }))} /></label>
                <label>Wait budget (ms)<input type="number" min={1} max={120000} value={definition.limits.maxWaitMs}
                  onChange={(event) => updateDefinition((current) => ({ ...current, limits: { ...current.limits, maxWaitMs: Number(event.target.value) } }))} /></label>
              </div>
            </section>

            <section className="workflow-definition-section">
              <div className="workflow-section-heading"><div><h2>Steps</h2><p>Build a sequence from typed actions, checks, branches, waits, and outputs.</p></div></div>
              <StepList
                path="steps"
                depth={0}
                steps={definition.steps}
                parameters={definition.parameters}
                outputs={definition.outputs}
                capabilities={validation?.capabilities ?? {}}
                issues={allIssues}
                setFieldError={setFieldError}
                onChange={(steps) => updateDefinition((current) => ({ ...current, steps }))}
              />
            </section>
          </div>
        </>}
      </main>
    </div>
  </div>;
}

function updateParameterInput(current: Readonly<Record<string, string>>, name: string, value: string): Record<string, string> {
  const next = { ...current };
  Object.defineProperty(next, name, { value, enumerable: true, configurable: true, writable: true });
  return next;
}

function WorkflowParameterFields({
  schema,
  values,
  errors,
  onChange,
  label,
}: {
  schema: Readonly<Record<string, WorkflowValueType>>;
  values: Readonly<Record<string, string>>;
  errors: Readonly<Record<string, string>>;
  onChange(name: string, value: string): void;
  label: string;
}) {
  const names = Object.keys(schema);
  if (names.length === 0) return <p className="workflow-muted">This workflow has no inputs.</p>;
  return <div className="workflow-runtime-parameters" aria-label={label}>
    {names.map((name) => {
      const type = schema[name] ?? 'string';
      const value = values[name] ?? '';
      const error = errors[name];
      return <label key={name}>
        <span>{name}<small>{type}</small></span>
        {type === 'boolean' ? <select value={value} onChange={(event) => onChange(name, event.target.value)}>
          <option value="false">False</option><option value="true">True</option>
        </select> : type === 'json' ? <textarea className="workflow-runtime-json" value={value}
          onChange={(event) => onChange(name, event.target.value)} spellCheck={false} aria-invalid={Boolean(error)} />
          : <input type={type === 'number' ? 'number' : 'text'} step={type === 'number' ? 'any' : undefined}
            value={value} onChange={(event) => onChange(name, event.target.value)} aria-invalid={Boolean(error)} />}
        {error ? <small className="workflow-local-field-error" role="alert">{error}</small> : null}
      </label>;
    })}
  </div>;
}

function WorkflowRunDetails({ run }: { run: WorkflowRunSnapshot }) {
  return <div className="workflow-run-details" aria-label="Workflow run result">
    <div className="workflow-run-summary"><strong>{run.mode === 'trial' ? 'Trial' : `Version ${run.version}`} · {run.state}</strong>
      <span>Run {run.id} · {new Date(run.startedAt).toLocaleString()}</span></div>
    {run.reason ? <p className="workflow-muted">{run.reason}</p> : null}
    {run.result ? <>
      <div className="workflow-run-digests"><span>Workflow <code>{run.result.workflowDigest.slice(0, 12)}</code></span>
        <span>Registry <code>{run.result.registryDigest.slice(0, 12)}</code></span></div>
      <div className="workflow-run-results">
        <section><h4>Outputs</h4>{Object.keys(run.result.outputs).length === 0
          ? <p className="workflow-muted">No outputs.</p>
          : <pre>{JSON.stringify(run.result.outputs, null, 2)}</pre>}</section>
        <section><h4>Steps</h4>{run.result.events.length === 0 ? <p className="workflow-muted">No step events.</p>
          : <ol>{run.result.events.map((event, index) => <li key={`${event.stepId}:${index}`}>
            <span>{event.stepId}</span><small>{event.kind}{event.branch ? ` · ${event.branch === 'onFailure' ? 'On failure' : 'Primary'}` : ''} · {event.status}</small>
          </li>)}</ol>}</section>
      </div>
    </> : <p className="workflow-muted">The run has no final result yet.</p>}
  </div>;
}

function WorkflowRuntimeControls({
  workflowId,
  draftRevision,
  draftParameters,
  draftReady,
  execution,
  executionError,
  reloadExecution,
  listVersions,
  trial,
  publish,
  execute,
  stopWorkflow,
}: {
  workflowId: string;
  draftRevision: number | null;
  draftParameters: Readonly<Record<string, WorkflowValueType>>;
  draftReady: boolean;
  execution: WorkflowExecutionSnapshot | null;
  executionError: string | null;
  reloadExecution(): Promise<WorkflowExecutionSnapshot>;
  listVersions(id: string): Promise<readonly WorkflowPublishedVersionSummary[]>;
  trial(id: string, expectedRevision: number, parameters: WorkflowParameterValues): Promise<WorkflowRunSnapshot>;
  publish(id: string, expectedRevision: number, parameters: WorkflowParameterValues): Promise<WorkflowPublishedVersionSummary>;
  execute(id: string, version: number, parameters: WorkflowParameterValues): Promise<WorkflowRunSnapshot>;
  stopWorkflow(id: string): Promise<void>;
}) {
  const [versions, setVersions] = useState<readonly WorkflowPublishedVersionSummary[]>([]);
  const [selectedVersionNumber, setSelectedVersionNumber] = useState<number | null>(null);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [versionError, setVersionError] = useState<string | null>(null);
  const [draftRaw, setDraftRaw] = useState<Record<string, string>>(() => defaultParameterInputs(draftParameters));
  const [executionRaw, setExecutionRaw] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [stopBusy, setStopBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [lastTrial, setLastTrial] = useState<{ workflowId: string; revision: number; paramsKey: string; run: WorkflowRunSnapshot } | null>(null);
  const [lastRun, setLastRun] = useState<WorkflowRunSnapshot | null>(null);
  const loadGeneration = useRef(0);
  const draftSchemaKey = stableJson(draftParameters);
  const selectedVersion = versions.find((item) => item.version === selectedVersionNumber) ?? versions[versions.length - 1] ?? null;
  const executionSchema = selectedVersion?.parameters ?? {};
  const executionSchemaKey = stableJson(executionSchema);
  const draftParsed = parseWorkflowParameterInputs(draftParameters, draftRaw);
  const executionParsed = parseWorkflowParameterInputs(executionSchema, executionRaw);
  const draftParamsKey = draftParsed.values ? stableJson(draftParsed.values) : null;
  const active = execution?.activeWorkflowIds.includes(workflowId) ?? false;
  const canStop = workflowHasStoppableRun(execution, workflowId);
  const runtimeAvailable = execution?.available === true;
  const latestSnapshotRun = execution?.runs.filter((run) => run.workflowId === workflowId)
    .slice().sort((left, right) => right.startedAt - left.startedAt)[0] ?? null;
  const displayedRun = lastRun?.workflowId === workflowId
    && (!latestSnapshotRun || (latestSnapshotRun.id !== lastRun.id && lastRun.startedAt > latestSnapshotRun.startedAt))
    ? lastRun : latestSnapshotRun ?? lastRun;
  const trialPassed = Boolean(lastTrial && lastTrial.workflowId === workflowId && lastTrial.revision === draftRevision
    && lastTrial.paramsKey === draftParamsKey && lastTrial.run.mode === 'trial' && lastTrial.run.state === 'completed'
    && lastTrial.run.result?.status === 'completed');
  const canTrial = runtimeAvailable && draftReady && draftRevision !== null && draftParsed.values !== null && !busy && !active;
  const canPublish = canTrial && trialPassed;

  const refreshVersions = useCallback(async (): Promise<readonly WorkflowPublishedVersionSummary[]> => {
    const generation = loadGeneration.current;
    setLoadingVersions(true);
    setVersionError(null);
    try {
      const result = await listVersions(workflowId);
      if (generation === loadGeneration.current) {
        setVersions(result);
        setSelectedVersionNumber((current) => current !== null && result.some((version) => version.version === current)
          ? current : result[result.length - 1]?.version ?? null);
      }
      return result;
    } catch (failure) {
      if (generation === loadGeneration.current) setVersionError(failure instanceof Error ? failure.message : 'Published versions could not be loaded.');
      return [];
    } finally {
      if (generation === loadGeneration.current) setLoadingVersions(false);
    }
  }, [listVersions, workflowId]);

  useEffect(() => {
    loadGeneration.current += 1;
    setVersions([]);
    setSelectedVersionNumber(null);
    setLastTrial(null);
    setLastRun(null);
    void refreshVersions();
    return () => { loadGeneration.current += 1; };
  }, [refreshVersions]);

  useEffect(() => { setDraftRaw(defaultParameterInputs(draftParameters)); }, [workflowId, draftSchemaKey]);
  useEffect(() => { setExecutionRaw(defaultParameterInputs(executionSchema)); }, [workflowId, selectedVersionNumber, executionSchemaKey]);

  const rememberRun = async (run: WorkflowRunSnapshot): Promise<void> => {
    setLastRun(run);
    try { await reloadExecution(); } catch { /* The actual returned run remains visible below. */ }
  };

  const runTrial = async (): Promise<void> => {
    if (!canTrial || !draftParsed.values || draftRevision === null) return;
    setBusy(true); setActionError(null); setActionNotice(null); setLastTrial(null);
    const paramsKey = stableJson(draftParsed.values);
    try {
      const run = await trial(workflowId, draftRevision, draftParsed.values);
      setLastTrial({ workflowId, revision: draftRevision, paramsKey, run });
      await rememberRun(run);
      if (run.state === 'completed' && run.result?.status === 'completed') setActionNotice('Trial completed. Publish is available for these saved inputs.');
      else setActionNotice(`Trial finished with status: ${run.result?.status ?? run.state}.`);
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : 'Workflow trial failed.');
    } finally { setBusy(false); }
  };

  const publishVersion = async (): Promise<void> => {
    if (!canPublish || !draftParsed.values || draftRevision === null) return;
    setBusy(true); setActionError(null); setActionNotice(null);
    try {
      const version = await publish(workflowId, draftRevision, draftParsed.values);
      const updated = await listVersions(workflowId);
      setVersions(updated);
      setSelectedVersionNumber(version.version);
      setActionNotice(`Published immutable version ${version.version}.`);
      try { await reloadExecution(); } catch { /* The publication response remains authoritative. */ }
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : 'Workflow version could not be published.');
    } finally { setBusy(false); }
  };

  const runPublishedVersion = async (): Promise<void> => {
    if (!runtimeAvailable || !selectedVersion || !executionParsed.values || busy || active) return;
    setBusy(true); setActionError(null); setActionNotice(null);
    try {
      const run = await execute(workflowId, selectedVersion.version, executionParsed.values);
      await rememberRun(run);
      setActionNotice(run.result?.status === 'completed' ? `Version ${selectedVersion.version} completed.` : `Version ${selectedVersion.version} finished with status: ${run.result?.status ?? run.state}.`);
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : 'Workflow version could not be started.');
    } finally { setBusy(false); }
  };

  const requestStop = async (): Promise<void> => {
    if (!canStop || stopBusy) return;
    setStopBusy(true); setActionError(null); setActionNotice(null);
    try {
      await stopWorkflow(workflowId);
      setActionNotice('Stop requested. The run remains active until its cleanup completes.');
      try { await reloadExecution(); } catch { /* The status event or next refresh can recover it. */ }
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : 'Workflow stop could not be confirmed.');
    } finally { setStopBusy(false); }
  };

  return <section className="workflow-runtime-card" aria-label="Workflow runtime">
    <div className="workflow-runtime-heading">
      <div><h2>Test and publish</h2><p>Trials and published runs use Main’s current workflow execution boundary.</p></div>
      <span className={`workflow-runtime-state${runtimeAvailable ? ' is-available' : ''}`} role="status">
        {execution === null ? 'Checking runtime…' : runtimeAvailable ? 'Runtime ready' : 'Runtime unavailable'}
      </span>
    </div>
    {executionError ? <p className="workflow-error" role="alert">{executionError}</p> : null}
    {!runtimeAvailable ? <p className="workflow-muted">Runtime actions are disabled until Main reports an available workflow service.</p> : null}
    {versionError ? <p className="workflow-error" role="alert">{versionError}</p> : null}
    {actionError ? <p className="workflow-error" role="alert">{actionError}</p> : null}
    {actionNotice ? <p className="workflow-notice" role="status">{actionNotice}</p> : null}

    <div className="workflow-runtime-grid">
      <section className="workflow-runtime-column">
        <div className="workflow-section-heading"><div><h3>Saved draft</h3>
          <p>{draftRevision === null ? 'Save this draft before starting a trial.' : `Revision ${draftRevision}${draftReady ? ' · saved and valid' : ' · save and validate before testing'}`}</p>
        </div></div>
        <WorkflowParameterFields schema={draftParameters} values={draftRaw} errors={draftParsed.errors}
          onChange={(name, value) => setDraftRaw((current) => updateParameterInput(current, name, value))} label="Trial parameters" />
        <div className="workflow-runtime-actions">
          <button type="button" className="primary" disabled={!canTrial} onClick={() => void runTrial()}>{busy ? 'Working…' : 'Start trial'}</button>
          <button type="button" disabled={!canPublish} onClick={() => void publishVersion()}>Publish version</button>
          {canStop ? <button type="button" className="workflow-runtime-stop" disabled={stopBusy} onClick={() => void requestStop()}>{stopBusy ? 'Stopping…' : 'Stop workflow'}</button>
            : active ? <span className="workflow-runtime-locked" role="status">This workflow remains locked because cleanup could not be confirmed.</span> : null}
        </div>
        {draftReady ? null : <p className="workflow-muted">Trial and publication require the current saved revision, a clean editor, and valid Main checks.</p>}
      </section>

      <section className="workflow-runtime-column">
        <div className="workflow-section-heading"><div><h3>Published versions</h3><p>Each run is pinned to the version selected here.</p></div>
          <button type="button" className="workflow-refresh" disabled={loadingVersions} onClick={() => void refreshVersions()}>{loadingVersions ? 'Loading…' : 'Refresh'}</button>
        </div>
        {versions.length === 0 ? <p className="workflow-muted">No immutable versions have been published.</p> : <>
          <label className="workflow-version-picker">Version<select value={selectedVersion?.version ?? ''}
            onChange={(event) => setSelectedVersionNumber(Number(event.target.value))}>
            {versions.map((version) => <option key={version.version} value={version.version}>Version {version.version} · {new Date(version.createdAt).toLocaleDateString()}</option>)}
          </select></label>
          {selectedVersion ? <>
            <p className="workflow-version-digest">Workflow <code>{selectedVersion.workflowDigest.slice(0, 16)}</code> · trial {selectedVersion.testRunId}</p>
            <WorkflowParameterFields schema={selectedVersion.parameters} values={executionRaw} errors={executionParsed.errors}
              onChange={(name, value) => setExecutionRaw((current) => updateParameterInput(current, name, value))} label={`Version ${selectedVersion.version} parameters`} />
            <div className="workflow-runtime-actions">
              <button type="button" className="primary" disabled={!runtimeAvailable || !executionParsed.values || busy || active}
                onClick={() => void runPublishedVersion()}>{active ? 'Workflow active' : `Run version ${selectedVersion.version}`}</button>
            </div>
          </> : null}
        </>}
      </section>
    </div>

    {displayedRun ? <WorkflowRunDetails run={displayedRun} /> : <p className="workflow-muted">Run results will appear here after a real trial or published workflow run.</p>}
  </section>;
}

function TypeMapEditor({ label, values, onChange }: {
  label: string;
  values: Readonly<Record<string, WorkflowValueType>>;
  onChange(values: Readonly<Record<string, WorkflowValueType>>): void;
}) {
  const add = (): void => onChange({ ...values, [nextName(values, label === 'Parameters' ? 'input' : 'output')]: 'string' });
  const updateName = (oldName: string, name: string): void => {
    const next = { ...values };
    const type = next[oldName];
    delete next[oldName];
    next[name] = type ?? 'string';
    onChange(next);
  };
  const remove = (name: string): void => {
    const next = { ...values };
    delete next[name];
    onChange(next);
  };

  return <div className="workflow-type-map">
    <div className="workflow-type-map-heading"><h3>{label}</h3><button type="button" onClick={add}>Add {label === 'Parameters' ? 'input' : 'output'}</button></div>
    {Object.entries(values).length === 0 ? <p className="workflow-muted">No {label.toLocaleLowerCase()} declared.</p> : null}
    {Object.entries(values).map(([name, type]) => <div className="workflow-map-row" key={name}>
      <label><span>Name</span><input aria-label={`${label} name`} value={name} onChange={(event) => updateName(name, event.target.value)} /></label>
      <label><span>Type</span><select aria-label={`${label} type`} value={type} onChange={(event) => onChange({ ...values, [name]: event.target.value as WorkflowValueType })}>
        {VALUE_TYPES.map((valueType) => <option key={valueType} value={valueType}>{valueType}</option>)}
      </select></label>
      <button type="button" className="workflow-icon-button" aria-label={`Remove ${label.toLocaleLowerCase()} ${name}`} onClick={() => remove(name)}>Remove</button>
    </div>)}
  </div>;
}

function StepList({ path, depth, steps, parameters, outputs, capabilities, issues, setFieldError, onChange, loopScopes = [] }: {
  path: string;
  depth: number;
  steps: readonly WorkflowStep[];
  parameters: Readonly<Record<string, WorkflowValueType>>;
  outputs: Readonly<Record<string, WorkflowValueType>>;
  capabilities: WorkflowCapabilityRegistry;
  issues: readonly WorkflowValidationIssue[];
  setFieldError(key: string, value: string | null): void;
  onChange(steps: readonly WorkflowStep[]): void;
  loopScopes?: readonly WorkflowLoopScope[];
}) {
  const [kindToAdd, setKindToAdd] = useState<WorkflowStep['kind']>('wait');
  const allowedKinds = depth === 0 ? STEP_KINDS : STEP_KINDS.filter((kind) => kind !== 'output');
  const updateAt = (index: number, next: WorkflowStep): void => {
    const updated = [...steps];
    updated[index] = next;
    onChange(updated);
  };
  const removeAt = (index: number): void => onChange(steps.filter((_step, item) => item !== index));
  const add = (): void => onChange([...steps, defaultStep(kindToAdd)]);

  return <div className="workflow-step-list" data-depth={depth}>
    {steps.length === 0 ? <p className="workflow-muted">No steps in this branch.</p> : null}
    {steps.map((step, index) => {
      const stepPath = `${path}[${index}]`;
      return <StepEditor key={step.id} step={step} path={stepPath} depth={depth} parameters={parameters} outputs={outputs}
        capabilities={capabilities} issues={issuesForPath(issues, stepPath)} loopScopes={loopScopes} setFieldError={setFieldError}
        onChange={(updated) => updateAt(index, updated)} onRemove={() => removeAt(index)} />;
    })}
    {depth <= 8 ? <div className="workflow-add-step">
      <label><span className="sr-only">New step type</span><select aria-label="New step type" value={kindToAdd}
        onChange={(event) => setKindToAdd(event.target.value as WorkflowStep['kind'])}>
        {allowedKinds.map((kind) => <option key={kind} value={kind}>{stepLabel(kind)}</option>)}
      </select></label>
      <button type="button" onClick={add}>Add step</button>
    </div> : <p className="workflow-muted">The maximum nesting depth has been reached.</p>}
  </div>;
}

function stepLabel(kind: WorkflowStep['kind']): string {
  const labels: Record<WorkflowStep['kind'], string> = {
    observe: 'Observe capability', action: 'Action capability', wait: 'Wait', confirm: 'Ask for confirmation',
    verify: 'Verify condition', condition: 'Condition branch', loop: 'Repeat steps', foreach: 'For each item', try: 'Try / recover', output: 'Set output',
  };
  return labels[kind];
}

function StepEditor({ step, path, depth, parameters, outputs, capabilities, issues, setFieldError, onChange, onRemove, loopScopes = [] }: {
  step: WorkflowStep;
  path: string;
  depth: number;
  parameters: Readonly<Record<string, WorkflowValueType>>;
  outputs: Readonly<Record<string, WorkflowValueType>>;
  capabilities: WorkflowCapabilityRegistry;
  issues: readonly WorkflowValidationIssue[];
  setFieldError(key: string, value: string | null): void;
  onChange(step: WorkflowStep): void;
  onRemove(): void;
  loopScopes?: readonly WorkflowLoopScope[];
}) {
  const updateKind = (kind: WorkflowStep['kind']): void => onChange({ ...defaultStep(kind), id: step.id } as WorkflowStep);
  const title = <div className="workflow-step-heading">
    <span className="workflow-step-kind">{stepLabel(step.kind)}</span>
    <label><span>Step ID</span><input value={step.id} onChange={(event) => onChange({ ...step, id: event.target.value } as WorkflowStep)} /></label>
    <label><span>Type</span><select value={step.kind} onChange={(event) => updateKind(event.target.value as WorkflowStep['kind'])}>
      {STEP_KINDS.filter((kind) => depth === 0 || kind !== 'output').map((kind) => <option key={kind} value={kind}>{stepLabel(kind)}</option>)}
    </select></label>
    <button type="button" className="workflow-icon-button" onClick={onRemove}>Remove step</button>
  </div>;
  const stepIssues = <IssueList issues={issues} />;

  if (step.kind === 'observe' || step.kind === 'action') {
    const available = Object.values(capabilities).filter((capability) => capability.kind === step.kind);
    const known = capabilities[step.capability];
    return <article className="workflow-step-card">
      {title}
      <label className="workflow-field"><span>Host capability</span>{available.length > 0 ? <select value={step.capability}
        onChange={(event) => {
          const capability = capabilities[event.target.value];
          const args = capability?.id === 'run_scoped_task' ? {
            objective: { kind: 'literal' as const, value: '' },
            scope: { kind: 'literal' as const, value: { application: '', targets: [{ control: '' }], no_unrelated_controls: true } },
          } : capability ? Object.fromEntries(Object.entries(capability.inputs).map(([key]) => [key, emptyArgument()])) : {};
          onChange({ ...step, capability: event.target.value, arguments: args });
        }}>
        <option value="">Choose a registered capability</option>
        {available.map((capability) => <option key={capability.id} value={capability.id}>{CAPABILITY_LABELS[capability.id] ?? capability.id}</option>)}
        {step.capability && !known ? <option value={step.capability}>{step.capability} (unregistered)</option> : null}
      </select> : <input value={step.capability} placeholder="No registered capabilities yet" onChange={(event) => onChange({ ...step, capability: event.target.value })} />}</label>
      {step.capability === 'run_scoped_task' ? <p className="workflow-muted">Runs one goal in the authorized window. Choose a model in Tasks, authorize the window in Workspace, select Execute, and name the application and one allowed control in the scope. Review the goal when prompted. A trial runs the actual task.</p> : null}
      {known ? <ArgumentMapEditor path={`${path}.arguments`} values={step.arguments} fixedTypes={known.inputs}
        parameters={parameters} loopScopes={loopScopes} setFieldError={setFieldError} onChange={(args) => onChange({ ...step, arguments: args })} />
        : <ArgumentMapEditor path={`${path}.arguments`} values={step.arguments} parameters={parameters}
          loopScopes={loopScopes} setFieldError={setFieldError} onChange={(args) => onChange({ ...step, arguments: args })} />}
      {stepIssues}
    </article>;
  }

  if (step.kind === 'wait') return <article className="workflow-step-card">
    {title}<label className="workflow-field"><span>Duration (ms)</span><input type="number" min={1} max={60_000} value={step.durationMs}
      onChange={(event) => onChange({ ...step, durationMs: Number(event.target.value) })} /></label>{stepIssues}
  </article>;

  if (step.kind === 'confirm') return <article className="workflow-step-card">
    {title}<label className="workflow-field"><span>Confirmation prompt</span><textarea rows={2} value={step.prompt}
      onChange={(event) => onChange({ ...step, prompt: event.target.value })} /></label>
    <ArgumentMapEditor path={`${path}.context`} values={step.context} parameters={parameters}
      loopScopes={loopScopes} setFieldError={setFieldError} onChange={(context) => onChange({ ...step, context })} />{stepIssues}
  </article>;

  if (step.kind === 'verify') return <article className="workflow-step-card">
    {title}<PredicateEditor path={`${path}.predicate`} predicate={step.predicate} parameters={parameters}
      loopScopes={loopScopes} setFieldError={setFieldError} onChange={(predicate) => onChange({ ...step, predicate })} />{stepIssues}
  </article>;

  if (step.kind === 'condition') return <article className="workflow-step-card">
    {title}<PredicateEditor path={`${path}.predicate`} predicate={step.predicate} parameters={parameters}
      loopScopes={loopScopes} setFieldError={setFieldError} onChange={(predicate) => onChange({ ...step, predicate })} />
    <div className="workflow-branch-grid">
      <fieldset><legend>When true</legend><StepList path={`${path}.then`} depth={depth + 1} steps={step.then}
        parameters={parameters} outputs={outputs} capabilities={capabilities} issues={issues} loopScopes={loopScopes} setFieldError={setFieldError}
        onChange={(then) => onChange({ ...step, then })} /></fieldset>
      <fieldset><legend>When false</legend><StepList path={`${path}.else`} depth={depth + 1} steps={step.else}
        parameters={parameters} outputs={outputs} capabilities={capabilities} issues={issues} loopScopes={loopScopes} setFieldError={setFieldError}
        onChange={(otherwise) => onChange({ ...step, else: otherwise })} /></fieldset>
    </div>
    <label className="workflow-field"><span>When result is unknown, wait (ms)</span><input type="number" min={1} max={60_000}
      value={step.onUnknown.durationMs} onChange={(event) => onChange({ ...step, onUnknown: { kind: 'wait', durationMs: Number(event.target.value) } })} /></label>
    {stepIssues}
  </article>;

  if (step.kind === 'loop') return <article className="workflow-step-card">
    {title}<label className="workflow-field"><span>Iterations</span><input type="number" min={1} max={100} value={step.iterations}
      onChange={(event) => onChange({ ...step, iterations: Number(event.target.value) })} /></label>
    <fieldset className="workflow-loop-body"><legend>Repeated steps</legend><StepList path={`${path}.steps`} depth={depth + 1} steps={step.steps}
      parameters={parameters} outputs={outputs} capabilities={capabilities} issues={issues} loopScopes={loopScopes} setFieldError={setFieldError}
      onChange={(steps) => onChange({ ...step, steps })} /></fieldset>{stepIssues}
  </article>;

  if (step.kind === 'foreach') return <article className="workflow-step-card">
    {title}
    <ArgumentEditor path={`${path}.items`} label="Items dataset" argument={step.items} expectedType="json"
      parameters={parameters} loopScopes={loopScopes} setFieldError={setFieldError}
      onChange={(items) => onChange({ ...step, items })} />
    <div className="workflow-foreach-limits">
      <label className="workflow-field"><span>Item type</span><select value={step.itemType}
        onChange={(event) => onChange({ ...step, itemType: event.target.value as WorkflowValueType })}>
        {VALUE_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
      </select></label>
      <label className="workflow-field"><span>Maximum items</span><input type="number" min={1} max={100} step={1}
        value={step.maxItems} onChange={(event) => onChange({ ...step, maxItems: Number(event.target.value) })} /></label>
    </div>
    <p className="workflow-muted">Items must resolve to a JSON array within this bound. Every item is type-checked before the body runs.</p>
    <fieldset className="workflow-foreach-body"><legend>For each item</legend><StepList path={`${path}.steps`} depth={depth + 1} steps={step.steps}
      parameters={parameters} outputs={outputs} capabilities={capabilities} issues={issues}
      loopScopes={[...loopScopes, { stepId: step.id, itemType: step.itemType }]} setFieldError={setFieldError}
      onChange={(steps) => onChange({ ...step, steps })} /></fieldset>{stepIssues}
  </article>;

  if (step.kind === 'try') return <article className="workflow-step-card">
    {title}<p className="workflow-muted">The fallback runs once only after a known failed step. Unknown, cancelled, waiting, and budget-exhausted outcomes stop the run without replay.</p>
    <div className="workflow-branch-grid">
      <fieldset><legend>Try steps</legend><StepList path={`${path}.steps`} depth={depth + 1} steps={step.steps}
        parameters={parameters} outputs={outputs} capabilities={capabilities} issues={issues} loopScopes={loopScopes} setFieldError={setFieldError}
        onChange={(steps) => onChange({ ...step, steps })} /></fieldset>
      <fieldset><legend>On failure</legend><StepList path={`${path}.onFailure`} depth={depth + 1} steps={step.onFailure}
        parameters={parameters} outputs={outputs} capabilities={capabilities} issues={issues} loopScopes={loopScopes} setFieldError={setFieldError}
        onChange={(onFailure) => onChange({ ...step, onFailure })} /></fieldset>
    </div>{stepIssues}
  </article>;

  if (step.kind !== 'output') return <article className="workflow-step-card">
    {title}<p className="workflow-error" role="alert">This step kind is not supported by the editor.</p>
  </article>;

  return <article className="workflow-step-card">
    {title}<label className="workflow-field"><span>Output name</span><select value={step.name} onChange={(event) => onChange({ ...step, name: event.target.value })}>
      <option value={step.name}>{step.name || 'Choose an output'}</option>
      {Object.keys(outputs).filter((name) => name !== step.name).map((name) => <option key={name} value={name}>{name}</option>)}
    </select></label>
    <ArgumentEditor path={`${path}.value`} label="Output value" argument={step.value} parameters={parameters}
      loopScopes={loopScopes} setFieldError={setFieldError} onChange={(value) => onChange({ ...step, value })} />{stepIssues}
  </article>;
}

function PredicateEditor({ path, predicate, parameters, setFieldError, onChange, loopScopes = [] }: {
  path: string;
  predicate: WorkflowPredicate;
  parameters: Readonly<Record<string, WorkflowValueType>>;
  setFieldError(key: string, value: string | null): void;
  onChange(predicate: WorkflowPredicate): void;
  loopScopes?: readonly WorkflowLoopScope[];
}) {
  return <fieldset className="workflow-predicate"><legend>Equals check</legend>
    <ArgumentEditor path={`${path}.left`} label="Left value" argument={predicate.left} parameters={parameters} loopScopes={loopScopes}
      setFieldError={setFieldError} onChange={(left) => onChange({ ...predicate, left })} />
    <ArgumentEditor path={`${path}.right`} label="Right value" argument={predicate.right} parameters={parameters} loopScopes={loopScopes}
      setFieldError={setFieldError} onChange={(right) => onChange({ ...predicate, right })} />
  </fieldset>;
}

function ArgumentMapEditor({ path, values, fixedTypes, parameters, setFieldError, onChange, loopScopes = [] }: {
  path: string;
  values: Readonly<Record<string, WorkflowArgument>>;
  fixedTypes?: Readonly<Record<string, WorkflowValueType>>;
  parameters: Readonly<Record<string, WorkflowValueType>>;
  setFieldError(key: string, value: string | null): void;
  onChange(values: Readonly<Record<string, WorkflowArgument>>): void;
  loopScopes?: readonly WorkflowLoopScope[];
}) {
  const add = (): void => onChange({ ...values, [nextName(values, 'value')]: emptyArgument() });
  const remove = (name: string): void => {
    const next = { ...values };
    delete next[name];
    onChange(next);
  };
  const rename = (before: string, after: string): void => {
    const next = { ...values };
    const value = next[before];
    delete next[before];
    next[after] = value ?? emptyArgument();
    onChange(next);
  };

  return <div className="workflow-argument-map">
    <div className="workflow-type-map-heading"><h3>Arguments</h3>{!fixedTypes ? <button type="button" onClick={add}>Add argument</button> : null}</div>
    {fixedTypes ? Object.entries(fixedTypes).map(([name, expected]) => <ArgumentEditor key={name} path={`${path}.${name}`} label={name}
      argument={values[name] ?? emptyArgument()} expectedType={expected} parameters={parameters} loopScopes={loopScopes}
      setFieldError={setFieldError} onChange={(argument) => onChange({ ...values, [name]: argument })} />)
      : Object.entries(values).map(([name, argument]) => <div className="workflow-argument-row" key={name}>
        <label><span>Argument name</span><input value={name} onChange={(event) => rename(name, event.target.value)} /></label>
        <ArgumentEditor path={`${path}.${name}`} label={name} argument={argument} parameters={parameters} loopScopes={loopScopes}
          setFieldError={setFieldError} onChange={(next) => onChange({ ...values, [name]: next })} />
        <button type="button" className="workflow-icon-button" onClick={() => remove(name)}>Remove argument</button>
      </div>)}
    {Object.keys(values).length === 0 && !fixedTypes ? <p className="workflow-muted">No arguments.</p> : null}
  </div>;
}

function ArgumentEditor({ path, label, argument, expectedType, parameters, setFieldError, onChange, loopScopes = [] }: {
  path: string;
  label: string;
  argument: WorkflowArgument;
  expectedType?: WorkflowValueType;
  parameters: Readonly<Record<string, WorkflowValueType>>;
  setFieldError(key: string, value: string | null): void;
  onChange(argument: WorkflowArgument): void;
  loopScopes?: readonly WorkflowLoopScope[];
}) {
  const [jsonDraft, setJsonDraft] = useState(() => argument.kind === 'literal' ? JSON.stringify(argument.value, null, 2) ?? 'null' : '');
  const [localError, setLocalError] = useState<string | null>(null);
  const sourceKind = argument.kind === 'reference' ? argument.reference.kind : 'literal';
  const literalType: WorkflowValueType = argument.kind !== 'literal' ? 'string'
    : argument.value === null || typeof argument.value === 'object' ? 'json' : typeof argument.value as WorkflowValueType;
  const literalTargetId = `literal-${path.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const itemScopes = loopScopes.filter((scope) => expectedType === undefined || scope.itemType === expectedType);
  const indexScopes = expectedType === undefined || expectedType === 'number' ? loopScopes : [];
  const scopesFor = (kind: 'loopItem' | 'loopIndex'): readonly WorkflowLoopScope[] => kind === 'loopItem' ? itemScopes : indexScopes;
  const selectedLoopReference = argument.kind === 'reference'
    && (argument.reference.kind === 'loopItem' || argument.reference.kind === 'loopIndex')
    ? argument.reference
    : null;
  const selectedLoopScopes = selectedLoopReference ? scopesFor(selectedLoopReference.kind) : [];
  const selectedLoopScopeAvailable = selectedLoopReference !== null
    && selectedLoopScopes.some((scope) => scope.stepId === selectedLoopReference.stepId);

  const setError = (message: string | null): void => {
    setLocalError(message);
    setFieldError(path, message);
  };

  useEffect(() => {
    setJsonDraft(argument.kind === 'literal' ? JSON.stringify(argument.value, null, 2) ?? 'null' : '');
    setLocalError(null);
    setFieldError(path, null);
  }, [argument, path, setFieldError]);

  useEffect(() => () => setFieldError(path, null), [path, setFieldError]);
  const selectKind = (kind: string): void => {
    setError(null);
    if (kind === 'literal') onChange(emptyArgument());
    else if (kind === 'parameter') onChange({ kind: 'reference', reference: { kind, name: '' } });
    else if (kind === 'stepOutput') onChange({ kind: 'reference', reference: { kind, stepId: '' } });
    else if (kind === 'loopItem' || kind === 'loopIndex') {
      const scopes = scopesFor(kind);
      onChange({ kind: 'reference', reference: { kind, stepId: scopes[scopes.length - 1]?.stepId ?? '' } });
    }
  };
  const setLiteralType = (type: WorkflowValueType): void => {
    setError(null);
    const value: WorkflowJsonValue = type === 'string' ? '' : type === 'number' ? 0 : type === 'boolean' ? false : null;
    setJsonDraft(JSON.stringify(value, null, 2) ?? 'null');
    onChange({ kind: 'literal', value });
  };

  return <div className="workflow-argument-editor" data-path={path}>
    <label className="workflow-argument-label" htmlFor={literalTargetId}>{label}</label>
    <div className="workflow-argument-controls">
      <label><span>Value source</span><select value={sourceKind} onChange={(event) => selectKind(event.target.value)}>
        <option value="literal">Literal</option><option value="parameter">Parameter reference</option><option value="stepOutput">Earlier step output</option>
        {itemScopes.length > 0 ? <option value="loopItem">Foreach item</option> : null}
        {indexScopes.length > 0 ? <option value="loopIndex">Foreach index</option> : null}
        {selectedLoopReference && !selectedLoopScopeAvailable
          ? <option value={selectedLoopReference.kind}>{selectedLoopReference.kind === 'loopItem' ? 'Foreach item (unavailable)' : 'Foreach index (unavailable)'}</option>
          : null}
      </select></label>
      {argument.kind === 'reference' && argument.reference.kind === 'parameter' ? <label><span>Parameter name</span><input id={literalTargetId}
        value={argument.reference.name} list={`${literalTargetId}-parameters`}
        onChange={(event) => onChange({ kind: 'reference', reference: { kind: 'parameter', name: event.target.value } })} />
        <datalist id={`${literalTargetId}-parameters`}>{Object.keys(parameters).map((name) => <option key={name} value={name} />)}</datalist>
      </label> : argument.kind === 'reference' && argument.reference.kind === 'stepOutput' ? <label><span>Earlier step ID</span><input id={literalTargetId}
        value={argument.reference.stepId}
        onChange={(event) => onChange({ kind: 'reference', reference: { kind: 'stepOutput', stepId: event.target.value } })} />
      </label> : selectedLoopReference ? <label>
        <span>{selectedLoopReference.kind === 'loopItem' ? 'Foreach item from' : 'Foreach index from'}</span>
        <select id={literalTargetId} value={selectedLoopReference.stepId} onChange={(event) => onChange({
          kind: 'reference', reference: { kind: selectedLoopReference.kind, stepId: event.target.value },
        })}>
          {!selectedLoopScopeAvailable
            ? <option value={selectedLoopReference.stepId}>{selectedLoopReference.stepId || 'Unavailable loop scope'}</option> : null}
          {selectedLoopScopes.map((scope, index) => <option key={scope.stepId} value={scope.stepId}>
            {scope.stepId}{index === selectedLoopScopes.length - 1 ? ' · nearest' : ''}
          </option>)}
        </select>
      </label> : <>
        <label><span>Literal type</span><select value={literalType} disabled={expectedType !== undefined}
          onChange={(event) => setLiteralType(event.target.value as WorkflowValueType)}>
          {(expectedType ? [expectedType] : VALUE_TYPES).map((type) => <option key={type} value={type}>{type}</option>)}
        </select></label>
        {literalType === 'boolean' ? <label><span>Value</span><select id={literalTargetId} value={String(argument.kind === 'literal' && argument.value === true)}
          onChange={(event) => { setError(null); onChange({ kind: 'literal', value: event.target.value === 'true' }); }}>
          <option value="true">true</option><option value="false">false</option>
        </select></label> : literalType === 'string' ? <label><span>Value</span><input id={literalTargetId} value={argument.kind === 'literal' && typeof argument.value === 'string' ? argument.value : ''}
          onChange={(event) => { setError(null); onChange({ kind: 'literal', value: event.target.value }); }} /></label>
          : literalType === 'number' ? <label><span>Value</span><input id={literalTargetId} type="number" value={argument.kind === 'literal' && typeof argument.value === 'number' ? String(argument.value) : ''}
            onChange={(event) => {
              const number = Number(event.target.value);
              if (event.target.value === '' || !Number.isFinite(number)) setError('Enter a finite number before saving.');
              else { setError(null); onChange({ kind: 'literal', value: number }); }
            }} /></label>
            : <label className="workflow-json-literal"><span>JSON value</span><textarea id={literalTargetId} rows={2} value={jsonDraft}
              onChange={(event) => {
                setJsonDraft(event.target.value);
                try {
                  const value = JSON.parse(event.target.value) as WorkflowJsonValue;
                  setError(null);
                  onChange({ kind: 'literal', value });
                } catch { setError('Enter valid JSON. The last valid value remains in the draft.'); }
              }} /></label>}
      </>}
    </div>
    {expectedType ? <small className="workflow-expected-type">Expected {expectedType}</small> : null}
    {localError ? <small className="workflow-local-field-error" role="alert">{localError}</small> : null}
  </div>;
}
