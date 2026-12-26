import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import type { AllowedModalScope, AllowedOwnedDocumentScope, AllowedRowEditScope, BackgroundWindowTarget, DecisionProposal, FrozenTaskProfile, NativeWindowTarget,
  OwnedFirstSaveScope,
  OperatorCommand, RowTableScope, StopAck, StopScope, StopDisposition, StopSource, ScopedWindowTarget, UiProjection } from '@computer-use/desktop-api';
import { NativeSession, type OwnedDocumentSessionServices } from '../src/main/nativeSession.js';
import { modalScopeForFrozenTask, rowPopupScopeForFrozenTask } from '../src/main/nativeSource.js';
import type { OwnedDocumentRegistration, OwnedUntitledDocumentRegistration } from '../src/main/ownedDocumentLaunch.js';
import { OWNED_FIRST_SAVE_STAGES, type OwnedFirstSaveCompletedReceipt,
  type OwnedFirstSaveReceiptChain } from '../src/main/ownedDocumentBootstrap.js';
import type { OwnedFirstSaveRootRevisitResult, OwnedRevisitChallenge, OwnedRevisitCompletion } from '../src/main/ownedRevisitTypes.js';
import type { SupervisorEvents, SupervisorOptions } from '../src/main/supervisor.js';
import { nativeUnavailableDomains } from './capabilityFixtures.js';

const bundle = 'com.lingxi.computer-user.guard-fixture';
const mvpFixtureBundle = 'com.lingxi.computer-user.mvp-fixture';
const now = 10_000;
const scopedTable: RowTableScope = {
  scroll_path: [{ role: 'ax_scroll_area', label: 'Archive' }],
  column_headers: ['Archive item'],
};
const rowEditTable: RowTableScope = {
  scroll_path: [
    { role: 'ax_scroll_area', label: 'Preferences content' },
    { role: 'ax_scroll_area', label: 'Records' },
  ],
  column_headers: ['Record', 'Status', 'Updated'],
};
const rowEditScope: AllowedRowEditScope = {
  application: 'Interaction Fixture',
  target: {
    table_scope: rowEditTable,
    conditions: [{ column_name: 'Record', value: { type: 'text', value: 'North team record 01' } }],
  },
  editor: 'Status', desired: 'Reviewed', no_unrelated_rows: true, no_unrelated_controls: true,
};
const rowEditProfile: FrozenTaskProfile = {
  catalog_id: 'a'.repeat(64), selector: 'b'.repeat(64), source_freeze_sha256: 'c'.repeat(64),
  source_request_sha256: 'd'.repeat(64), goals_sha256: 'e'.repeat(64), suite: 'fixture', task_id: 'LIST-04', seed: 1,
};
const rowEditCommand: Extract<OperatorCommand, { command: 'create_frozen_row_edit_task' }> = {
  command: 'create_frozen_row_edit_task', objective: 'Set the North team record 01 status to Reviewed.',
  allowed_row_edit_scope: rowEditScope, profile: rowEditProfile,
};
const modalProfile: FrozenTaskProfile = {
  catalog_id: 'f'.repeat(64), selector: 'a'.repeat(64), source_freeze_sha256: 'b'.repeat(64),
  source_request_sha256: 'c'.repeat(64), goals_sha256: 'd'.repeat(64), suite: 'fixture', task_id: 'MODAL-01', seed: 1,
};
const modalAllowedScope: AllowedModalScope = {
  kind: 'dismiss_notice', application: 'Interaction Fixture', modal: '会话提示', control: '继续',
  background: 'unchanged', no_unrelated_controls: true,
};
const modalCommand: Extract<OperatorCommand, { command: 'create_frozen_modal_task' }> = {
  command: 'create_frozen_modal_task', objective: '继续会话提示。',
  allowed_modal_scope: modalAllowedScope, profile: modalProfile,
};
function view(targetBundle = bundle, windowId = 'window-9'): UiProjection {
  return { revision: 1, mode: 'observe', root: null, pending_confirmation: null, timeline: [], stop_status: 'not_stopped', cleanup: 'not_needed',
    capabilities: { backend: 'macos', execution_domain: 'foreground_native', domains: nativeUnavailableDomains(), input: 'unavailable', human_input: 'available', hit_test: 'available', policy: 'atomic_only', max_uninterruptible_ms: 100,
      identity: { session_epoch: 1, surface: { id: 'desktop', epoch: 1 }, clock_domain: 'macos/1/wall', dependencies: {} } },
    observation: { sources: [], frame: null, target_app: targetBundle, target_name: 'Owned fixture', active_window: 'Proof',
      observed_target: {
        snapshot_id: 'snap-1', structure_sequence: 1, session_epoch: 1, app: targetBundle, pid: 42,
        window_id: windowId, window_title: 'Proof', observed_ms: 900, valid_until_ms: 2900,
        contains_private_fields: true,
      } } };
}
class Pipeline extends EventEmitter<SupervisorEvents> {
  readonly clockOriginUnixMs = 9000;
  projection: UiProjection = view();
  commands: OperatorCommand[] = [];
  admission?: UiProjection;
  admissionLatest?: UiProjection;
  stops = 0;
  stopReply?: Promise<StopAck>;
  handoffOwnedFirstSave?: (registration: object, deviceToken: string, sourceToken: string, signal: AbortSignal,
    deadlineAtMs: number, root: { root_task_id: string; task_revision: number; root_epoch: number }) => Promise<void>;
  revisitFirstSaveOwnedRoot?: (challenge: OwnedRevisitChallenge, signal: AbortSignal,
    root: { root_task_id: string; task_revision: number; root_epoch: number },
    oldSourceNamespace: string) => Promise<OwnedFirstSaveRootRevisitResult>;
  closed = false;
  close = async () => {};
  operator(command: OperatorCommand): void | Promise<UiProjection> {
    this.commands.push(command);
    if (command.command === 'create_frozen_modal_task' && this.admission) {
      this.projection = this.admissionLatest ?? this.admission;
      return Promise.resolve(this.admission);
    }
  }
  submitFrozenOwnedDocumentTask(command: Extract<OperatorCommand, { command: 'create_frozen_owned_document_task' }>): Promise<UiProjection> {
    this.commands.push(command);
    if (!this.admission) return Promise.reject(new Error('missing frozen owned-document admission fixture'));
    this.projection = this.admissionLatest ?? this.admission;
    return Promise.resolve(this.admission);
  }
  stopAtDevice() { this.stops += 1; }
  stopAtDeviceAndWait(scope: StopScope, disposition: StopDisposition, source: StopSource): Promise<StopAck> {
    this.stops += 1;
    return this.stopReply ?? Promise.resolve({ stop_seq: 2, stop_floor: 2, scope, disposition, source,
      revoked_permits: 0, cleanup: 'released', at_ms: now });
  }
  sendDecisionProposal(_proposal: DecisionProposal) {}
  image() { return null; }
  async shutdown() { await this.close(); this.closed = true; }
}
const options: SupervisorOptions = { binaries: { host: '/host', source: '/source', device: '/device' },
  nativeSource: { helperPath: '/source-helper', bundleId: bundle, pid: 42 } };
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function setup(confirm: (target: NativeWindowTarget) => Promise<boolean> = async () => true, targetBundle = bundle, windowId = 'window-9',
  sourceOverrides: Partial<NonNullable<SupervisorOptions['nativeSource']>> = {},
  projectionFactory: (targetBundle: string, windowId: string) => UiProjection = view,
  clock: () => number = () => now,
  ownedServices?: OwnedDocumentSessionServices) {
  const runs: Pipeline[] = [], configurations: SupervisorOptions[] = [];
  const initialOptions = { ...options, nativeSource: { ...options.nativeSource!, bundleId: targetBundle, ...sourceOverrides } };
  const session = await NativeSession.start(initialOptions, confirm, async (config) => {
    if (runs.length) assert.equal(runs.at(-1)!.closed, true, 'old device must exit before a new scope starts');
    configurations.push(config); const run = new Pipeline(); run.projection = projectionFactory(targetBundle, windowId); runs.push(run); return run;
  }, clock, ownedServices);
  return { session, runs, configurations, first: runs[0]! };
}

async function firstSaveHandoffFixture(outputDirectory: string) {
  const contents = 'approved TextEdit contents\n';
  const scope: AllowedOwnedDocumentScope = {
    task_id: 'TEXTEDIT-01', seed: 1,
    application: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit' },
    output_directory: outputDirectory, file_name: 'cu-mvp-textedit-01.txt',
    document_format: 'plain_text', initial_state: 'absent_untitled_first_save', no_other_files: true,
    operations: ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'],
  };
  const profile: FrozenTaskProfile = {
    catalog_id: '1'.repeat(64), selector: '2'.repeat(64), source_freeze_sha256: '3'.repeat(64),
    source_request_sha256: '4'.repeat(64), goals_sha256: '5'.repeat(64), suite: 'textedit', task_id: 'TEXTEDIT-01', seed: 1,
  };
  const command: Extract<OperatorCommand, { command: 'create_frozen_owned_document_task' }> = {
    command: 'create_frozen_owned_document_task', objective: 'Write the approved TextEdit contents.',
    allowed_owned_document_scope: scope, profile,
  };
  const registration = {
    allowedFirstSaveScope: () => scope,
    requestedContents: () => contents,
    processId: () => 42,
    activateForObservation: async () => true,
    stop: async () => 'stopped' as const,
    beginFirstSave: () => ({ authorizeExecutionRequest: () => {}, terminate: () => {} }),
  } as unknown as OwnedUntitledDocumentRegistration;
  const runner = {
    launch: async () => { throw new Error('caller text is forbidden'); },
    launchFrozenExistingFile: async () => { throw new Error('TEXTEDIT-01 must start untitled'); },
    launchFrozenUntitled: async () => registration,
    stopAll: async () => ['stopped'] as const,
  };
  const configurations: SupervisorOptions[] = [];
  const runs: Pipeline[] = [];
  const services: OwnedDocumentSessionServices = {
    createRunner: () => runner, createFrozenUntitledRunner: () => runner,
    confirmEdit: async () => true, confirmSave: async () => true, canPlan: () => true,
  };
  const session = await NativeSession.start(options, async () => true, async config => {
    configurations.push(config);
    const pipeline = new Pipeline();
    pipeline.projection = view('com.apple.TextEdit', 'textedit-window-42');
    runs.push(pipeline);
    return pipeline;
  }, () => now, services);
  await session.prepareFrozenOwnedDocumentTask(command);
  const pipeline = runs[1]!;
  const admitted: UiProjection = {
    ...pipeline.projection,
    root: { root_task_id: 'first-save-root', root_epoch: 3, task_revision: 4, state: 'running',
      headline: 'Writing the requested TextEdit contents', attempts_used: 0, attempts_max: 10 },
  };
  pipeline.admission = admitted;
  await session.submitFrozenOwnedDocumentTask(command);
  const promotedRegistration = {} as OwnedDocumentRegistration;
  (session as unknown as { firstSavePromotion: unknown }).firstSavePromotion = {
    registration: promotedRegistration,
    completion: { scope: { root_task_id: 'first-save-root', task_revision: 4, root_epoch: 3, session_epoch: 1 } },
    deviceToken: 'a'.repeat(64), sourceToken: 'b'.repeat(64),
  };
  return { session, pipeline, handler: configurations[1]!.ownedFirstSaveControlHandler!, promotedRegistration };
}

function installFirstSaveRevisitAnchor(fixture: Awaited<ReturnType<typeof firstSaveHandoffFixture>>) {
  const contents = 'approved TextEdit contents\n';
  const scope: OwnedFirstSaveScope = {
    root_task_id: 'first-save-root', task_revision: 4, root_epoch: 3, session_epoch: 1,
    task_id: 'TEXTEDIT-01', attempt_id: 'first-save-attempt',
    untitled_registration_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    owner_process: { pid: 42, start_seconds: 1_790_000_000, start_micros: 123_456 },
    owner_window_id: 'textedit-window-42', target_directory_sha256: 'd'.repeat(64),
    target_path_sha256: 'e'.repeat(64), requested_content_sha256: 'c'.repeat(64),
    requested_content_byte_count: Buffer.byteLength(contents, 'utf8'),
  };
  const targetRefs: Record<(typeof OWNED_FIRST_SAVE_STAGES)[number], string> = {
    edit_receiver: 'owned-first-save:text-receiver',
    open_save_panel: 'owned-first-save:save-as-menu-item',
    set_directory: 'owned-first-save:save-panel:directory',
    set_filename: 'owned-first-save:save-panel:filename',
    commit_save: 'owned-first-save:save-panel:save',
  };
  let predecessor: string | null = null;
  const receipts: OwnedFirstSaveCompletedReceipt[] = OWNED_FIRST_SAVE_STAGES.map((stage, index) => {
    const submittedAt = index === 4 ? 700 : 100 + index * 150;
    const inputEnd = index === 4 ? 800 : submittedAt + 10;
    const intentId = index === 4 ? 'commit-intent' : index === 3 ? 'set-filename-intent' : `first-save-intent-${index}`;
    const receipt: OwnedFirstSaveCompletedReceipt = {
      scope, stage, grant_id: `first-save-grant-${index}`, intent_id: intentId,
      predecessor_receipt_id: predecessor, status: 'completed', release_status: 'released',
      target_ref: targetRefs[stage], action_sha256: `${index}`.repeat(64), submitted_count: 1,
      submitted_at_ms: submittedAt, input_end_ms: inputEnd,
      command_end_ms: index === 4 ? 820 : inputEnd + 5,
      receipt_at_ms: index === 4 ? 830 : inputEnd + 10,
    };
    predecessor = intentId;
    return receipt;
  });
  const receipt = receipts.at(-1)!;
  const receiptChain: OwnedFirstSaveReceiptChain = { scope, receipts };
  const registrationInfo = {
    version: 1 as const, registration_id: '11111111-1111-4111-8111-111111111111', pid: 42,
    start_seconds: 1_790_000_000, start_micros: 123_456,
    executable_path: '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit', bundle_id: 'com.apple.TextEdit',
    document_path: `${scope.root_task_id}/cu-mvp-textedit-01.txt`, document_sha256: scope.requested_content_sha256,
    document_dev: 1, document_ino: 2, directory_dev: 3, directory_ino: 4, issued_unix_ms: now,
  };
  (fixture.session as unknown as { firstSavePendingRootRevisitAnchor: unknown }).firstSavePendingRootRevisitAnchor = {
    scope, finalReceipt: receipt, receiptChain,
    firstSaveSourceNamespace: '11111111-1111-4111-8111-111111111111', firstSaveClockDomain: 'macos/1/wall',
    registration: fixture.promotedRegistration, registrationInfo,
  };
  return { scope, receipt, registrationInfo };
}

