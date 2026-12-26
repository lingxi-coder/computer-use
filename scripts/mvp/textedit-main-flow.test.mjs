import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  correlateTextEditFinalRead, createRootObservationTracker, isOwnedTextEditWindowConsent,
  markRootStopUnknown, projectOverwriteEffectConfirmation, rendererStopRequestSource, runTextEditMainFlow,
} from './textedit-main-flow.mjs';

const CATALOG_ID = 'a'.repeat(64);
const TASK_ID = 'TEXTEDIT-01';
const ROOT = { root_task_id: 'root-textedit-1', task_revision: 1, root_epoch: 9 };

test('Main projects only the exact Root-bound destructive overwrite confirmation', () => {
  const taskId = 'TEXTEDIT-11';
  const fileName = 'cu-mvp-textedit-11.txt';
  const prompt = {
    confirmation_id: 'conf-root-textedit-1-decision-11',
    root_task_id: ROOT.root_task_id,
    task_revision: ROOT.task_revision,
    kind: { kind: 'effect', action: {
      skill: 'ui.owned_document_overwrite', target_label: fileName,
      description: `Overwrite the named disposable file ${fileName}.`, effect_class: 'destructive',
    } },
  };
  assert.deepEqual(projectOverwriteEffectConfirmation(prompt, { ...ROOT, state: 'needs_input' }, taskId, 1234), {
    runtime_confirmation_id: prompt.confirmation_id,
    root_task_id: ROOT.root_task_id,
    task_revision: ROOT.task_revision,
    target_file_name: fileName,
    effect_class: 'destructive',
    response: 'approve',
    observed_at: 1234,
  });
  for (const malformed of [
    { ...prompt, root_task_id: 'another-root' },
    { ...prompt, task_revision: ROOT.task_revision + 1 },
    { ...prompt, confirmation_id: 'overwrite-textedit-11' },
    { ...prompt, kind: { ...prompt.kind, action: { ...prompt.kind.action, target_label: 'other.txt' } } },
    { ...prompt, kind: { ...prompt.kind, action: { ...prompt.kind.action, effect_class: 'reversible_edit' } } },
    { ...prompt, kind: { ...prompt.kind, action: { ...prompt.kind.action, description: 'Save document.' } } },
  ]) assert.equal(projectOverwriteEffectConfirmation(malformed, { ...ROOT, state: 'needs_input' }, taskId, 1234), null);
  assert.equal(projectOverwriteEffectConfirmation(prompt, { ...ROOT, state: 'needs_input' }, 'TEXTEDIT-01', 1234), null);
});

function publicCatalog() {
  const tasks = [];
  let index = 0;
  const add = (suite, task_id, seed, scope_family, scope_compatible, unsupported_reason = undefined) => {
    index += 1;
    tasks.push({
      catalog_id: CATALOG_ID,
      selector: index.toString(16).padStart(64, '0'),
      suite,
      task_id,
      seed: String(seed),
      scope_family,
      scope_compatible,
      ...(unsupported_reason ? { unsupported_reason } : {}),
    });
  };
  for (let id = 1; id <= 6; id += 1) {
    for (let seed = 1; seed <= 5; seed += 1) add('fixture', `SET-${String(id).padStart(2, '0')}`, seed, 'control', true);
  }
  for (let id = 1; id <= 7; id += 1) {
    for (let seed = 1; seed <= 5; seed += 1) add('fixture', `FORM-${String(id).padStart(2, '0')}`, seed, 'form', true);
  }
  for (let id = 1; id <= 4; id += 1) {
    for (let seed = 1; seed <= 5; seed += 1) add('fixture', `LIST-${String(id).padStart(2, '0')}`, seed, 'list', true);
  }
  for (let id = 1; id <= 3; id += 1) {
    for (let seed = 1; seed <= 5; seed += 1) add('fixture', `MODAL-${String(id).padStart(2, '0')}`, seed, 'modal', true);
  }
  for (let id = 1; id <= 20; id += 1) {
    const supported = id <= 10;
    add('textedit', `TEXTEDIT-${String(id).padStart(2, '0')}`, 1, 'textedit', supported,
      supported ? undefined : 'textedit_scope_not_supported');
  }
  return { status: { state: 'available' }, tasks };
}

