import { createHash } from 'node:crypto';
import * as modelPolicy from './model-authorization-policy.mjs';

const MODEL = 'gpt-6-luna';
const PROVIDER = 'openai-chatgpt';
const TEXTEDIT_APP = 'com.apple.TextEdit';
const SHA256 = /^[a-f0-9]{64}$/;
const ROOT_STATES = new Set([
  'draft', 'compiling_goal', 'awaiting_confirmation', 'needs_input', 'ready', 'running',
  'waiting_evidence', 'waiting_plan', 'pausing', 'suspended', 'needs_revalidation',
  'cancelling', 'completed', 'failed', 'unverified', 'expired', 'cancelled',
]);
const TERMINAL_STATES = new Set(['completed', 'failed', 'unverified', 'expired', 'cancelled']);

export class TextEditMainFlowError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TextEditMainFlowError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new TextEditMainFlowError(code, message);
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function rootTuple(root) {
  if (!record(root) || typeof root.root_task_id !== 'string' || root.root_task_id.length === 0
      || root.root_task_id.length > 256 || !Number.isSafeInteger(root.task_revision) || root.task_revision < 0
      || !positive(root.root_epoch) || typeof root.state !== 'string' || !ROOT_STATES.has(root.state)) {
    return null;
  }
  return {
    root_task_id: root.root_task_id,
    task_revision: root.task_revision,
    root_epoch: root.root_epoch,
    state: root.state,
  };
}

function sameRoot(left, right) {
  return !!left && !!right && left.root_task_id === right.root_task_id
    && left.task_revision === right.task_revision && left.root_epoch === right.root_epoch;
}

export function createRootObservationTracker(onObserved) {
  if (typeof onObserved !== 'function') throw new TypeError('Root observation tracking needs a callback.');
  let firstIdentity = null;
  return {
    observe(value) {
      const observed = rootTuple(value);
      if (!observed) return false;
      if (!firstIdentity) {
        firstIdentity = {
          root_task_id: observed.root_task_id,
          task_revision: observed.task_revision,
          root_epoch: observed.root_epoch,
        };
      } else if (!sameRoot(firstIdentity, observed)) return false;
      onObserved({ ...observed });
      return true;
    },
    get firstIdentity() { return firstIdentity ? { ...firstIdentity } : null; },
  };
}

export function markRootStopUnknown(result) {
  const observed = rootTuple(result?.root);
  if (!record(result) || !observed || result.stop?.status !== 'not_requested') return false;
  result.stop = {
    status: 'unknown', confirmed: false,
    root_task_id: observed.root_task_id,
    root_task_revision: observed.task_revision,
  };
  return true;
}

function identityFromInput(value) {
  if (!record(value) || value.suite !== 'textedit'
      || typeof value.task_id !== 'string' || !/^TEXTEDIT-(0[1-9]|1[0-9]|20)$/.test(value.task_id)
      || value.seed !== 1 || !SHA256.test(value.catalog_id ?? '') || !SHA256.test(value.selector ?? '')) {
    fail('invalid_selection', 'The TextEdit selection is outside TEXTEDIT-01..20 seed 1.');
  }
  return {
    suite: 'textedit', task_id: value.task_id, seed: 1,
    catalog_id: value.catalog_id, selector: value.selector,
  };
}

function expectedCatalogIdentities() {
  const values = [];
  for (let id = 1; id <= 6; id += 1) {
    for (let seed = 1; seed <= 5; seed += 1) values.push(`fixture:SET-${String(id).padStart(2, '0')}:${seed}`);
  }
  for (let id = 1; id <= 7; id += 1) {
    for (let seed = 1; seed <= 5; seed += 1) values.push(`fixture:FORM-${String(id).padStart(2, '0')}:${seed}`);
  }
  for (let id = 1; id <= 4; id += 1) {
    for (let seed = 1; seed <= 5; seed += 1) values.push(`fixture:LIST-${String(id).padStart(2, '0')}:${seed}`);
  }
  for (let id = 1; id <= 3; id += 1) {
    for (let seed = 1; seed <= 5; seed += 1) values.push(`fixture:MODAL-${String(id).padStart(2, '0')}:${seed}`);
  }
  for (let id = 1; id <= 20; id += 1) values.push(`textedit:TEXTEDIT-${String(id).padStart(2, '0')}:1`);
  return values.sort();
}