function firstSaveRevisitChallenge(
  scope: OwnedFirstSaveScope,
  registrationId: string,
  deadlineMs = 20_000,
): OwnedRevisitChallenge {
  return {
    version: 1, transition_id: '550e8400-e29b-41d4-a716-446655440000',
    root_task_id: scope.root_task_id, task_revision: scope.task_revision, root_epoch: scope.root_epoch,
    old_registration_id: registrationId, save_attempt_id: scope.attempt_id, save_intent_id: 'commit-intent',
    save_span: { from_ms: 700, to_ms: 800 }, expected_sha256: scope.requested_content_sha256,
    expected_byte_length: scope.requested_content_byte_count, old_device_session_epoch: 2,
    expected_device_session_epoch: 3, old_source_namespace: '22222222-2222-4222-8222-222222222222',
    clock_domain: 'macos/2/wall', deadline_ms: deadlineMs,
  };
}

function firstSaveRevisitResult(challenge: OwnedRevisitChallenge): OwnedFirstSaveRootRevisitResult {
  const registration = { stop: async () => 'stopped' as const } as unknown as OwnedDocumentRegistration;
  const newRegistration = {
    version: 1 as const, registration_id: '22222222-2222-4222-8222-222222222222', pid: 43,
    start_seconds: 1_790_000_010, start_micros: 654_321,
    executable_path: '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit', bundle_id: 'com.apple.TextEdit',
    document_path: '/private/tmp/cu-mvp-textedit-01.txt', document_sha256: challenge.expected_sha256,
    document_dev: 1, document_ino: 22, directory_dev: 3, directory_ino: 4, issued_unix_ms: now,
  };
  const version = { dev: 1, ino: 22, size: challenge.expected_byte_length, sha256: challenge.expected_sha256,
    mtime_ns: '1', ctime_ns: '1' };
  const completion: OwnedRevisitCompletion = {
    version: 1, transition_id: challenge.transition_id, root_task_id: challenge.root_task_id,
    task_revision: challenge.task_revision, root_epoch: challenge.root_epoch, new_registration: newRegistration,
    file_lineage: { directory_dev: 3, directory_ino: 4, before_close: version, after_close: version, after_reopen: version },
    new_device_session_epoch: challenge.expected_device_session_epoch, reopen_boundary_ms: 9_500,
    clock_domain: challenge.clock_domain,
  };
  return { completion, registration, deviceToken: 'c'.repeat(64), sourceToken: 'd'.repeat(64) };
}

function scopedView(targetBundle = mvpFixtureBundle, windowId = 'window-9', update?: (value: ScopedWindowTarget) => void): UiProjection {
  const projection = view(targetBundle, windowId);
  const scoped: ScopedWindowTarget = {
    target: {
      snapshot_id: 'scoped-snap-1', structure_sequence: 5, session_epoch: 1, app: targetBundle, pid: 42,
      window_id: windowId, window_title: 'Proof', frame_points: [-22, 20, 641, 481],
      observed_ms: 900, valid_until_ms: 2900, contains_private_fields: false,
    },
    table_scope: scopedTable,
    source: {
      source_session_id: 'source-session-1', session_epoch: 1,
      process: { pid: 42, start_seconds: 1_790_000_000, start_micros: 123_456 },
      origin_window_id: windowId,
      origin_window_frame: { x: -21.5, y: 20, width: 640.5, height: 480.5 },
      verified_source_sequence: 5, verified_observed_ms: 900,
    },
    root_identity_hash: 'a'.repeat(64),
  };
  update?.(scoped);
  projection.observation!.observed_target = null;
  projection.observation!.scoped_window_target = scoped;
  return projection;
}

function scopedReadAfterConsent(sequence: number, observedMs: number,
  update?: (value: ScopedWindowTarget) => void): UiProjection {
  return scopedView(mvpFixtureBundle, 'window-9', (value) => {
    value.target.snapshot_id = `scoped-snap-${sequence}`;
    value.target.structure_sequence = sequence;
    value.target.observed_ms = observedMs;
    value.target.valid_until_ms = observedMs + 2_000;
    value.source.verified_source_sequence = sequence;
    value.source.verified_observed_ms = observedMs;
    update?.(value);
  });
}

function withHealthyScreenshotCapture(projection: UiProjection): UiProjection {
  const streamId = 'source-stream-1';
  projection.observation!.frame = {
    frame_id: 'frame-1', stream_id: streamId, geometry_revision: 1, width_px: 640, height_px: 480,
    status: 'complete', healthy: true, dropped_frames: 0, pixel_age_ms: 0,
  };
  projection.observation!.sources = [{ source: 'screenshot', state: 'available', at_ms: 900,
    provenance: { session_epoch: 1, stream_id: streamId, source_sequence: 5 } }];
  return projection;
}

function backgroundTarget(targetBundle = mvpFixtureBundle, windowId = 'window-9', update?: (value: BackgroundWindowTarget) => void): BackgroundWindowTarget {
  const target: BackgroundWindowTarget = {
    snapshot_id: 'background-snap-1',
    app: targetBundle,
    pid: 42,
    window_id: windowId,
    window_title: 'Background Proof',
    frame_points: [-22, 20, 641, 481],
    structure_sequence: 5,
    session_epoch: 1,
    observed_ms: 900,
    valid_until_ms: 2_900,
    source: {
      window: {
        source_session_id: 'background-source-session-1',
        session_epoch: 1,
        process: { pid: 42, start_seconds: 1_790_000_000, start_micros: 123_456 },
        origin_window_id: windowId,
        origin_window_frame: { x: -21.5, y: 20, width: 640.5, height: 480.5 },
        verified_source_sequence: 5,
        verified_observed_ms: 900,
      },
      hidden: { state: 'known', value: false },
      minimized: { state: 'known', value: false },
      target_context_hash: `tc1:${'a'.repeat(64)}`,
    },
  };
  update?.(target);
  return target;
}

function backgroundView(targetBundle = mvpFixtureBundle, windowId = 'window-9', update?: (value: BackgroundWindowTarget) => void): UiProjection {
  const projection = view(targetBundle, windowId);
  projection.observation!.background_window_target = backgroundTarget(targetBundle, windowId, update);
  return projection;
}

async function setupBackground(confirm: (target: NativeWindowTarget, domain?: string) => Promise<boolean> = async () => true,
  update?: (value: BackgroundWindowTarget) => void) {
  return setup(confirm, mvpFixtureBundle, 'window-9', { backgroundWindowId: 'window-9' },
    (targetBundle, windowId) => backgroundView(targetBundle, windowId, update));
}

async function setupScoped(confirm: (target: NativeWindowTarget) => Promise<boolean> = async () => true,
  clock: () => number = () => now) {
  const f = await setup(confirm, mvpFixtureBundle, 'window-9',
    { sourceReadWindowId: 'window-9', tableScope: scopedTable }, view, clock);
  f.first.projection = withHealthyScreenshotCapture(scopedView());
  return f;
}

async function setupRowEdit(scopeInstalled = false, candidateVisible = true) {
  const rowPopupScope = scopeInstalled ? rowPopupScopeForFrozenTask(rowEditProfile, rowEditScope) : undefined;
  return setup(async () => true, mvpFixtureBundle, 'window-9', {
    sourceReadWindowId: 'window-9', tableScope: rowEditTable,
    ...(rowPopupScope ? { rowPopupScope } : {}),
  }, (targetBundle, windowId) => {
    const projection = scopedView(targetBundle, windowId, target => { target.table_scope = rowEditTable; });
    if (!candidateVisible) projection.observation!.scoped_window_target = null;
    return projection;
  });
}

test('startup permission is discarded; renderer mode cannot enable native input', async () => {
  let config: SupervisorOptions | undefined;
  const session = await NativeSession.start({ ...options, mode: 'execute', nativeSource: { ...options.nativeSource!, authorizedWindowId: 'window-9',
    authorizedProcessIdentity: { pid: 42, start_seconds: 1_790_000_000, start_micros: 123_456 } } }, async () => true,
    async (value) => { config = value; return new Pipeline(); }, () => now);
  assert.equal(config?.mode, 'observe'); assert.equal(config?.nativeSource?.authorizedWindowId, undefined);
  assert.equal(config?.nativeSource?.authorizedProcessIdentity, undefined);
  assert.throws(() => session.operator({ command: 'set_mode', mode: 'execute' }), /Authorize/);
  await session.shutdown();
});

test('startup rejects conflicting Source-read and preexisting authorized windows before discarding consent', async () => {
  let starts = 0;
  await assert.rejects(NativeSession.start({ ...options, nativeSource: {
    ...options.nativeSource!, sourceReadWindowId: 'window-9', authorizedWindowId: 'window-10',
  } }, async () => true, async () => { starts += 1; return new Pipeline(); }, () => now), /must match/);
  assert.equal(starts, 0);
});

test('selecting the fixed browser profile replaces and cancels the prior Root in a fresh observing session', async () => {
  const runs: Pipeline[] = [];
  const configurations: SupervisorOptions[] = [];
  const session = await NativeSession.start({ binaries: options.binaries }, async () => true,
    async (config) => {
      if (runs.length) assert.equal(runs.at(-1)!.closed, true, 'the previous process tree closes before browser startup');
      configurations.push(config);
      const next = new Pipeline();
      runs.push(next);
      return next;
    }, () => now);
  runs[0]!.projection.root = {
    root_task_id: 'old-root', task_revision: 1, root_epoch: 1,
    state: 'running', headline: 'old work', attempts_used: 1, attempts_max: 3,
  };

  await session.startBrowserProfile({
    browserPageProfile: { kind: 'fixture_background_option' },
    browserSource: { chromeExecutable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      fixturePath: '/checkout/fixtures/headless/readonly-page.html' },
  });

  assert.equal(runs.length, 2);
  assert.ok(runs[0]!.stops > 0, 'the old Device receives a direct stop before replacement');
  assert.ok(runs[0]!.commands.some((command) => command.command === 'stop_task' && command.root_task_id === null),
    'the old Root is cancelled rather than resumed under the browser profile');
  assert.equal(configurations[1]!.mode, 'observe');
  assert.deepEqual(configurations[1]!.browserPageProfile, { kind: 'fixture_background_option' });
  assert.deepEqual(configurations[1]!.browserSource, {
    chromeExecutable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    fixturePath: '/checkout/fixtures/headless/readonly-page.html',
  });
  assert.equal(session.authorization.phase, 'not_native');
  assert.equal(session.ownedDocumentStatus.can_create, false, 'owned-document startup is closed in browser mode');
  assert.equal(session.canConfigureModel, false, 'model authorization is closed in browser mode');
  await session.shutdown();
});

test('a fixed browser profile cannot be mixed into a native session', async () => {
  const f = await setup();
  await assert.rejects(f.session.startBrowserProfile({
    browserPageProfile: { kind: 'fixture_background_option' },
    browserSource: { chromeExecutable: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      fixturePath: '/checkout/fixtures/headless/readonly-page.html' },
  }), /cannot be mixed/);
  assert.equal(f.runs.length, 1);
  assert.equal(f.first.closed, false);
  await f.session.shutdown();
});

test('background read metadata never becomes foreground consent and startup clears all input grants', async () => {
  const f = await setup(async () => true, mvpFixtureBundle, 'window-9', {
    backgroundWindowId: 'window-9',
    authorizedBackgroundWindowId: 'window-9',
    authorizedProcessIdentity: { pid: 42, start_seconds: 1_790_000_000, start_micros: 123_456 },
  });
  assert.equal(f.configurations[0]!.mode, 'observe');
  assert.equal(f.configurations[0]!.nativeSource?.backgroundWindowId, 'window-9');
  assert.equal(f.configurations[0]!.nativeSource?.authorizedWindowId, undefined);
  assert.equal(f.configurations[0]!.nativeSource?.authorizedBackgroundWindowId, undefined);
  assert.equal(f.configurations[0]!.nativeSource?.authorizedProcessIdentity, undefined);
  assert.equal(f.session.authorization.candidate, null, 'foreground observed_target cannot authorize the background domain');
  assert.equal(f.session.authorization.candidate_domain, null);
  assert.equal(f.session.authorization.can_authorize, false);
  await f.session.shutdown();
});

test('BackgroundAx candidate uses only its fresh TargetContext window and fixed Source birth identity', async () => {
  const f = await setupBackground();
  const candidate = f.session.authorization.candidate;
  assert.equal(f.session.authorization.candidate_domain, 'background_ax');
  assert.deepEqual(candidate && {
    snapshot_id: candidate.snapshot_id, app: candidate.app, pid: candidate.pid,
    window_id: candidate.window_id, window_title: candidate.window_title, frame_points: candidate.frame_points,
  }, {
    snapshot_id: 'background-snap-1', app: mvpFixtureBundle, pid: 42,
    window_id: 'window-9', window_title: 'Background Proof', frame_points: [-22, 20, 641, 481],
  });
  f.first.projection.observation!.active_window = 'Different foreground window';
  f.first.projection.observation!.observed_target!.app = 'foreign.foreground';
  assert.equal(f.session.authorization.candidate_domain, 'background_ax',
    'GlobalFocus and observed_target do not select or replace the logical background target');

  const invalid: Array<[string, (value: BackgroundWindowTarget) => void]> = [
    ['stale', (value) => { value.valid_until_ms = 1_000; }],
    ['future', (value) => { value.observed_ms = 1_001; value.source.window.verified_observed_ms = 1_001; }],
    ['long TTL', (value) => { value.valid_until_ms = value.observed_ms + 2_001; }],
    ['epoch', (value) => { value.session_epoch = 2; }],
    ['PID', (value) => { value.pid = 43; value.source.window.process.pid = 43; }],
    ['window', (value) => { value.window_id = 'window-10'; value.source.window.origin_window_id = 'window-10'; }],
    ['hash', (value) => { value.source.target_context_hash = `TC1:${'a'.repeat(64)}`; }],
    ['unsafe kernel seconds', (value) => { value.source.window.process.start_seconds = Number.MAX_SAFE_INTEGER + 1; }],
    ['invalid kernel micros', (value) => { value.source.window.process.start_micros = 1_000_000; }],
    ['title', (value) => { value.window_title = '  '; }],
    ['frame', (value) => { value.frame_points[0] = -21; }],
    ['source session', (value) => { value.source.window.source_session_id = ''; }],
    ['sequence provenance', (value) => { value.source.window.verified_source_sequence = 4; }],
    ['time provenance', (value) => { value.source.window.verified_observed_ms = 899; }],
    ['hidden', (value) => { value.source.hidden = { state: 'unavailable' }; }],
    ['minimized', (value) => { value.source.minimized = { state: 'known', value: true }; }],
  ];
  for (const [label, update] of invalid) {
    const stale = await setupBackground(async () => true, update);
    assert.equal(stale.session.authorization.candidate, null, `${label} background context must fail closed`);
    assert.equal(stale.session.authorization.candidate_domain, null);
    await assert.rejects(stale.session.authorizeNativeWindow('background-snap-1'), /stale/);
    await stale.session.shutdown();
  }
  await f.session.shutdown();
});

