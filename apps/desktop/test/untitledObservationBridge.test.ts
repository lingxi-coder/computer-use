import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import type { DecisionProposal, OperatorCommand, UiProjection } from '@computer-use/desktop-api';
import { NativeSession, type OwnedDocumentSessionServices } from '../src/main/nativeSession.js';
import { nativeSourceProcessSettings, privateOwnedDocumentBootstrapForRole, validateOwnedUntitledDocumentObservationOptions,
  type SupervisorEvents, type SupervisorOptions } from '../src/main/supervisor.js';
import type { OwnedDocumentLaunchRunner, OwnedUntitledDocumentRegistration } from '../src/main/ownedDocumentLaunch.js';
import { nativeUnavailableDomains } from './capabilityFixtures.js';

const registration = Object.freeze({}) as OwnedUntitledDocumentRegistration;

test('untitled owned-document bootstrap is delivered to Source only', () => {
  const prefix = Buffer.from([0, 0, 0, 1, 0x7b]);
  assert.strictEqual(privateOwnedDocumentBootstrapForRole('source', null, prefix), prefix);
  assert.equal(privateOwnedDocumentBootstrapForRole('device', null, prefix), null);
  assert.equal(privateOwnedDocumentBootstrapForRole('host', null, prefix), null);
  assert.throws(() => privateOwnedDocumentBootstrapForRole('source', prefix, prefix), /cannot be combined/);

  const fileBacked = Buffer.from('legacy');
  for (const role of ['source', 'device', 'host'] as const) {
    assert.strictEqual(privateOwnedDocumentBootstrapForRole(role, fileBacked, null), fileBacked);
  }
});

test('untitled native Source keeps its private observation directory without image capture', () => {
  const settings = nativeSourceProcessSettings({
    helperPath: '/product/cu-macos-source', bundleId: 'com.apple.TextEdit', pid: 42,
  }, 'source-session-token', '/private/tmp/cu/native-observations', null);
  assert.deepEqual(settings, {
    host_token: 'source-session-token',
    source_backend: 'native',
    native_helper_path: '/product/cu-macos-source',
    target_bundle_id: 'com.apple.TextEdit',
    target_pid: '42',
    native_assets_dir: '/private/tmp/cu/native-observations',
  });
  assert.equal(Object.hasOwn(settings, 'image_token'), false);
});

test('untitled observer admission rejects every preexisting input or scoped route', () => {
  const nativeSource: NonNullable<SupervisorOptions['nativeSource']> = {
    helperPath: '/source-helper', bundleId: 'com.apple.TextEdit', pid: 42,
  };
  const base: SupervisorOptions = {
    binaries: { host: '/host', source: '/source', device: '/device' },
    nativeSource,
    ownedUntitledDocument: registration,
  };
  const forbidden: SupervisorOptions[] = [
    { ...base, mode: 'execute' },
    { ...base, nativeSource: { ...nativeSource, authorizedWindowId: 'window-1' } },
    { ...base, nativeSource: { ...nativeSource,
      authorizedProcessIdentity: {} as NonNullable<typeof nativeSource.authorizedProcessIdentity> } },
    { ...base, nativeSource: { ...nativeSource, sourceReadWindowId: 'window-1' } },
    { ...base, nativeSource: { ...nativeSource, backgroundWindowId: 'window-1' } },
    { ...base, nativeSource: { ...nativeSource, authorizedBackgroundWindowId: 'window-1' } },
    { ...base, nativeSource: { ...nativeSource, modalParentWindowId: 'window-1' } },
    { ...base, nativeSource: { ...nativeSource, tableScope: {} as NonNullable<typeof nativeSource.tableScope> } },
    { ...base, nativeSource: { ...nativeSource, rowPopupScope: {} as NonNullable<typeof nativeSource.rowPopupScope> } },
    { ...base, nativeSource: { ...nativeSource, rowRevisitScope: {} as NonNullable<typeof nativeSource.rowRevisitScope> } },
    { ...base, nativeSource: { ...nativeSource, modalScope: {} as NonNullable<typeof nativeSource.modalScope> } },
    { ...base, nativeSource: { ...nativeSource, referencePlanner: true } },
    { ...base, ownedDocument: {} as NonNullable<SupervisorOptions['ownedDocument']> },
    { ...base, ownedDocumentValueAuthorization: {} as NonNullable<SupervisorOptions['ownedDocumentValueAuthorization']> },
    { ...base, ownedDocumentSaveAuthorization: {} as NonNullable<SupervisorOptions['ownedDocumentSaveAuthorization']> },
    { ...base, ownedDocumentReferencePlanner: true },
    { ...base, ownedDocumentRootRevisit: true },
    { ...base, confirmComputerSafety: async () => true },
    { ...base, browserSource: { chromeExecutable: '/chrome', fixturePath: '/fixture' } },
    { ...base, modelAuthorization: {} as NonNullable<SupervisorOptions['modelAuthorization']> },
    { ...base, teacherObservationFactory: () => ({ observe: () => undefined, close: () => undefined }) },
  ];

  for (const options of forbidden) {
    assert.throws(() => validateOwnedUntitledDocumentObservationOptions(options), /observe-only Source session/);
  }
});