function verifyCatalog(catalog, identity) {
  if (!record(catalog) || !record(catalog.status) || catalog.status.state !== 'available'
      || !Array.isArray(catalog.tasks) || catalog.tasks.length !== 120) {
    fail('catalog_unavailable', 'The ordinary Main frozen task catalog is unavailable or incomplete.');
  }
  const expectedKeys = ['catalog_id', 'scope_compatible', 'scope_family', 'seed', 'selector', 'suite', 'task_id'];
  const actualIds = [];
  const selectors = new Set();
  const catalogIds = new Set();
  for (const entry of catalog.tasks) {
    if (!record(entry)) fail('catalog_invalid', 'The public frozen task catalog contains an invalid entry.');
    const keys = Object.keys(entry).sort();
    const allowedKeys = [...expectedKeys, ...(Object.hasOwn(entry, 'unsupported_reason') ? ['unsupported_reason'] : [])].sort();
    if (JSON.stringify(keys) !== JSON.stringify(allowedKeys)
        || !SHA256.test(entry.catalog_id ?? '') || !SHA256.test(entry.selector ?? '')
        || typeof entry.suite !== 'string' || typeof entry.task_id !== 'string'
        || typeof entry.seed !== 'string' || typeof entry.scope_family !== 'string'
        || typeof entry.scope_compatible !== 'boolean') {
      fail('catalog_invalid', 'The public frozen task catalog entry is malformed.');
    }
    if (selectors.has(entry.selector)) fail('catalog_invalid', 'The public frozen task catalog has duplicate selectors.');
    selectors.add(entry.selector);
    catalogIds.add(entry.catalog_id);
    actualIds.push(`${entry.suite}:${entry.task_id}:${entry.seed}`);
  }
  if (catalogIds.size !== 1 || !catalogIds.has(identity.catalog_id)
      || JSON.stringify([...actualIds].sort()) !== JSON.stringify(expectedCatalogIdentities())) {
    fail('catalog_invalid', 'The public frozen task catalog differs from the complete pinned denominator.');
  }
  const matches = catalog.tasks.filter(entry => entry.suite === identity.suite
    && entry.task_id === identity.task_id && entry.seed === String(identity.seed)
    && entry.catalog_id === identity.catalog_id && entry.selector === identity.selector);
  if (matches.length !== 1) fail('catalog_selection_missing', 'The selected opaque TextEdit catalog identity is not unique.');
  const selected = matches[0];
  if (selected.scope_family !== 'textedit' || selected.scope_compatible !== true) {
    fail('catalog_selection_unsupported', 'The selected TextEdit catalog task is not supported by the ordinary Main interface.');
  }
  return selected;
}

function publicSourceTuple(projection, nativeAuthorization, nowUnixMs) {
  const target = projection?.observation?.observed_target;
  const sessionEpoch = target?.session_epoch;
  const candidate = nativeAuthorization?.candidate;
  const sourceLifetimeMs = target?.valid_until_ms - target?.observed_ms;
  const observedUnixMs = candidate?.expires_unix_ms - sourceLifetimeMs;
  if (!record(target) || target.app !== TEXTEDIT_APP || !positive(target.pid)
      || typeof target.window_id !== 'string' || target.window_id.length === 0 || target.window_id.length > 256
      || !positive(sessionEpoch) || !positive(target.structure_sequence)
      || !Number.isSafeInteger(target.observed_ms) || target.observed_ms < 0
      || !Number.isSafeInteger(target.valid_until_ms) || target.valid_until_ms <= target.observed_ms
      || target.valid_until_ms - target.observed_ms > 5_000
      || typeof target.snapshot_id !== 'string' || target.snapshot_id.length === 0 || target.snapshot_id.length > 256
      || projection?.capabilities?.identity?.session_epoch !== sessionEpoch
      || nativeAuthorization?.candidate_domain !== 'foreground_native'
      || !record(candidate) || candidate.app !== target.app || candidate.pid !== target.pid
      || candidate.window_id !== target.window_id || candidate.snapshot_id !== target.snapshot_id
      || !Number.isSafeInteger(candidate.expires_unix_ms) || candidate.expires_unix_ms <= 0
      || !Number.isSafeInteger(sourceLifetimeMs) || sourceLifetimeMs <= 0
      || !Number.isSafeInteger(observedUnixMs) || observedUnixMs < 0
      || !Number.isSafeInteger(nowUnixMs) || nowUnixMs < observedUnixMs
      || nowUnixMs >= candidate.expires_unix_ms) {
    return null;
  }
  return {
    app: TEXTEDIT_APP,
    pid: target.pid,
    window_id: target.window_id,
    session_epoch: sessionEpoch,
    source_sequence: target.structure_sequence,
    observed_at_ms: target.observed_ms,
    valid_until_ms: target.valid_until_ms,
    snapshot_id: target.snapshot_id,
  };
}

export function isOwnedTextEditWindowConsent({
  title, options, detail, projection, nativeAuthorization, confirmedRoot,
  goalConfirmationAccepted, selection, nowUnixMs,
}) {
  if (title !== 'Allow this window?' || !record(options)
      || !Array.isArray(options.buttons) || JSON.stringify(options.buttons) !== JSON.stringify(['Cancel', 'Allow this window'])
      || options.defaultId !== 0 || options.cancelId !== 0 || options.noLink !== true
      || typeof detail !== 'string' || !detail.split('\n').includes(TEXTEDIT_APP)
      || !record(confirmedRoot) || goalConfirmationAccepted !== true
      || !record(selection) || selection.suite !== 'textedit'
      || !/^TEXTEDIT-(0[1-9]|1[0-9]|20)$/.test(selection.task_id ?? '') || selection.seed !== 1
      || !SHA256.test(selection.catalog_id ?? '') || !SHA256.test(selection.selector ?? '')) return false;

  // `authorized` records a prior consent decision; only the fresh current
  // candidate can bind this dialog to the present Source snapshot.
  const target = nativeAuthorization?.candidate;
  const currentSource = publicSourceTuple(projection, nativeAuthorization, nowUnixMs);
  const root = projection?.root;
  const observed = projection?.observation?.observed_target;
  return currentSource !== null && record(target) && target.app === TEXTEDIT_APP && positive(target.pid)
    && typeof target.window_id === 'string' && target.window_id.length > 0
    && target.snapshot_id === currentSource.snapshot_id
    && detail.split('\n').includes(`Process ${target.pid} · ${target.window_id}`)
    && root?.root_task_id === confirmedRoot.root_task_id
    && root?.task_revision === confirmedRoot.task_revision
    && root?.root_epoch === confirmedRoot.root_epoch
    && record(observed) && observed.app === TEXTEDIT_APP && observed.pid === target.pid
    && observed.window_id === target.window_id;
}