test('fresh monotonic BackgroundAx evidence opens only after Main confirmation and pins its exact birth stamp', async () => {
  const approval = deferred<boolean>();
  const confirmations: Array<{ window_id: string; domain?: string }> = [];
  const f = await setupBackground(async (target, domain) => {
    confirmations.push({ window_id: target.window_id, domain });
    return approval.promise;
  });
  const pending = f.session.authorizeNativeWindow('background-snap-1');
  f.first.projection = backgroundView(mvpFixtureBundle, 'window-9', (value) => {
    value.snapshot_id = 'background-snap-2';
    value.structure_sequence = 6;
    value.observed_ms = 901;
    value.valid_until_ms = 2_901;
    value.source.window.verified_source_sequence = 6;
    value.source.window.verified_observed_ms = 901;
  });
  approval.resolve(true);
  await pending;

  assert.deepEqual(confirmations, [{ window_id: 'window-9', domain: 'background_ax' }]);
  assert.equal(f.runs.length, 2);
  assert.equal(f.configurations[1]!.mode, 'observe');
  const authorized = f.configurations[1]!.nativeSource!;
  assert.equal(authorized.backgroundWindowId, 'window-9');
  assert.equal(authorized.authorizedWindowId, undefined, 'background consent must not open foreground AXPress');
  assert.equal(authorized.authorizedBackgroundWindowId, 'window-9');
  assert.deepEqual(authorized.authorizedProcessIdentity, {
    pid: 42, start_seconds: 1_790_000_000, start_micros: 123_456,
  });
  assert.equal(f.session.authorization.phase, 'authorized');
  assert.equal(f.session.authorization.authorized_domain, 'background_ax');

  await f.session.revokeNativeWindow();
  assert.equal(f.configurations[2]!.nativeSource?.backgroundWindowId, 'window-9');
  assert.equal(f.configurations[2]!.nativeSource?.authorizedWindowId, undefined);
  assert.equal(f.configurations[2]!.nativeSource?.authorizedBackgroundWindowId, undefined);
  assert.equal(f.configurations[2]!.nativeSource?.authorizedProcessIdentity, undefined);
  assert.equal(f.session.authorization.authorized_domain, null);
  await f.session.shutdown();
});

test('BackgroundAx confirmation rejects changes to process, Source session, context hash, title, frame, epoch and monotonic provenance', async () => {
  const changes: Array<[string, (value: BackgroundWindowTarget, projection: UiProjection) => void]> = [
    ['Source session', (value) => { value.source.window.source_session_id = 'background-source-session-2'; value.source.target_context_hash = `tc1:${'b'.repeat(64)}`; }],
    ['kernel start stamp', (value) => { value.source.window.process.start_micros += 1; value.source.target_context_hash = `tc1:${'b'.repeat(64)}`; }],
    ['target-context hash', (value) => { value.source.target_context_hash = `tc1:${'b'.repeat(64)}`; }],
    ['window title', (value) => { value.window_title = 'Renamed'; }],
    ['frame', (value) => {
      value.source.window.origin_window_frame.x = -20.5;
      value.frame_points[0] = -21;
      value.source.target_context_hash = `tc1:${'b'.repeat(64)}`;
    }],
    ['window identity', (value) => { value.window_id = 'window-10'; value.source.window.origin_window_id = 'window-10'; }],
    ['PID', (value) => { value.pid = 43; value.source.window.process.pid = 43; }],
    ['session epoch', (value, projection) => {
      value.session_epoch = 2; value.source.window.session_epoch = 2;
      projection.capabilities!.identity.session_epoch = 2;
      value.source.target_context_hash = `tc1:${'b'.repeat(64)}`;
    }],
    ['source sequence regression', (value) => { value.structure_sequence = 4; value.source.window.verified_source_sequence = 4; }],
    ['source time regression', (value) => {
      value.observed_ms = 899; value.valid_until_ms = 2_899;
      value.source.window.verified_observed_ms = 899;
    }],
  ];
  for (const [label, update] of changes) {
    const approval = deferred<boolean>();
    const f = await setupBackground(() => approval.promise);
    const pending = f.session.authorizeNativeWindow('background-snap-1');
    f.first.projection = backgroundView(mvpFixtureBundle, 'window-9', (value) => update(value, f.first.projection));
    approval.resolve(true);
    await assert.rejects(pending, /changed/ , `${label} must invalidate the background consent anchor`);
    assert.equal(f.runs.length, 1, `${label} must not start a BackgroundAx Device session`);
    assert.equal(f.session.authorization.authorized, null);
    assert.equal(f.session.authorization.authorized_domain, null);
    await f.session.shutdown();
  }
});

test('BackgroundAx cancel, active Root and uncertain cleanup never open an input session', async () => {
  const declined = await setupBackground(async () => false);
  await declined.session.authorizeNativeWindow('background-snap-1');
  assert.equal(declined.runs.length, 1);
  assert.equal(declined.session.authorization.phase, 'observing');
  assert.equal(declined.session.authorization.authorized_domain, null);
  await declined.session.shutdown();

  const busy = await setupBackground();
  busy.first.projection.root = { root_task_id: 'busy-root', root_epoch: 1, task_revision: 1,
    state: 'ready', headline: '', attempts_used: 0, attempts_max: 1 };
  assert.equal(busy.session.authorization.can_authorize, false);
  await assert.rejects(busy.session.authorizeNativeWindow('background-snap-1'), /busy/);
  assert.equal(busy.runs.length, 1);
  assert.equal(busy.first.stops, 0);
  await busy.session.shutdown();

  const cleanup = await setupBackground();
  cleanup.first.projection.cleanup = 'unknown';
  assert.equal(cleanup.session.authorization.can_authorize, false);
  await assert.rejects(cleanup.session.authorizeNativeWindow('background-snap-1'), /busy/);
  assert.equal(cleanup.runs.length, 1);
  await cleanup.session.shutdown();

  const cleanupDuringClose = await setupBackground();
  cleanupDuringClose.first.close = async () => { cleanupDuringClose.first.projection.cleanup = 'unknown'; };
  await assert.rejects(cleanupDuringClose.session.authorizeNativeWindow('background-snap-1'), /cleanup is unconfirmed/);
  assert.equal(cleanupDuringClose.runs.length, 1);
  assert.equal(cleanupDuringClose.session.authorization.authorized_domain, null);
  await cleanupDuringClose.session.shutdown();
});

test('Refresh observation restores a lost BackgroundAx read lease without carrying its input grant', async () => {
  const lost = await setupBackground();
  lost.first.projection.observation!.background_window_target = null;
  assert.equal(lost.session.authorization.candidate, null);
  assert.equal(lost.session.authorization.can_refresh_observation, true);
  await lost.session.refreshNativeObservation();
  assert.equal(lost.runs.length, 2);
  assert.equal(lost.first.stops, 0, 'idle read-only refresh does not dispatch Device stop');
  assert.equal(lost.configurations[1]!.mode, 'observe');
  assert.equal(lost.configurations[1]!.nativeSource?.backgroundWindowId, 'window-9');
  assert.equal(lost.configurations[1]!.nativeSource?.authorizedWindowId, undefined);
  assert.equal(lost.configurations[1]!.nativeSource?.authorizedBackgroundWindowId, undefined);
  assert.equal(lost.configurations[1]!.nativeSource?.authorizedProcessIdentity, undefined);
  await lost.session.shutdown();

  const unavailable = await setupBackground();
  unavailable.first.emit('exit', 'source', 1, null);
  assert.equal(unavailable.session.authorization.phase, 'unavailable');
  assert.equal(unavailable.session.authorization.can_refresh_observation, true);
  await unavailable.session.refreshNativeObservation();
  assert.equal(unavailable.runs.length, 2);
  assert.equal(unavailable.configurations[1]!.nativeSource?.backgroundWindowId, 'window-9');
  assert.equal(unavailable.configurations[1]!.nativeSource?.authorizedBackgroundWindowId, undefined);
  assert.equal(unavailable.configurations[1]!.nativeSource?.authorizedProcessIdentity, undefined);
  await unavailable.session.shutdown();

  const busy = await setupBackground();
  busy.first.projection.observation!.background_window_target = null;
  busy.first.projection.root = { root_task_id: 'busy-root', root_epoch: 1, task_revision: 1,
    state: 'ready', headline: '', attempts_used: 0, attempts_max: 1 };
  assert.equal(busy.session.authorization.can_refresh_observation, false);
  await assert.rejects(busy.session.refreshNativeObservation(), /cannot be refreshed/);
  assert.equal(busy.runs.length, 1);
  assert.equal(busy.first.stops, 0);
  await busy.session.shutdown();

  const uncertain = await setupBackground();
  uncertain.first.projection.observation!.background_window_target = null;
  uncertain.first.projection.cleanup = 'unknown';
  assert.equal(uncertain.session.authorization.can_refresh_observation, false);
  await assert.rejects(uncertain.session.refreshNativeObservation(), /cannot be refreshed/);
  assert.equal(uncertain.runs.length, 1);
  await uncertain.session.shutdown();
});

test('only current registered metadata can open the native consent dialog', async () => {
  let prompts = 0;
  const f = await setup(async () => { prompts += 1; return true; });
  assert.equal(f.session.authorization.candidate_domain, 'foreground_native');
  await assert.rejects(f.session.authorizeNativeWindow('forged'), /stale/);
  f.first.projection.observation!.observed_target!.valid_until_ms = 1000;
  await assert.rejects(f.session.authorizeNativeWindow('snap-1'), /stale/);
  f.first.projection = view(); f.first.projection.observation!.observed_target!.app = 'unknown.app';
  await assert.rejects(f.session.authorizeNativeWindow('snap-1'), /stale/);
  assert.equal(prompts, 0); assert.equal(f.runs.length, 1); await f.session.shutdown();
});

test('scoped consent candidate requires its exact fixed Source policy and complete current anchor', async () => {
  const f = await setupScoped();
  assert.deepEqual(f.session.authorization.candidate && {
    snapshot_id: f.session.authorization.candidate.snapshot_id,
    app: f.session.authorization.candidate.app,
    pid: f.session.authorization.candidate.pid,
    window_id: f.session.authorization.candidate.window_id,
    window_title: f.session.authorization.candidate.window_title,
    frame_points: f.session.authorization.candidate.frame_points,
  }, {
    snapshot_id: 'scoped-snap-1', app: mvpFixtureBundle, pid: 42, window_id: 'window-9',
    window_title: 'Proof', frame_points: [-22, 20, 641, 481],
  });
  const badEvidence: Array<[string, (value: ScopedWindowTarget) => void]> = [
    ['stale', (value) => { value.target.valid_until_ms = 1000; }],
    ['future', (value) => { value.target.observed_ms = 1001; value.source.verified_observed_ms = 1001; }],
    ['epoch', (value) => { value.target.session_epoch = 2; }],
    ['PID', (value) => { value.target.pid = 43; value.source.process.pid = 43; }],
    ['window', (value) => { value.target.window_id = 'window-10'; value.source.origin_window_id = 'window-10'; }],
    ['scope', (value) => { value.table_scope = { ...scopedTable, column_headers: ['Other'] }; }],
    ['hash', (value) => { value.root_identity_hash = 'A'.repeat(64); }],
    ['kernel PID', (value) => { value.source.process.pid = 43; }],
    ['unsafe kernel seconds', (value) => { value.source.process.start_seconds = Number.MAX_SAFE_INTEGER + 1; }],
    ['invalid kernel micros', (value) => { value.source.process.start_micros = 1_000_000; }],
    ['title', (value) => { value.target.window_title = null; }],
    ['frame', (value) => { value.target.frame_points = [-21, 20, 641, 481]; }],
    ['source session', (value) => { value.source.source_session_id = ''; }],
    ['provenance sequence', (value) => { value.source.verified_source_sequence = 4; }],
  ];
  for (const [label, update] of badEvidence) {
    const stale = await setupScoped();
    stale.first.projection = scopedView(mvpFixtureBundle, 'window-9', update);
    assert.equal(stale.session.authorization.candidate, null, `${label} evidence must not open consent`);
    await assert.rejects(stale.session.authorizeNativeWindow('scoped-snap-1'), /stale/);
    await stale.session.shutdown();
  }
  await f.session.shutdown();
});

test('a fresh same-root Source read can approve only after the real confirm callback and preserves read-only scope', async () => {
  const approval = deferred<boolean>();
  const f = await setupScoped(() => approval.promise);
  const pending = f.session.authorizeNativeWindow('scoped-snap-1');
  assert.throws(() => f.session.operator({ command: 'create_task', text: 'new' }), /changing/);
  f.first.projection = scopedView(mvpFixtureBundle, 'window-9', (value) => {
    value.target.snapshot_id = 'scoped-snap-2';
    value.target.structure_sequence = 6;
    value.target.observed_ms = 901;
    value.target.valid_until_ms = 2901;
    value.source.verified_source_sequence = 6;
    value.source.verified_observed_ms = 901;
  });
  approval.resolve(true);
  await pending;
  assert.equal(f.runs.length, 2);
  assert.equal(f.configurations[1]!.mode, 'observe');
  assert.deepEqual(f.configurations[1]!.nativeSource, {
    helperPath: '/source-helper', bundleId: mvpFixtureBundle, pid: 42,
    sourceReadWindowId: 'window-9', tableScope: scopedTable, authorizedWindowId: 'window-9',
    authorizedProcessIdentity: { pid: 42, start_seconds: 1_790_000_000, start_micros: 123_456 },
  });
  assert.equal(f.session.authorization.phase, 'authorized');
  assert.equal(f.session.authorization.authorized_domain, 'foreground_native');
  await f.session.revokeNativeWindow();
  assert.equal(f.session.authorization.authorized_domain, null);
  assert.equal(f.configurations[2]!.nativeSource?.authorizedWindowId, undefined);
  assert.equal(f.configurations[2]!.nativeSource?.authorizedProcessIdentity, undefined);
  await f.session.shutdown();
});