const OPENAI_ROUTE = {
  preset_id: 'openai-chatgpt', protocol: 'open_ai_responses',
  base_url: 'https://chatgpt.com/backend-api/codex', max_output_tokens: 2048,
  provider_id: { open_ai_compatible: { name: 'openai-chatgpt' } },
};
const MODELS = [{ id: 'gpt-6-luna', selectable: true }];
const SETTINGS = {
  providers: [{ id: 'openai-chatgpt', auth: 'openai_oauth', route: OPENAI_ROUTE, models: MODELS }],
  connections: [{ id: 'connection-1', provider_id: 'openai-chatgpt', storage: 'keychain',
    models: MODELS, available: true, purposes: ['s2_planning', 's1_teacher'] }],
  selected: { connection_id: 'connection-1', model: 'gpt-6-luna' },
  keychain_available: true, can_configure: true, busy: false, reason: null,
};
const MODEL_AUTHORIZATION = {
  phase: 'authorized', planning_available: true, credential_kind: 'openai_oauth', storage: 'keychain',
  authorized_purposes: ['s2_planning', 's1_teacher'],
  route: { ...OPENAI_ROUTE, model: 'gpt-6-luna' },
};

const OBJECTIVE = 'Save the frozen TextEdit document through the ordinary application task.';
const OBJECTIVE_SHA256 = createHash('sha256').update(OBJECTIVE, 'utf8').digest('hex');

function sourceProjection({ rootState = 'completed', pid = 333, epoch = 3, sequence = 2,
  observed = 200, validUntil = 1500, snapshot = 'snapshot-reopened', mode = 'execute' } = {}) {
  const target = {
    app: 'com.apple.TextEdit', pid, window_id: 'window-reopened', session_epoch: epoch,
    structure_sequence: sequence, observed_ms: observed, valid_until_ms: validUntil, snapshot_id: snapshot,
  };
  return {
    mode,
    stop_status: 'not_stopped',
    revision: 10,
    root: { ...ROOT, state: rootState },
    capabilities: { identity: { session_epoch: epoch } },
    observation: { observed_target: target },
    pending_confirmation: null,
  };
}

function nativeAuthorizationFor(projection, nowUnixMs = Date.now(), candidateOverrides = {}) {
  const target = projection?.observation?.observed_target;
  if (!target) return {
    phase: 'observing', candidate: null, candidate_domain: null, authorized: null, authorized_domain: null,
  };
  return {
    phase: 'observing',
    candidate_domain: 'foreground_native',
    candidate: {
      app: target.app, pid: target.pid, window_id: target.window_id, snapshot_id: target.snapshot_id,
      expires_unix_ms: nowUnixMs + (target.valid_until_ms - target.observed_ms),
      ...candidateOverrides,
    },
    authorized: null,
  };
}

function completedAuditBundle(overrides = {}) {
  const source = {
    registration_id: 'registration-reopened',
    process: { pid: 333, start_seconds: 100, start_micros: 1 },
    identity_boundary: { namespace: 'namespace-reopened', generation: 1 },
    snapshot_id: 'snapshot-reopened', source_sequence: 2,
    observed_ms: 200, valid_until_ms: 1500, clock_domain: 'macos/3/wall',
    value_sha256: 'c'.repeat(64), value_byte_count: 38,
  };
  const event = {
    version: 1, root_task_id: ROOT.root_task_id, task_revision: ROOT.task_revision,
    root_epoch: ROOT.root_epoch, transition_id: 'transition-1', save_attempt_id: 'save-attempt-1',
    edit_intent_id: 'edit-intent-1', commit_intent_id: 'commit-intent-1',
    effect_result_id: 'effect-root-textedit-1', effect_revision: 1,
    session_epoch: 3, source,
    value_observed_ms: 210, verified_ms: 220, max_age_ms: 1300,
    reopen_boundary_ms: 180, receiver: {
      window_id: 'window-reopened', window_object_ref: 'window-ref', actual_object_ref: 'object-ref',
      value_readback: { sha256: source.value_sha256, utf8_byte_count: source.value_byte_count, observed_ms: 210 },
    },
  };
  const effect = {
    result_id: event.effect_result_id, revision: 1, root_task_id: ROOT.root_task_id,
    attempt_id: event.save_attempt_id, intent_id: event.edit_intent_id,
    predicate: 'goal.required@1', target: 'textedit-document', status: 'satisfied',
    evidence_group: ['snapshot-untitled', 'snapshot-edited', 'snapshot-saved',
      'snapshot-promoted', 'snapshot-reopened', 'transition-1'], input_span: { from_ms: 100, to_ms: 150 },
    observed_ms: 210, confirmation_scope: 'ui_revisit', causality: 'unknown',
  };
  return {
    version: 1,
    kind: 'owned_first_save_audit_bundle',
    schema_version: 13,
    root_id: ROOT.root_task_id,
    root: { root_id: ROOT.root_task_id, state: 'completed',
      task_revision: ROOT.task_revision, root_epoch: ROOT.root_epoch, projection_valid: true },
    first_save_attempts: [],
    transitions: [{
      transition_id: 'transition-1', root_id: ROOT.root_task_id,
      save_attempt_id: 'save-attempt-1', task_revision: ROOT.task_revision,
      root_epoch: ROOT.root_epoch, state: 'completed', created_ms: 160, deadline_ms: 2000,
      failure_present: false, projection_valid: true, origin: {},
      challenge: { old_source_namespace: 'namespace-before-reopen' },
      completion: { new_device_session_epoch: 3,
        new_registration: { pid: 333, start_seconds: 100, start_micros: 1 } },
    }],
    effect_results: [effect],
    verified_events: [{ seq: 5, at_ms: 220, root_id: ROOT.root_task_id,
      kind: 'owned_first_save_revisit_verified', event, projection_valid: true }],
    limits: { first_save_attempts_overflow: false, transitions_overflow: false,
      effect_results_overflow: false, effect_rows_invalid: 0, verified_events_overflow: false },
    ...overrides,
  };
}