/** Main-side projection of one real Root-bound destructive Effect request. */
export function projectOverwriteEffectConfirmation(pending, root, taskId, observedAt = Date.now()) {
  if (typeof taskId !== 'string' || !/^TEXTEDIT-(1[1-9]|20)$/.test(taskId)
      || !record(root) || !positive(root.root_epoch) || !positive(root.task_revision)
      || typeof root.root_task_id !== 'string' || root.root_task_id.length === 0
      || !record(pending) || pending.root_task_id !== root.root_task_id
      || pending.task_revision !== root.task_revision || typeof pending.confirmation_id !== 'string'
      || !pending.confirmation_id.startsWith(`conf-${root.root_task_id}-`)
      || !record(pending.kind) || pending.kind.kind !== 'effect'
      || !record(pending.kind.action)) return null;
  const action = pending.kind.action;
  const fileName = `cu-mvp-${taskId.toLowerCase()}.txt`;
  if (action.skill !== 'ui.owned_document_overwrite' || action.target_label !== fileName
      || action.effect_class !== 'destructive' || typeof action.description !== 'string'
      || !action.description.includes(fileName)
      || !/(?:overwrite|replac(?:e|es|ing|ed)|覆盖)/iu.test(action.description)
      || !positive(observedAt)) return null;
  return {
    runtime_confirmation_id: pending.confirmation_id,
    root_task_id: root.root_task_id,
    task_revision: root.task_revision,
    target_file_name: fileName,
    effect_class: 'destructive',
    response: 'approve',
    observed_at: observedAt,
  };
}

export function rendererStopRequestSource(expectedRoot, timeoutMs = 5_000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new RangeError('Renderer Stop timeout is outside its fixed bound.');
  }
  const root = rootTuple(expectedRoot);
  if (!root) throw new TypeError('Stop requires the observed Root tuple including its state.');
  const expected = JSON.stringify(root);
  return `(async () => {
    const expected = ${expected};
    const sameIdentity = root => root && root.root_task_id === expected.root_task_id
      && root.task_revision === expected.task_revision && root.root_epoch === expected.root_epoch;
    const sameExpectedState = root => sameIdentity(root) && root.state === expected.state;
    const unknown = reason => ({ status: 'unknown', reason });
    return await new Promise(resolve => {
      let settled = false;
      let stopRequested = false;
      let stopAck = null;
      let before = null;
      let unsubscribeStop = () => {};
      let unsubscribeProjection = () => {};
      let timer = null;
      let snapshotInFlight = false;
      let refreshPending = false;

      const finish = status => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        unsubscribeStop();
        unsubscribeProjection();
        resolve({ status });
      };
      const finishUnknown = reason => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        unsubscribeStop();
        unsubscribeProjection();
        resolve(unknown(reason));
      };
      const cleanupReleased = cleanup => cleanup === 'released' || cleanup === 'not_needed';

      // A Stop status has no Root identity. Only a fresh projection read made
      // after that status can bind it to the Root observed immediately before
      // the public Stop call.
      const readAfterAck = async () => {
        if (settled || !stopRequested || !stopAck) return;
        if (snapshotInFlight) {
          refreshPending = true;
          return;
        }
        snapshotInFlight = true;
        refreshPending = false;
        try {
          const projection = await window.desktop.snapshot();
          if (settled) return;
          if (!sameExpectedState(projection?.root)) {
            finishUnknown('root_changed_during_stop');
            return;
          }
          if (!Number.isSafeInteger(projection?.revision) || projection.revision <= before.revision) return;

          if (stopAck === 'confirmed'
              && projection.stop_status === 'stopped_confirmed' && cleanupReleased(projection.cleanup)) {
            finish('confirmed');
          } else if (stopAck === 'unconfirmed'
              && (projection.stop_status === 'stop_unconfirmed' || ['unknown', 'failed'].includes(projection.cleanup))) {
            finish('unconfirmed');
          } else if ((stopAck === 'confirmed' && projection.stop_status === 'stop_unconfirmed')
              || (stopAck === 'unconfirmed' && projection.stop_status === 'stopped_confirmed'
                && cleanupReleased(projection.cleanup))) {
            finishUnknown('stop_projection_conflict');
          }
        } catch {
          finishUnknown('stop_projection_read_failed');
        } finally {
          snapshotInFlight = false;
          if (refreshPending && !settled) void readAfterAck();
        }
      };

      const timerHandle = setTimeout(() => finishUnknown('stop_projection_timeout'), ${timeoutMs});
      timer = timerHandle;
      try {
        const offStop = window.desktop.onStopStatus(status => {
          if (!stopRequested || (status !== 'confirmed' && status !== 'unconfirmed')) return;
          if (stopAck && stopAck !== status) {
            finishUnknown('conflicting_stop_status');
            return;
          }
          stopAck = status;
          void readAfterAck();
        });
        const offProjection = window.desktop.onProjection(projection => {
          if (!stopRequested) return;
          if (!sameExpectedState(projection?.root)) {
            finishUnknown('root_changed_during_stop');
            return;
          }
          if (stopAck) void readAfterAck();
        });
        if (typeof offStop !== 'function' || typeof offProjection !== 'function') {
          finishUnknown('stop_projection_subscription_unavailable');
          return;
        }
        unsubscribeStop = offStop;
        unsubscribeProjection = offProjection;
        if (settled) return;

        // Subscribe first, then obtain the immediately-pre-Stop projection.
        // There is no await between validating this Root and invoking Stop.
        Promise.resolve(window.desktop.snapshot()).then(projection => {
          if (settled) return;
          before = projection;
          if (!sameExpectedState(before?.root)) {
            finishUnknown('root_mismatch_before_stop');
            return;
          }
          if (!Number.isSafeInteger(before.revision) || before.stop_status !== 'not_stopped') {
            finishUnknown('stop_not_admissible');
            return;
          }
          stopRequested = true;
          try {
            Promise.resolve(window.desktop.stop()).catch(() => finishUnknown('stop_request_failed'));
          } catch {
            finishUnknown('stop_request_failed');
          }
        }).catch(() => finishUnknown('stop_projection_read_failed'));
      } catch {
        finishUnknown('stop_projection_request_failed');
      }
    });
  })()`;
}