test('scoped consent rechecks the root, source session, process start, title, frame, scope and monotonic source anchor', async () => {
  const changes: Array<[string, (value: ScopedWindowTarget) => void]> = [
    ['root identity', (value) => { value.root_identity_hash = 'b'.repeat(64); }],
    ['Source session', (value) => { value.source.source_session_id = 'source-session-2'; }],
    ['kernel start stamp', (value) => { value.source.process.start_micros += 1; }],
    ['window title', (value) => { value.target.window_title = 'Renamed'; }],
    ['frame', (value) => {
      value.source.origin_window_frame.x = -21.6;
    }],
    ['table scope', (value) => { value.table_scope = { ...scopedTable, column_headers: ['Other'] }; }],
    ['source sequence regression', (value) => {
      value.target.structure_sequence = 4; value.source.verified_source_sequence = 4;
    }],
    ['source time regression', (value) => {
      value.target.observed_ms = 899; value.target.valid_until_ms = 2899; value.source.verified_observed_ms = 899;
    }],
    ['window identity', (value) => { value.target.window_id = 'window-10'; value.source.origin_window_id = 'window-10'; }],
    ['process PID', (value) => { value.target.pid = 43; value.source.process.pid = 43; }],
    ['session epoch', (value) => { value.target.session_epoch = 2; value.source.session_epoch = 2; }],
  ];
  for (const [label, update] of changes) {
    const approval = deferred<boolean>();
    const f = await setupScoped(() => approval.promise);
    const pending = f.session.authorizeNativeWindow('scoped-snap-1');
    f.first.projection = scopedView(mvpFixtureBundle, 'window-9', update);
    approval.resolve(true);
    await assert.rejects(pending, /changed/, `${label} must invalidate the consent anchor`);
    assert.equal(f.runs.length, 1, `${label} must not start an input session`);
    assert.equal(f.session.authorization.authorized, null);
    await f.session.shutdown();
  }
});

test('scoped consent waits for a newer same-session Source read after the dialog clears its candidate', async () => {
  const approval = deferred<boolean>();
  let clockNow = now;
  const f = await setupScoped(() => approval.promise, () => clockNow);
  const pending = f.session.authorizeNativeWindow('scoped-snap-1');
  f.first.projection.observation!.scoped_window_target = null;
  approval.resolve(true);
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));

  assert.equal(f.session.authorization.phase, 'authorizing');
  assert.match(f.session.authorization.reason ?? '', /Return to the selected window/);
  assert.equal(f.runs.length, 1, 'no replacement session starts while the same Source scope is unproved');

  // A sequence increase alone is insufficient when the observation predates
  // the real confirmation boundary in the Source clock domain.
  clockNow = 10_001;
  f.first.projection = scopedReadAfterConsent(6, 1_000);
  f.first.emit('projection', f.first.projection);
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(f.session.authorization.phase, 'authorizing');
  assert.equal(f.runs.length, 1);

  clockNow = 10_002;
  f.first.projection = scopedReadAfterConsent(7, 1_001);
  f.first.emit('projection', f.first.projection);
  await pending;
  assert.equal(f.runs.length, 2);
  assert.equal(f.configurations[1]!.nativeSource?.authorizedWindowId, 'window-9');
  assert.equal(f.configurations[1]!.nativeSource?.authorizedProcessIdentity?.start_micros, 123_456);
  assert.equal(f.session.authorization.phase, 'authorized');
  await f.session.shutdown();
});

test('a different scoped root, Source session, process stamp, or frame fails immediately during consent refresh', async () => {
  const changes: Array<[string, (value: ScopedWindowTarget) => void]> = [
    ['root identity', (value) => { value.root_identity_hash = 'b'.repeat(64); }],
    ['Source session', (value) => { value.source.source_session_id = 'source-session-2'; }],
    ['process stamp', (value) => { value.source.process.start_micros += 1; }],
    ['scope', (value) => { value.table_scope = { ...scopedTable, column_headers: ['Other'] }; }],
    ['frame', (value) => {
      value.target.frame_points = [-21, 20, 641, 481];
      value.source.origin_window_frame.x = -20.5;
    }],
  ];
  for (const [label, update] of changes) {
    const approval = deferred<boolean>();
    const f = await setupScoped(() => approval.promise);
    const pending = f.session.authorizeNativeWindow('scoped-snap-1');
    f.first.projection.observation!.scoped_window_target = null;
    approval.resolve(true);
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));

    f.first.projection = scopedReadAfterConsent(6, 900, update);
    const startedAt = Date.now();
    f.first.emit('projection', f.first.projection);
    await assert.rejects(pending, /changed/, label);
    assert.ok(Date.now() - startedAt < 500, `${label} should refuse without waiting for the timeout`);
    assert.equal(f.runs.length, 1, `${label} must not start an authorized session`);
    assert.equal(f.session.authorization.authorized, null);
    await f.session.shutdown();
  }
});

test('Stop, configuration lock, Source exit, active Root, uncertain cleanup, and shutdown cancel consent refresh', async () => {
  for (const interruptedBy of ['stop', 'configuration', 'source_exit', 'root', 'cleanup', 'shutdown'] as const) {
    const approval = deferred<boolean>();
    const f = await setupScoped(() => approval.promise);
    const pending = f.session.authorizeNativeWindow('scoped-snap-1');
    f.first.projection.observation!.scoped_window_target = null;
    approval.resolve(true);
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    assert.equal(f.session.authorization.phase, 'authorizing', `${interruptedBy} test must reach the refresh wait`);

    let releaseConfiguration: (() => void) | undefined;
    let shutdown: Promise<void> | undefined;
    switch (interruptedBy) {
      case 'stop':
        f.session.stopAtDevice({ scope: 'all' }, 'cancel', 'global_hotkey');
        break;
      case 'configuration':
        releaseConfiguration = f.session.lockConfiguration(true);
        break;
      case 'source_exit':
        f.first.emit('exit', 'source', 1, null);
        break;
      case 'root':
        f.first.projection.root = { root_task_id: 'late-root', root_epoch: 1, task_revision: 1,
          state: 'ready', headline: '', attempts_used: 0, attempts_max: 1 };
        f.first.emit('projection', f.first.projection);
        break;
      case 'cleanup':
        f.first.projection.cleanup = 'unknown';
        f.first.emit('projection', f.first.projection);
        break;
      case 'shutdown':
        shutdown = f.session.shutdown();
        break;
    }

    const pattern = interruptedBy === 'root' ? /busy/
      : interruptedBy === 'cleanup' ? /cleanup is unconfirmed/
        : interruptedBy === 'configuration' ? /busy/
          : /cancelled|exited/;
    await assert.rejects(pending, pattern, interruptedBy);
    assert.equal(f.runs.length, 1, `${interruptedBy} must not start an input session`);
    assert.equal(f.session.authorization.authorized, null);
    releaseConfiguration?.();
    if (shutdown) await shutdown;
    else await f.session.shutdown();
  }
});

test('scoped consent refresh expires after a bounded wait and asks the person to return to the selected window', async () => {
  const approval = deferred<boolean>();
  const f = await setupScoped(() => approval.promise);
  const pending = f.session.authorizeNativeWindow('scoped-snap-1');
  f.first.projection.observation!.scoped_window_target = null;
  const startedAt = Date.now();
  approval.resolve(true);
  await assert.rejects(pending, /Return to the selected window/);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs >= 4_500 && elapsedMs < 8_000, `refresh deadline should be bounded near five seconds (observed ${elapsedMs}ms)`);
  assert.equal(f.runs.length, 1);
  assert.equal(f.session.authorization.phase, 'observing');
  assert.match(f.session.authorization.reason ?? '', /Return to the selected window/);
  await f.session.shutdown();
});

test('scoped cancellation, a busy root, or unknown cleanup never grants input', async () => {
  const declined = await setupScoped(async () => false);
  await declined.session.authorizeNativeWindow('scoped-snap-1');
  assert.equal(declined.runs.length, 1);
  assert.equal(declined.session.authorization.phase, 'observing');
  await declined.session.shutdown();

  for (const state of ['root', 'cleanup'] as const) {
    const approval = deferred<boolean>();
    const f = await setupScoped(() => approval.promise);
    const pending = f.session.authorizeNativeWindow('scoped-snap-1');
    if (state === 'root') f.first.projection.root = {
      root_task_id: 'busy-root', root_epoch: 1, task_revision: 1, state: 'ready', headline: '', attempts_used: 0, attempts_max: 1,
    };
    else f.first.projection.cleanup = 'unknown';
    approval.resolve(true);
    await assert.rejects(pending, state === 'root' ? /busy/ : /cleanup is unconfirmed/);
    assert.equal(f.runs.length, 1);
    assert.equal(f.session.authorization.authorized, null);
    await f.session.shutdown();
  }

  const approval = deferred<boolean>();
  const stopped = await setupScoped(() => approval.promise);
  const pending = stopped.session.authorizeNativeWindow('scoped-snap-1');
  stopped.session.stopAtDevice({ scope: 'all' }, 'cancel', 'global_hotkey');
  approval.resolve(true);
  await assert.rejects(pending, /cancelled/);
  assert.equal(stopped.runs.length, 1);
  assert.equal(stopped.session.authorization.authorized, null);
  await stopped.session.shutdown();

  const shutdownApproval = deferred<boolean>();
  const shuttingDown = await setupScoped(() => shutdownApproval.promise);
  const authorization = shuttingDown.session.authorizeNativeWindow('scoped-snap-1');
  const shutdown = shuttingDown.session.shutdown();
  shutdownApproval.resolve(true);
  await assert.rejects(authorization, /cancelled/);
  await shutdown;
  assert.equal(shuttingDown.runs.length, 1);

  const cleanup = await setupScoped();
  cleanup.first.close = async () => { cleanup.first.projection.cleanup = 'unknown'; };
  await assert.rejects(cleanup.session.authorizeNativeWindow('scoped-snap-1'), /cleanup is unconfirmed/);
  assert.equal(cleanup.runs.length, 1, 'unknown cleanup during replacement must prevent authorized startup');
  assert.equal(cleanup.session.authorization.authorized, null);
  await cleanup.session.shutdown();

  const expiry = await setupScoped();
  expiry.first.close = async () => {
    expiry.first.projection = scopedView(mvpFixtureBundle, 'window-9', (value) => { value.target.valid_until_ms = 1000; });
  };
  await assert.rejects(expiry.session.authorizeNativeWindow('scoped-snap-1'), /changed or expired/);
  assert.equal(expiry.runs.length, 1, 'expired evidence during old-process cleanup must prevent authorized startup');
  await expiry.session.shutdown();

  const busyDuringClose = await setupScoped();
  busyDuringClose.first.close = async () => {
    busyDuringClose.first.projection.root = {
      root_task_id: 'busy-root', root_epoch: 1, task_revision: 1, state: 'ready', headline: '', attempts_used: 0, attempts_max: 1,
    };
  };
  await assert.rejects(busyDuringClose.session.authorizeNativeWindow('scoped-snap-1'), /became busy/);
  assert.equal(busyDuringClose.runs.length, 1);
  await busyDuringClose.session.shutdown();
});

test('refresh observation restores the fixed read-only Source lease after its scoped census is cleared', async () => {
  const f = await setupScoped();
  f.first.projection.observation!.scoped_window_target = null;
  assert.equal(f.session.authorization.candidate, null, 'cleared scoped evidence must not be reused as consent');
  assert.equal(f.session.authorization.can_refresh_observation, true);

  await f.session.refreshNativeObservation();

  assert.equal(f.runs.length, 2);
  assert.equal(f.first.closed, true);
  assert.equal(f.first.stops, 0, 'refresh must not dispatch a task stop');
  assert.equal(f.configurations[1]!.mode, 'observe');
  assert.deepEqual(f.configurations[1]!.nativeSource, {
    helperPath: '/source-helper', bundleId: mvpFixtureBundle, pid: 42,
    sourceReadWindowId: 'window-9', tableScope: scopedTable,
    authorizedWindowId: undefined, authorizedProcessIdentity: undefined,
  });
  assert.equal(f.session.authorization.phase, 'observing');
  assert.equal(f.session.authorization.authorized, null);
  assert.equal(f.session.authorization.can_authorize, false, 'the new generic projection carries no scoped candidate');
  await f.session.shutdown();
});

test('explicit refresh recovers failed capture even with a fresh scoped AX candidate', async () => {
  const f = await setupScoped();
  assert.notEqual(f.session.authorization.candidate, null);
  assert.equal(f.session.authorization.can_refresh_observation, false, 'healthy AX alone does not request replacement');
  await assert.rejects(f.session.refreshNativeObservation(), /cannot be refreshed/,
    'a healthy current capture must not be replaced');
  assert.equal(f.runs.length, 1);
  assert.equal(f.first.stops, 0);
  f.first.projection.observation!.frame!.healthy = false;
  f.first.projection.observation!.frame!.status = 'stopped';
  f.first.projection.observation!.frame!.pixel_age_ms = 10_000;
  f.first.projection.observation!.sources = [{ source: 'screenshot', state: 'degraded',
    reason: 'Pixels expired.', at_ms: 900,
    provenance: { session_epoch: 1, stream_id: 'source-stream-1', source_sequence: 6 } }];
  assert.equal(f.session.authorization.can_refresh_observation, true);
  await f.session.refreshNativeObservation();
  assert.equal(f.runs.length, 2);
  assert.equal(f.first.closed, true);
  assert.equal(f.first.stops, 0);
  assert.equal(f.configurations[1]!.mode, 'observe');
  assert.deepEqual(f.configurations[1]!.nativeSource?.tableScope, scopedTable);
  assert.equal(f.configurations[1]!.nativeSource?.authorizedWindowId, undefined);
  assert.equal(f.configurations[1]!.nativeSource?.authorizedProcessIdentity, undefined);
  assert.equal(f.session.authorization.authorized, null);
  await f.session.shutdown();
});