function makePort(options = {}) {
  const calls = [];
  const catalog = options.catalog ?? publicCatalog();
  let phase = 'initial';
  let projection = {
    mode: 'observe', stop_status: 'not_stopped', root: null, pending_confirmation: null,
  };
  const snapshot = () => structuredClone(projection);
  const port = {
    calls,
    async readProjection() {
      calls.push('snapshot');
      return snapshot();
    },
    async nativeAuthorization() {
      const nowUnixMs = Date.now();
      const target = projection?.observation?.observed_target;
      return nativeAuthorizationFor(projection, nowUnixMs, target && options.expiredNativeCandidate
        ? { expires_unix_ms: nowUnixMs - 1 }
        : {});
    },
    async providerSettings() { calls.push('providerSettings'); return structuredClone(SETTINGS); },
    async modelAuthorization() { calls.push('modelAuthorization'); return structuredClone(MODEL_AUTHORIZATION); },
    async selectTaskModel(value) { calls.push(['selectTaskModel', value]); },
    async configureProvider(value) { calls.push(['configureProvider', value]); },
    async frozenTaskCatalog() { calls.push('frozenTaskCatalog'); return structuredClone(catalog); },
    async createFrozenTask(value) {
      calls.push(['createFrozenTask', value]);
      phase = 'admission';
      const root = { ...ROOT, state: 'awaiting_confirmation' };
      if (options.wrongRoot) root.root_task_id = 'other-root';
      projection = {
        mode: 'observe', stop_status: 'not_stopped', root,
        pending_confirmation: {
          confirmation_id: 'confirmation-1', root_task_id: options.wrongRoot ? ROOT.root_task_id : root.root_task_id,
          task_revision: 1,
          kind: { kind: 'goal', goal: { app: 'TextEdit', user_text: OBJECTIVE } },
        },
      };
    },
    async confirm(id, approved) {
      calls.push(['confirm', id, approved]);
      if (approved) {
        phase = 'ready';
        projection = {
          ...sourceProjection({ rootState: 'ready', pid: 222, epoch: 2, sequence: 1,
            observed: 100, validUntil: 1400, snapshot: 'snapshot-initial', mode: 'observe' }),
          root: { ...ROOT, state: 'ready' },
        };
      }
    },
    async setMode(mode) {
      calls.push(['setMode', mode]);
      phase = 'executing';
      projection = sourceProjection({ rootState: 'running', pid: 222, epoch: 2, sequence: 1,
        observed: 100, validUntil: 1400, snapshot: 'snapshot-initial', mode: 'execute' });
    },
    async exportEvidence(root) {
      calls.push(['exportEvidence', root.root_task_id]);
      if (options.audit) return structuredClone({
        hostEvidence: { scope: { root_id: ROOT.root_task_id }, root: {
          task_revision: ROOT.task_revision,
          frozen_profile: { catalog_id: CATALOG_ID, selector: identity.selector,
            suite: 'textedit', task_id: TASK_ID, seed: 1 },
        } },
        ...options.audit,
      });
      return {
        bundle: completedAuditBundle(options.auditBundleOverrides),
        hostEvidence: { scope: { root_id: ROOT.root_task_id }, root: {
          task_revision: ROOT.task_revision,
          frozen_profile: { catalog_id: CATALOG_ID, selector: identity.selector,
            suite: 'textedit', task_id: TASK_ID, seed: 1 },
        } },
        hostLedgerPath: 'host-ledger-evidence.json',
        ownedFirstSavePath: 'owned-first-save-evidence.json',
        ownedProcesses: [222, 333],
        supervisorTempDirectories: ['/tmp/cuAAAAAA'],
      };
    },
    async requestStop(root) {
      calls.push(['stop', root.root_task_id, root.state]);
      if (options.rendererStop) {
        const stopListeners = new Set();
        const projectionListeners = new Set();
        const desktop = {
          snapshot: async () => snapshot(),
          onStopStatus(listener) {
            stopListeners.add(listener);
            return () => stopListeners.delete(listener);
          },
          onProjection(listener) {
            projectionListeners.add(listener);
            return () => projectionListeners.delete(listener);
          },
          stop() {
            for (const listener of stopListeners) listener('confirmed');
            projection = { ...snapshot(), revision: (projection.revision ?? 0) + 1,
              stop_status: 'stopped_confirmed', cleanup: 'released' };
            for (const listener of projectionListeners) listener(snapshot());
            return Promise.resolve();
          },
        };
        const rendererStop = await runInNewContext(rendererStopRequestSource(root, 200), {
          setTimeout, clearTimeout, Promise, Error, window: { desktop },
        });
        return { status: rendererStop.status,
          root_task_id: root.root_task_id, task_revision: root.task_revision };
      }
      return { status: options.stopStatus ?? 'confirmed', root_task_id: root.root_task_id, task_revision: root.task_revision };
    },
  };
  Object.defineProperty(port, 'phase', { get: () => phase });
  const readProjection = port.readProjection.bind(port);
  port.readProjection = async () => {
    const result = await readProjection();
    if (phase === 'executing') {
      phase = 'terminal';
      projection = sourceProjection();
      return sourceProjection({ rootState: 'running', pid: 222, epoch: 2, sequence: 1,
        observed: 100, validUntil: 1400, snapshot: 'snapshot-initial', mode: 'execute' });
    }
    return result;
  };
  return port;
}