function failStatus(error) {
  if (error?.code === 'model_unavailable' || error?.code === 'model_selection_unavailable') return 'blocked';
  if (error?.code?.startsWith('catalog_') || error?.code === 'invalid_selection') return 'rejected';
  if (error?.code === 'root_timeout' || error?.code === 'stop_timeout') return 'timeout';
  if (error?.code === 'root_cancelled') return 'cancelled';
  if (error?.code === 'root_unverified') return 'unverified';
  if (error?.code === 'root_expired') return 'timeout';
  if (error?.code === 'needs_user_action') return 'unverified';
  if (error?.code === 'final_source_stale' || error?.code === 'audit_link_missing') return 'unverified';
  return 'failed';
}

function freshInitialProjection(projection) {
  if (!record(projection) || projection.mode !== 'observe' || projection.stop_status !== 'not_stopped'
      || (projection.root !== null && projection.root !== undefined)) {
    fail('initial_projection_invalid', 'Normal Main must begin in Observe mode without a live Root or pending Stop.');
  }
}

async function ensurePlanningAuthorization(port, waitFor) {
  let settings = await waitFor(async () => {
    const value = await port.providerSettings();
    return record(value) && value.busy !== true
      && (Array.isArray(value.providers) && value.providers.length > 0 || value.reason !== null) ? value : false;
  }, 'provider settings');
  let authorization = await port.modelAuthorization();
  const saved = modelPolicy.savedOpenAiConnection(settings);
  if (!saved.ok) fail('model_unavailable', saved.blocked);
  if (!modelPolicy.savedOpenAiConnectionReady(settings, saved.connectionId)) {
    if (settings.selected?.connection_id === saved.connectionId
        || settings.keychain_available !== true || settings.can_configure !== true) {
      fail('model_unavailable', 'The saved OpenAI Keychain connection is not ready for ordinary Main task planning.');
    }
    await port.configureProvider(modelPolicy.savedOpenAiConfigureRequest());
    settings = await waitFor(async () => {
      const value = await port.providerSettings();
      return modelPolicy.savedOpenAiConnectionReady(value, saved.connectionId) ? value : false;
    }, 'saved OpenAI connection');
  }
  await port.selectTaskModel({ connection_id: saved.connectionId, model: MODEL });
  const ready = await waitFor(async () => {
    const [nextSettings, nextAuthorization] = await Promise.all([
      port.providerSettings(), port.modelAuthorization(),
    ]);
    if (modelPolicy.savedOpenAiSelectionReady(nextSettings, saved.connectionId)
        && modelPolicy.productOpenAiAuthorizationReady(nextAuthorization)) {
      return { settings: nextSettings, authorization: nextAuthorization };
    }
    return false;
  }, 'saved OpenAI gpt-6-luna authorization');
  settings = ready.settings;
  authorization = ready.authorization;
  return {
    provider_id: PROVIDER,
    model: MODEL,
    saved_keychain_connection: true,
    selected: true,
    authorization_ready: true,
  };
}