test('explicit refresh replaces a scoped read when screenshot health is available but the current frame is missing', async () => {
  const f = await setupScoped();
  assert.notEqual(f.session.authorization.candidate, null);
  assert.equal(f.first.projection.observation!.sources[0]!.state, 'available');
  f.first.projection.observation!.frame = null;
  assert.equal(f.session.authorization.can_refresh_observation, true);

  await f.session.refreshNativeObservation();

  assert.equal(f.runs.length, 2);
  assert.equal(f.first.closed, true);
  assert.equal(f.first.stops, 0);
  assert.equal(f.configurations[1]!.mode, 'observe');
  assert.equal(f.configurations[1]!.nativeSource?.authorizedWindowId, undefined);
  assert.equal(f.configurations[1]!.nativeSource?.authorizedProcessIdentity, undefined);
  assert.equal(f.session.authorization.authorized, null);
  await f.session.shutdown();
});

test('refresh observation recovers an unavailable Source process with no input-window or process-birth grant', async () => {
  const f = await setupScoped();
  f.first.emit('exit', 'source', 1, null);
  assert.equal(f.session.authorization.phase, 'unavailable');
  assert.equal(f.session.authorization.can_refresh_observation, true);

  await f.session.refreshNativeObservation();

  assert.equal(f.runs.length, 2);
  assert.equal(f.configurations[1]!.mode, 'observe');
  assert.equal(f.configurations[1]!.nativeSource?.sourceReadWindowId, 'window-9');
  assert.deepEqual(f.configurations[1]!.nativeSource?.tableScope, scopedTable);
  assert.equal(f.configurations[1]!.nativeSource?.authorizedWindowId, undefined);
  assert.equal(f.configurations[1]!.nativeSource?.authorizedProcessIdentity, undefined);
  assert.equal(f.session.authorization.phase, 'observing');
  assert.equal(f.session.authorization.authorized, null);
  await f.session.shutdown();
});

test('refresh refuses active roots, uncertain cleanup and model configuration locks without stopping or replacing', async () => {
  const active = await setupScoped();
  active.first.projection.root = { root_task_id: 'busy-root', root_epoch: 1, task_revision: 1,
    state: 'ready', headline: '', attempts_used: 0, attempts_max: 1 };
  assert.equal(active.session.authorization.can_refresh_observation, false);
  await assert.rejects(active.session.refreshNativeObservation(), /cannot be refreshed/);
  assert.equal(active.runs.length, 1);
  assert.equal(active.first.stops, 0, 'refresh refusal must not send a device stop to an active root');
  assert.equal(active.first.closed, false);
  await active.session.shutdown();

  const cleanup = await setupScoped();
  cleanup.first.projection.cleanup = 'unknown';
  assert.equal(cleanup.session.authorization.can_refresh_observation, false);
  await assert.rejects(cleanup.session.refreshNativeObservation(), /cannot be refreshed/);
  assert.equal(cleanup.runs.length, 1);
  assert.equal(cleanup.first.stops, 0);
  await cleanup.session.shutdown();

  const locked = await setupScoped();
  const release = locked.session.lockConfiguration();
  assert.equal(locked.session.authorization.can_refresh_observation, false);
  await assert.rejects(locked.session.refreshNativeObservation(), /cannot be refreshed/);
  assert.equal(locked.runs.length, 1);
  release();
  await locked.session.shutdown();
});

test('refresh rechecks Root and cleanup after closing the old Source session', async () => {
  const busyDuringClose = await setupScoped();
  busyDuringClose.first.projection.observation!.scoped_window_target = null;
  busyDuringClose.first.close = async () => {
    busyDuringClose.first.projection.root = { root_task_id: 'late-root', root_epoch: 1, task_revision: 1,
      state: 'ready', headline: '', attempts_used: 0, attempts_max: 1 };
  };
  await assert.rejects(busyDuringClose.session.refreshNativeObservation(), /busy or cleanup/);
  assert.equal(busyDuringClose.runs.length, 1);
  assert.equal(busyDuringClose.first.stops, 0);
  await busyDuringClose.session.shutdown();

  const cleanupDuringClose = await setupScoped();
  cleanupDuringClose.first.projection.observation!.scoped_window_target = null;
  cleanupDuringClose.first.close = async () => { cleanupDuringClose.first.projection.cleanup = 'unknown'; };
  await assert.rejects(cleanupDuringClose.session.refreshNativeObservation(), /busy or cleanup/);
  assert.equal(cleanupDuringClose.runs.length, 1);
  await cleanupDuringClose.session.shutdown();
});

test('a concurrent refresh is rejected while the previous session replacement is changing', async () => {
  const f = await setupScoped();
  f.first.projection.observation!.scoped_window_target = null;
  const close = deferred<void>();
  f.first.close = () => close.promise;
  const refresh = f.session.refreshNativeObservation();
  assert.equal(f.session.authorization.phase, 'switching');
  await assert.rejects(f.session.refreshNativeObservation(), /cannot be refreshed/);
  close.resolve();
  await refresh;
  assert.equal(f.runs.length, 2);
  await f.session.shutdown();
});

test('refresh refuses a consent transition and a closing session', async () => {
  const approval = deferred<boolean>();
  const authorizing = await setupScoped(() => approval.promise);
  const authorization = authorizing.session.authorizeNativeWindow('scoped-snap-1');
  assert.equal(authorizing.session.authorization.can_refresh_observation, false);
  await assert.rejects(authorizing.session.refreshNativeObservation(), /cannot be refreshed/);
  approval.resolve(false);
  await authorization;
  assert.equal(authorizing.runs.length, 1);
  await authorizing.session.shutdown();

  const closing = await setupScoped();
  const close = deferred<void>();
  closing.first.close = () => close.promise;
  const shutdown = closing.session.shutdown();
  assert.equal(closing.session.authorization.can_refresh_observation, false);
  await assert.rejects(closing.session.refreshNativeObservation(), /cannot be refreshed/);
  close.resolve();
  await shutdown;
  assert.equal(closing.runs.length, 1);
});

test('an active task or unknown cleanup forbids replacing its input scope', async () => {
  const f = await setup();
  f.first.projection.root = { root_task_id: 'r', root_epoch: 1, task_revision: 1, state: 'ready', headline: '', attempts_used: 0, attempts_max: 1 };
  await assert.rejects(f.session.authorizeNativeWindow('snap-1'), /busy/);
  f.first.projection.root = null; f.first.projection.cleanup = 'unknown';
  await assert.rejects(f.session.authorizeNativeWindow('snap-1'), /busy/);
  assert.equal(f.runs.length, 1); await f.session.shutdown();
});

test('replacement cannot erase held, unknown or failed cleanup from the old device', async () => {
  for (const cleanup of ['held', 'unknown', 'failed'] as const) {
    const f = await setup();
    f.first.projection.cleanup = cleanup;
    assert.equal(f.session.canConfigureModel, false);
    let projected: UiProjection | undefined;
    f.session.on('projection', (value) => { projected = value; });
    await f.session.revokeNativeWindow();
    assert.equal(f.runs[1]!.projection.cleanup, 'not_needed');
    assert.equal(f.session.projection?.cleanup, 'unknown'); assert.equal(projected?.cleanup, 'unknown');
    assert.equal(f.session.authorization.can_authorize, false); assert.equal(f.session.canConfigureModel, false);
    assert.throws(() => f.session.operator({ command: 'set_mode', mode: 'execute' }), /cleanup is unconfirmed/);
    await f.session.shutdown();
  }
});

test('declining permission leaves the same observation session and never starts input', async () => {
  const f = await setup(async () => false);
  await f.session.authorizeNativeWindow('snap-1');
  assert.equal(f.session.authorization.phase, 'observing'); assert.equal(f.runs.length, 1);
  await f.session.shutdown();
});

test('fresh metadata for the same window can confirm; the new session is fixed and starts observing', async () => {
  const approval = deferred<boolean>(); const f = await setup(() => approval.promise);
  const pending = f.session.authorizeNativeWindow('snap-1');
  assert.throws(() => f.session.operator({ command: 'create_task', text: 'new' }), /changing/);
  f.first.projection.observation!.observed_target!.snapshot_id = 'snap-2';
  approval.resolve(true); await pending;
  assert.equal(f.session.authorization.phase, 'authorized'); assert.equal(f.configurations[1]!.nativeSource?.authorizedWindowId, 'window-9');
  assert.equal(f.configurations[1]!.mode, 'observe'); assert.equal(f.first.closed, true);
  await f.session.revokeNativeWindow();
  assert.equal(f.configurations[2]!.nativeSource?.authorizedWindowId, undefined); assert.equal(f.session.authorization.phase, 'observing');
  await f.session.shutdown();
});

test('the explicitly approved MVP fixture produces only its exact fixed native window scope', async () => {
  let prompted: { app: string; pid: number; window_id: string; snapshot_id: string } | undefined;
  const f = await setup(async (target: NativeWindowTarget) => {
    prompted = { app: target.app, pid: target.pid, window_id: target.window_id, snapshot_id: target.snapshot_id };
    return true;
  }, mvpFixtureBundle, 'window-9');
  assert.deepEqual(f.session.authorization.candidate && {
    app: f.session.authorization.candidate.app,
    pid: f.session.authorization.candidate.pid,
    window_id: f.session.authorization.candidate.window_id,
    snapshot_id: f.session.authorization.candidate.snapshot_id,
  }, { app: mvpFixtureBundle, pid: 42, window_id: 'window-9', snapshot_id: 'snap-1' });

  await f.session.authorizeNativeWindow('snap-1');
  assert.deepEqual(prompted, { app: mvpFixtureBundle, pid: 42, window_id: 'window-9', snapshot_id: 'snap-1' });
  assert.equal(f.configurations.length, 2);
  assert.equal(f.configurations[1]!.mode, 'observe');
  assert.deepEqual(f.configurations[1]!.nativeSource, {
    helperPath: '/source-helper', bundleId: mvpFixtureBundle, pid: 42, authorizedWindowId: 'window-9',
  });
  assert.equal(f.session.authorization.authorized?.app, mvpFixtureBundle);
  await f.session.shutdown();
});

test('MVP authorization still rejects foreign or invalid window metadata and a declined prompt', async () => {
  let prompts = 0;
  const f = await setup(async () => { prompts += 1; return false; }, mvpFixtureBundle, 'window-9');
  f.first.projection.observation!.observed_target!.app = 'foreign.app';
  await assert.rejects(f.session.authorizeNativeWindow('snap-1'), /stale/);
  f.first.projection = view(mvpFixtureBundle, 'window-4294967296');
  await assert.rejects(f.session.authorizeNativeWindow('snap-1'), /stale/);
  f.first.projection = view(mvpFixtureBundle, 'window-9');
  await f.session.authorizeNativeWindow('snap-1');

  assert.equal(prompts, 1);
  assert.equal(f.runs.length, 1, 'declining consent must not configure another device scope');
  assert.equal(f.session.authorization.phase, 'observing');
  assert.equal(f.session.authorization.authorized, null);
  await f.session.shutdown();
});

test('stopping during an MVP fixture consent prompt prevents the fixed scope from starting', async () => {
  const approval = deferred<boolean>();
  const f = await setup(() => approval.promise, mvpFixtureBundle, 'window-9');
  const pending = f.session.authorizeNativeWindow('snap-1');
  f.session.stopAtDevice({ scope: 'all' }, 'cancel', 'global_hotkey');
  approval.resolve(true);
  await assert.rejects(pending, /cancelled/);
  assert.equal(f.runs.length, 1);
  assert.equal(f.session.authorization.authorized, null);
  assert.equal(f.configurations.some(config => config.nativeSource?.authorizedWindowId !== undefined), false);
  await f.session.shutdown();
});

test('the MVP fixture window must remain the same throughout consent', async () => {
  const approval = deferred<boolean>();
  const f = await setup(() => approval.promise, mvpFixtureBundle, 'window-9');
  const pending = f.session.authorizeNativeWindow('snap-1');
  f.first.projection.observation!.observed_target!.window_id = 'window-10';
  approval.resolve(true);
  await assert.rejects(pending, /changed/);
  assert.equal(f.runs.length, 1);
  assert.equal(f.session.authorization.authorized, null);
  assert.equal(f.configurations.some(config => config.nativeSource?.authorizedWindowId !== undefined), false);
  await f.session.shutdown();
});

test('a changed window, expiry or process exit during confirmation cannot grant permission', async () => {
  for (const change of ['window', 'expiry', 'exit']) {
    const approval = deferred<boolean>(); const f = await setup(() => approval.promise);
    const pending = f.session.authorizeNativeWindow('snap-1');
    if (change === 'window') f.first.projection.observation!.observed_target!.window_id = 'window-10';
    if (change === 'expiry') f.first.projection.observation!.observed_target!.valid_until_ms = 1000;
    if (change === 'exit') f.first.emit('exit', 'source', 1, null);
    approval.resolve(true); await assert.rejects(pending, /changed|cancelled/);
    assert.equal(f.runs.length, 1); assert.equal(f.session.authorization.authorized, null); await f.session.shutdown();
  }
});

test('Stop invalidates a pending native dialog even if it later approves', async () => {
  const approval = deferred<boolean>(); const f = await setup(() => approval.promise);
  const pending = f.session.authorizeNativeWindow('snap-1');
  f.session.stopAtDevice({ scope: 'all' }, 'cancel', 'global_hotkey');
  approval.resolve(true); await assert.rejects(pending, /cancelled/);
  assert.equal(f.runs.length, 1); assert.ok(f.first.stops > 0); await f.session.shutdown();
});

test('revocation fences late approval and replaces the session without restoring tasks', async () => {
  const approval = deferred<boolean>(); const f = await setup(() => approval.promise);
  const pending = f.session.authorizeNativeWindow('snap-1');
  await f.session.revokeNativeWindow(); approval.resolve(true); await assert.rejects(pending, /cancelled/);
  assert.equal(f.runs.length, 2); assert.equal(f.configurations[1]!.nativeSource?.authorizedWindowId, undefined);
  assert.equal(f.session.projection?.root, null); await f.session.shutdown();
});