const identity = { suite: 'textedit', task_id: TASK_ID, seed: 1, catalog_id: CATALOG_ID,
  selector: publicCatalog().tasks.find(task => task.task_id === TASK_ID).selector };
const fast = { pollIntervalMs: 1, sleep: async () => {} };

test('normal Main flow uses saved-model, public catalog, frozen selection, confirmation, Execute and Stop IPC in order', async () => {
  const port = makePort();
  const result = await runTextEditMainFlow(port, identity, fast);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.selection, identity);
  assert.deepEqual(result.goal_confirmation, {
    received: true, accepted: true, root_task_id: ROOT.root_task_id,
    task_revision: ROOT.task_revision, objective_sha256: OBJECTIVE_SHA256,
  });
  assert.deepEqual(result.root, { ...ROOT, state: 'completed' });
  assert.equal(result.final_current_ui.source.app, 'com.apple.TextEdit');
  assert.equal(result.final_current_ui.source.source_namespace, 'namespace-reopened');
  assert.deepEqual(result.stop, { status: 'confirmed', confirmed: true,
    root_task_id: ROOT.root_task_id, root_task_revision: ROOT.task_revision });
  const create = port.calls.find(call => Array.isArray(call) && call[0] === 'createFrozenTask');
  assert.deepEqual(create[1], { catalog_id: identity.catalog_id, selector: identity.selector });
  assert.deepEqual(port.calls.filter(call => Array.isArray(call) && call[0] === 'confirm'),
    [['confirm', 'confirmation-1', true]]);
  assert.deepEqual(port.calls.filter(call => Array.isArray(call) && ['selectTaskModel', 'setMode', 'stop'].includes(call[0]))
    .map(call => call[0]), ['selectTaskModel', 'setMode', 'stop']);
});

test('completed flow passes its latest Root state through the actual renderer Stop binding', async () => {
  const port = makePort({ rendererStop: true });
  const result = await runTextEditMainFlow(port, identity, fast);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.root, { ...ROOT, state: 'completed' });
  assert.deepEqual(result.stop, { status: 'confirmed', confirmed: true,
    root_task_id: ROOT.root_task_id, root_task_revision: ROOT.task_revision });
  assert.deepEqual(port.calls.filter(call => Array.isArray(call) && call[0] === 'stop'),
    [['stop', ROOT.root_task_id, 'completed']]);
});