function evidenceForRoot(bundle, root) {
  if (!record(bundle) || bundle.kind !== 'owned_first_save_audit_bundle'
      || bundle.root_id !== root.root_task_id || !record(bundle.root)
      || bundle.root.root_id !== root.root_task_id || bundle.root.projection_valid !== true
      || bundle.root.task_revision !== root.task_revision
      || bundle.root.root_epoch !== root.root_epoch || bundle.root.state !== 'completed'
      || !Array.isArray(bundle.transitions) || !Array.isArray(bundle.verified_events)
      || !Array.isArray(bundle.effect_results) || !record(bundle.limits)
      || ['first_save_attempts_overflow', 'transitions_overflow', 'effect_results_overflow', 'verified_events_overflow']
        .some(key => bundle.limits[key] === true)
      || Number(bundle.limits.effect_rows_invalid ?? 0) > 0) {
    fail('audit_link_missing', 'The dedicated first-save audit bundle does not bind the completed Root.');
  }
  const transitions = bundle.transitions.filter(item => item?.root_id === root.root_task_id
    && item.task_revision === root.task_revision && item.root_epoch === root.root_epoch
    && item.state === 'completed');
  if (transitions.length !== 1) fail('audit_link_missing', 'The completed Root has no unique completed first-save revisit transition.');
  const transition = transitions[0];
  const rows = bundle.verified_events.filter(item => item?.kind === 'owned_first_save_revisit_verified'
    && item.root_id === root.root_task_id && item.event?.root_task_id === root.root_task_id
    && item.event.task_revision === root.task_revision && item.event.root_epoch === root.root_epoch
    && item.event.transition_id === transition.transition_id);
  if (rows.length !== 1) fail('audit_link_missing', 'The completed Root has no unique verified first-save revisit event.');
  const row = rows[0];
  const event = row.event;
  if (row.projection_valid !== true || transition.projection_valid !== true) {
    fail('audit_link_missing', 'The Root revisit event or transition failed its dedicated audit projection.');
  }
  const effect = bundle.effect_results.find(item => item?.result_id === event.effect_result_id
    && item.revision === event.effect_revision);
  const source = event.source;
  const receiver = event.receiver;
  const newRegistration = transition.completion?.new_registration;
  const linked = effect && effect.root_task_id === root.root_task_id
    && effect.status === 'satisfied' && effect.confirmation_scope === 'ui_revisit'
    && effect.predicate === 'goal.required@1'
    && effect.attempt_id === event.save_attempt_id && effect.intent_id === event.edit_intent_id
    && effect.result_id === event.effect_result_id && effect.revision === event.effect_revision
    && typeof event.commit_intent_id === 'string' && event.commit_intent_id.length > 0
    && Array.isArray(effect.evidence_group) && effect.evidence_group.includes(event.transition_id)
    && effect.evidence_group.includes(source?.snapshot_id)
    && record(source) && record(source.identity_boundary) && typeof source.identity_boundary.namespace === 'string'
    && source.identity_boundary.namespace.length > 0 && positive(source.identity_boundary.generation)
    && record(source.process) && positive(source.process.pid)
    && record(receiver) && typeof receiver.window_id === 'string' && receiver.window_id.length > 0
    && record(newRegistration) && positive(newRegistration.pid)
    && newRegistration.pid === source.process.pid
    && transition.completion.new_device_session_epoch === event.session_epoch
    && transition.completion.new_registration.pid === source.process.pid;
  if (!linked) fail('audit_link_missing', 'The verified event, completed transition, and satisfied EffectResult are not causally linked.');
  return { event, effect, source, receiver, newRegistration, transition };
}

function verifyHostRootSelection(hostEvidence, identity, root) {
  const profile = hostEvidence?.root?.frozen_profile;
  if (hostEvidence?.scope?.root_id !== root.root_task_id
      || hostEvidence?.root?.task_revision !== root.task_revision
      || !record(profile) || profile.catalog_id !== identity.catalog_id
      || profile.selector !== identity.selector || profile.suite !== identity.suite
      || profile.task_id !== identity.task_id || profile.seed !== identity.seed) {
    fail('audit_link_missing', 'The generic Host ledger does not bind the selected frozen TextEdit identity.');
  }
}

export function correlateTextEditFinalRead(projection, root, bundle, initialSource = null, freshness = null) {
  const finalRoot = rootTuple(projection?.root);
  if (!sameRoot(root, finalRoot) || finalRoot.state !== 'completed') {
    fail('wrong_root', 'The final Main projection does not show the same completed Root.');
  }
  const actual = publicSourceTuple(projection, freshness?.native_authorization, freshness?.now_unix_ms);
  if (!actual) fail('final_source_stale', 'The final Main projection lacks a fresh current TextEdit Source observation.');
  const audited = evidenceForRoot(bundle, root);
  const sourceNamespace = audited.source.identity_boundary.namespace;
  const sourceSequence = audited.source.source_sequence;
  const sourceObservedAt = audited.source.observed_ms;
  const sourceSnapshotId = audited.source.snapshot_id;
  const sourceSessionEpoch = audited.event.session_epoch;
  const sourcePid = audited.source.process?.pid;
  if (typeof sourceNamespace !== 'string' || sourceNamespace.length === 0
      || !Number.isSafeInteger(sourceSequence) || sourceSequence <= 0
      || !Number.isSafeInteger(sourceObservedAt) || sourceObservedAt < 0
      || typeof sourceSnapshotId !== 'string' || sourceSnapshotId.length === 0
      || sourceSessionEpoch !== actual.session_epoch || sourcePid !== actual.pid
      || sourceSequence !== actual.source_sequence || sourceObservedAt !== actual.observed_at_ms
      || sourceSnapshotId !== actual.snapshot_id
      || audited.source.valid_until_ms !== actual.valid_until_ms
      || audited.receiver.window_id !== actual.window_id) {
    fail('final_source_stale', 'The final Main Source read does not match the audited reopened Source proof.');
  }
  if (audited.source.process?.pid !== audited.newRegistration.pid
      || audited.receiver.window_id !== actual.window_id
      || sourceNamespace === audited.transition.challenge?.old_source_namespace
      || (initialSource && (sourceSessionEpoch <= initialSource.session_epoch
        || sourcePid === initialSource.pid))) {
    fail('final_source_stale', 'The final Main Source read does not identify a distinct reopened TextEdit session.');
  }
  return {
    version: 1,
    kind: 'textedit_final_current_ui',
    root: { ...root, state: 'completed' },
    source: {
      app: TEXTEDIT_APP,
      pid: actual.pid,
      window_id: actual.window_id,
      session_epoch: actual.session_epoch,
      source_namespace: sourceNamespace,
      source_sequence: actual.source_sequence,
      observed_at_ms: actual.observed_at_ms,
      valid_until_ms: actual.valid_until_ms,
    },
    snapshot_id: actual.snapshot_id,
  };
}