test('revocation while the old process is closing never starts the approved input session', async () => {
  const closed = deferred<void>(); const f = await setup(); f.first.close = () => closed.promise;
  const pending = f.session.authorizeNativeWindow('snap-1'); await Promise.resolve();
  const revoke = f.session.revokeNativeWindow(); closed.resolve(); await pending; await revoke;
  assert.equal(f.runs.length, 2); assert.equal(f.configurations[1]!.nativeSource?.authorizedWindowId, undefined);
  assert.equal(f.session.authorization.phase, 'observing'); await f.session.shutdown();
});

test('old projections and release acknowledgements are detached from the replacement', async () => {
  const f = await setup(); let acknowledgements = 0;
  f.session.on('stopAck', () => { acknowledgements += 1; });
  await f.session.authorizeNativeWindow('snap-1');
  f.first.emit('projection', { ...view(), mode: 'execute' });
  f.first.emit('stopAck', {} as SupervisorEvents['stopAck'][0]);
  assert.equal(f.session.projection?.mode, 'observe'); assert.equal(acknowledgements, 0);
  assert.equal(f.first.listenerCount('projection'), 0); await f.session.shutdown();
});

test('a failed replacement closes admission and never falls back to fixture input', async () => {
  let starts = 0;
  const first = new Pipeline();
  const session = await NativeSession.start(options, async () => true, async () => { if (starts++) throw new Error('device unavailable'); return first; }, () => now);
  await assert.rejects(session.authorizeNativeWindow('snap-1'), /device unavailable/);
  assert.equal(first.closed, true); assert.equal(session.authorization.phase, 'unavailable');
  assert.throws(() => session.operator({ command: 'create_task', text: 'new' }), /unavailable/);
  await session.shutdown(); assert.equal(starts, 2);
});

test('concurrent shutdown waits for a replacement already starting and closes that process', async () => {
  const starting = deferred<Pipeline>(); const next = new Pipeline(); let starts = 0;
  const session = await NativeSession.start(options, async () => true, async () => starts++ ? starting.promise : new Pipeline(), () => now);
  const pending = session.authorizeNativeWindow('snap-1');
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  const closing = session.shutdown(); assert.equal(session.shutdown(), closing);
  starting.resolve(next); await pending; await closing;
  assert.equal(next.closed, true); assert.equal(session.projection, null);
});

test('workflow cleanup requires a correlated fresh Device ACK and fresh terminal Host projection', async () => {
  const f = await setup();
  f.first.projection.root = { root_task_id: 'workflow-root', root_epoch: 1, task_revision: 1, state: 'running', headline: '', attempts_used: 0, attempts_max: 1 };
  const correlated = deferred<StopAck>();
  f.first.stopReply = correlated.promise;
  let settled = false;
  const barrier = f.session.stopTaskAndWait('workflow-root', 1000).then(value => { settled = true; return value; });
  const ack: StopAck = { stop_seq: 2, stop_floor: 2, scope: { scope: 'root', root_id: 'workflow-root' }, disposition: 'cancel',
    source: 'supervisor', revoked_permits: 0, cleanup: 'released', at_ms: 1000 };
  f.first.emit('stopAck', ack); // An unrelated event cannot stand in for the correlated direct reply.
  f.first.projection = { ...f.first.projection, revision: 1, root: { ...f.first.projection.root, state: 'cancelled' }, cleanup: 'released' };
  f.first.emit('projection', f.first.projection);
  await Promise.resolve();
  assert.equal(settled, false);
  correlated.resolve(ack);
  await Promise.resolve();
  assert.equal(settled, false, 'a projection at or before the call-time revision is stale');
  f.first.projection = { ...f.first.projection, revision: 2, cleanup: 'unknown' };
  f.first.emit('projection', f.first.projection);
  await Promise.resolve();
  assert.equal(settled, false, 'a fresh terminal projection still needs confirmed cleanup');
  f.first.projection = { ...f.first.projection, revision: 3, cleanup: 'released' };
  f.first.emit('projection', f.first.projection);
  assert.equal(await barrier, true);
  assert.equal(f.first.stops, 1);
  assert.deepEqual(f.first.commands.at(-1), { command: 'stop_task', root_task_id: 'workflow-root' });
  await f.session.shutdown();
});

test('unconfirmed workflow cleanup times out and keeps input closed', async () => {
  const f = await setup();
  f.first.projection.root = { root_task_id: 'workflow-root', root_epoch: 1, task_revision: 1, state: 'running', headline: '', attempts_used: 0, attempts_max: 1 };
  assert.equal(await f.session.stopTaskAndWait('workflow-root', 5), false);
  assert.throws(() => f.session.operator({ command: 'set_mode', mode: 'execute' }), /cleanup is unconfirmed/);
  await f.session.shutdown();
});

test('workflow cleanup fails closed when the Device exits before its correlated Stop reply', async () => {
  const f = await setup();
  f.first.projection.root = { root_task_id: 'workflow-root', root_epoch: 1, task_revision: 1, state: 'running', headline: '', attempts_used: 0, attempts_max: 1 };
  f.first.stopReply = deferred<StopAck>().promise;
  const barrier = f.session.stopTaskAndWait('workflow-root', 1000);
  f.first.emit('exit', 'device', 1, null);
  assert.equal(await barrier, false);
  assert.throws(() => f.session.operator({ command: 'set_mode', mode: 'execute' }), /cleanup is unconfirmed|session is changing or unavailable/);
  await f.session.shutdown();
});

test('a terminal but uncertain projection cannot satisfy workflow cleanup when an ACK arrives later', async () => {
  const f = await setup();
  f.first.projection.root = { root_task_id: 'workflow-root', root_epoch: 1, task_revision: 1, state: 'running', headline: '', attempts_used: 0, attempts_max: 1 };
  let settled = false;
  const barrier = f.session.stopTaskAndWait('workflow-root', 1000).then(value => { settled = true; return value; });
  f.first.projection = { ...f.first.projection, revision: 2, root: { ...f.first.projection.root, state: 'cancelled' }, cleanup: 'unknown' };
  f.first.emit('projection', f.first.projection);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  // The default fake pipeline's correlated Stop reply has arrived, but Host has not confirmed release yet.
  await Promise.resolve();
  assert.equal(settled, false);
  f.first.projection = { ...f.first.projection, revision: 3, cleanup: 'released' };
  f.first.emit('projection', f.first.projection);
  assert.equal(await barrier, true);
  await f.session.shutdown();
});

test('LIST-04 installs its exact Source popup ceiling before admission and drops any prior window consent', async () => {
  for (const alreadyConfigured of [false, true]) {
    const f = await setupRowEdit(alreadyConfigured);
    await f.session.authorizeNativeWindow('scoped-snap-1');
    assert.equal(f.session.authorization.phase, 'authorized');
    assert.equal(f.session.authorization.authorized?.window_id, 'window-9');

    await f.session.prepareFrozenRowEditTask(rowEditCommand);

    assert.equal(f.runs.length, 3, 'the old authorized Source process is replaced before Host admission');
    assert.equal(f.runs[1]!.closed, true);
    const installed = f.configurations[2]!;
    assert.equal(installed.mode, 'observe');
    assert.deepEqual(installed.nativeSource?.tableScope, rowEditTable);
    assert.deepEqual(installed.nativeSource?.rowPopupScope, rowPopupScopeForFrozenTask(rowEditProfile, rowEditScope));
    assert.equal(installed.nativeSource?.authorizedWindowId, undefined);
    assert.equal(installed.nativeSource?.authorizedProcessIdentity, undefined);
    assert.equal(f.session.authorization.phase, 'observing');
    assert.equal(f.session.authorization.authorized, null);
    assert.throws(() => f.session.operator({ command: 'set_mode', mode: 'execute' }), /Authorize/);
    assert.deepEqual(f.runs[2]!.commands, [], 'scope installation never forwards the task itself');
    await f.session.shutdown();
  }
});

test('LIST-04 Source preparation refuses active roots, uncertain cleanup, and overlapping replacements', async () => {
  const active = await setupRowEdit();
  active.first.projection.root = { root_task_id: 'busy-row-root', root_epoch: 1, task_revision: 1,
    state: 'running', headline: '', attempts_used: 0, attempts_max: 1 };
  await assert.rejects(active.session.prepareFrozenRowEditTask(rowEditCommand), /busy or cleanup is uncertain/);
  assert.equal(active.runs.length, 1);
  active.first.projection.root = null;
  active.first.projection.cleanup = 'unknown';
  await assert.rejects(active.session.prepareFrozenRowEditTask(rowEditCommand), /busy or cleanup is uncertain/);
  assert.equal(active.runs.length, 1);
  await active.session.shutdown();

  const changing = await setupRowEdit();
  const close = deferred<void>();
  changing.first.close = () => close.promise;
  const first = changing.session.prepareFrozenRowEditTask(rowEditCommand);
  await assert.rejects(changing.session.prepareFrozenRowEditTask(rowEditCommand), /busy or cleanup is uncertain/);
  close.resolve();
  await first;
  assert.equal(changing.runs.length, 2, 'only one replacement may install the requested ceiling');
  await changing.session.shutdown();
});

test('LIST-04 preparation waits for a candidate produced by its replacement Source session', async () => {
  const f = await setupRowEdit(false, false);
  const pending = f.session.prepareFrozenRowEditTask(rowEditCommand);
  await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(f.runs.length, 2);
  assert.equal(f.session.authorization.phase, 'observing');
  assert.equal(f.session.authorization.candidate, null);

  const fresh = scopedView(mvpFixtureBundle, 'window-9', target => { target.table_scope = rowEditTable; });
  fresh.observation!.scoped_window_target!.target.snapshot_id = 'row-edit-fresh-candidate';
  f.runs[1]!.projection = fresh;
  f.runs[1]!.emit('projection', fresh);
  await pending;

  assert.equal((f.session.authorization.candidate as NativeWindowTarget | null)?.snapshot_id, 'row-edit-fresh-candidate');
  assert.equal(f.session.authorization.can_authorize, true, 'the fresh candidate enables the existing independent window-consent path');
  assert.equal(f.runs[1]!.closed, false);
  assert.equal(f.runs[1]!.commands.length, 0, 'candidate readiness does not create a Host Root');
  await f.session.shutdown();
});

test('MODAL preparation installs only its fixed-parent Source scope and never forwards Host or Device work', async () => {
  const f = await setup(async () => true, mvpFixtureBundle, 'window-9', {
    sourceReadWindowId: 'window-9', tableScope: rowEditTable,
    rowRevisitScope: {} as NonNullable<NonNullable<SupervisorOptions['nativeSource']>['rowRevisitScope']>,
  });
  await f.session.prepareFrozenModalObservation(modalCommand);

  assert.equal(f.runs.length, 2);
  assert.equal(f.runs[0]!.closed, true);
  const installed = f.configurations[1]!;
  assert.equal(installed.mode, 'observe');
  assert.equal(installed.nativeSource?.sourceReadWindowId, 'window-9');
  assert.equal(installed.nativeSource?.modalParentWindowId, 'window-9');
  assert.deepEqual(installed.nativeSource?.modalScope, modalAllowedScope);
  assert.equal(installed.nativeSource?.tableScope, undefined);
  assert.equal(installed.nativeSource?.rowPopupScope, undefined);
  assert.equal(installed.nativeSource?.rowRevisitScope, undefined);
  assert.equal(installed.nativeSource?.authorizedWindowId, undefined);
  assert.equal(f.session.authorization.can_authorize, true);
  assert.throws(() => f.session.operator(modalCommand), /only admits its prepared frozen MODAL task through Main/);
  assert.throws(() => f.session.operator({ command: 'create_task', text: 'continue the dialog' }), /only admits its prepared frozen MODAL task through Main/);
  assert.throws(() => f.session.operator({ command: 'set_mode', mode: 'execute' }), /requires the exact authorized parent/);
  assert.equal(f.runs[1]!.commands.length, 0, 'scope installation leaves Host and Device task lanes closed');

  await f.session.authorizeNativeWindow('snap-1');
  const authorized = f.configurations[2]!;
  assert.equal(authorized.nativeSource?.modalParentWindowId, 'window-9');
  assert.equal(authorized.nativeSource?.authorizedWindowId, 'window-9');
  assert.throws(() => f.session.operator({ command: 'set_mode', mode: 'execute' }), /requires the exact authorized parent/,
    'window consent alone cannot execute without this Main-admitted frozen root');
  assert.equal(f.runs[2]!.commands.length, 0);
  await f.session.shutdown();
});

test('MODAL Main admission is correlated to one authorized frozen root before execution is enabled', async () => {
  const f = await setup(async () => true, mvpFixtureBundle, 'window-9', { sourceReadWindowId: 'window-9' });
  await f.session.prepareFrozenModalObservation(modalCommand);
  await f.session.authorizeNativeWindow('snap-1');
  const pipeline = f.runs[2]!;
  const admitted: UiProjection = {
    ...pipeline.projection,
    revision: 2,
    root: { root_task_id: 'modal-root', root_epoch: 1, task_revision: 1, state: 'compiling_goal',
      headline: 'Compiling modal goal', attempts_used: 0, attempts_max: 10 },
  };
  pipeline.admission = admitted;

  assert.throws(() => f.session.operator({ command: 'set_mode', mode: 'execute' }), /requires the exact authorized parent/);
  const result = await f.session.submitFrozenModalTask(modalCommand);
  assert.equal(result.root?.root_task_id, 'modal-root');
  assert.deepEqual(pipeline.commands, [modalCommand]);
  await f.session.operator({ command: 'set_mode', mode: 'execute' });
  assert.deepEqual(pipeline.commands.at(-1), { command: 'set_mode', mode: 'execute' });
  assert.throws(() => f.session.operator({ command: 'create_task', text: 'another modal task' }), /only admits its prepared frozen MODAL task through Main/);
  await f.session.shutdown();
});

test('MODAL execution anchor is invalidated when the same root advances task_revision', async () => {
  const f = await setup(async () => true, mvpFixtureBundle, 'window-9', { sourceReadWindowId: 'window-9' });
  await f.session.prepareFrozenModalObservation(modalCommand);
  await f.session.authorizeNativeWindow('snap-1');
  const pipeline = f.runs[2]!;
  const admitted: UiProjection = {
    ...pipeline.projection,
    revision: 2,
    root: { root_task_id: 'modal-root', root_epoch: 1, task_revision: 1, state: 'compiling_goal',
      headline: 'Compiling modal goal', attempts_used: 0, attempts_max: 10 },
  };
  pipeline.admission = admitted;
  await f.session.submitFrozenModalTask(modalCommand);

  const revised: UiProjection = { ...admitted, revision: 3, root: { ...admitted.root!, task_revision: 2 } };
  pipeline.projection = revised;
  pipeline.emit('projection', revised);
  assert.throws(() => f.session.operator({ command: 'set_mode', mode: 'execute' }), /requires the exact authorized parent/);
  await f.session.shutdown();
});