test('a harness timeout before the flow returns retains its admitted Root and unknown Stop', async () => {
  const result = {
    status: 'running', root: null,
    stop: { status: 'not_requested', confirmed: false, root_task_id: null, root_task_revision: null },
  };
  let resolveObserved;
  const observedPromise = new Promise(resolve => { resolveObserved = resolve; });
  const tracker = createRootObservationTracker(observedRoot => {
    result.root = observedRoot;
    resolveObserved(observedRoot);
  });
  const port = makePort();
  port.onRootObserved = observedRoot => assert.equal(tracker.observe(observedRoot), true);
  port.nativeAuthorization = () => new Promise(() => {});
  const flowPromise = runTextEditMainFlow(port, identity, { ...fast, admissionTimeoutMs: 60_000 });

  let admissionGuard;
  const admittedRoot = await Promise.race([
    observedPromise,
    new Promise((_, reject) => {
      admissionGuard = setTimeout(() => reject(new Error('fake Root admission timed out')), 1_000);
    }),
  ]);
  clearTimeout(admissionGuard);
  assert.deepEqual(admittedRoot, { ...ROOT, state: 'awaiting_confirmation' });
  assert.deepEqual(tracker.firstIdentity, ROOT);
  assert.deepEqual(result.root, admittedRoot);

  const syntheticDeadlineResult = await new Promise(resolve => setTimeout(() => {
    result.status = 'failed';
    result.failure_step = 'task_timeout';
    result.rejection_reason = 'normal_main_harness_failed';
    markRootStopUnknown(result);
    resolve(structuredClone(result));
  }, 5));
  assert.equal(syntheticDeadlineResult.status, 'failed');
  assert.deepEqual(syntheticDeadlineResult.root, admittedRoot);
  assert.deepEqual(syntheticDeadlineResult.stop, {
    status: 'unknown', confirmed: false,
    root_task_id: ROOT.root_task_id, root_task_revision: ROOT.task_revision,
  });
  assert.equal(await Promise.race([flowPromise.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 5))]), false,
    'the result is captured while the product flow remains pending');

  assert.equal(tracker.observe({ ...admittedRoot, root_task_id: 'other-root' }), false);
  assert.deepEqual(result.root, admittedRoot, 'a second Root cannot replace this run’s first identity');
});

test('missing frozen catalog is rejected before task creation', async () => {
  const port = makePort({ catalog: { status: { state: 'unavailable' }, tasks: [] } });
  const result = await runTextEditMainFlow(port, identity, fast);
  assert.equal(result.status, 'rejected');
  assert.equal(result.failure_step, 'catalog');
  assert.equal(port.calls.some(call => Array.isArray(call) && call[0] === 'createFrozenTask'), false);
});

test('a Goal bound to a different Root is rejected before public confirmation', async () => {
  const port = makePort({ wrongRoot: true });
  const result = await runTextEditMainFlow(port, identity, fast);
  assert.equal(result.status, 'failed');
  assert.equal(result.failure_step, 'goal_confirmation');
  assert.equal(result.rejection_reason, 'wrong_root');
  assert.equal(port.calls.some(call => Array.isArray(call) && call[0] === 'confirm'), false);
  assert.equal(port.calls.some(call => Array.isArray(call) && call[0] === 'setMode'), false);
});

test('a stale audited reopened Source proof stays unverified', async () => {
  const audit = completedAuditBundle();
  audit.verified_events[0].event.source.snapshot_id = 'snapshot-stale';
  audit.effect_results[0].evidence_group = audit.effect_results[0].evidence_group
    .map(item => item === 'snapshot-reopened' ? 'snapshot-stale' : item);
  const port = makePort({ audit: {
    bundle: audit, hostLedgerPath: 'host-ledger-evidence.json', ownedFirstSavePath: 'owned-first-save-evidence.json',
  } });
  const result = await runTextEditMainFlow(port, identity, fast);
  assert.equal(result.status, 'unverified');
  assert.equal(result.failure_step, 'final_current_source');
  assert.equal(result.final_current_ui, null);
  assert.equal(port.calls.some(call => Array.isArray(call) && call[0] === 'stop'), false);
});

test('completion is not success when Stop is not confirmed', async () => {
  const port = makePort({ stopStatus: 'unconfirmed' });
  const result = await runTextEditMainFlow(port, identity, fast);
  assert.equal(result.status, 'failed');
  assert.equal(result.failure_step, 'stop');
  assert.equal(result.stop.status, 'unconfirmed');
  assert.equal(result.stop.confirmed, false);
});