export async function runTextEditMainFlow(port, selectionInput, options = {}) {
  const identity = identityFromInput(selectionInput);
  const overwriteScenario = Number(identity.task_id.slice(-2)) >= 11;
  const overwriteFileName = `cu-mvp-${identity.task_id.toLowerCase()}.txt`;
  const timeouts = {
    provider: options.providerTimeoutMs ?? 20_000,
    admission: options.admissionTimeoutMs ?? 30_000,
    ready: options.readyTimeoutMs ?? 120_000,
    root: options.rootTimeoutMs ?? 20 * 60_000,
    finalRead: options.finalReadTimeoutMs ?? 15_000,
    stop: options.stopTimeoutMs ?? 5_000,
    poll: options.pollIntervalMs ?? 100,
  };
  const now = options.now ?? Date.now;
  const wallNow = options.wallNow ?? Date.now;
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const readFreshSource = async projection => {
    const nativeAuthorization = typeof port.nativeAuthorization === 'function'
      ? await port.nativeAuthorization() : null;
    const nowUnixMs = wallNow();
    return {
      tuple: publicSourceTuple(projection, nativeAuthorization, nowUnixMs),
      nativeAuthorization,
      nowUnixMs,
    };
  };
  const waits = async (read, label, timeoutMs) => {
    const deadline = now() + timeoutMs;
    let lastError = null;
    while (now() < deadline) {
      try {
        const value = await read();
        if (value) return value;
      } catch (error) {
        if (error instanceof TextEditMainFlowError) throw error;
        lastError = error;
      }
      await sleep(timeouts.poll);
    }
    const code = label === 'terminal Root' ? 'root_timeout'
      : label === 'audited final current Source projection' ? 'final_source_stale' : 'flow_timeout';
    fail(code, `Timed out waiting for ${label}${lastError ? '.' : '.'}`);
  };

  const result = {
    version: 1,
    kind: 'normal_main_textedit_result',
    status: 'running',
    selection: identity,
    root: null,
    goal_confirmation: {
      received: false, accepted: false,
      root_task_id: null, task_revision: null, objective_sha256: null,
    },
    final_current_ui: null,
    stop: { status: 'not_requested', confirmed: false, root_task_id: null, root_task_revision: null },
    cleanup: { owned_processes: [], owned_directories: [], supervisor_temp_directories: [] },
    host_ledger_path: null,
    owned_first_save_evidence_path: null,
    owned_overwrite_evidence_path: null,
    overwrite_confirmation_event: null,
    cold_start: false,
    cold_start_knowledge: {
      before_root: null, after_root: null, host_ledger_refs_match: false, capture_errors: [],
    },
    failure_step: null,
    rejection_reason: null,
  };
  let step = 'initial_projection';
  let root = null;
  let initialSource = null;
  const initiallyOwnedPids = new Set();
  const publishRoot = observed => {
    root = observed;
    result.root = { ...observed };
    if (typeof port.onRootObserved === 'function') port.onRootObserved({ ...observed });
  };
  try {
    freshInitialProjection(await port.readProjection());
    step = 'provider_selection';
    await ensurePlanningAuthorization(port, (read, label) => waits(read, label, timeouts.provider));

    step = 'catalog';
    const selected = verifyCatalog(await port.frozenTaskCatalog(), identity);
    result.selection = {
      suite: selected.suite,
      task_id: selected.task_id,
      seed: Number(selected.seed),
      catalog_id: selected.catalog_id,
      selector: selected.selector,
    };

    step = 'create_frozen_task';
    await port.createFrozenTask({ catalog_id: identity.catalog_id, selector: identity.selector });
    step = 'goal_confirmation';
    const admission = await waits(async () => {
      const projection = await port.readProjection();
      const observed = rootTuple(projection?.root);
      if (projection?.root && !observed) fail('wrong_root', 'Normal Main exposed an invalid Root identity.');
      if (root && observed && !sameRoot(root, observed)) fail('wrong_root', 'Normal Main changed Root identity during admission.');
      if (observed) publishRoot(observed);
      const candidateSource = (await readFreshSource(projection)).tuple;
      if (candidateSource) {
        initiallyOwnedPids.add(candidateSource.pid);
        result.cleanup.owned_processes = [...initiallyOwnedPids].sort((a, b) => a - b);
      }
      if (observed && TERMINAL_STATES.has(observed.state)) fail('root_terminal', `The TextEdit Root entered ${observed.state} before confirmation.`);
      const prompt = projection?.pending_confirmation;
      if (prompt?.kind?.kind !== 'goal') return false;
      if (!observed || prompt.root_task_id !== observed.root_task_id
          || prompt.task_revision !== observed.task_revision || !sameRoot(root, observed)) {
        fail('wrong_root', 'The Goal confirmation is not bound to the first observed Root.');
      }
      const goal = prompt.kind.goal;
      if (!record(goal) || goal.app !== 'TextEdit' || typeof goal.user_text !== 'string') {
        fail('wrong_goal', 'The ordinary Goal confirmation is not the selected frozen TextEdit task.');
      }
      return { projection, prompt, goal };
    }, 'TextEdit Goal confirmation', timeouts.admission);
    result.root = rootTuple(admission.projection.root);
    result.goal_confirmation = {
      received: true,
      accepted: false,
      root_task_id: root.root_task_id,
      task_revision: root.task_revision,
      objective_sha256: createHash('sha256').update(admission.goal.user_text, 'utf8').digest('hex'),
    };
    if (!SHA256.test(result.goal_confirmation.objective_sha256)) {
      fail('goal_confirmation_invalid', 'Normal Main could not hash the Goal confirmation text.');
    }
    await port.confirm(admission.prompt.confirmation_id, true);
    result.goal_confirmation.accepted = true;

    step = 'root_ready';
    const preExecute = await waits(async () => {
      const projection = await port.readProjection();
      const observed = rootTuple(projection?.root);
      if (observed && !sameRoot(root, observed)) fail('wrong_root', 'The Root identity changed after Goal confirmation.');
      if (!observed) return false;
      publishRoot(observed);
      if (TERMINAL_STATES.has(observed.state)) fail('root_terminal', `The confirmed TextEdit Root entered ${observed.state} before Execute.`);
      if (['ready', 'waiting_plan'].includes(observed.state)) {
        const sourceRead = await readFreshSource(projection);
        if (sourceRead.tuple) {
          initialSource ??= sourceRead.tuple;
          initiallyOwnedPids.add(sourceRead.tuple.pid);
          result.cleanup.owned_processes = [...initiallyOwnedPids].sort((a, b) => a - b);
          return projection;
        }
      }
      return false;
    }, 'confirmed TextEdit Root readiness', timeouts.ready);
    if (!initialSource) fail('current_source_unavailable', 'TextEdit has no current Source target before Execute.');
    initiallyOwnedPids.add(initialSource.pid);
    result.cleanup.owned_processes = [...initiallyOwnedPids].sort((a, b) => a - b);

    step = 'execute';
    await port.setMode('execute');
    await waits(async () => {
      const projection = await port.readProjection();
      const observed = rootTuple(projection?.root);
      if (observed && !sameRoot(root, observed)) fail('wrong_root', 'The Root identity changed while entering Execute.');
      if (observed) publishRoot(observed);
      if (projection?.mode !== 'execute' || !observed) return false;
      const pending = projection.pending_confirmation;
      const isExpectedOverwritePrompt = overwriteScenario
        && projectOverwriteEffectConfirmation(pending, observed, identity.task_id) !== null;
      if (observed.state === 'suspended' || observed.state === 'needs_input' && !isExpectedOverwritePrompt
          || pending != null && !isExpectedOverwritePrompt) {
        fail('needs_user_action', 'The TextEdit Root suspended for user action after Execute was selected.');
      }
      return projection;
    }, 'normal Execute mode', timeouts.ready);

    step = 'root_terminal';
    const answeredOverwriteConfirmations = new Set();
    const terminal = await waits(async () => {
      const projection = await port.readProjection();
      const observed = rootTuple(projection?.root);
      if (!observed || !sameRoot(root, observed)) fail('wrong_root', 'Normal Main lost the selected Root while waiting for completion.');
      publishRoot(observed);
      const pending = projection?.pending_confirmation;
      if (pending != null) {
        const confirmationEvent = overwriteScenario
          ? projectOverwriteEffectConfirmation(pending, observed, identity.task_id)
          : null;
        if (!confirmationEvent) {
          fail('wrong_effect_confirmation', 'The pending overwrite confirmation is not bound to the selected Root and exact file.');
        }
        if (!answeredOverwriteConfirmations.has(confirmationEvent.runtime_confirmation_id)) {
          if (result.overwrite_confirmation_event !== null) {
            fail('duplicate_effect_confirmation', 'The overwrite Root requested more than one destructive confirmation.');
          }
          await port.confirm(confirmationEvent.runtime_confirmation_id, true);
          result.overwrite_confirmation_event = confirmationEvent;
          answeredOverwriteConfirmations.add(confirmationEvent.runtime_confirmation_id);
        }
        return false;
      }
      if (TERMINAL_STATES.has(observed.state)) return { projection, root: observed };
      return false;
    }, 'terminal Root', timeouts.root);
    root = terminal.root;
    result.root = terminal.root;
    if (terminal.root.state !== 'completed') {
      const code = terminal.root.state === 'cancelled' ? 'root_cancelled'
        : terminal.root.state === 'unverified' ? 'root_unverified'
          : terminal.root.state === 'expired' ? 'root_expired' : 'root_failed';
      fail(code, `The TextEdit Root ended in ${terminal.root.state}.`);
    }
    if (overwriteScenario && result.overwrite_confirmation_event === null) {
      fail('overwrite_confirmation_missing', 'The completed overwrite Root has no actual destructive Effect confirmation event.');
    }

    step = 'audit_export';
    const evidence = await port.exportEvidence(root, initialSource);
    result.cold_start = evidence.coldStart?.cold_start === true;
    if (record(evidence.coldStart?.cold_start_knowledge)) {
      result.cold_start_knowledge = evidence.coldStart.cold_start_knowledge;
    }
    result.host_ledger_path = evidence.hostLedgerPath ?? null;
    result.owned_first_save_evidence_path = evidence.ownedFirstSavePath ?? null;
    result.owned_overwrite_evidence_path = evidence.ownedOverwritePath ?? null;
    const rootEvidence = overwriteScenario
      ? overwriteEvidenceForRoot(evidence.overwriteBundle ?? evidence.bundle, root)
      : evidenceForRoot(evidence.bundle, root);
    verifyHostRootSelection(evidence.hostEvidence, identity, root);
    result.cleanup.owned_processes = [...new Set([
      ...initiallyOwnedPids,
      rootEvidence.transition.origin?.promoted_source?.process?.pid,
      rootEvidence.source?.process?.pid,
      ...(Array.isArray(evidence.ownedProcesses) ? evidence.ownedProcesses : []),
    ].filter(positive))].sort((a, b) => a - b);
    if (Array.isArray(evidence.ownedDirectories)) result.cleanup.owned_directories = [...evidence.ownedDirectories];
    if (Array.isArray(evidence.supervisorTempDirectories)) {
      result.cleanup.supervisor_temp_directories = [...evidence.supervisorTempDirectories];
    }
    step = 'final_current_source';
    const final = await waits(async () => {
      const projection = await port.readProjection();
      const observed = rootTuple(projection?.root);
      if (!observed || !sameRoot(root, observed)) return false;
      publishRoot(observed);
      if (observed.state !== 'completed') return false;
      const sourceRead = await readFreshSource(projection);
      const actual = sourceRead.tuple;
      if (!actual) return false;
      const reopened = rootEvidence.source;
      if (actual.session_epoch !== rootEvidence.event.session_epoch
          || actual.pid !== reopened.process?.pid || actual.window_id !== rootEvidence.receiver.window_id
          || actual.source_sequence !== reopened.source_sequence
          || actual.observed_at_ms !== reopened.observed_ms
          || actual.snapshot_id !== reopened.snapshot_id) {
        fail('final_source_stale', 'The final Main Source projection conflicts with the audited reopened Source proof.');
      }
      return {
        projection, actual,
        freshness: {
          native_authorization: sourceRead.nativeAuthorization,
          now_unix_ms: sourceRead.nowUnixMs,
        },
      };
    }, 'audited final current Source projection', timeouts.finalRead);
    result.final_current_ui = overwriteScenario
      ? correlateTextEditOverwriteFinalRead(
        final.projection, root, evidence.overwriteBundle ?? evidence.bundle, initialSource, final.freshness,
      )
      : correlateTextEditFinalRead(final.projection, root, evidence.bundle, initialSource, final.freshness);
    result.cleanup.owned_processes = [...new Set([
      ...initiallyOwnedPids,
      rootEvidence.transition.origin?.promoted_source?.process?.pid,
      rootEvidence.source?.process?.pid,
      ...(Array.isArray(evidence.ownedProcesses) ? evidence.ownedProcesses : []),
    ].filter(positive))].sort((a, b) => a - b);
    if (Array.isArray(evidence.ownedDirectories)) result.cleanup.owned_directories = [...evidence.ownedDirectories];
    if (Array.isArray(evidence.supervisorTempDirectories)) {
      result.cleanup.supervisor_temp_directories = [...evidence.supervisorTempDirectories];
    }

    step = 'stop';
    const stop = await port.requestStop(root, timeouts.stop);
    result.stop = {
      status: stop?.status === 'confirmed' ? 'confirmed' : stop?.status === 'unconfirmed' ? 'unconfirmed' : 'unknown',
      confirmed: stop?.status === 'confirmed',
      root_task_id: root.root_task_id,
      root_task_revision: root.task_revision,
    };
    if (!result.stop.confirmed || stop.root_task_id && stop.root_task_id !== root.root_task_id
        || stop.task_revision !== undefined && stop.task_revision !== root.task_revision) {
      fail('stop_unconfirmed', 'Device Stop was not confirmed for the completed TextEdit Root.');
    }
    result.status = 'completed';
    return result;
  } catch (error) {
    result.status = failStatus(error);
    result.failure_step = step;
    result.rejection_reason = typeof error?.code === 'string' ? error.code : 'normal_main_flow_failed';
    if (root) result.root = { ...root };
    return result;
  }
}