test('MODAL pending admission cannot anchor when its live Root revision differs from the correlated ACK', async () => {
  const f = await setup(async () => true, mvpFixtureBundle, 'window-9', { sourceReadWindowId: 'window-9' });
  await f.session.prepareFrozenModalObservation(modalCommand);
  await f.session.authorizeNativeWindow('snap-1');
  const pipeline = f.runs[2]!;
  const acknowledged: UiProjection = {
    ...pipeline.projection,
    revision: 2,
    root: { root_task_id: 'modal-root', root_epoch: 1, task_revision: 1, state: 'compiling_goal',
      headline: 'Compiling modal goal', attempts_used: 0, attempts_max: 10 },
  };
  pipeline.admission = acknowledged;
  pipeline.admissionLatest = { ...acknowledged, revision: 3,
    root: { ...acknowledged.root!, task_revision: 2 } };

  await assert.rejects(f.session.submitFrozenModalTask(modalCommand), /Host did not confirm the exact frozen MODAL task admission/);
  assert.throws(() => f.session.operator({ command: 'set_mode', mode: 'execute' }), /requires the exact authorized parent/);
  await f.session.shutdown();
});

test('MODAL candidate and consent stay bound to the configured parent, never a different foreground window', async () => {
  const wrong = await setup(async () => true, mvpFixtureBundle, 'window-10', {
    sourceReadWindowId: 'window-9',
  });
  const preparing = wrong.session.prepareFrozenModalObservation(modalCommand);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  wrong.runs[1]!.emit('exit', 'source', 1, null);
  await assert.rejects(preparing, /MODAL Source observation changed before window consent/);
  assert.equal(wrong.session.authorization.candidate, null);
  assert.equal(wrong.session.authorization.can_authorize, false);
  await assert.rejects(wrong.session.authorizeNativeWindow('snap-1'), /stale/);
  assert.equal(wrong.runs.length, 2);
  assert.equal(wrong.runs[1]!.commands.length, 0);
  await wrong.session.shutdown();

  const startupAuthorized = await setup(async () => true, mvpFixtureBundle, 'window-9', {
    authorizedWindowId: 'window-9',
    modalScope: modalScopeForFrozenTask(modalProfile, modalAllowedScope),
    modalParentWindowId: 'window-9',
  });
  assert.equal(startupAuthorized.configurations[0]!.nativeSource?.sourceReadWindowId, 'window-9',
    'a previously approved fixed parent remains read-only after startup consent is cleared');
  assert.equal(startupAuthorized.configurations[0]!.nativeSource?.authorizedWindowId, undefined);
  assert.equal(startupAuthorized.session.authorization.can_authorize, true);
  assert.throws(() => startupAuthorized.session.operator({ command: 'set_mode', mode: 'execute' }), /requires the exact authorized parent/);
  await startupAuthorized.session.shutdown();

  await assert.rejects(setup(async () => true, mvpFixtureBundle, 'window-9', {
    modalScope: modalScopeForFrozenTask(modalProfile, modalAllowedScope), modalParentWindowId: 'window-9',
  }), /trusted fixed Source or authorized window/,
  'the configured parent cannot be inferred from a candidate');
});

test('TEXTEDIT-01 first-save installs its exact observe-only owner before one typed Root admission', async () => {
  const contents = 'approved TextEdit contents\n';
  const scope: AllowedOwnedDocumentScope = {
    task_id: 'TEXTEDIT-01', seed: 1,
    application: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit' },
    output_directory: '/private/tmp/cu-first-save-test', file_name: 'cu-mvp-textedit-01.txt',
    document_format: 'plain_text', initial_state: 'absent_untitled_first_save', no_other_files: true,
    operations: ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'],
  };
  const profile: FrozenTaskProfile = {
    catalog_id: '1'.repeat(64), selector: '2'.repeat(64), source_freeze_sha256: '3'.repeat(64),
    source_request_sha256: '4'.repeat(64), goals_sha256: '5'.repeat(64), suite: 'textedit', task_id: 'TEXTEDIT-01', seed: 1,
  };
  const command: Extract<OperatorCommand, { command: 'create_frozen_owned_document_task' }> = {
    command: 'create_frozen_owned_document_task', objective: 'Write the approved TextEdit contents.',
    allowed_owned_document_scope: scope, profile,
  };
  let activationCalls = 0;
  let registrationStopCalls = 0;
  const registration = {
    allowedFirstSaveScope: () => scope,
    requestedContents: () => contents,
    processId: () => 42,
    activateForObservation: async () => { activationCalls += 1; return true; },
    stop: async () => { registrationStopCalls += 1; return 'stopped' as const; },
    beginFirstSave: () => { throw new Error('no stage can start before exact Root admission'); },
  } as unknown as OwnedUntitledDocumentRegistration;
  const runner = {
    launch: async () => { throw new Error('caller text is forbidden'); },
    launchFrozenExistingFile: async () => { throw new Error('TEXTEDIT-01 must start untitled'); },
    launchFrozenUntitled: async () => registration,
    stopAll: async () => ['stopped'] as const,
  };
  const configs: SupervisorOptions[] = [];
  const runs: Pipeline[] = [];
  const services: OwnedDocumentSessionServices = {
    createRunner: () => runner,
    createFrozenUntitledRunner: taskId => {
      assert.equal(taskId, 'TEXTEDIT-01');
      return runner;
    },
    confirmEdit: async () => true,
    confirmSave: async () => true,
    canPlan: () => true,
  };
  const session = await NativeSession.start(options, async () => true, async config => {
    if (runs.length) assert.equal(runs.at(-1)!.closed, true);
    configs.push(config);
    const run = new Pipeline();
    run.projection = view('com.apple.TextEdit', 'textedit-window-42');
    runs.push(run);
    return run;
  }, () => now, services);

  await session.prepareFrozenOwnedDocumentTask(command);
  assert.equal(activationCalls, 1);
  assert.equal(configs.length, 2);
  const installed = configs[1]!;
  assert.equal(installed.mode, 'observe');
  assert.equal(installed.nativeSource?.bundleId, 'com.apple.TextEdit');
  assert.equal(installed.nativeSource?.pid, 42);
  assert.equal(installed.nativeSource?.authorizedWindowId, undefined);
  assert.equal(installed.nativeSource?.modalScope, undefined);
  assert.equal(installed.nativeSource?.rowRevisitScope, undefined);
  assert.equal(installed.nativeSource?.tableScope, undefined);
  assert.equal(installed.ownedUntitledDocument, registration);
  assert.equal(installed.ownedFirstSaveBootstrap?.registration, registration);
  assert.equal(installed.ownedFirstSaveBootstrap?.requestedContents, contents);
  assert.equal(typeof installed.ownedFirstSaveControlHandler, 'function');
  assert.throws(() => session.operator({ command: 'create_task', text: 'another task' }), /admits only its frozen Root/);
  assert.throws(() => session.operator({ command: 'set_mode', mode: 'execute' }), /first-save admits only/);

  const pipeline = runs[1]!;
  const admitted: UiProjection = {
    ...pipeline.projection,
    root: { root_task_id: 'first-save-root', root_epoch: 3, task_revision: 4, state: 'running',
      headline: 'Writing the requested TextEdit contents', attempts_used: 0, attempts_max: 10 },
  };
  pipeline.admission = admitted;
  assert.equal((await session.submitFrozenOwnedDocumentTask(command)).root?.root_task_id, 'first-save-root');
  await session.operator({ command: 'set_mode', mode: 'execute' });
  assert.deepEqual(pipeline.commands, [command, { command: 'set_mode', mode: 'execute' }]);
  pipeline.emit('exit', 'source', 1, null);
  assert.throws(() => session.operator({ command: 'set_mode', mode: 'execute' }), /admits only its frozen Root/);
  const delayedAuthorize = await installed.ownedFirstSaveControlHandler!({
    type: 'first_save_authorize', version: 1, request_id: 'first-save-source-exit', request: {
      grant: {
        scope: { root_task_id: 'first-save-root', root_epoch: 3, task_revision: 4,
          session_epoch: 1, task_id: 'TEXTEDIT-01', untitled_registration_id: 'first-save-registration',
          owner_process: { pid: 42 } },
        stage: 'edit_receiver', source_proof: { read: { clock_domain: 'shared-clock-test' } },
      },
    },
  });
  assert.deepEqual(delayedAuthorize, {
    type: 'first_save_authorized', version: 1, request_id: 'first-save-source-exit', accepted: false,
  });
  await session.shutdown();
  assert.equal(registrationStopCalls, 1, 'a Source exit revokes the untitled process authority');
});

test('TEXTEDIT first-save execute and Source proof are revoked if the admitted Root revision changes', async () => {
  const contents = 'approved TextEdit contents\n';
  const allowedScope: AllowedOwnedDocumentScope = {
    task_id: 'TEXTEDIT-01', seed: 1,
    application: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit' },
    output_directory: '/private/tmp/cu-first-save-revision-test', file_name: 'cu-mvp-textedit-01.txt',
    document_format: 'plain_text', initial_state: 'absent_untitled_first_save', no_other_files: true,
    operations: ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'],
  };
  const profile: FrozenTaskProfile = {
    catalog_id: '1'.repeat(64), selector: '2'.repeat(64), source_freeze_sha256: '3'.repeat(64),
    source_request_sha256: '4'.repeat(64), goals_sha256: '5'.repeat(64), suite: 'textedit', task_id: 'TEXTEDIT-01', seed: 1,
  };
  const command: Extract<OperatorCommand, { command: 'create_frozen_owned_document_task' }> = {
    command: 'create_frozen_owned_document_task', objective: 'Write the approved TextEdit contents.',
    allowed_owned_document_scope: allowedScope, profile,
  };
  let beginCalls = 0;
  let registrationStopCalls = 0;
  const registration = {
    allowedFirstSaveScope: () => allowedScope,
    requestedContents: () => contents,
    processId: () => 42,
    activateForObservation: async () => true,
    stop: async () => { registrationStopCalls += 1; return 'stopped' as const; },
    beginFirstSave: () => { beginCalls += 1; throw new Error('the fixture stops after Root pinning'); },
  } as unknown as OwnedUntitledDocumentRegistration;
  const runner = {
    launch: async () => { throw new Error('caller text is forbidden'); },
    launchFrozenExistingFile: async () => { throw new Error('TEXTEDIT-01 must start untitled'); },
    launchFrozenUntitled: async () => registration,
    stopAll: async () => ['stopped'] as const,
  };
  const configs: SupervisorOptions[] = [];
  const runs: Pipeline[] = [];
  const services: OwnedDocumentSessionServices = {
    createRunner: () => runner,
    createFrozenUntitledRunner: () => runner,
    confirmEdit: async () => true,
    confirmSave: async () => true,
    canPlan: () => true,
  };
  const session = await NativeSession.start(options, async () => true, async config => {
    configs.push(config);
    const run = new Pipeline();
    run.projection = view('com.apple.TextEdit', 'textedit-window-42');
    runs.push(run);
    return run;
  }, () => now, services);
  await session.prepareFrozenOwnedDocumentTask(command);
  const pipeline = runs[1]!;
  const admitted: UiProjection = {
    ...pipeline.projection,
    root: { root_task_id: 'first-save-root', root_epoch: 3, task_revision: 4, state: 'running',
      headline: 'Writing the requested TextEdit contents', attempts_used: 0, attempts_max: 10 },
  };
  pipeline.admission = admitted;
  await session.submitFrozenOwnedDocumentTask(command);

  const revised: UiProjection = { ...admitted, revision: admitted.revision + 1,
    root: { ...admitted.root!, task_revision: admitted.root!.task_revision + 1 } };
  pipeline.projection = revised;
  pipeline.emit('projection', revised);
  assert.throws(() => session.operator({ command: 'set_mode', mode: 'execute' }), /first-save admits only/);

  const proofScope = {
    root_task_id: 'first-save-root', task_revision: 4, root_epoch: 3,
    attempt_id: 'first-save-attempt', session_epoch: 1,
    task_id: 'TEXTEDIT-01', untitled_registration_id: 'first-save-registration',
    owner_process: { pid: 42, start_seconds: 1_700_000_000, start_micros: 123_456 },
    owner_window_id: 'textedit-window-42', target_path_sha256: 'a'.repeat(64),
    target_directory_sha256: 'b'.repeat(64), requested_content_sha256: 'c'.repeat(64),
    requested_content_byte_count: Buffer.byteLength(contents, 'utf8'),
  };
  const handler = configs[1]!.ownedFirstSaveControlHandler!;
  const reply = await handler({ type: 'first_save_authorize', version: 1, request_id: 'first-save-1', request: {
    grant: { scope: proofScope, stage: 'edit_receiver', source_proof: { read: { clock_domain: 'shared-clock-test' } } },
    intent: {}, acked_stop_seq: 0,
  } });
  assert.deepEqual(reply, { type: 'first_save_authorized', version: 1, request_id: 'first-save-1', accepted: false });
  assert.equal(beginCalls, 0, 'a changed task_revision is rejected before binding the Source proof');
  assert.equal(registrationStopCalls, 1, 'the now-unanchored untitled owner is revoked');
  await session.shutdown();
});