test('final projection from another Root cannot be accepted with an otherwise valid audit bundle', () => {
  const projection = sourceProjection({ rootState: 'completed' });
  projection.root.root_task_id = 'other-root';
  assert.throws(() => correlateTextEditFinalRead(projection, { ...ROOT, state: 'completed' }, completedAuditBundle()),
    error => error.code === 'wrong_root');
});

test('native TextEdit window consent requires the accepted Root, exact Source target, and closed dialog shape', () => {
  const projection = sourceProjection({ rootState: 'ready', pid: 222, epoch: 2, sequence: 1,
    observed: 100, validUntil: 1400, snapshot: 'snapshot-initial', mode: 'observe' });
  const nativeAuthorization = {
    phase: 'observing',
    candidate_domain: 'foreground_native',
    candidate: { app: 'com.apple.TextEdit', pid: 222, window_id: 'window-reopened',
      snapshot_id: 'snapshot-initial', expires_unix_ms: Date.now() + 1300 },
  };
  const request = {
    title: 'Allow this window?',
    options: { buttons: ['Cancel', 'Allow this window'], defaultId: 0, cancelId: 0, noLink: true },
    detail: 'Untitled\ncom.apple.TextEdit\nProcess 222 · window-reopened\n\nTasks still require confirmation.',
    projection,
    nativeAuthorization,
    confirmedRoot: ROOT,
    goalConfirmationAccepted: true,
    selection: identity,
    nowUnixMs: Date.now(),
  };
  assert.equal(isOwnedTextEditWindowConsent(request), true);
  assert.equal(isOwnedTextEditWindowConsent({ ...request, goalConfirmationAccepted: false }), false);
  assert.equal(isOwnedTextEditWindowConsent({ ...request, confirmedRoot: { ...ROOT, root_epoch: 8 } }), false);
  assert.equal(isOwnedTextEditWindowConsent({ ...request,
    nativeAuthorization: { ...nativeAuthorization, candidate: { ...nativeAuthorization.candidate, pid: 223 } } }), false);
  assert.equal(isOwnedTextEditWindowConsent({ ...request,
    options: { ...request.options, defaultId: 1 } }), false);
  assert.equal(isOwnedTextEditWindowConsent({ ...request,
    nativeAuthorization: { ...nativeAuthorization, authorized: nativeAuthorization.candidate, candidate: null } }), false,
  'a prior authorization cannot substitute for the current Source candidate');
  assert.equal(isOwnedTextEditWindowConsent({ ...request,
    nativeAuthorization: { ...nativeAuthorization, candidate: { ...nativeAuthorization.candidate,
      expires_unix_ms: request.nowUnixMs - 1 } } }), false);
});

test('final Source correlation requires the fresh exact native candidate and real wall-clock bounds', () => {
  const projection = sourceProjection();
  const nowUnixMs = Date.now();
  const bundle = completedAuditBundle();
  const fresh = nativeAuthorizationFor(projection, nowUnixMs);
  const freshness = { native_authorization: fresh, now_unix_ms: nowUnixMs };
  assert.equal(correlateTextEditFinalRead(projection, { ...ROOT, state: 'completed' }, bundle, null, freshness)
    .snapshot_id, 'snapshot-reopened');

  const invalid = [
    { native_authorization: { ...fresh, candidate: null, authorized: fresh.candidate }, now_unix_ms: nowUnixMs },
    { native_authorization: nativeAuthorizationFor(projection, nowUnixMs, { pid: 334 }), now_unix_ms: nowUnixMs },
    { native_authorization: nativeAuthorizationFor(projection, nowUnixMs, { window_id: 'window-other' }), now_unix_ms: nowUnixMs },
    { native_authorization: nativeAuthorizationFor(projection, nowUnixMs, { snapshot_id: 'snapshot-other' }), now_unix_ms: nowUnixMs },
    { native_authorization: nativeAuthorizationFor(projection, nowUnixMs, {
      expires_unix_ms: nowUnixMs - 1,
    }), now_unix_ms: nowUnixMs },
    { native_authorization: nativeAuthorizationFor(projection, nowUnixMs, {
      expires_unix_ms: nowUnixMs + 1301,
    }), now_unix_ms: nowUnixMs },
  ];
  for (const stale of invalid) {
    assert.throws(() => correlateTextEditFinalRead(
      projection, { ...ROOT, state: 'completed' }, bundle, null, stale,
    ), error => error.code === 'final_source_stale');
  }

  const harness = readFileSync(new URL('../test/frozenTextEditMainSmoke.cjs', import.meta.url), 'utf8');
  assert.match(harness, /nativeAuthorization: \(\) => js\('window\.desktop\.nativeAuthorization\(\)'\)/);
  assert.match(harness, /const target = nativeAuthorization\?\.candidate;/);
  assert.doesNotMatch(harness, /nativeAuthorization\?\.authorized \?\? nativeAuthorization\?\.candidate/);
});