function readOnlyProjection(): UiProjection {
  return {
    revision: 1,
    mode: 'observe',
    root: null,
    pending_confirmation: null,
    timeline: [],
    stop_status: 'not_stopped',
    cleanup: 'not_needed',
    capabilities: {
      backend: 'macos', execution_domain: 'foreground_native', domains: nativeUnavailableDomains(),
      input: 'unavailable', human_input: 'available', hit_test: 'available', policy: 'atomic_only',
      max_uninterruptible_ms: 100,
      identity: { session_epoch: 1, surface: { id: 'desktop', epoch: 1 }, clock_domain: 'macos/1/wall', dependencies: {} },
    },
    observation: {
      sources: [], frame: null, target_app: 'com.apple.TextEdit', target_name: 'TextEdit', active_window: 'Untitled',
      observed_target: {
        snapshot_id: 'snapshot-1', structure_sequence: 1, session_epoch: 1,
        app: 'com.apple.TextEdit', pid: 42, window_id: 'window-1', window_title: 'Untitled',
        observed_ms: 900, valid_until_ms: 2900, contains_private_fields: true,
      },
    },
  };
}

class ReadOnlyPipeline extends EventEmitter<SupervisorEvents> {
  readonly clockOriginUnixMs = 9_000;
  projection = readOnlyProjection();
  readonly commands: OperatorCommand[] = [];
  proposals = 0;
  stops = 0;
  shutdowns = 0;
  operator(command: OperatorCommand): void { this.commands.push(command); }
  stopAtDevice(): void { this.stops += 1; }
  sendDecisionProposal(_proposal: DecisionProposal): void { this.proposals += 1; }
  image() { return null; }
  async shutdown(): Promise<void> { this.shutdowns += 1; }
}

test('NativeSession keeps untitled TextEdit observation read-only while Stop and Observe remain available', async () => {
  const pipeline = new ReadOnlyPipeline();
  const configurations: SupervisorOptions[] = [];
  const services: OwnedDocumentSessionServices = {
    createRunner: () => ({} as OwnedDocumentLaunchRunner),
    confirmEdit: async () => true,
    confirmSave: async () => true,
    canPlan: () => true,
  };
  const session = await NativeSession.start({
    binaries: { host: '/host', source: '/source', device: '/device' },
    mode: 'observe',
    nativeSource: { helperPath: '/source-helper', bundleId: 'com.apple.TextEdit', pid: 42 },
    ownedUntitledDocument: registration,
  }, async () => true, async options => { configurations.push(options); return pipeline; }, () => 10_000, services);

  try {
    assert.equal(configurations.length, 1);
    assert.equal(configurations[0]?.mode, 'observe');
    assert.strictEqual(configurations[0]?.ownedUntitledDocument, registration);
    assert.equal(session.authorization.candidate?.snapshot_id, 'snapshot-1');
    assert.equal(session.authorization.can_authorize, false);
    assert.match(session.authorization.reason ?? '', /read-only/);
    assert.equal(session.ownedDocumentStatus.can_create, false);
    assert.equal(session.ownedDocumentStatus.can_authorize_edit, false);
    assert.equal(session.ownedDocumentStatus.can_authorize_save, false);
    assert.equal(session.ownedDocumentStatus.can_revisit, false);

    await assert.rejects(session.authorizeNativeWindow('snapshot-1'), /cannot authorize a native window/);
    assert.throws(() => session.operator({ command: 'create_task', text: 'change the document' }), /read-only/);
    assert.throws(() => session.operator({ command: 'set_mode', mode: 'execute' }), /read-only/);
    assert.throws(() => session.operator({ command: 'resume_task', root_task_id: 'task-1' }), /read-only/);
    assert.throws(() => session.sendDecisionProposal({} as DecisionProposal), /does not admit task proposals/);
    assert.throws(() => session.createOwnedDocument(), /Owned-document actions are unavailable/);
    await assert.rejects(session.authorizeOwnedDocumentEdit(), /Owned-document actions are unavailable/);
    await assert.rejects(session.authorizeOwnedDocumentSave(), /Owned-document actions are unavailable/);
    await assert.rejects(session.revisitOwnedDocument(), /does not support owned-document input/);
    await assert.rejects(session.startBrowserProfile({
      browserPageProfile: { kind: 'fixture_text_input' },
      browserSource: { chromeExecutable: '/chrome', fixturePath: '/fixture' },
    }), /cannot be mixed/);

    session.operator({ command: 'set_mode', mode: 'observe' });
    session.operator({ command: 'stop_task', root_task_id: null });
    assert.deepEqual(pipeline.commands.map(command => command.command), ['set_mode', 'stop_task']);
  } finally {
    await session.shutdown();
  }
  assert.equal(pipeline.shutdowns, 1);
});