test('TEXTEDIT first-save waits briefly for the public active-Root projection after its private grant arrives', async () => {
  const contents = 'approved TextEdit contents\n';
  const allowedScope: AllowedOwnedDocumentScope = {
    task_id: 'TEXTEDIT-01', seed: 1,
    application: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit' },
    output_directory: '/private/tmp/cu-first-save-race-test', file_name: 'cu-mvp-textedit-01.txt',
    document_format: 'plain_text', initial_state: 'absent_untitled_first_save', no_other_files: true,
    operations: ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'],
  };
  const profile: FrozenTaskProfile = {
    catalog_id: '1'.repeat(64), selector: '2'.repeat(64), source_freeze_sha256: '3'.repeat(64),
    source_request_sha256: '4'.repeat(64), goals_sha256: '5'.repeat(64), suite: 'textedit', task_id: 'TEXTEDIT-01', seed: 1,
  };
  const command: Extract<OperatorCommand, { command: 'create_frozen_owned_document_task' }> = {
    command: 'create_frozen_owned_document_task', objective: 'Write the approved TextEdit contents.',
    allowed_owned_document_scope: allowedScope, profile,
  };
  let beginCalls = 0;
  const fakeFlow = { authorizeExecutionRequest: () => {}, terminate: () => {} };
  const registration = {
    allowedFirstSaveScope: () => allowedScope,
    requestedContents: () => contents,
    processId: () => 42,
    activateForObservation: async () => true,
    stop: async () => 'stopped' as const,
    beginFirstSave: () => { beginCalls += 1; return fakeFlow; },
  } as unknown as OwnedUntitledDocumentRegistration;
  const runner = {
    launch: async () => { throw new Error('caller text is forbidden'); },
    launchFrozenExistingFile: async () => { throw new Error('TEXTEDIT-01 must start untitled'); },
    launchFrozenUntitled: async () => registration,
    stopAll: async () => ['stopped'] as const,
  };
  const configs: SupervisorOptions[] = [];
  const runs: Pipeline[] = [];
  const services: OwnedDocumentSessionServices = {
    createRunner: () => runner,
    createFrozenUntitledRunner: () => runner,
    confirmEdit: async () => true,
    confirmSave: async () => true,
    canPlan: () => true,
  };
  const session = await NativeSession.start(options, async () => true, async config => {
    configs.push(config);
    const run = new Pipeline();
    run.projection = view('com.apple.TextEdit', 'textedit-window-42');
    runs.push(run);
    return run;
  }, () => now, services);
  await session.prepareFrozenOwnedDocumentTask(command);
  const pipeline = runs[1]!;
  const admitted: UiProjection = {
    ...pipeline.projection,
    root: { root_task_id: 'first-save-root', root_epoch: 3, task_revision: 4, state: 'ready',
      headline: 'Confirm the TextEdit goal', attempts_used: 0, attempts_max: 10 },
  };
  pipeline.admission = admitted;
  await session.submitFrozenOwnedDocumentTask(command);

  const proofScope = {
    root_task_id: 'first-save-root', task_revision: 4, root_epoch: 3,
    attempt_id: 'first-save-attempt', session_epoch: 1,
    task_id: 'TEXTEDIT-01', untitled_registration_id: 'first-save-registration',
    owner_process: { pid: 42, start_seconds: 1_700_000_000, start_micros: 123_456 },
    owner_window_id: 'textedit-window-42', target_path_sha256: 'a'.repeat(64),
    target_directory_sha256: 'b'.repeat(64), requested_content_sha256: 'c'.repeat(64),
    requested_content_byte_count: Buffer.byteLength(contents, 'utf8'),
  };
  const handler = configs[1]!.ownedFirstSaveControlHandler!;
  const pendingReply = handler({ type: 'first_save_authorize', version: 1, request_id: 'first-save-delayed-root', request: {
    grant: { scope: proofScope, stage: 'edit_receiver', source_proof: { read: { clock_domain: 'shared-clock-test' } } },
    intent: {}, acked_stop_seq: 0,
  } });
  setTimeout(() => {
    pipeline.projection = { ...pipeline.projection!,
      root: { ...pipeline.projection!.root!, state: 'running' } };
    pipeline.emit('projection', pipeline.projection);
  }, 20);
  const reply = await pendingReply;
  assert.deepEqual(reply, { type: 'first_save_authorized', version: 1, request_id: 'first-save-delayed-root', accepted: true });
  assert.equal(beginCalls, 1, 'the exact Root identity is retained while Main waits for its active state');
  await session.shutdown();
});

test('TEXTEDIT handoff accepts the planned Stop after it clears the admission anchor, using the pinned Root tuple', async () => {
  const fixture = await firstSaveHandoffFixture('/private/tmp/cu-first-save-planned-stop-test');
  installFirstSaveRevisitAnchor(fixture);
  fixture.pipeline.handoffOwnedFirstSave = async (_registration, _device, _source, signal, deadlineAtMs, root) => {
    assert.equal(signal.aborted, false);
    assert.ok(deadlineAtMs > 0);
    assert.deepEqual(root, { root_task_id: 'first-save-root', task_revision: 4, root_epoch: 3 });
    fixture.pipeline.emit('stopAck', {
      stop_seq: 2, stop_floor: 2, scope: { scope: 'all' }, disposition: 'cancel', source: 'supervisor',
      revoked_permits: 1, cleanup: 'released', at_ms: now,
    });
  };
  const reply = await fixture.handler({ type: 'first_save_watch_handoff', version: 1, request_id: 'handoff-planned-stop' });
  assert.deepEqual(reply, {
    type: 'first_save_watch_ready', version: 1, request_id: 'handoff-planned-stop', accepted: true,
  });
  await fixture.session.shutdown();
});

test('TEXTEDIT handoff cancellation on private-control close revokes the pending operation', async () => {
  const fixture = await firstSaveHandoffFixture('/private/tmp/cu-first-save-close-cancel-test');
  const handoffState: { signal?: AbortSignal } = {};
  fixture.pipeline.handoffOwnedFirstSave = async (_registration, _device, _source, signal) => {
    handoffState.signal = signal;
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  };
  const pending = fixture.handler({ type: 'first_save_watch_handoff', version: 1, request_id: 'handoff-control-close' });
  await new Promise<void>(resolve => setImmediate(resolve));
  fixture.pipeline.emit('ownedFirstSaveControlClosed');
  const reply = await pending;
  assert.equal(handoffState.signal?.aborted, true);
  assert.deepEqual(reply, {
    type: 'first_save_watch_ready', version: 1, request_id: 'handoff-control-close', accepted: false,
  });
  await fixture.session.shutdown();
});

async function prepareFirstSaveRootRevisit(fixture: Awaited<ReturnType<typeof firstSaveHandoffFixture>>) {
  const pinned = installFirstSaveRevisitAnchor(fixture);
  fixture.pipeline.handoffOwnedFirstSave = async (_registration, _device, _source, signal, _deadline, root) => {
    assert.equal(signal.aborted, false);
    assert.deepEqual(root, { root_task_id: pinned.scope.root_task_id, task_revision: pinned.scope.task_revision,
      root_epoch: pinned.scope.root_epoch });
  };
  const handoff = await fixture.handler({ type: 'first_save_watch_handoff', version: 1,
    request_id: 'first-save-revisit-setup' });
  assert.deepEqual(handoff, { type: 'first_save_watch_ready', version: 1,
    request_id: 'first-save-revisit-setup', accepted: true });
  fixture.pipeline.projection!.capabilities!.identity.session_epoch = 2;
  fixture.pipeline.projection!.capabilities!.identity.clock_domain = 'macos/2/wall';
  return { ...pinned, challenge: firstSaveRevisitChallenge(pinned.scope, pinned.registrationInfo.registration_id) };
}

test('TEXTEDIT first-save Root revisit waits for the matching public Root projection and returns one read-only handoff', async () => {
  const fixture = await firstSaveHandoffFixture('/private/tmp/cu-first-save-root-revisit-test');
  const { scope, challenge } = await prepareFirstSaveRootRevisit(fixture);
  const revisitInternals = fixture.session as unknown as {
    firstSaveRootRevisitAnchor: object;
    validateFirstSaveRootRevisitAnchor: (value: OwnedRevisitChallenge, anchor: object) => string;
  };
  assert.equal(revisitInternals.validateFirstSaveRootRevisitAnchor(
    challenge, revisitInternals.firstSaveRootRevisitAnchor), challenge.old_source_namespace);
  fixture.pipeline.projection!.capabilities!.identity.session_epoch = 1;
  fixture.pipeline.projection!.capabilities!.identity.clock_domain = 'macos/1/wall';
  fixture.pipeline.projection = {
    ...fixture.pipeline.projection!,
    root: { ...fixture.pipeline.projection!.root!, state: 'ready' },
  };
  let receivedNamespace: string | null = null;
  fixture.pipeline.revisitFirstSaveOwnedRoot = async (received, signal, root, sourceNamespace) => {
    assert.equal(signal.aborted, false);
    assert.deepEqual(received, challenge);
    assert.deepEqual(root, { root_task_id: scope.root_task_id, task_revision: scope.task_revision,
      root_epoch: scope.root_epoch });
    receivedNamespace = sourceNamespace;
    return firstSaveRevisitResult(received);
  };
  const pending = fixture.handler({ type: 'first_save_revisit', version: 1,
    request_id: 'first-save-root-revisit', challenge });
  await new Promise<void>(resolve => setTimeout(resolve, 20));
  fixture.pipeline.projection = {
    ...fixture.pipeline.projection!,
    capabilities: { ...fixture.pipeline.projection!.capabilities!,
      identity: { ...fixture.pipeline.projection!.capabilities!.identity, session_epoch: 2, clock_domain: 'macos/2/wall' } },
    root: { ...fixture.pipeline.projection!.root!, state: 'waiting_evidence' },
  };
  fixture.pipeline.emit('projection', fixture.pipeline.projection);
  const reply = await pending;
  assert.equal(receivedNamespace, '22222222-2222-4222-8222-222222222222');
  assert.equal(reply?.type, 'first_save_revisited');
  if (reply?.type !== 'first_save_revisited') throw new Error('first-save Root revisit was not accepted');
  assert.equal(reply.new_device_token, 'c'.repeat(64));
  assert.equal(reply.new_source_token, 'd'.repeat(64));
  assert.equal(reply.completion.new_device_session_epoch, 3);
  assert.equal(reply.completion.clock_domain, 'macos/2/wall');
  const options = (fixture.session as unknown as { options: SupervisorOptions }).options;
  assert.equal(options.mode, 'observe');
  assert.equal(options.ownedDocumentValueAuthorization, undefined);
  assert.equal(options.ownedDocumentSaveAuthorization, undefined);
  assert.equal(options.ownedDocumentRootRevisit, undefined);
  assert.throws(() => fixture.session.operator({ command: 'create_task', text: 'unscoped task' }), /remains read-only until its separate task bridge/);
  const replay = await fixture.handler({ type: 'first_save_revisit', version: 1,
    request_id: 'first-save-root-revisit-replay', challenge });
  assert.deepEqual(replay, { type: 'first_save_rejected', version: 1,
    request_id: 'first-save-root-revisit-replay', reason_code: 'revisit_rejected' });
  await fixture.session.shutdown();
});

test('TEXTEDIT first-save Root revisit rejects a challenge that reuses its first-save Source namespace', async () => {
  const fixture = await firstSaveHandoffFixture('/private/tmp/cu-first-save-root-revisit-namespace-test');
  const { challenge } = await prepareFirstSaveRootRevisit(fixture);
  let calls = 0;
  fixture.pipeline.revisitFirstSaveOwnedRoot = async received => {
    calls += 1;
    return firstSaveRevisitResult(received);
  };
  const reply = await fixture.handler({ type: 'first_save_revisit', version: 1,
    request_id: 'first-save-root-revisit-wrong-source',
    challenge: { ...challenge, old_source_namespace: '11111111-1111-4111-8111-111111111111' } });
  assert.deepEqual(reply, { type: 'first_save_rejected', version: 1,
    request_id: 'first-save-root-revisit-wrong-source', reason_code: 'revisit_rejected' });
  assert.equal(calls, 0);
  await fixture.session.shutdown();
});

test('TEXTEDIT first-save Root revisit rejects a noncanonical promoted Source namespace', async () => {
  const fixture = await firstSaveHandoffFixture('/private/tmp/cu-first-save-root-revisit-phase-test');
  const { challenge } = await prepareFirstSaveRootRevisit(fixture);
  let calls = 0;
  fixture.pipeline.revisitFirstSaveOwnedRoot = async received => {
    calls += 1;
    return firstSaveRevisitResult(received);
  };
  const badNamespace = await fixture.handler({ type: 'first_save_revisit', version: 1,
    request_id: 'first-save-root-revisit-noncanonical-source',
    challenge: { ...challenge, old_source_namespace: '22222222-2222-4222-8222-22222222222A' } });
  assert.deepEqual(badNamespace, { type: 'first_save_rejected', version: 1,
    request_id: 'first-save-root-revisit-noncanonical-source', reason_code: 'revisit_rejected' });
  assert.equal(calls, 0);
  await fixture.session.shutdown();
});

test('TEXTEDIT first-save Root revisit requires the promoted epoch clock domain', async () => {
  const fixture = await firstSaveHandoffFixture('/private/tmp/cu-first-save-root-revisit-clock-test');
  const { challenge } = await prepareFirstSaveRootRevisit(fixture);
  let calls = 0;
  fixture.pipeline.revisitFirstSaveOwnedRoot = async received => {
    calls += 1;
    return firstSaveRevisitResult(received);
  };
  const badClock = await fixture.handler({ type: 'first_save_revisit', version: 1,
    request_id: 'first-save-root-revisit-wrong-clock', challenge: { ...challenge, clock_domain: 'macos/1/wall' } });
  assert.deepEqual(badClock, { type: 'first_save_rejected', version: 1,
    request_id: 'first-save-root-revisit-wrong-clock', reason_code: 'revisit_rejected' });
  assert.equal(calls, 0);
  await fixture.session.shutdown();
});

test('TEXTEDIT first-save Root revisit cancellation aborts the opaque lifecycle and consumes its challenge', async () => {
  const fixture = await firstSaveHandoffFixture('/private/tmp/cu-first-save-root-revisit-cancel-test');
  const { challenge } = await prepareFirstSaveRootRevisit(fixture);
  const signalState: { value: AbortSignal | null } = { value: null };
  fixture.pipeline.revisitFirstSaveOwnedRoot = async (_challenge, activeSignal) => {
    signalState.value = activeSignal;
    await new Promise<void>(resolve => activeSignal.addEventListener('abort', () => resolve(), { once: true }));
    throw new Error('cancelled');
  };
  const pending = fixture.handler({ type: 'first_save_revisit', version: 1,
    request_id: 'first-save-root-revisit-cancel', challenge });
  await new Promise<void>(resolve => setImmediate(resolve));
  fixture.session.stopAtDevice({ scope: 'all' }, 'cancel', 'operator_button', 'operator stopped revisit');
  const reply = await pending;
  assert.equal(signalState.value?.aborted, true);
  assert.deepEqual(reply, { type: 'first_save_rejected', version: 1,
    request_id: 'first-save-root-revisit-cancel', reason_code: 'revisit_rejected' });
  await fixture.session.shutdown();
});