test('a stale native candidate prevents Execute', async () => {
  const port = makePort({ expiredNativeCandidate: true });
  const result = await runTextEditMainFlow(port, identity, { ...fast, readyTimeoutMs: 20 });
  assert.notEqual(result.status, 'completed');
  assert.equal(result.failure_step, 'root_ready');
  assert.equal(port.calls.some(call => Array.isArray(call) && call[0] === 'setMode'), false);
});

test('renderer Stop binds the unscoped acknowledgement to a fresh same-Root projection', async () => {
  const expectedRoot = { ...ROOT, state: 'completed' };
  const clone = value => structuredClone(value);
  const makeDesktop = (initial, stopAction = () => {}) => {
    const calls = [];
    let projection = clone(initial);
    const stopListeners = new Set();
    const projectionListeners = new Set();
    const publish = value => {
      projection = clone(value);
      for (const listener of projectionListeners) listener(clone(projection));
    };
    const emitStatus = status => {
      for (const listener of stopListeners) listener(status);
    };
    const desktop = {
      snapshot() {
        calls.push('snapshot');
        return Promise.resolve(clone(projection));
      },
      onStopStatus(listener) {
        calls.push('subscribe-stop');
        stopListeners.add(listener);
        return () => { calls.push('unsubscribe-stop'); stopListeners.delete(listener); };
      },
      onProjection(listener) {
        calls.push('subscribe-projection');
        projectionListeners.add(listener);
        return () => { calls.push('unsubscribe-projection'); projectionListeners.delete(listener); };
      },
      stop() {
        calls.push('stop');
        return Promise.resolve(stopAction({ calls, emitStatus, publish, projection: clone(projection) }));
      },
    };
    return { desktop, calls };
  };
  const vmRun = (desktop, timeoutMs = 100) => runInNewContext(
    rendererStopRequestSource(expectedRoot, timeoutMs),
    { setTimeout, clearTimeout, Promise, Error, window: { desktop } },
  );
  const stopped = (status = 'stopped_confirmed', cleanup = 'released', root = expectedRoot, revision = 11) => ({
    ...sourceProjection(), revision, root: clone(root), stop_status: status, cleanup,
  });

  const confirmed = makeDesktop(sourceProjection(), ({ emitStatus, publish }) => {
    emitStatus('confirmed');
    publish(stopped());
  });
  const confirmedResult = await vmRun(confirmed.desktop);
  assert.equal(confirmedResult.status, 'confirmed');
  assert.deepEqual(confirmed.calls.slice(0, 4), [
    'subscribe-stop', 'subscribe-projection', 'snapshot', 'stop',
  ], 'both listeners must be installed before the fresh pre-Stop Root snapshot and Stop request');
  assert.ok(confirmed.calls.filter(call => call === 'snapshot').length >= 2,
    'the unscoped acknowledgement must cause a new public projection read');

  const unconfirmed = makeDesktop(sourceProjection(), ({ emitStatus, publish }) => {
    emitStatus('unconfirmed');
    publish(stopped('stop_unconfirmed', 'unknown'));
  });
  const unconfirmedResult = await vmRun(unconfirmed.desktop);
  assert.equal(unconfirmedResult.status, 'unconfirmed');
});

test('renderer Stop rejects a different Root before Stop and after an unscoped acknowledgement', async () => {
  const expectedRoot = { ...ROOT, state: 'completed' };
  const otherRoot = { ...expectedRoot, root_task_id: 'root-textedit-2', task_revision: 4, root_epoch: 10 };
  const makeDesktop = initial => {
    let projection = structuredClone(initial);
    const stops = new Set();
    const projections = new Set();
    const calls = [];
    const publish = next => {
      projection = structuredClone(next);
      for (const listener of projections) listener(structuredClone(projection));
    };
    const emitStatus = status => { for (const listener of stops) listener(status); };
    return {
      calls,
      publish,
      emitStatus,
      desktop: {
        snapshot: async () => structuredClone(projection),
        onStopStatus(listener) { stops.add(listener); return () => stops.delete(listener); },
        onProjection(listener) { projections.add(listener); return () => projections.delete(listener); },
        stop() { calls.push('stop'); return Promise.resolve(); },
      },
    };
  };
  const run = desktop => runInNewContext(rendererStopRequestSource(expectedRoot, 30), {
    setTimeout, clearTimeout, Promise, Error, window: { desktop },
  });

  const changedBeforeStop = makeDesktop({ ...sourceProjection(), root: otherRoot });
  const beforeResult = await run(changedBeforeStop.desktop);
  assert.equal(beforeResult.status, 'unknown');
  assert.equal(beforeResult.reason, 'root_mismatch_before_stop');
  assert.deepEqual(changedBeforeStop.calls, [], 'a fresh projection for Root 2 must prevent an unscoped Stop call');

  const changedAfterAck = makeDesktop(sourceProjection());
  changedAfterAck.desktop.stop = () => {
    changedAfterAck.emitStatus('confirmed');
    changedAfterAck.publish({ ...sourceProjection(), revision: 11, root: otherRoot,
      stop_status: 'stopped_confirmed', cleanup: 'released' });
    return Promise.resolve();
  };
  const afterResult = await run(changedAfterAck.desktop);
  assert.equal(afterResult.status, 'unknown');
  assert.equal(afterResult.reason, 'root_changed_during_stop');
});

test('an unscoped Stop status without a newer same-Root projection is never proof', async () => {
  const expectedRoot = { ...ROOT, state: 'completed' };
  const calls = [];
  const stopListeners = new Set();
  const projectionListeners = new Set();
  const projection = sourceProjection();
  const desktop = {
    snapshot: async () => structuredClone(projection),
    onStopStatus(listener) { stopListeners.add(listener); return () => stopListeners.delete(listener); },
    onProjection(listener) { projectionListeners.add(listener); return () => projectionListeners.delete(listener); },
    stop() {
      calls.push('stop');
      for (const listener of stopListeners) listener('confirmed');
      return Promise.resolve();
    },
  };
  const result = await runInNewContext(rendererStopRequestSource(expectedRoot, 15), {
    setTimeout, clearTimeout, Promise, Error, window: { desktop },
  });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'stop_projection_timeout');
  assert.deepEqual(calls, ['stop']);
});

test('renderer Stop timeout is unknown and Main adapter never reads MainWindow.desktop', async () => {
  const expectedRoot = { ...ROOT, state: 'completed' };
  const calls = [];
  const desktop = {
    snapshot: async () => sourceProjection(),
    onStopStatus() { return () => {}; },
    onProjection() { return () => {}; },
    stop() { calls.push('stop'); return Promise.resolve(); },
  };
  const result = await runInNewContext(rendererStopRequestSource(expectedRoot, 5), {
    setTimeout, clearTimeout, Promise, Error, window: { desktop },
  });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'stop_projection_timeout');
  assert.deepEqual(calls, ['stop']);

  const harness = readFileSync(new URL('../test/frozenTextEditMainSmoke.cjs', import.meta.url), 'utf8');
  const start = harness.indexOf('async function requestPublicStop');
  const end = harness.indexOf('const originalShowMessageBox', start);
  assert.ok(start >= 0 && end > start);
  const mainProcessAdapter = harness.slice(start, end);
  assert.match(mainProcessAdapter, /rendererStopRequestSource\(rootTuple, timeoutMs\)/);
  assert.doesNotMatch(mainProcessAdapter, /window\.desktop/);
  const fallbackStart = harness.indexOf("if (flow.root?.root_task_id && result.stop.status === 'not_requested')");
  const fallbackEnd = harness.indexOf('if (result.final_current_ui)', fallbackStart);
  assert.ok(fallbackStart >= 0 && fallbackEnd > fallbackStart);
  const fallback = harness.slice(fallbackStart, fallbackEnd);
  assert.match(fallback, /state: rootView\.state/);
  assert.match(fallback, /requestPublicStop\(latestRoot, 5_000\)/);
  assert.match(harness, /createRootObservationTracker: createTracker/);
  assert.match(harness, /rootObservationTracker = createTracker\(observedRoot => \{ result\.root = observedRoot; \}\)/);
  assert.match(harness, /onRootObserved: observedRoot => \{/);
  assert.match(harness, /markRootStopUnknown\?\.\(result\)/);
});
