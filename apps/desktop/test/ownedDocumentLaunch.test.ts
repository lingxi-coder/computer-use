import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';
import {
  activateOwnedDocumentForObservation, createOwnedDocumentLaunchRunnerForTesting,
  encodeOwnedDocumentRevisitLineage, encodeOwnedDocumentSourceBootstrap, encodeOwnedDocumentUntitledSourceBootstrap,
  encodeOwnedFirstSaveDeviceBootstrap,
  ownedDocumentDirectoryPolicy,
  isAllowedOwnedDocumentFileName, OWNED_DOCUMENT_FILE_NAMES,
  OwnedDocumentRegistration, OwnedFirstSaveAuthorization, type FrozenTextEditTaskId, type OwnedDocumentLaunchTestOptions, type OwnedDocumentLaunchRunner,
  type OwnedFirstSavePromotionCompletion,
} from '../src/main/ownedDocumentLaunch.js';
import {
  encodeOwnedDocumentSourceBootstrapRecord, encodeOwnedDocumentUntitledBootstrapRecord,
  ownedFirstSaveContentCommitment, ownedFirstSaveDirectoryCommitment, ownedFirstSaveReceiptChainSha256,
  ownedFirstSaveTargetPathCommitment,
  ownedFirstSaveCompletedReceiptFromDevice,
  validateOwnedFirstSaveSavedDocumentProof,
  type OwnedFirstSaveDeviceAuthorization, type OwnedFirstSavePromotionChallenge,
  type OwnedFirstSaveCompletedReceipt, type OwnedFirstSaveOneShotGrant, type OwnedFirstSaveScope, type OwnedFirstSaveStage,
  type OwnedDocumentSourceBootstrap,
  type OwnedDocumentUntitledSourceBootstrap,
} from '../src/main/ownedDocumentBootstrap.js';
import type { FrozenTaskCatalog } from '../src/main/frozenTaskCatalog.js';

const HELPER = 'cu-macos-owned-document-launcher';
const TEXTEDIT_EXEC = '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit';
const TEST_HELPER = join(resolve(dirname(fileURLToPath(import.meta.url)), '../../..'), 'target', 'debug', HELPER);
let createdHelperIdentity: { dev: number; ino: number } | null = null;

before(() => {
  mkdirSync(dirname(TEST_HELPER), { recursive: true });
  let created = false;
  try {
    const fd = openSync(TEST_HELPER, 'wx', 0o700);
    try { writeFileSync(fd, '#!/bin/sh\nexit 0\n'); }
    finally { closeSync(fd); }
    chmodSync(TEST_HELPER, 0o700);
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(TEST_HELPER);
  assert.equal(stat.isFile(), true);
  assert.equal(stat.isSymbolicLink(), false);
  assert.notEqual(stat.mode & 0o111, 0);
  if (created) createdHelperIdentity = { dev: stat.dev, ino: stat.ino };
});

after(() => {
  if (!createdHelperIdentity) return;
  try {
    const stat = lstatSync(TEST_HELPER);
    if (stat.isFile() && !stat.isSymbolicLink() && stat.dev === createdHelperIdentity.dev && stat.ino === createdHelperIdentity.ino) {
      rmSync(TEST_HELPER);
    }
  } catch { /* A concurrent build or cleanup owns the changed path. */ }
});

class FixtureChild extends EventEmitter {
  readonly pid = 310_001;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = {
    write: (line: string, callback?: (error?: Error | null) => void): boolean => {
      const command = JSON.parse(line) as Record<string, unknown>;
      this.handle(command);
      const error = command.op === 'launch' && this.failLaunchWriteCallback ? new Error('fixture write callback failure') : null;
      setImmediate(() => callback?.(error));
      return true;
    },
    end: (): void => { setImmediate(() => this.close()); },
  };
  readonly launcherID = '10101010-2020-4020-8020-101010101010';
  readonly launcherIdentity: Record<string, unknown>;
  targetExecutable = TEXTEDIT_EXEC;
  receiptAgeMs = 0;
  firstStopStatus: string | null = null;
  failLaunchWriteCallback = false;
  activationStatus: 'activated' | 'unknown' = 'activated';
  activationPID: number | null = null;
  activationCalls = 0;
  launchCalls = 0;
  launchUntitledCalls = 0;
  readonly launchCommands: Record<string, unknown>[] = [];
  closed = false;
  stopCalls = 0;
  quitCalls = 0;
  targetPID = this.pid + 1;
  targetStartSeconds = 0;
  targetStartMicros = 0;
  helperPath = '';
  documentPath = '';
  runID = '';
  documentSHA256 = '';
  receiptChanges: Record<string, unknown> = {};
  onStop: (() => void) | null = null;
  afterLaunchReceipt: ((launchCount: number) => void) | null = null;

  constructor(helperPath: string) {
    super();
    this.helperPath = helperPath;
    this.launcherIdentity = {
      pid: this.pid, parent_pid: process.pid, start_seconds: Math.floor(Date.now() / 1000),
      start_microseconds: 0, executable_path: helperPath, parent_executable_path: process.execPath,
    };
    setImmediate(() => this.emitLine({ kind: 'ready', launcher_id: this.launcherID, launcher_identity: this.launcherIdentity }));
  }

  kill(): boolean { setImmediate(() => this.close()); return true; }

  private handle(command: Record<string, unknown>): void {
    if (command.op === 'launch_untitled') {
      this.launchUntitledCalls += 1;
      this.runID = String(command.run_id);
      const taskId = String(command.task_id) as FrozenTextEditTaskId;
      const outputDirectory = String(command.output_directory);
      const documentName = `cu-mvp-${taskId.toLowerCase()}.txt`;
      this.documentPath = join(outputDirectory, documentName);
      const now = Date.now();
      const startedAt = Math.max(now - this.receiptAgeMs, this.lastTargetStartedAt + 1);
      this.lastTargetStartedAt = startedAt;
      this.targetStartSeconds = Math.floor(startedAt / 1000);
      this.targetStartMicros = (startedAt % 1000) * 1000;
      const targetIdentity = {
        pid: this.targetPID, parent_pid: 1, start_seconds: this.targetStartSeconds,
        start_microseconds: this.targetStartMicros, executable_path: this.targetExecutable,
        parent_executable_path: '/sbin/launchd',
      };
      const directoryStat = lstatSync(outputDirectory);
      const receipt = {
        version: 1, run_id: this.runID, launcher_id: this.launcherID,
        launcher_identity: this.launcherIdentity, target_identity: targetIdentity,
        bundle_identifier: 'com.apple.TextEdit', application_path: '/System/Applications/TextEdit.app',
        executable_path: TEXTEDIT_EXEC, task_id: taskId, output_directory: outputDirectory,
        document_name: documentName, document_path: this.documentPath,
        directory_dev: directoryStat.dev, directory_ino: directoryStat.ino,
        preexisting_textedit_pids: [], preexisting_text_edit_applications: [],
        launch_start_unix_milliseconds: startedAt - 1, launch_finish_unix_milliseconds: startedAt,
        new_pid_excluded_from_preexisting_set: true, target_started_within_launch_interval: true,
        creates_new_application_instance: true, adds_to_recent_items: false, activates_new_instance: false,
        arguments: ['-ApplePersistenceIgnoreState', 'YES'], target_parent_is_launchd: true,
        no_document_url_supplied: true, target_file_absent: true, no_input_authority: true,
      };
      this.emitLine({ kind: 'untitled_launch_receipt', launcher_id: this.launcherID, receipt: { ...receipt, ...this.receiptChanges } });
      this.afterLaunchReceipt?.(this.launchUntitledCalls);
      return;
    }
    if (command.op === 'launch') {
      this.launchCalls += 1;
      this.launchCommands.push({ ...command });
      if (this.launchCalls > 1) this.targetPID += 1;
      this.runID = String(command.run_id);
      this.documentPath = String(command.document_path);
      this.documentSHA256 = String(command.document_sha256);
      const now = Date.now();
      const startedAt = Math.max(now - this.receiptAgeMs, this.lastTargetStartedAt + 1);
      this.lastTargetStartedAt = startedAt;
      this.targetStartSeconds = Math.floor(startedAt / 1000);
      this.targetStartMicros = (startedAt % 1000) * 1000;
      const targetIdentity = {
        pid: this.targetPID, parent_pid: 1, start_seconds: this.targetStartSeconds,
        start_microseconds: this.targetStartMicros, executable_path: this.targetExecutable,
        parent_executable_path: '/sbin/launchd',
      };
      const documentStat = lstatSync(this.documentPath);
      const directoryStat = lstatSync(dirname(this.documentPath));
      const receipt = {
        version: 1, run_id: this.runID, launcher_id: this.launcherID,
        launcher_identity: this.launcherIdentity, target_identity: targetIdentity,
        bundle_identifier: 'com.apple.TextEdit', application_path: '/System/Applications/TextEdit.app',
        executable_path: TEXTEDIT_EXEC, document_path: this.documentPath,
        document_sha256: this.documentSHA256,
        document_dev: documentStat.dev, document_ino: documentStat.ino,
        directory_dev: directoryStat.dev, directory_ino: directoryStat.ino,
        preexisting_textedit_pids: [],
        preexisting_text_edit_applications: [], launch_start_unix_milliseconds: startedAt - 1,
        launch_finish_unix_milliseconds: startedAt, new_pid_excluded_from_preexisting_set: true,
        target_started_within_launch_interval: true, creates_new_application_instance: true,
        adds_to_recent_items: false, activates_new_instance: false,
        arguments: ['-ApplePersistenceIgnoreState', 'YES'], target_parent_is_launchd: true, no_input_authority: true,
      };
      this.emitLine({ kind: 'launch_receipt', launcher_id: this.launcherID, receipt: { ...receipt, ...this.receiptChanges } });
      this.afterLaunchReceipt?.(this.launchCalls);
      return;
    }
    if (command.op === 'stop') {
      this.stopCalls += 1;
      this.onStop?.();
      const status = this.stopCalls === 1 && this.firstStopStatus ? this.firstStopStatus : 'terminated';
      this.emitLine({ kind: 'stop_result', launcher_id: this.launcherID, run_id: this.runID, status, target_pid: this.targetPID });
      return;
    }
    if (command.op === 'activate') {
      this.activationCalls += 1;
      this.emitLine({ kind: 'activation_result', launcher_id: this.launcherID, run_id: this.runID,
        target_pid: this.activationPID ?? this.targetPID, status: this.activationStatus });
      return;
    }
    if (command.op === 'quit') {
      this.quitCalls += 1;
      this.emitLine({ kind: 'quit_result', launcher_id: this.launcherID, status: 'terminated' });
    }
  }

  private lastTargetStartedAt = 0;
  private emitLine(value: unknown): void { this.stdout.emit('data', Buffer.from(`${JSON.stringify(value)}\n`)); }
  private close(): void { if (this.closed) return; this.closed = true; this.emit('close', 0, null); }
}

function runnerFixture(
  t: { after(callback: () => void): void },
  configure?: (child: FixtureChild) => void,
  documentWriter?: (fd: number, text: string) => void,
  options: OwnedDocumentLaunchTestOptions = {},
): {
  runner: OwnedDocumentLaunchRunner; children: FixtureChild[]; tempBase: string;
} {
  const tempBase = mkdtempSync(join(tmpdir(), 'cu-owned-document-runner-test-'));
  t.after(() => rmSync(tempBase, { recursive: true, force: true }));
  const children: FixtureChild[] = [];
  const spawnChild = (helperPath: string): FixtureChild => {
    const child = new FixtureChild(helperPath);
    configure?.(child);
    children.push(child);
    return child;
  };
  return { runner: createOwnedDocumentLaunchRunnerForTesting(spawnChild, tempBase, documentWriter, options), children, tempBase };
}

function savedVersionExpectation(text: string): { sha256: string; byteLength: number } {
  return {
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    byteLength: Buffer.byteLength(text, 'utf8'),
  };
}

function frozenCatalogForUntitled(taskId: string, outputDirectory: string, fileName = `cu-mvp-${taskId.toLowerCase()}.txt`): FrozenTaskCatalog {
  return {
    status: () => ({ state: 'available' }),
    list: () => [],
    snapshot: () => ({ status: { state: 'available' }, tasks: [] }),
    resolve: () => null,
    resolveTextEditLaunchTarget: (candidate: string) => candidate === taskId
      ? { task_id: taskId, output_directory: outputDirectory, file_name: fileName,
        requested_content: 'approved test contents\n' }
      : null,
  } as unknown as FrozenTaskCatalog;
}

function outputDirectoryFixture(t: { after(callback: () => void): void }): string {
  const outputDirectory = mkdtempSync(join(tmpdir(), 'cu-frozen-textedit-output-'));
  t.after(() => rmSync(outputDirectory, { recursive: true, force: true }));
  return outputDirectory;
}

const FIRST_SAVE_CONTENT = 'approved test contents\n';
const FIRST_SAVE_CONTEXT = Object.freeze({
  root_task_id: 'root-first-save-test', task_revision: 1, root_epoch: 1,
  attempt_id: 'attempt-first-save-test', session_epoch: 9,
});
const FIRST_SAVE_CLOCK = 'supervisor-shared-clock-test';
const FIRST_SAVE_BOUNDARY = Object.freeze({ namespace: '22222222-2222-4222-8222-222222222222', generation: 1 });
const FIRST_SAVE_TARGET_REFS: Record<OwnedFirstSaveStage, string> = {
  edit_receiver: 'owned-first-save:text-receiver',
  open_save_panel: 'owned-first-save:save-as-menu-item',
  set_directory: 'owned-first-save:save-panel:directory',
  set_filename: 'owned-first-save:save-panel:filename',
  commit_save: 'owned-first-save:save-panel:save',
};

function firstSaveScope(
  child: FixtureChild,
  taskId: FrozenTextEditTaskId,
  registrationId: string,
  outputDirectory: string,
  documentPath: string,
): OwnedFirstSaveScope {
  const content = ownedFirstSaveContentCommitment(FIRST_SAVE_CONTENT);
  return {
    ...FIRST_SAVE_CONTEXT,
    task_id: taskId,
    untitled_registration_id: registrationId,
    owner_process: { pid: child.targetPID, start_seconds: child.targetStartSeconds, start_micros: child.targetStartMicros },
    owner_window_id: 'window-owner-42',
    target_path_sha256: ownedFirstSaveTargetPathCommitment(documentPath),
    target_directory_sha256: ownedFirstSaveDirectoryCommitment(outputDirectory),
    requested_content_sha256: content.sha256,
    requested_content_byte_count: content.byteLength,
  };
}

function firstSaveSourceProof(
  scope: OwnedFirstSaveScope,
  stage: OwnedFirstSaveStage,
  sequence: number,
  observedMs: number,
): Record<string, unknown> {
  const read = {
    source_session_id: 'source-session-first-save-test', session_epoch: scope.session_epoch,
    snapshot_id: `snapshot-first-save-${sequence}`, clock_domain: FIRST_SAVE_CLOCK,
    identity_boundary: { ...FIRST_SAVE_BOUNDARY }, source_sequence: sequence,
    observed_ms: observedMs, valid_until_ms: observedMs + 5_000,
  };
  const receiver = {
    registration_id: scope.untitled_registration_id, task_id: scope.task_id,
    profile: 'owned_untitled_text_edit_receiver_v1',
    provenance: { identity_boundary: { ...read.identity_boundary }, snapshot_id: read.snapshot_id,
      source_sequence: sequence, observed_ms: observedMs, valid_until_ms: read.valid_until_ms, clock_domain: FIRST_SAVE_CLOCK },
    process: { ...scope.owner_process }, window_id: scope.owner_window_id,
    window_object_ref: 'window-object-42', window_frame: { x: 0, y: 0, width: 800, height: 600 },
    actual_object_ref: 'receiver-42', receiver_frame: { x: 10, y: 10, width: 780, height: 500 },
    application_focused_object_ref: 'receiver-42', system_focused_object_ref: 'receiver-42',
    ancestry: [{ object_ref: 'scroll-42', role: 'AXScrollArea' }, { object_ref: 'window-object-42', role: 'AXWindow' }],
    owned_window_count: 1, eligible_receiver_count: 1, scope_complete: true, profile_eligible: true,
    marked_range_stable_unmarked: true, observer_state: 'continuous', secure: false,
    ax_document: {
      before: { status: { status: 'no_value', code: -25212 }, observed_ms: observedMs + 5, timely: true },
      after: { status: { status: 'unsupported', code: -25205 }, observed_ms: observedMs + 10, timely: true },
    },
    role: { status: 'value', value: 'AXTextArea' }, subrole: { status: 'value', value: '' },
    enabled: { status: 'value', value: true }, focused: { status: 'value', value: true },
    value_settable: { status: 'value', value: true },
    marked_range_before: { receiver_object_ref: 'receiver-42', receiver_same_cf_as_actual_object_ref: true,
      observed_ms: observedMs + 12, observation: { status: 'value', value: { location: 0, length: 0 } } },
    marked_range_after: { receiver_object_ref: 'receiver-42', receiver_same_cf_as_actual_object_ref: true,
      observed_ms: observedMs + 15, observation: { status: 'value', value: { location: 0, length: 0 } } },
  };
  const panel = {
    owner_process: { ...scope.owner_process }, owner_window_id: scope.owner_window_id,
    panel_process: { pid: 310_042, start_seconds: 1_700_000_001, start_micros: 123_456 },
    panel_window_id: 'save-panel-99', panel_parent_window_id: scope.owner_window_id,
    owner_sheet_window_ids: ['save-panel-99'], application_focused_window_id: 'save-panel-99',
    system_focused_window_id: 'save-panel-99', census_complete: true, plain_text: true,
  };
  const identifier = stage === 'edit_receiver' ? null : `first-save-${stage}`;
  const label = stage === 'edit_receiver' ? null : `First Save ${stage}`;
  const targetRole = stage === 'edit_receiver' ? 'text_receiver'
    : stage === 'open_save_panel' ? 'save_as_menu_item'
      : stage === 'set_directory' ? 'save_panel_directory_field'
        : stage === 'set_filename' ? 'save_panel_filename_field' : 'save_panel_save_button';
  const axRole = stage === 'edit_receiver' ? 'AXTextArea'
    : stage === 'open_save_panel' ? 'AXMenuItem'
      : stage === 'commit_save' ? 'AXButton' : 'AXTextField';
  const actionFrame = stage === 'edit_receiver'
    ? receiver.receiver_frame : { x: 20, y: 20, width: 120, height: 24 };
  const actionTarget = {
    object_ref: stage === 'edit_receiver' ? receiver.actual_object_ref : `target-${stage}-${sequence}`,
    parent_object_ref: stage === 'edit_receiver' ? 'scroll-42' : `parent-${stage}-${sequence}`,
    containing_window_id: stage === 'set_directory' || stage === 'set_filename' || stage === 'commit_save'
      ? panel.panel_window_id : scope.owner_window_id,
    parent_role: stage === 'edit_receiver' ? 'AXScrollArea' : stage === 'open_save_panel' ? 'AXMenu' : 'AXSheet',
    role: targetRole, identifier, label, frame: actionFrame,
    parent_children: [{ object_ref: stage === 'edit_receiver' ? receiver.actual_object_ref : `target-${stage}-${sequence}`,
      role: axRole, ...(identifier === null ? {} : { identifier }), ...(label === null ? {} : { label }), frame: actionFrame }],
    target_child_index: 0, parent_census_complete: true, enabled: true, secure: false,
    value_settable: stage === 'edit_receiver' || stage === 'set_directory' || stage === 'set_filename',
    press_action: stage === 'open_save_panel' || stage === 'commit_save',
  };
  let fact: Record<string, unknown>;
  switch (stage) {
    case 'edit_receiver':
      fact = { kind: 'untitled_receiver', receiver, plain_text: true };
      break;
    case 'open_save_panel':
      fact = { kind: 'edited_receiver', receiver,
        value_readback: { receiver_object_ref: receiver.actual_object_ref, receiver_same_cf_as_actual_object_ref: true,
          value_sha256: scope.requested_content_sha256, value_byte_count: scope.requested_content_byte_count,
          observed_ms: observedMs + 20 }, plain_text: true };
      break;
    case 'set_directory':
      fact = { kind: 'save_panel', panel };
      break;
    case 'set_filename':
      fact = { kind: 'directory_selected', panel, observed_directory_sha256: scope.target_directory_sha256, plain_text: true };
      break;
    case 'commit_save':
      fact = { kind: 'target_selected', panel, observed_target_path_sha256: scope.target_path_sha256, plain_text: true };
      break;
  }
  return {
    scope, stage, read, target_ref: FIRST_SAVE_TARGET_REFS[stage],
    document_format: { document_format: 'plain_text', format_menu_census_complete: true,
      enabled_make_rich_text_item_count: 1, make_plain_text_item_count: 0 },
    action_target: actionTarget, fact,
  };
}

function firstSaveEngineGrant(proofValue: Record<string, unknown>, issuedMs: number): OwnedFirstSaveOneShotGrant {
  const scope = proofValue['scope'] as OwnedFirstSaveScope;
  const stage = proofValue['stage'] as OwnedFirstSaveStage;
  const read = proofValue['read'] as Record<string, unknown>;
  const sequence = read['source_sequence'] as number;
  return {
    scope, stage, grant_id: `engine-grant-${sequence}`, intent_id: `engine-intent-${sequence}`,
    source_proof: proofValue as unknown as OwnedFirstSaveOneShotGrant['source_proof'],
    issued_ms: issuedMs, expires_ms: Math.min(issuedMs + 1_000, read['valid_until_ms'] as number),
  };
}

function firstSaveDeviceCompletion(authorization: OwnedFirstSaveDeviceAuthorization, nowMs: number) {
  const grant = authorization.grant;
  const value = grant.stage === 'edit_receiver' ? authorization.requested_contents
    : grant.stage === 'set_directory' ? dirname(authorization.target_path)
      : grant.stage === 'set_filename' ? authorization.target_path.slice(authorization.target_path.lastIndexOf('/') + 1)
        : undefined;
  const primitive = value === undefined
    ? { type: 'ax_action', payload: { action: { kind: 'press' } } }
    : { type: 'ax_action', payload: { action: { kind: 'set_value', value } } };
  const intent = {
    intent_id: grant.intent_id, attempt_id: grant.scope.attempt_id, task_id: grant.scope.root_task_id,
    task_revision: grant.scope.task_revision, root_epoch: grant.scope.root_epoch,
    session_epoch: grant.scope.session_epoch, execution_domain: 'foreground_native',
    permit: { id: 'first-save-permit', generation: 1 },
    surface: { id: 'main', epoch: grant.scope.session_epoch },
    target_ref: grant.source_proof.target_ref, binding_fingerprint: null,
    binding_proof: null, owned_document_proof: null, coordinate_space: 'display_points',
    dependencies: { binding: 1 }, evidence_id: grant.source_proof.read.snapshot_id,
    latest_start_ms: grant.issued_ms + 50, duration_ms: 100,
    steps: [{ offset_ms: 0, primitive }],
  };
  const submittedAt = grant.issued_ms + 10;
  const receipt = {
    intent_id: grant.intent_id, attempt_id: grant.scope.attempt_id, session_epoch: grant.scope.session_epoch,
    status: 'completed', reason_code: null, reason: 'atomic input returned; effect not verified', release_status: 'not_needed',
    submitted: [{ kind: 'native', at_ms: submittedAt, primitive, cleanup: false }],
    input_end_ms: submittedAt + 10, command_end_ms: submittedAt + 70, at_ms: submittedAt + 20,
  };
  return { intent, receipt, nowMs: Math.max(nowMs, receipt.at_ms) };
}

function firstSaveTestDeviceAuthorization(
  grant: OwnedFirstSaveOneShotGrant,
  registration: OwnedDocumentUntitledSourceBootstrap,
  targetPath: string,
): OwnedFirstSaveDeviceAuthorization {
  return {
    grant,
    registration,
    target_path: targetPath,
    ...(grant.stage === 'edit_receiver' ? { requested_contents: FIRST_SAVE_CONTENT } : {}),
  };
}

function authorizeTestFirstSaveIntent(
  flow: OwnedFirstSaveAuthorization,
  grant: OwnedFirstSaveOneShotGrant,
  intent: Record<string, unknown>,
  nowMs: number,
): OwnedFirstSaveDeviceAuthorization {
  flow.authorizeExecutionRequest({ grant, intent, acked_stop_seq: 0 }, nowMs, FIRST_SAVE_CLOCK);
  return flow.deviceAuthorization();
}

async function promotedFirstSaveFixture(
  t: { after(callback: () => void): void },
  outputDirectoryMode?: number,
  configureChild?: (child: FixtureChild) => void,
): Promise<{ f: ReturnType<typeof runnerFixture>; child: FixtureChild; outputDirectory: string;
  targetPath: string; registration: OwnedDocumentRegistration }> {
  const taskId = 'TEXTEDIT-01' as const;
  const outputDirectory = outputDirectoryFixture(t);
  if (outputDirectoryMode !== undefined) chmodSync(outputDirectory, outputDirectoryMode);
  const f = runnerFixture(t, configureChild, undefined, {
    frozenTaskId: taskId, frozenTaskCatalog: frozenCatalogForUntitled(taskId, outputDirectory),
  });
  const untitled = await f.runner.launchFrozenUntitled!();
  const child = f.children[0]!;
  const bootstrap = JSON.parse(encodeOwnedDocumentUntitledSourceBootstrap(untitled).subarray(4).toString('utf8')) as OwnedDocumentUntitledSourceBootstrap;
  const targetPath = join(realpathSync(outputDirectory), bootstrap.document_name);
  const scope = firstSaveScope(child, taskId, bootstrap.registration_id, realpathSync(outputDirectory), targetPath);
  const stages: OwnedFirstSaveStage[] = [
    'edit_receiver', 'open_save_panel', 'set_directory', 'set_filename', 'commit_save',
  ];
  let flow: OwnedFirstSaveAuthorization | null = null;
  let previous: OwnedFirstSaveCompletedReceipt | null = null;
  for (let index = 0; index < stages.length; index += 1) {
    const observed = previous ? previous.input_end_ms + 1 : 1_000;
    const proof = firstSaveSourceProof(scope, stages[index]!, index + 1, observed);
    const issued = previous ? Math.max(observed + 30, previous.receipt_at_ms + 1) : 1_030;
    if (flow === null) {
      flow = untitled.beginFirstSave(FIRST_SAVE_CONTEXT, firstSaveEngineGrant(proof, issued), issued, FIRST_SAVE_CLOCK);
    } else {
      flow.adoptNextGrant(firstSaveEngineGrant(proof, issued), issued, FIRST_SAVE_CLOCK);
    }
    const grant = flow.currentGrant();
    const authorization = firstSaveTestDeviceAuthorization(grant, bootstrap, targetPath);
    const completion = firstSaveDeviceCompletion(authorization, issued + 5);
    authorizeTestFirstSaveIntent(flow, grant, completion.intent, completion.nowMs);
    previous = flow.acceptCompleted(completion.intent.intent_id, completion.receipt, completion.nowMs, FIRST_SAVE_CLOCK);
  }

  writeFileSync(targetPath, FIRST_SAVE_CONTENT, { mode: 0o600 });
  chmodSync(targetPath, 0o600);
  const savedObserved = Math.max(2_000, previous!.receipt_at_ms + 1);
  const savedProof: OwnedFirstSavePromotionChallenge['saved_document_proof'] = {
    scope, source_session_id: 'source-session-first-save-test', session_epoch: scope.session_epoch,
    snapshot_id: 'saved-document-snapshot', clock_domain: FIRST_SAVE_CLOCK,
    identity_boundary: { ...FIRST_SAVE_BOUNDARY }, source_sequence: 6,
    observed_ms: savedObserved, valid_until_ms: savedObserved + 5_000,
    owner_process: { ...scope.owner_process }, owner_window_id: scope.owner_window_id,
    document_format: { document_format: 'plain_text', format_menu_census_complete: true,
      enabled_make_rich_text_item_count: 1, make_plain_text_item_count: 0 },
    no_active_save_panel: true, receiver_object_ref: 'receiver-42',
    ax_document_path_sha256_before: scope.target_path_sha256,
    ax_document_path_sha256_after: scope.target_path_sha256,
    ax_document_read_before_ms: savedObserved + 5, ax_document_read_after_ms: savedObserved + 10,
    value_sha256: scope.requested_content_sha256, value_byte_count: scope.requested_content_byte_count,
    value_observed_ms: savedObserved + 7, application_focused_object_ref: 'receiver-42',
    system_focused_object_ref: 'receiver-42', scope_complete: true, observer_state: 'continuous', secure: false,
  };
  const chain = flow!.receiptChain();
  const challenge: OwnedFirstSavePromotionChallenge = {
    scope, challenge_id: 'first-save-lifecycle-test',
    receipt_chain_sha256: ownedFirstSaveReceiptChainSha256(chain), receipt_chain: chain,
    saved_document_proof: savedProof, issued_ms: savedObserved + 20, expires_ms: savedObserved + 4_000,
  };
  const promoted = flow!.promote(challenge, savedObserved + 30, FIRST_SAVE_CLOCK, Date.now());
  t.after(async () => { await f.runner.stopAll(); });
  return { f, child, outputDirectory, targetPath, registration: promoted.registration };
}

test('Main-only owned document filename allowlist is closed over the legacy and 20 frozen leaves', async (t) => {
  assert.deepEqual(OWNED_DOCUMENT_FILE_NAMES, [
    'document.txt',
    ...Array.from({ length: 20 }, (_, index) => `cu-mvp-textedit-${String(index + 1).padStart(2, '0')}.txt`),
  ]);
  for (const documentName of OWNED_DOCUMENT_FILE_NAMES) {
    assert.equal(isAllowedOwnedDocumentFileName(documentName), true);
    const text = `private content for ${documentName}\n`;
    const f = runnerFixture(t, undefined, undefined, { documentName });
    const registration = await f.runner.launch(text);
    assert.equal(ownedDocumentDirectoryPolicy(registration), undefined,
      'ordinary private registration does not acquire catalog policy from its filename');
    const child = f.children[0]!;
    assert.equal(child.documentPath.endsWith(`/${documentName}`), true);
    assert.deepEqual(readdirSync(dirname(child.documentPath)), [documentName]);
    assert.equal(readFileSync(child.documentPath, 'utf8'), text);
    const frame = encodeOwnedDocumentSourceBootstrap(registration);
    const record = JSON.parse(frame.subarray(4).toString('utf8')) as Record<string, unknown>;
    assert.equal(Object.hasOwn(record, 'document_path'), true);
    assert.equal(record['document_path'], child.documentPath);
    assert.equal(Object.hasOwn(record, 'document_sha256'), true);
    assert.equal(record['document_sha256'], createHash('sha256').update(text, 'utf8').digest('hex'));
    assert.throws(() => encodeOwnedDocumentSourceBootstrapRecord({
      ...record as unknown as OwnedDocumentSourceBootstrap,
      document_path: `${dirname(child.documentPath)}/not-a-frozen-leaf.txt`,
    }), /bootstrap facts are invalid/);
    assert.equal(await registration.stop(), 'stopped');
    assert.deepEqual(readdirSync(f.tempBase), []);
  }
});

test('frozen TextEdit launch derives the existing-file bytes and never accepts caller goal text', async (t) => {
  for (let task = 11; task <= 20; task += 1) {
    const frozenTaskId = `TEXTEDIT-${String(task).padStart(2, '0')}` as FrozenTextEditTaskId;
    const f = runnerFixture(t, undefined, undefined, { frozenTaskId });
    await assert.rejects(f.runner.launch('target contents must be written by TextEdit'), /caller-supplied/);
    assert.equal(f.children.length, 0);
    assert.deepEqual(readdirSync(f.tempBase), []);

    const registration = await f.runner.launchFrozenExistingFile();
    const child = f.children[0]!;
    assert.equal(child.documentPath.endsWith(`/cu-mvp-textedit-${String(task).padStart(2, '0')}.txt`), true);
    assert.equal(readFileSync(child.documentPath, 'utf8'), `Disposable initial fixture content for ${frozenTaskId}.\n`);
    assert.equal(await registration.stop(), 'stopped');
    assert.deepEqual(readdirSync(f.tempBase), []);
  }
});

test('frozen absent-file tasks fail before filesystem or helper work until untitled first-save launch exists', async (t) => {
  for (let task = 1; task <= 10; task += 1) {
    const frozenTaskId = `TEXTEDIT-${String(task).padStart(2, '0')}` as FrozenTextEditTaskId;
    const f = runnerFixture(t, undefined, undefined, { frozenTaskId });
    await assert.rejects(f.runner.launchFrozenExistingFile(), /untitled first-save launch is unavailable/);
    assert.equal(f.children.length, 0);
    assert.deepEqual(readdirSync(f.tempBase), []);
  }
});

test('frozen TEXTEDIT-01..10 launch without precreating the catalog destination or fabricating file identity', async (t) => {
  for (let task = 1; task <= 10; task += 1) {
    const frozenTaskId = `TEXTEDIT-${String(task).padStart(2, '0')}` as FrozenTextEditTaskId;
    const outputDirectory = outputDirectoryFixture(t);
    const canonicalOutputDirectory = realpathSync(outputDirectory);
    const documentName = `cu-mvp-${frozenTaskId.toLowerCase()}.txt`;
    const f = runnerFixture(t, undefined, undefined, {
      frozenTaskId, frozenTaskCatalog: frozenCatalogForUntitled(frozenTaskId, outputDirectory),
    });
    await assert.rejects(f.runner.launch('caller text must not seed an untitled task'), /caller-supplied/);
    await assert.rejects(f.runner.launchFrozenExistingFile(), /untitled first-save launch is unavailable/);
    assert.equal(f.children.length, 0);

    const launchUntitled = f.runner.launchFrozenUntitled;
    assert.ok(launchUntitled);
    const registration = await launchUntitled.call(f.runner);
    const child = f.children[0]!;
    assert.equal(child.launchCalls, 0);
    assert.equal(child.launchUntitledCalls, 1);
    assert.equal(child.documentPath, join(canonicalOutputDirectory, documentName));
    assert.equal(lstatSync(outputDirectory).isDirectory(), true);
    assert.throws(() => lstatSync(child.documentPath), { code: 'ENOENT' });

    const frame = encodeOwnedDocumentUntitledSourceBootstrap(registration);
    const record = JSON.parse(frame.subarray(4).toString('utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(record).sort(), [
      'bundle_id', 'directory_dev', 'directory_ino', 'document_name', 'executable_path', 'issued_unix_ms',
      'kind', 'output_directory', 'pid', 'registration_id', 'start_micros', 'start_seconds', 'target_file_absent',
      'task_id', 'version',
    ].sort());
    assert.equal(record.kind, 'untitled_textedit_v1');
    assert.equal(record.task_id, frozenTaskId);
    assert.equal(record.output_directory, canonicalOutputDirectory);
    assert.equal(record.document_name, documentName);
    assert.equal(record.target_file_absent, true);
    assert.equal(Object.hasOwn(record, 'document_path'), false);
    assert.equal(Object.hasOwn(record, 'document_sha256'), false);
    assert.equal(Object.hasOwn(record, 'document_ino'), false);
    assert.throws(() => encodeOwnedDocumentUntitledBootstrapRecord({
      ...record, task_id: 'TEXTEDIT-11',
    } as unknown as OwnedDocumentUntitledSourceBootstrap), /bootstrap facts are invalid/);
    assert.throws(() => encodeOwnedDocumentUntitledBootstrapRecord({
      ...record, document_name: `cu-mvp-textedit-${task === 1 ? '02' : '01'}.txt`,
    } as OwnedDocumentUntitledSourceBootstrap), /bootstrap facts are invalid/);
    assert.throws(() => encodeOwnedDocumentUntitledBootstrapRecord({
      ...record, document_ino: 1,
    } as unknown as OwnedDocumentUntitledSourceBootstrap), /bootstrap facts are invalid/);
    assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration as unknown as OwnedDocumentRegistration), /invalid owned document registration/);
    assert.equal(await registration.activateForObservation(), true);
    assert.equal(await registration.stop(), 'stopped');
    assert.throws(() => lstatSync(child.documentPath), { code: 'ENOENT' });
  }
});

test('first-save grants are same-clock, ordered, actual-receipt-bound and promotion preserves the catalog file', async (t) => {
  const taskId = 'TEXTEDIT-01' as const;
  const outputDirectory = outputDirectoryFixture(t);
  const priorTaskFile = join(outputDirectory, 'cu-mvp-textedit-02.txt');
  writeFileSync(priorTaskFile, 'prior task bytes\n', { mode: 0o600 });
  chmodSync(priorTaskFile, 0o600);
  chmodSync(outputDirectory, 0o755);
  const f = runnerFixture(t, undefined, undefined, {
    frozenTaskId: taskId, frozenTaskCatalog: frozenCatalogForUntitled(taskId, outputDirectory),
  });
  const registration = await f.runner.launchFrozenUntitled!();
  const child = f.children[0]!;
  const bootstrap = JSON.parse(encodeOwnedDocumentUntitledSourceBootstrap(registration).subarray(4).toString('utf8')) as OwnedDocumentUntitledSourceBootstrap;
  const deviceBootstrapFrame = encodeOwnedFirstSaveDeviceBootstrap(registration, FIRST_SAVE_CONTENT);
  const deviceBootstrap = JSON.parse(deviceBootstrapFrame.subarray(4).toString('utf8')) as Record<string, unknown>;
  deviceBootstrapFrame.fill(0);
  assert.deepEqual(Object.keys(deviceBootstrap).sort(), ['registration', 'requested_contents']);
  assert.deepEqual(deviceBootstrap['registration'], bootstrap);
  assert.equal(deviceBootstrap['requested_contents'], FIRST_SAVE_CONTENT);
  const targetPath = join(realpathSync(outputDirectory), bootstrap.document_name);
  const scope = firstSaveScope(child, taskId, bootstrap.registration_id, realpathSync(outputDirectory), targetPath);
  const firstProof = firstSaveSourceProof(scope, 'edit_receiver', 1, 1_000);
  const firstGrant = firstSaveEngineGrant(firstProof, 1_030);
  const flow = registration.beginFirstSave(FIRST_SAVE_CONTEXT, firstGrant, 1_030, FIRST_SAVE_CLOCK);
  let previousSummary: OwnedFirstSaveCompletedReceipt | null = null;

  for (let index = 0; index < 5; index += 1) {
    if (index > 0) {
      const sequence = index + 1;
      const observed = previousSummary!.input_end_ms + 1;
      const proof = firstSaveSourceProof(scope, [
        'edit_receiver', 'open_save_panel', 'set_directory', 'set_filename', 'commit_save',
      ][index] as OwnedFirstSaveStage, sequence, observed);
      assert.ok(observed > previousSummary!.input_end_ms);
      assert.ok(observed < previousSummary!.receipt_at_ms);
      const issued = Math.max(observed + 30, previousSummary!.receipt_at_ms + 1);
      const grant = flow.adoptNextGrant(firstSaveEngineGrant(proof, issued), issued, FIRST_SAVE_CLOCK);
      assert.ok(grant.issued_ms > previousSummary!.receipt_at_ms);
    }
    const grant = flow.currentGrant();
    const expectedAuthorization = firstSaveTestDeviceAuthorization(grant, bootstrap, targetPath);
    const completion = firstSaveDeviceCompletion(expectedAuthorization, grant.issued_ms + 5);
    assert.equal(completion.receipt.reason, 'atomic input returned; effect not verified');
    assert.ok(completion.receipt.at_ms < completion.receipt.command_end_ms,
      'the receipt records the actual input return before the authority-bound command end');
    const deviceAuthorization = authorizeTestFirstSaveIntent(flow, grant, completion.intent, grant.issued_ms + 5);
    assert.deepEqual(deviceAuthorization, expectedAuthorization);
    assert.equal(deviceAuthorization.registration.registration_id, bootstrap.registration_id);
    assert.equal(deviceAuthorization.target_path, targetPath);
    if (index === 0) assert.equal(deviceAuthorization.requested_contents, FIRST_SAVE_CONTENT);
    else assert.equal(Object.hasOwn(deviceAuthorization, 'requested_contents'), false);
    const summary = flow.acceptCompleted(completion.intent.intent_id, completion.receipt, completion.nowMs, FIRST_SAVE_CLOCK);
    assert.ok(summary.receipt_at_ms >= summary.input_end_ms);
    assert.ok(summary.receipt_at_ms < summary.command_end_ms);
    assert.equal(summary.stage, [
      'edit_receiver', 'open_save_panel', 'set_directory', 'set_filename', 'commit_save',
    ][index]);
    previousSummary = summary;
  }

  const chain = flow.receiptChain();
  assert.equal(chain.receipts.length, 5);
  assert.equal(chain.receipts[4]!.predecessor_receipt_id, chain.receipts[3]!.intent_id);
  writeFileSync(targetPath, FIRST_SAVE_CONTENT, { mode: 0o600 });
  chmodSync(targetPath, 0o600);
  const savedObserved = 2_000;
  const savedProof: OwnedFirstSavePromotionChallenge['saved_document_proof'] = {
    scope, source_session_id: 'source-session-first-save-test', session_epoch: scope.session_epoch,
    snapshot_id: 'saved-document-snapshot', clock_domain: FIRST_SAVE_CLOCK,
    identity_boundary: { ...FIRST_SAVE_BOUNDARY }, source_sequence: 6,
    observed_ms: savedObserved, valid_until_ms: savedObserved + 5_000,
    owner_process: { ...scope.owner_process }, owner_window_id: scope.owner_window_id,
    document_format: { document_format: 'plain_text', format_menu_census_complete: true,
      enabled_make_rich_text_item_count: 1, make_plain_text_item_count: 0 },
    no_active_save_panel: true, receiver_object_ref: 'receiver-42',
    ax_document_path_sha256_before: scope.target_path_sha256,
    ax_document_path_sha256_after: scope.target_path_sha256,
    ax_document_read_before_ms: savedObserved + 5, ax_document_read_after_ms: savedObserved + 10,
    value_sha256: scope.requested_content_sha256, value_byte_count: scope.requested_content_byte_count,
    value_observed_ms: savedObserved + 7, application_focused_object_ref: 'receiver-42',
    system_focused_object_ref: 'receiver-42', scope_complete: true, observer_state: 'continuous', secure: false,
  };
  const validateSavedProof = (proof: typeof savedProof): void => validateOwnedFirstSaveSavedDocumentProof(
    proof, scope, 'source-session-first-save-test', FIRST_SAVE_CLOCK, FIRST_SAVE_BOUNDARY,
    5, savedObserved - 1, 'receiver-42', savedObserved + 30,
  );
  validateSavedProof(savedProof);
  assert.throws(() => validateSavedProof({ ...savedProof, value_observed_ms: savedObserved + 4 }), /invalid or stale/);
  assert.throws(() => validateSavedProof({ ...savedProof, value_observed_ms: savedObserved + 11 }), /invalid or stale/);
  const challenge: OwnedFirstSavePromotionChallenge = {
    scope, challenge_id: 'first-save-promotion-challenge',
    receipt_chain_sha256: ownedFirstSaveReceiptChainSha256(chain), receipt_chain: chain,
    saved_document_proof: savedProof, issued_ms: savedObserved + 20, expires_ms: savedObserved + 4_000,
  };
  const promoted = flow.promote(challenge, savedObserved + 30, FIRST_SAVE_CLOCK, Date.now());
  assert.equal(ownedDocumentDirectoryPolicy(promoted.registration), 'frozen_catalog_output');
  const completionRecord: OwnedFirstSavePromotionCompletion = promoted.completion;
  assert.equal(completionRecord.scope.untitled_registration_id, bootstrap.registration_id);
  assert.notEqual(completionRecord.registration.registration_id, bootstrap.registration_id);
  assert.equal(completionRecord.registration.document_path, targetPath);
  assert.equal(completionRecord.registration.document_sha256, scope.requested_content_sha256);
  assert.equal(completionRecord.file_byte_count, Buffer.byteLength(FIRST_SAVE_CONTENT, 'utf8'));
  const sourceRecord = JSON.parse(encodeOwnedDocumentSourceBootstrap(promoted.registration).subarray(4).toString('utf8')) as Record<string, unknown>;
  assert.equal(sourceRecord['registration_id'], completionRecord.registration.registration_id);
  assert.equal(sourceRecord['document_path'], targetPath);
  assert.equal(readFileSync(targetPath, 'utf8'), FIRST_SAVE_CONTENT);
  const registrationBeforeReopen = promoted.registration.captureSavedVersion(savedVersionExpectation(FIRST_SAVE_CONTENT));
  const ticket = await registrationBeforeReopen.retainForRevisit();
  assert.equal(child.stopCalls, 1);
  const reopened = await ticket.reopen();
  const reopenCommand = child.launchCommands[0]!;
  const reopenedRecord = JSON.parse(encodeOwnedDocumentSourceBootstrap(reopened).subarray(4).toString('utf8')) as Record<string, unknown>;
  assert.equal(reopenCommand['owned_document_directory_policy'], 'frozen_catalog_output');
  assert.equal(reopenCommand['document_path'], targetPath);
  assert.equal(reopenCommand['document_sha256'], completionRecord.registration.document_sha256);
  assert.equal(reopenCommand['document_dev'], completionRecord.registration.document_dev);
  assert.equal(reopenCommand['document_ino'], completionRecord.registration.document_ino);
  assert.equal(reopenCommand['directory_dev'], completionRecord.registration.directory_dev);
  assert.equal(reopenCommand['directory_ino'], completionRecord.registration.directory_ino);
  assert.notEqual(reopenedRecord['registration_id'], completionRecord.registration.registration_id);
  assert.equal(reopenedRecord['document_path'], targetPath);
  assert.equal(reopenedRecord['document_sha256'], completionRecord.registration.document_sha256);
  assert.notDeepEqual(
    [reopenedRecord['pid'], reopenedRecord['start_seconds'], reopenedRecord['start_micros']],
    [completionRecord.registration.pid, completionRecord.registration.start_seconds, completionRecord.registration.start_micros],
  );
  const lineage = encodeOwnedDocumentRevisitLineage(ticket, reopened);
  assert.equal(lineage.directory_dev, completionRecord.registration.directory_dev);
  assert.equal(lineage.directory_ino, completionRecord.registration.directory_ino);
  assert.deepEqual(lineage.before_close, lineage.after_close);
  assert.deepEqual(lineage.before_close, lineage.after_reopen);
  assert.equal(lineage.before_close.dev, completionRecord.registration.document_dev);
  assert.equal(lineage.before_close.ino, completionRecord.registration.document_ino);
  assert.equal(lineage.before_close.sha256, completionRecord.registration.document_sha256);
  assert.equal(lineage.before_close.size, Buffer.byteLength(FIRST_SAVE_CONTENT, 'utf8'));
  assert.equal(lstatSync(outputDirectory).mode & 0o777, 0o755,
    'catalog output keeps the owner-controlled no-group/world-write policy');
  assert.equal(lstatSync(targetPath).mode & 0o777, 0o600);
  assert.equal(await reopened.stop(), 'stopped');
  assert.equal(readFileSync(targetPath, 'utf8'), FIRST_SAVE_CONTENT);
  assert.equal(readFileSync(priorTaskFile, 'utf8'), 'prior task bytes\n');
  assert.equal(await registration.stop(), 'unknown');
});

test('promoted catalog capture rejects changed bytes, replaced inodes, and unsafe file or directory permissions', async t => {
  const faults = ['content', 'inode', 'file_mode', 'directory_mode'] as const;
  for (const fault of faults) {
    const fixture = await promotedFirstSaveFixture(t);
    if (fault === 'content') {
      writeFileSync(fixture.targetPath, 'different content\n', { mode: 0o600 });
      chmodSync(fixture.targetPath, 0o600);
    } else if (fault === 'inode') {
      const replacement = `${fixture.targetPath}.replacement`;
      writeFileSync(replacement, FIRST_SAVE_CONTENT, { mode: 0o600 });
      chmodSync(replacement, 0o600);
      renameSync(replacement, fixture.targetPath);
    } else if (fault === 'file_mode') {
      chmodSync(fixture.targetPath, 0o644);
    } else {
      chmodSync(fixture.outputDirectory, 0o775);
    }
    assert.throws(() => fixture.registration.captureSavedVersion(savedVersionExpectation(FIRST_SAVE_CONTENT)),
      /saved_version_unavailable/, fault);
    await fixture.f.runner.stopAll();
  }
});

test('promoted catalog retention rechecks its pinned inode after TextEdit closes', async t => {
  const fixture = await promotedFirstSaveFixture(t);
  const saved = fixture.registration.captureSavedVersion(savedVersionExpectation(FIRST_SAVE_CONTENT));
  fixture.child.onStop = () => {
    const replacement = `${fixture.targetPath}.replacement`;
    writeFileSync(replacement, FIRST_SAVE_CONTENT, { mode: 0o600 });
    chmodSync(replacement, 0o600);
    renameSync(replacement, fixture.targetPath);
  };
  await assert.rejects(saved.retainForRevisit(), /saved_version_changed/);
  assert.equal(fixture.child.stopCalls, 1);
  assert.equal(fixture.child.launchCalls, 0, 'a changed file is never reopened');
  await fixture.f.runner.stopAll();
});

test('promoted catalog retention rejects an Unknown close and a reused TextEdit process birth', async t => {
  const unknown = await promotedFirstSaveFixture(t, undefined, child => { child.firstStopStatus = 'unknown'; });
  const unknownSaved = unknown.registration.captureSavedVersion(savedVersionExpectation(FIRST_SAVE_CONTENT));
  await assert.rejects(unknownSaved.retainForRevisit(), /saved_version_changed/);
  assert.equal(unknown.child.launchCalls, 0);
  await unknown.f.runner.stopAll();

  const reused = await promotedFirstSaveFixture(t);
  const initial = JSON.parse(encodeOwnedDocumentSourceBootstrap(reused.registration).subarray(4).toString('utf8')) as Record<string, unknown>;
  const saved = reused.registration.captureSavedVersion(savedVersionExpectation(FIRST_SAVE_CONTENT));
  const ticket = await saved.retainForRevisit();
  reused.child.receiptChanges = {
    target_identity: {
      pid: initial['pid'], parent_pid: 1, start_seconds: initial['start_seconds'],
      start_microseconds: initial['start_micros'], executable_path: TEXTEDIT_EXEC,
      parent_executable_path: '/sbin/launchd',
    },
  };
  await assert.rejects(ticket.reopen(), /reopen_identity_reused/);
  assert.equal(reused.child.launchCalls, 1);
  await reused.f.runner.stopAll();
});

test('Main accepts the exact Core Completed reason and receipt-before-command-end timing, rejecting invalid fences', async (t) => {
  const taskId = 'TEXTEDIT-01' as const;
  const outputDirectory = outputDirectoryFixture(t);
  const f = runnerFixture(t, undefined, undefined, {
    frozenTaskId: taskId, frozenTaskCatalog: frozenCatalogForUntitled(taskId, outputDirectory),
  });
  const registration = await f.runner.launchFrozenUntitled!();
  const bootstrap = JSON.parse(encodeOwnedDocumentUntitledSourceBootstrap(registration).subarray(4).toString('utf8')) as OwnedDocumentUntitledSourceBootstrap;
  const child = f.children[0]!;
  const targetPath = join(realpathSync(outputDirectory), bootstrap.document_name);
  const scope = firstSaveScope(child, taskId, bootstrap.registration_id, realpathSync(outputDirectory), targetPath);
  const grant = firstSaveEngineGrant(firstSaveSourceProof(scope, 'edit_receiver', 1, 18_000), 18_030);
  const authorization = firstSaveTestDeviceAuthorization(grant, bootstrap, targetPath);
  const completion = firstSaveDeviceCompletion(authorization, 18_035);
  const summary = ownedFirstSaveCompletedReceiptFromDevice(grant, authorization, completion.intent,
    completion.receipt, null, completion.nowMs);
  assert.equal(summary.receipt_at_ms, completion.receipt.at_ms);
  assert.ok(summary.receipt_at_ms >= summary.input_end_ms);
  assert.ok(summary.receipt_at_ms < summary.command_end_ms);

  const reject = (receipt: Record<string, unknown>): void => assert.throws(() =>
    ownedFirstSaveCompletedReceiptFromDevice(grant, authorization, completion.intent, receipt,
      null, completion.nowMs));
  reject({ ...completion.receipt, at_ms: (completion.receipt.input_end_ms as number) - 1 });
  reject({ ...completion.receipt, command_end_ms: completion.intent.latest_start_ms + completion.intent.duration_ms + 1 });
  reject({ ...completion.receipt, reason: 'atomic input returned; effect pending' });
  reject({ ...completion.receipt, reason_code: 'native_action_failed' });
  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
});

test('Unknown first-save receipt terminates the token and cannot issue a replacement grant', async (t) => {
  const taskId = 'TEXTEDIT-01' as const;
  const outputDirectory = outputDirectoryFixture(t);
  const f = runnerFixture(t, undefined, undefined, {
    frozenTaskId: taskId, frozenTaskCatalog: frozenCatalogForUntitled(taskId, outputDirectory),
  });
  const registration = await f.runner.launchFrozenUntitled!();
  const bootstrap = JSON.parse(encodeOwnedDocumentUntitledSourceBootstrap(registration).subarray(4).toString('utf8')) as OwnedDocumentUntitledSourceBootstrap;
  const child = f.children[0]!;
  const scope = firstSaveScope(child, taskId, bootstrap.registration_id, realpathSync(outputDirectory), join(realpathSync(outputDirectory), bootstrap.document_name));
  const grant = firstSaveEngineGrant(firstSaveSourceProof(scope, 'edit_receiver', 1, 10_000), 10_030);
  const flow = registration.beginFirstSave(FIRST_SAVE_CONTEXT, grant, 10_030, FIRST_SAVE_CLOCK);
  const targetPath = join(realpathSync(outputDirectory), bootstrap.document_name);
  const expectedAuthorization = firstSaveTestDeviceAuthorization(grant, bootstrap, targetPath);
  const badCompletion = firstSaveDeviceCompletion(expectedAuthorization, 10_035);
  authorizeTestFirstSaveIntent(flow, grant, badCompletion.intent, 10_035);
  assert.throws(() => flow.acceptCompleted(badCompletion.intent.intent_id,
    { ...badCompletion.receipt, status: 'unknown' }, badCompletion.nowMs, FIRST_SAVE_CLOCK), /known single-action completion/);
  assert.throws(() => flow.currentGrant(), /revoked or consumed/);
  assert.throws(() => flow.adoptNextGrant(firstSaveEngineGrant(
    firstSaveSourceProof(scope, 'open_save_panel', 2, 11_000), 11_030), 11_030, FIRST_SAVE_CLOCK), /revoked or consumed/);
  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
});

test('first-save Main admission rejects a changed Root tuple, clock domain, or frozen path scope', async (t) => {
  const taskId = 'TEXTEDIT-01' as const;
  const outputDirectory = outputDirectoryFixture(t);
  const f = runnerFixture(t, undefined, undefined, {
    frozenTaskId: taskId, frozenTaskCatalog: frozenCatalogForUntitled(taskId, outputDirectory),
  });
  const registration = await f.runner.launchFrozenUntitled!();
  const bootstrap = JSON.parse(encodeOwnedDocumentUntitledSourceBootstrap(registration).subarray(4).toString('utf8')) as OwnedDocumentUntitledSourceBootstrap;
  const child = f.children[0]!;
  const scope = firstSaveScope(child, taskId, bootstrap.registration_id, realpathSync(outputDirectory), join(realpathSync(outputDirectory), bootstrap.document_name));
  const proof = firstSaveSourceProof(scope, 'edit_receiver', 1, 15_000);
  const grant = firstSaveEngineGrant(proof, 15_030);
  assert.throws(() => registration.beginFirstSave({ ...FIRST_SAVE_CONTEXT, root_epoch: 2 }, grant, 15_030, FIRST_SAVE_CLOCK), /scope does not match/);
  assert.throws(() => registration.beginFirstSave(FIRST_SAVE_CONTEXT, grant, 15_030, 'different-clock'), /scope does not match/);
  const alteredScope = { ...scope, target_path_sha256: 'a'.repeat(64) };
  const changedPath = { ...grant, scope: alteredScope,
    source_proof: { ...grant.source_proof, scope: alteredScope } };
  assert.throws(() => registration.beginFirstSave(FIRST_SAVE_CONTEXT, changedPath, 15_030, FIRST_SAVE_CLOCK), /scope does not match/);
  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
});

test('one untitled registration can issue only one first-save flow', async (t) => {
  const taskId = 'TEXTEDIT-01' as const;
  const outputDirectory = outputDirectoryFixture(t);
  const f = runnerFixture(t, undefined, undefined, {
    frozenTaskId: taskId, frozenTaskCatalog: frozenCatalogForUntitled(taskId, outputDirectory),
  });
  const registration = await f.runner.launchFrozenUntitled!();
  const bootstrap = JSON.parse(encodeOwnedDocumentUntitledSourceBootstrap(registration).subarray(4).toString('utf8')) as OwnedDocumentUntitledSourceBootstrap;
  const child = f.children[0]!;
  const realDirectory = realpathSync(outputDirectory);
  const scope = firstSaveScope(child, taskId, bootstrap.registration_id, realDirectory,
    join(realDirectory, bootstrap.document_name));
  const proof = firstSaveSourceProof(scope, 'edit_receiver', 1, 12_000);
  const grant = firstSaveEngineGrant(proof, 12_030);
  const flow = registration.beginFirstSave(FIRST_SAVE_CONTEXT, grant, 12_030, FIRST_SAVE_CLOCK);
  const firstGrant = flow.currentGrant();

  assert.throws(() => registration.beginFirstSave(FIRST_SAVE_CONTEXT, grant, 12_030, FIRST_SAVE_CLOCK),
    /not eligible for first-save/);
  assert.equal(flow.currentGrant().grant_id, firstGrant.grant_id);
  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
});

test('first-save next stage requires a Source read newer than input end and a grant newer than receipt', async (t) => {
  const taskId = 'TEXTEDIT-01' as const;
  const outputDirectory = outputDirectoryFixture(t);
  const f = runnerFixture(t, undefined, undefined, {
    frozenTaskId: taskId, frozenTaskCatalog: frozenCatalogForUntitled(taskId, outputDirectory),
  });
  const registration = await f.runner.launchFrozenUntitled!();
  const bootstrap = JSON.parse(encodeOwnedDocumentUntitledSourceBootstrap(registration).subarray(4).toString('utf8')) as OwnedDocumentUntitledSourceBootstrap;
  const child = f.children[0]!;
  const scope = firstSaveScope(child, taskId, bootstrap.registration_id, realpathSync(outputDirectory), join(realpathSync(outputDirectory), bootstrap.document_name));
  const firstProof = firstSaveSourceProof(scope, 'edit_receiver', 1, 20_000);
  const firstGrant = firstSaveEngineGrant(firstProof, 20_030);
  const flow = registration.beginFirstSave(FIRST_SAVE_CONTEXT, firstGrant, 20_030, FIRST_SAVE_CLOCK);
  const targetPath = join(realpathSync(outputDirectory), bootstrap.document_name);
  const first = firstSaveDeviceCompletion(firstSaveTestDeviceAuthorization(firstGrant, bootstrap, targetPath), 20_035);
  authorizeTestFirstSaveIntent(flow, firstGrant, first.intent, 20_035);
  const firstSummary = flow.acceptCompleted(first.intent.intent_id, first.receipt, first.nowMs, FIRST_SAVE_CLOCK);
  const observedBetweenInputAndReceipt = firstSummary.input_end_ms + 1;
  assert.ok(observedBetweenInputAndReceipt < firstSummary.receipt_at_ms);
  const second = firstSaveSourceProof(scope, 'open_save_panel', 2, observedBetweenInputAndReceipt);
  const nextGrantIssued = Math.max(observedBetweenInputAndReceipt + 30, firstSummary.receipt_at_ms + 1);
  const secondGrant = flow.adoptNextGrant(firstSaveEngineGrant(second, nextGrantIssued), nextGrantIssued, FIRST_SAVE_CLOCK);
  assert.ok(secondGrant.issued_ms > firstSummary.receipt_at_ms);
  const secondCompletion = firstSaveDeviceCompletion(firstSaveTestDeviceAuthorization(secondGrant, bootstrap, targetPath), secondGrant.issued_ms + 5);
  authorizeTestFirstSaveIntent(flow, secondGrant, secondCompletion.intent, secondGrant.issued_ms + 5);
  const secondSummary = flow.acceptCompleted(secondCompletion.intent.intent_id, secondCompletion.receipt,
    secondCompletion.nowMs, FIRST_SAVE_CLOCK);
  const thirdReadBetweenFloors = secondSummary.input_end_ms + 1;
  assert.ok(thirdReadBetweenFloors < secondSummary.receipt_at_ms);
  const thirdProof = firstSaveSourceProof(scope, 'set_directory', 3, thirdReadBetweenFloors);
  const thirdGrant = firstSaveEngineGrant(thirdProof, secondSummary.receipt_at_ms);
  assert.throws(() => flow.adoptNextGrant(thirdGrant, secondSummary.receipt_at_ms + 1, FIRST_SAVE_CLOCK),
    /prior input and receipt fences/);
  assert.throws(() => flow.currentGrant(), /revoked or consumed/);
  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
});

test('untitled native receipt must prove process birth, no document URL, and exact absent target identity', async (t) => {
  const frozenTaskId = 'TEXTEDIT-01' as const;
  const processObservedAt = Date.now();
  const malformedTargetIdentity = {
    pid: 310_002, parent_pid: 2, start_seconds: Math.floor(processObservedAt / 1000),
    start_microseconds: (processObservedAt % 1000) * 1000,
    executable_path: TEXTEDIT_EXEC, parent_executable_path: '/sbin/launchd',
  };
  const staleTargetIdentity = {
    ...malformedTargetIdentity, parent_pid: 1, start_seconds: 1_700_000_000, start_microseconds: 0,
  };
  for (const receiptChanges of [
    { target_file_absent: false },
    { no_document_url_supplied: false },
    { directory_dev: 999 },
    { directory_ino: 999 },
    { target_parent_is_launchd: false },
    { target_identity: malformedTargetIdentity },
    { target_identity: staleTargetIdentity },
    { document_sha256: 'a'.repeat(64) },
  ]) {
    const outputDirectory = outputDirectoryFixture(t);
    const f = runnerFixture(t, (child) => { child.receiptChanges = receiptChanges; }, undefined, {
      frozenTaskId, frozenTaskCatalog: frozenCatalogForUntitled(frozenTaskId, outputDirectory),
    });
    await assert.rejects(f.runner.launchFrozenUntitled!.call(f.runner), /unavailable or unresolved/);
    const child = f.children[0]!;
    assert.equal(child.launchUntitledCalls, 1);
    assert.throws(() => lstatSync(join(realpathSync(outputDirectory), 'cu-mvp-textedit-01.txt')), { code: 'ENOENT' });
    assert.deepEqual(await f.runner.stopAll(), ['unknown']);
  }
});

test('untitled launch requires the verified exact TEXTEDIT-01..10 target and leaves later file creation untouched', async (t) => {
  for (const fault of ['wrong_leaf', 'existing_target', 'missing_catalog', 'existing_file_task'] as const) {
    const frozenTaskId = (fault === 'existing_file_task' ? 'TEXTEDIT-11' : 'TEXTEDIT-01') as FrozenTextEditTaskId;
    const outputDirectory = outputDirectoryFixture(t);
    const documentPath = join(outputDirectory, `cu-mvp-${frozenTaskId.toLowerCase()}.txt`);
    if (fault === 'existing_target') writeFileSync(documentPath, 'preexisting', { mode: 0o600 });
    const options: OwnedDocumentLaunchTestOptions = {
      frozenTaskId,
      ...(fault === 'missing_catalog' ? {} : { frozenTaskCatalog: frozenCatalogForUntitled(
        frozenTaskId, outputDirectory, fault === 'wrong_leaf' ? 'cu-mvp-textedit-02.txt' : undefined,
      ) }),
    };
    const f = runnerFixture(t, undefined, undefined, options);
    const launch = f.runner.launchFrozenUntitled;
    assert.ok(launch);
    await assert.rejects(launch.call(f.runner), /verified frozen TextEdit|exact absent-file|already exists|directory is unavailable/);
    assert.equal(f.children.length, 0);
  }

  const frozenTaskId = 'TEXTEDIT-01' as const;
  const outputDirectory = outputDirectoryFixture(t);
  const f = runnerFixture(t, undefined, undefined, {
    frozenTaskId, frozenTaskCatalog: frozenCatalogForUntitled(frozenTaskId, outputDirectory),
  });
  const registration = await f.runner.launchFrozenUntitled!.call(f.runner);
  const documentPath = join(outputDirectory, 'cu-mvp-textedit-01.txt');
  writeFileSync(documentPath, 'saved by an external/native dialog\n', { mode: 0o600 });
  assert.throws(() => encodeOwnedDocumentUntitledSourceBootstrap(registration), /no longer eligible/);
  assert.equal(await registration.stop(), 'stopped');
  assert.equal(readFileSync(documentPath, 'utf8'), 'saved by an external/native dialog\n');
});

test('rejects hostile filename and path options before creating a directory or starting the helper', async (t) => {
  for (const documentName of [
    '../document.txt', '/private/tmp/document.txt', 'cu-mvp-textedit-00.txt', 'cu-mvp-textedit-21.txt',
    'cu-mvp-textedit-1.txt', 'CU-MVP-TEXTEDIT-01.txt', 'document.txt/..', 'other.txt', 'document.txt\0',
  ]) {
    const f = runnerFixture(t);
    assert.throws(() => createOwnedDocumentLaunchRunnerForTesting(
      (helperPath) => { const child = new FixtureChild(helperPath); f.children.push(child); return child; },
      f.tempBase,
      undefined,
      { documentName: documentName as never },
    ), /Main-approved profile name/);
    assert.deepEqual(f.children, []);
    assert.deepEqual(readdirSync(f.tempBase), []);
  }
  const f = runnerFixture(t);
  assert.throws(() => createOwnedDocumentLaunchRunnerForTesting(
    (helperPath) => new FixtureChild(helperPath), f.tempBase, undefined,
    { documentName: 'document.txt', directory: '/private/tmp' } as never,
  ), /launch options are invalid/);
  assert.deepEqual(readdirSync(f.tempBase), []);
});

test('frozen Main launch options accept only closed profile IDs and reject caller-selected leaves', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'cu-owned-document-options-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const frozenTaskId of ['TEXTEDIT-00', 'TEXTEDIT-21', 'TEXTEDIT-1', 'LIST-01', '../TEXTEDIT-11']) {
    assert.throws(() => createOwnedDocumentLaunchRunnerForTesting(
      (helperPath) => new FixtureChild(helperPath), base, undefined,
      { frozenTaskId } as never,
    ), /frozen task identity is invalid/);
  }
  assert.throws(() => createOwnedDocumentLaunchRunnerForTesting(
    (helperPath) => new FixtureChild(helperPath), base, undefined,
    { frozenTaskId: 'TEXTEDIT-11', documentName: 'cu-mvp-textedit-12.txt' } as never,
  ), /frozen task identity is invalid/);
  assert.deepEqual(readdirSync(base), []);
});

test('refuses a symlinked temporary parent before creating a private run directory', async (t) => {
  const f = runnerFixture(t);
  const aliasRoot = mkdtempSync(join(tmpdir(), 'cu-owned-document-alias-test-'));
  t.after(() => rmSync(aliasRoot, { recursive: true, force: true }));
  const alias = join(aliasRoot, 'temporary-parent');
  symlinkSync(f.tempBase, alias, 'dir');
  const children: FixtureChild[] = [];
  const runner = createOwnedDocumentLaunchRunnerForTesting((helperPath) => {
    const child = new FixtureChild(helperPath);
    children.push(child);
    return child;
  }, alias);
  await assert.rejects(runner.launch('no user-selected directory\n'), /could not be created or safely cleaned up/);
  assert.deepEqual(children, []);
  assert.deepEqual(readdirSync(f.tempBase), []);
  assert.deepEqual(await runner.stopAll(), []);
});

test('creation rejects a symlinked document leaf and retains uncertain cleanup', async (t) => {
  let tempBase = '';
  let external = '';
  const f = runnerFixture(t, undefined, (fd, text) => {
    writeFileSync(fd, text, 'utf8');
    const [directoryName] = readdirSync(tempBase);
    assert.ok(directoryName);
    const document = join(tempBase, directoryName, 'cu-mvp-textedit-01.txt');
    external = join(tempBase, 'external.txt');
    writeFileSync(external, 'external file must survive', { mode: 0o600 });
    unlinkSync(document);
    symlinkSync(external, document);
  }, { documentName: 'cu-mvp-textedit-01.txt' });
  tempBase = f.tempBase;
  await assert.rejects(f.runner.launch('requested bytes\n'), /could not be created or safely cleaned up/);
  assert.equal(f.children.length, 0);
  assert.equal(readFileSync(external, 'utf8'), 'external file must survive');
  assert.deepEqual(await f.runner.stopAll(), ['unknown']);
});

test('creation rejects a hard-linked document leaf and does not unlink the external alias', async (t) => {
  let tempBase = '';
  let external = '';
  const f = runnerFixture(t, undefined, (fd, text) => {
    writeFileSync(fd, text, 'utf8');
    const [directoryName] = readdirSync(tempBase);
    assert.ok(directoryName);
    const document = join(tempBase, directoryName, 'cu-mvp-textedit-02.txt');
    external = join(tempBase, 'external-hardlink.txt');
    linkSync(document, external);
  }, { documentName: 'cu-mvp-textedit-02.txt' });
  tempBase = f.tempBase;
  await assert.rejects(f.runner.launch('requested bytes\n'), /could not be created or safely cleaned up/);
  assert.equal(f.children.length, 0);
  assert.equal(lstatSync(external).nlink, 2);
  assert.equal(readFileSync(external, 'utf8'), 'requested bytes\n');
  assert.deepEqual(await f.runner.stopAll(), ['unknown']);
});

test('creates exact private multiline Unicode document and cleans its same-inode edited file after confirmed stop', async (t) => {
  const f = runnerFixture(t, (child) => { child.firstStopStatus = 'still_running'; });
  const text = 'hello\t世界\r\nsecond line\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  const stat = lstatSync(child.documentPath);
  assert.equal(child.documentPath, realpathSync(child.documentPath));
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
  assert.deepEqual(readdirSync(dirname(child.documentPath)), ['document.txt']);

  assert.equal(await registration.stop(), 'unknown');
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
  writeFileSync(child.documentPath, 'edited in TextEdit\n', 'utf8');
  assert.equal(await registration.stop(), 'stopped');
  assert.equal(child.closed, true);
  assert.deepEqual(await f.runner.stopAll(), []);
  assert.equal(readdirSync(f.tempBase).length, 0);
});

test('launch receipt must repeat the exact private file and parent inode identity', async (t) => {
  for (const changes of [
    { document_path: '/private/tmp/other/cu-mvp-textedit-03.txt' },
    { document_dev: 999 },
    { document_ino: 999 },
    { directory_dev: 999 },
    { directory_ino: 999 },
  ]) {
    const f = runnerFixture(t, (child) => { child.receiptChanges = changes; }, undefined,
      { documentName: 'cu-mvp-textedit-03.txt' });
    await assert.rejects(f.runner.launch('exact initial bytes\n'), /launch is unavailable or unresolved/);
    const child = f.children[0]!;
    assert.equal(readFileSync(child.documentPath, 'utf8'), 'exact initial bytes\n');
    assert.deepEqual(readdirSync(dirname(child.documentPath)), ['cu-mvp-textedit-03.txt']);
    assert.deepEqual(await f.runner.stopAll(), ['unknown']);
    assert.equal(readFileSync(child.documentPath, 'utf8'), 'exact initial bytes\n');
  }
});

test('encodes a bounded exact bootstrap only from the current opaque registration', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('bootstrap source\n');
  const child = f.children[0]!;
  assert.throws(() => Object.assign(registration, { pid: 999, document_path: '/forged/document.txt', unknown: 'ignored' }));
  const frame = encodeOwnedDocumentSourceBootstrap(registration);
  const length = frame.readUInt32BE(0);
  assert.equal(length, frame.byteLength - 4);
  assert.ok(length <= 8192);
  const record = JSON.parse(frame.subarray(4).toString('utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(record).sort(), [
    'version', 'registration_id', 'pid', 'start_seconds', 'start_micros', 'executable_path', 'bundle_id',
    'document_path', 'document_sha256', 'document_dev', 'document_ino', 'directory_dev', 'directory_ino',
    'issued_unix_ms',
  ].sort());
  assert.equal(record.version, 1);
  assert.equal(record.registration_id, child.runID);
  assert.equal(record.pid, child.targetPID);
  assert.equal(record.start_seconds, child.targetStartSeconds);
  assert.equal(record.start_micros, child.targetStartMicros);
  assert.equal(record.executable_path, TEXTEDIT_EXEC);
  assert.equal(record.bundle_id, 'com.apple.TextEdit');
  assert.equal(record.document_path, child.documentPath);
  assert.equal(record.document_sha256, child.documentSHA256);
  assert.equal(await registration.stop(), 'stopped');
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration), /not active|no longer eligible/);
});

test('rejects plain and prototype-forged registration objects', (t) => {
  const f = runnerFixture(t);
  const plain = { pid: 310_002, document_path: '/tmp/document.txt' } as unknown as OwnedDocumentRegistration;
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(plain), /invalid owned document registration/);
  const forged = Object.create(OwnedDocumentRegistration.prototype) as OwnedDocumentRegistration;
  Object.assign(forged, { pid: 310_002, registration_id: '10101010-2020-4020-8020-101010101010' });
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(forged), /not active/);
  assert.throws(() => OwnedDocumentRegistration.issue(
    {}, null as never, async () => 'unknown', () => false, async () => 'unknown',
    async () => { throw new Error('unreachable'); },
    () => { throw new Error('unreachable'); },
  ), /invalid owned document registration issuer/);
  assert.deepEqual(f.children, []);
});

test('rejects bootstrap issuance after the helper closes', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('helper-close\n');
  f.children[0]!.kill();
  await new Promise<void>((resolveClose) => setImmediate(resolveClose));
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration), /no longer eligible/);
});

test('retains one exact document for a one-use revisit ticket and issues a fresh process registration', async (t) => {
  const f = runnerFixture(t);
  const text = 'revisit stays private\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  const originalFrame = encodeOwnedDocumentSourceBootstrap(registration);
  const original = JSON.parse(originalFrame.subarray(4).toString('utf8')) as Record<string, unknown>;
  const originalStat = lstatSync(child.documentPath);
  const ticket = await registration.retainForRevisit(text);

  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
  assert.deepEqual(readdirSync(dirname(child.documentPath)), ['document.txt']);
  assert.equal(child.stopCalls, 1);
  assert.equal(child.quitCalls, 0);
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration), /not active|no longer eligible/);

  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 5));
  const revisited = await ticket.reopen();
  assert.equal(Object.hasOwn(child.launchCommands[1]!, 'owned_document_directory_policy'), false,
    'standalone private-document reopen keeps the 0700-only default policy');
  const revisitedFrame = encodeOwnedDocumentSourceBootstrap(revisited);
  const revisitedRecord = JSON.parse(revisitedFrame.subarray(4).toString('utf8')) as Record<string, unknown>;
  const revisitedStat = lstatSync(child.documentPath);
  assert.equal(child.launchCalls, 2);
  assert.equal(child.documentPath, original.document_path);
  assert.notEqual(revisitedRecord.registration_id, original.registration_id);
  assert.notEqual(revisitedRecord.pid, original.pid);
  assert.notEqual(
    `${revisitedRecord.start_seconds}:${revisitedRecord.start_micros}`,
    `${original.start_seconds}:${original.start_micros}`,
  );
  assert.equal(revisitedRecord.document_sha256, original.document_sha256);
  assert.equal(revisitedStat.dev, originalStat.dev);
  assert.equal(revisitedStat.ino, originalStat.ino);
  await assert.rejects(ticket.reopen(), /unavailable|consumed|used/i);
  assert.equal(await revisited.stop(), 'stopped');
  assert.equal(child.stopCalls, 2);
  assert.equal(child.quitCalls, 1);
  assert.equal(f.children.length, 1);
});

test('a saved atomic replacement with the expected UTF-8 value can be retained and reopened', async (t) => {
  const f = runnerFixture(t);
  const expectedText = 'saved by TextEdit: 你好 👩🏽‍💻\n';
  const registration = await f.runner.launch('unsaved initial text\n');
  const child = f.children[0]!;
  const before = lstatSync(child.documentPath);
  const replacement = join(dirname(child.documentPath), 'saved-document.tmp');
  writeFileSync(replacement, expectedText, { encoding: 'utf8', mode: 0o600 });
  renameSync(replacement, child.documentPath);
  const saved = lstatSync(child.documentPath);
  assert.notEqual(saved.ino, before.ino);
  assert.deepEqual(readdirSync(dirname(child.documentPath)), ['document.txt']);

  const ticket = await registration.retainForRevisit(expectedText);
  assert.equal(readFileSync(child.documentPath, 'utf8'), expectedText);
  const revisited = await ticket.reopen();
  const revisitedFrame = encodeOwnedDocumentSourceBootstrap(revisited);
  const record = JSON.parse(revisitedFrame.subarray(4).toString('utf8')) as Record<string, unknown>;
  assert.equal(record.document_path, child.documentPath);
  assert.equal(record.document_sha256, child.documentSHA256);
  assert.equal(lstatSync(child.documentPath).ino, saved.ino);
  assert.equal(child.launchCalls, 2);
  assert.equal(await revisited.stop(), 'stopped');
});

test('reopen rejects an oversized in-place document mutation after ticket issuance', async (t) => {
  const f = runnerFixture(t);
  const text = 'bounded text\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  const ticket = await registration.retainForRevisit(text);
  const retainedInode = lstatSync(child.documentPath).ino;
  writeFileSync(child.documentPath, 'x'.repeat(2049), 'utf8');
  assert.equal(lstatSync(child.documentPath).ino, retainedInode);
  assert.equal(lstatSync(child.documentPath).size, 2049);

  await assert.rejects(ticket.reopen(), /unavailable|reopen/i);
  assert.equal(child.launchCalls, 1);
  assert.equal(readFileSync(child.documentPath, 'utf8'), 'x'.repeat(2049));
  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
  assert.equal(child.closed, true);
  assert.throws(() => lstatSync(child.documentPath), { code: 'ENOENT' });
});

test('reopen rejects an identical-byte atomic inode replacement made after ticket issuance', async (t) => {
  const f = runnerFixture(t);
  const text = 'same bytes do not renew the retained inode\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  const ticket = await registration.retainForRevisit(text);
  const retained = lstatSync(child.documentPath);
  const replacement = join(dirname(child.documentPath), 'post-ticket-replacement.tmp');
  writeFileSync(replacement, text, { encoding: 'utf8', mode: 0o600 });
  renameSync(replacement, child.documentPath);
  const changed = lstatSync(child.documentPath);
  assert.notEqual(changed.ino, retained.ino);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);

  await assert.rejects(ticket.reopen(), /unavailable|reopen/i);
  assert.equal(child.launchCalls, 1);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
  assert.deepEqual(await f.runner.stopAll(), ['unknown']);
  assert.equal(child.closed, true);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
});

test('concurrent retain calls create at most one ticket and stop the target once', async (t) => {
  const f = runnerFixture(t);
  const text = 'single retained target\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  const results = await Promise.allSettled([
    registration.retainForRevisit(text),
    registration.retainForRevisit(text),
  ]);
  const tickets = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);

  assert.ok(tickets.length >= 1);
  assert.equal(new Set(tickets).size, 1);
  assert.equal(child.stopCalls, 1);
  assert.equal(child.launchCalls, 1);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
  assert.equal(child.stopCalls, 1);
  assert.equal(child.quitCalls, 1);
});

test('a revisit ticket is rejected when the expected final text does not match', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('original text\n');
  const child = f.children[0]!;
  await assert.rejects(registration.retainForRevisit('different text\n'));
  assert.equal(readFileSync(child.documentPath, 'utf8'), 'original text\n');
  assert.deepEqual(readdirSync(dirname(child.documentPath)), ['document.txt']);
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration), /no longer eligible/);
  assert.equal(child.launchCalls, 1);
  assert.equal(await f.runner.stopAll().then((results) => results.length), 1);
});

test('revisit refuses replaced directories, symlink documents and extra directory entries', async (t) => {
  const { symlinkSync } = await import('node:fs');
  for (const fault of ['directory', 'symlink', 'extra'] as const) {
    const f = runnerFixture(t);
    const text = 'expected private document\n';
    const registration = await f.runner.launch(text);
    const child = f.children[0]!;
    const directory = dirname(child.documentPath);
    let externalPath = '';
    if (fault === 'directory') {
      renameSync(directory, `${directory}-original`);
      mkdirSync(directory, { mode: 0o700 });
      writeFileSync(child.documentPath, text, { encoding: 'utf8', mode: 0o600 });
    } else if (fault === 'symlink') {
      externalPath = join(f.tempBase, 'outside.txt');
      writeFileSync(externalPath, text, { encoding: 'utf8', mode: 0o600 });
      const heldDocument = join(directory, 'held-original.txt');
      renameSync(child.documentPath, heldDocument);
      symlinkSync(externalPath, child.documentPath);
    } else {
      writeFileSync(join(directory, 'unexpected.txt'), 'keep me', { encoding: 'utf8', mode: 0o600 });
    }

    await assert.rejects(registration.retainForRevisit(text));
    if (fault === 'symlink') {
      assert.equal(lstatSync(child.documentPath).isSymbolicLink(), true);
      assert.equal(readFileSync(externalPath, 'utf8'), text);
    } else {
      assert.equal(readFileSync(child.documentPath, 'utf8'), text);
    }
    assert.equal(child.launchCalls, 1);
    child.kill();
  }
});

test('revisit refuses an unconfirmed still-running target and preserves the document', async (t) => {
  const f = runnerFixture(t, (child) => { child.firstStopStatus = 'still_running'; });
  const text = 'must remain while target is running\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  await assert.rejects(registration.retainForRevisit(text));
  assert.equal(child.stopCalls, 1);
  assert.equal(child.quitCalls, 0);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
  await assert.rejects(f.runner.launch('second launch forbidden'), /already active or unresolved/);
  assert.equal(child.launchCalls, 1);
  assert.equal(await registration.stop(), 'stopped');
});

test('stopAll cancels a pending revisit ticket and cleans the retained document', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('cancel pending revisit\n');
  const child = f.children[0]!;
  const documentPath = child.documentPath;
  const ticket = await registration.retainForRevisit('cancel pending revisit\n');
  assert.equal(readFileSync(documentPath, 'utf8'), 'cancel pending revisit\n');

  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
  assert.throws(() => lstatSync(documentPath), { code: 'ENOENT' });
  assert.equal(child.closed, true);
  await assert.rejects(ticket.reopen(), /unavailable|cancel|consumed|used/i);
  assert.equal(child.launchCalls, 1);
  assert.equal(child.quitCalls, 1);
});

test('overlapping reopen and stopAll produce at most one fresh launch and consume cancellation', async (t) => {
  const f = runnerFixture(t);
  const text = 'overlap without duplicate launch\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  const ticket = await registration.retainForRevisit(text);
  const reopen = ticket.reopen();
  const stopAll = f.runner.stopAll();
  const [reopenResult, stopResults] = await Promise.allSettled([reopen, stopAll]);

  assert.equal(child.launchCalls <= 2, true);
  assert.equal(f.children.length, 1);
  assert.equal(child.quitCalls <= 1, true);
  if (reopenResult.status === 'fulfilled') {
    assert.ok(['stopped', 'unknown'].includes((stopResults as PromiseFulfilledResult<readonly ('stopped' | 'unknown')[]>).value[0] ?? ''));
    assert.throws(() => encodeOwnedDocumentSourceBootstrap(reopenResult.value), /not active|no longer eligible/);
  } else {
    assert.match(String(reopenResult.reason), /unavailable|cancel|consumed|used/i);
  }
  if (stopResults.status === 'fulfilled') assert.equal(stopResults.value.length, 1);
});

test('activates only the registered owned instance and coalesces concurrent requests', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('activate for observation\n');
  const child = f.children[0]!;
  const first = activateOwnedDocumentForObservation(registration);
  const second = activateOwnedDocumentForObservation(registration);
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(child.activationCalls, 1);
  assert.equal(await registration.stop(), 'stopped');
  assert.equal(await activateOwnedDocumentForObservation(registration), false);
});

test('unknown activation response or mismatched target PID never confirms activation', async (t) => {
  const f = runnerFixture(t, (child) => { child.activationPID = child.targetPID + 1; });
  const registration = await f.runner.launch('reject foreign activation\n');
  const child = f.children[0]!;
  assert.equal(await activateOwnedDocumentForObservation(registration), false);
  assert.equal(child.activationCalls, 1);
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration), /no longer eligible/);
  assert.equal(await registration.stop(), 'stopped');
  const unknownRegistration = await f.runner.launch('unknown activation\n');
  const unknownChild = f.children[1]!;
  unknownChild.activationPID = unknownChild.targetPID;
  unknownChild.activationStatus = 'unknown';
  assert.equal(await activateOwnedDocumentForObservation(unknownRegistration), false);
  assert.equal(unknownChild.activationCalls, 1);
  assert.equal(await unknownRegistration.stop(), 'stopped');
});

test('rejects bootstrap issuance once stop is pending', async (t) => {
  const f = runnerFixture(t, (child) => { child.firstStopStatus = 'still_running'; });
  const registration = await f.runner.launch('stop-pending\n');
  const pendingStop = registration.stop();
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration), /no longer eligible/);
  assert.equal(await pendingStop, 'unknown');
});

test('rejects bootstrap issuance after document bytes change even when its inode remains', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('original bytes\n');
  const child = f.children[0]!;
  writeFileSync(child.documentPath, 'changed bytes\n', 'utf8');
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration), /no longer eligible/);
  assert.equal(await registration.stop(), 'stopped');
});

test('rejects bootstrap issuance after the document inode is replaced', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('original inode\n');
  const child = f.children[0]!;
  const replacement = join(dirname(child.documentPath), 'replacement.txt');
  const original = join(dirname(child.documentPath), 'original.txt');
  writeFileSync(replacement, 'replacement inode\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(child.documentPath, original);
  renameSync(replacement, child.documentPath);
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration), /no longer eligible/);
  assert.equal(await registration.stop(), 'unknown');
});

test('rejects NUL and oversized UTF-8 text before spawning a helper', async (t) => {
  const f = runnerFixture(t);
  await assert.rejects(f.runner.launch('before\0after'), /NUL-free/);
  await assert.rejects(f.runner.launch('🙂'.repeat(1025)), /4096 UTF-8 bytes/);
  assert.equal(f.children.length, 0);
  assert.equal(readdirSync(f.tempBase).length, 0);
});

test('a write failure after open removes only the exact partial private inode', async (t) => {
  const f = runnerFixture(t, undefined, (fd) => {
    writeFileSync(fd, 'partial document bytes');
    throw new Error('simulated filesystem write failure');
  });
  await assert.rejects(f.runner.launch('requested full document'));
  assert.equal(f.children.length, 0);
  assert.deepEqual(readdirSync(f.tempBase), []);
  assert.deepEqual(await f.runner.stopAll(), []);
});

test('creation rejects same-length bytes that differ from the Main-owned initial content', async (t) => {
  const f = runnerFixture(t, undefined, (fd) => { writeFileSync(fd, 'modified initial\n'); });
  await assert.rejects(f.runner.launch('expected initial\n'), /could not be created or safely cleaned up/);
  assert.equal(f.children.length, 0);
  assert.deepEqual(readdirSync(f.tempBase), []);
  assert.deepEqual(await f.runner.stopAll(), []);
});

test('creation rollback preserves a replaced directory and blocks further launches', async (t) => {
  let replacedDirectory = '';
  const f = runnerFixture(t, undefined, (fd) => {
    writeFileSync(fd, 'original partial bytes');
    const [name] = readdirSync(f.tempBase);
    assert.ok(name);
    replacedDirectory = join(f.tempBase, name);
    renameSync(replacedDirectory, join(f.tempBase, 'original-directory'));
    mkdirSync(replacedDirectory, { mode: 0o700 });
    writeFileSync(join(replacedDirectory, 'document.txt'), 'replacement must survive', { mode: 0o600 });
    throw new Error('creation failed after directory replacement');
  });
  await assert.rejects(f.runner.launch('requested document'));
  assert.equal(f.children.length, 0);
  assert.equal(readFileSync(join(replacedDirectory, 'document.txt'), 'utf8'), 'replacement must survive');
  assert.equal(readFileSync(join(f.tempBase, 'original-directory/document.txt'), 'utf8'), 'original partial bytes');
  assert.deepEqual(await f.runner.stopAll(), ['unknown']);
  await assert.rejects(f.runner.launch('another document'), /already active or unresolved/);
  assert.equal(readFileSync(join(replacedDirectory, 'document.txt'), 'utf8'), 'replacement must survive');
});

test('wrong target identity leaves the document and active entry unknown; no second launch is sent', async (t) => {
  const f = runnerFixture(t, (child) => { child.targetExecutable = '/tmp/foreign'; });
  await assert.rejects(f.runner.launch('exact bytes\n'));
  const child = f.children[0]!;
  assert.equal(child.stopCalls, 1);
  assert.equal(readFileSync(child.documentPath, 'utf8'), 'exact bytes\n');
  await assert.rejects(f.runner.launch('must not launch again'), /already active or unresolved/);
  assert.equal(f.children.length, 1);
  assert.equal((await f.runner.stopAll()).length, 1);
  child.kill();
});

test('a stale helper launch receipt is rejected and its unverified document remains unknown', async (t) => {
  const f = runnerFixture(t, (child) => { child.receiptAgeMs = 30_000; });
  await assert.rejects(f.runner.launch('stale receipt bytes\n'));
  const child = f.children[0]!;
  assert.equal(child.stopCalls, 1);
  assert.equal(readFileSync(child.documentPath, 'utf8'), 'stale receipt bytes\n');
  await assert.rejects(f.runner.launch('never resend'), /already active or unresolved/);
  assert.equal(f.children.length, 1);
  child.kill();
});

test('a delivered launch command with a failed write callback stays unknown and is never resent', async (t) => {
  const f = runnerFixture(t, (child) => { child.failLaunchWriteCallback = true; });
  await assert.rejects(f.runner.launch('launch may have started'));
  const child = f.children[0]!;
  assert.equal(child.stopCalls, 1);
  assert.equal(readFileSync(child.documentPath, 'utf8'), 'launch may have started');
  await assert.rejects(f.runner.launch('second launch forbidden'), /already active or unresolved/);
  assert.equal(f.children.length, 1);
  child.kill();
});

test('atomic replacement after target exit is retained as unknown instead of deleting an unregistered inode', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('before save\n');
  const child = f.children[0]!;
  const original = child.documentPath;
  const replacement = join(dirname(original), 'replacement.txt');
  writeFileSync(replacement, 'after atomic save\n', { encoding: 'utf8', mode: 0o600 });
  const replacementDocument = join(dirname(original), 'hold-original.txt');
  const { renameSync } = await import('node:fs');
  renameSync(original, replacementDocument);
  renameSync(replacement, original);
  assert.equal(await registration.stop(), 'unknown');
  assert.equal(readFileSync(original, 'utf8'), 'after atomic save\n');
  assert.equal(readFileSync(replacementDocument, 'utf8'), 'before save\n');
  child.kill();
});

test('explicit diagnostic cleanup removes an exact saved replacement after confirmed child exit', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('before save\n');
  const child = f.children[0]!;
  const original = child.documentPath;
  const replacement = join(dirname(original), 'replacement.txt');
  const finalText = '中文 👩🏽‍💻 Café\n';
  writeFileSync(replacement, finalText, { mode: 0o600 });
  renameSync(replacement, original);
  assert.equal(await registration.stopDiagnostic(finalText), 'stopped');
  assert.equal(child.closed, true);
  assert.throws(() => lstatSync(dirname(original)), { code: 'ENOENT' });
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration), /no longer eligible/);
  assert.equal(await registration.stopDiagnostic(finalText), 'stopped');
  assert.equal(await registration.stopDiagnostic('different value'), 'unknown');
  assert.equal(child.stopCalls, 1);
});

test('saved byte readback before close is bounded and never renews a replaced registration', async t => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('initial\n');
  const child = f.children[0]!;
  assert.equal(registration.savedContentsMatch('desired\n'), false);
  const replacement = join(dirname(child.documentPath), 'replacement.txt');
  writeFileSync(replacement, 'desired\n', { mode: 0o600 });
  renameSync(replacement, child.documentPath);
  assert.equal(registration.savedContentsMatch('desired\n'), true);
  assert.equal(registration.savedContentsMatch('desired\n\0'), false);
  assert.equal(registration.savedContentsMatch('x'.repeat(2049)), false);
  assert.throws(() => encodeOwnedDocumentSourceBootstrap(registration), /no longer eligible/);
  assert.equal(child.stopCalls, 0);
  await registration.stopDiagnostic('desired\n');
  assert.equal(registration.savedContentsMatch('desired\n'), false);
});

test('captured saved version accepts an atomic Save replacement and exposes only verified file lineage', async t => {
  const f = runnerFixture(t);
  const expectedText = 'saved after atomic replacement: 世界\n';
  const registration = await f.runner.launch('unsaved before Save\n');
  const child = f.children[0]!;
  const replacement = join(dirname(child.documentPath), 'saved-version.tmp');
  writeFileSync(replacement, expectedText, { encoding: 'utf8', mode: 0o600 });
  renameSync(replacement, child.documentPath);
  const savedStat = lstatSync(child.documentPath, { bigint: true });
  const captured = registration.captureSavedVersion(savedVersionExpectation(expectedText));
  assert.deepEqual(Object.keys(captured), []);

  const ticket = await captured.retainForRevisit();
  assert.equal(child.stopCalls, 1);
  assert.deepEqual(readdirSync(dirname(child.documentPath)), ['document.txt']);
  const reopened = await ticket.reopen();
  const lineage = encodeOwnedDocumentRevisitLineage(ticket, reopened);
  assert.deepEqual(Object.keys(lineage).sort(), [
    'after_close', 'after_reopen', 'before_close', 'directory_dev', 'directory_ino',
  ]);
  assert.deepEqual(lineage.before_close, lineage.after_close);
  assert.deepEqual(lineage.before_close, lineage.after_reopen);
  assert.equal(lineage.before_close.dev, Number(savedStat.dev));
  assert.equal(lineage.before_close.ino, Number(savedStat.ino));
  assert.equal(lineage.before_close.size, Buffer.byteLength(expectedText, 'utf8'));
  assert.equal(lineage.before_close.sha256, savedVersionExpectation(expectedText).sha256);
  assert.match(lineage.before_close.mtime_ns, /^\d+$/);
  assert.match(lineage.before_close.ctime_ns, /^\d+$/);
  assert.ok(Object.isFrozen(lineage));
  assert.ok(Object.isFrozen(lineage.before_close));
  const encoded = JSON.stringify(lineage);
  assert.equal(encoded.includes(child.documentPath), false);
  assert.equal(encoded.includes(expectedText), false);
  assert.throws(() => encodeOwnedDocumentRevisitLineage(ticket, reopened), /unavailable|changed/i);
  await assert.rejects(captured.retainForRevisit(), /consumed|unavailable/i);
  await assert.rejects(ticket.reopen(), /unavailable|consumed|used/i);
  assert.equal(await reopened.stop(), 'stopped');
});

test('saved-version capture rejects bad expectations and stale registrations without exposing file details', async t => {
  const f = runnerFixture(t);
  const text = 'captured only while active\n';
  const registration = await f.runner.launch(text);
  assert.throws(() => registration.captureSavedVersion({ sha256: 'bad', byteLength: text.length }), /saved_version_unavailable/);
  assert.throws(() => registration.captureSavedVersion({
    sha256: savedVersionExpectation(text).sha256, byteLength: Buffer.byteLength(text, 'utf8') + 1,
  }), /saved_version_unavailable/);
  const captured = registration.captureSavedVersion(savedVersionExpectation(text));
  assert.equal(await registration.stop(), 'stopped');
  assert.throws(() => registration.captureSavedVersion(savedVersionExpectation(text)), /saved_version_unavailable/);
  await assert.rejects(captured.retainForRevisit(), /saved_version_unavailable/);
  assert.equal(f.children[0]!.launchCalls, 1);
});

test('saved-version retention rejects same-content inode replacement before stop', async t => {
  const f = runnerFixture(t);
  const text = 'same bytes, different inode\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  const captured = registration.captureSavedVersion(savedVersionExpectation(text));
  const replacement = join(dirname(child.documentPath), 'same-bytes-new-inode.tmp');
  writeFileSync(replacement, text, { encoding: 'utf8', mode: 0o600 });
  renameSync(replacement, child.documentPath);

  await assert.rejects(captured.retainForRevisit(), /saved_version_changed/);
  assert.equal(child.stopCalls, 0);
  assert.equal(child.launchCalls, 1);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
  assert.deepEqual(await f.runner.stopAll(), ['unknown']);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
});

test('saved-version retention detects same-inode same-length rewrite restored to original bytes', async t => {
  const f = runnerFixture(t);
  const text = 'stable content\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  const captured = registration.captureSavedVersion(savedVersionExpectation(text));
  const originalInode = lstatSync(child.documentPath).ino;
  const replacement = 'broken content\n';
  assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(text));
  writeFileSync(child.documentPath, replacement, 'utf8');
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 5));
  writeFileSync(child.documentPath, text, 'utf8');
  assert.equal(lstatSync(child.documentPath).ino, originalInode);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);

  await assert.rejects(captured.retainForRevisit(), /saved_version_changed/);
  assert.equal(child.stopCalls, 0);
  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
});

test('saved-version retention rejects an autosave that replaces the file during target close', async t => {
  const f = runnerFixture(t);
  const text = 'save completed bytes\n';
  const registration = await f.runner.launch('before Save\n');
  const child = f.children[0]!;
  const saved = join(dirname(child.documentPath), 'saved-before-close.tmp');
  writeFileSync(saved, text, { encoding: 'utf8', mode: 0o600 });
  renameSync(saved, child.documentPath);
  const captured = registration.captureSavedVersion(savedVersionExpectation(text));
  child.onStop = () => {
    const replacement = join(dirname(child.documentPath), 'autosave-during-close.tmp');
    writeFileSync(replacement, text, { encoding: 'utf8', mode: 0o600 });
    renameSync(replacement, child.documentPath);
  };

  await assert.rejects(captured.retainForRevisit(), /saved_version_changed/);
  assert.equal(child.stopCalls, 1);
  assert.equal(child.launchCalls, 1);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
  assert.deepEqual(await f.runner.stopAll(), ['unknown']);
  assert.equal(child.closed, true);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
});

test('reopen rejects same-inode content restored during launch before issuing a registration', async t => {
  const f = runnerFixture(t);
  const text = 'immutable saved version\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  const captured = registration.captureSavedVersion(savedVersionExpectation(text));
  const ticket = await captured.retainForRevisit();
  child.afterLaunchReceipt = (launchCount) => {
    if (launchCount !== 2) return;
    writeFileSync(child.documentPath, 'rewritten saved version\n', 'utf8');
    writeFileSync(child.documentPath, text, 'utf8');
  };

  await assert.rejects(ticket.reopen(), /reopen_file_changed/);
  assert.equal(child.launchCalls, 2);
  assert.equal(readFileSync(child.documentPath, 'utf8'), text);
  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
  assert.equal(child.closed, true);
});

test('lineage serialization rechecks the file after reopening and remains one-use', async t => {
  const f = runnerFixture(t);
  const text = 'recheck before private completion\n';
  const registration = await f.runner.launch(text);
  const child = f.children[0]!;
  const captured = registration.captureSavedVersion(savedVersionExpectation(text));
  const ticket = await captured.retainForRevisit();
  const reopened = await ticket.reopen();
  writeFileSync(child.documentPath, 'temporary rewritten content\n', 'utf8');
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 5));
  writeFileSync(child.documentPath, text, 'utf8');

  assert.throws(() => encodeOwnedDocumentRevisitLineage(ticket, reopened), /reopen_file_changed/);
  assert.throws(() => encodeOwnedDocumentRevisitLineage(ticket, reopened), /unavailable|changed/i);
  assert.deepEqual(await f.runner.stopAll(), ['stopped']);
});

test('saved byte readback rejects symlinks, exposed modes, extra files and replaced directories', async t => {
  const { symlinkSync, unlinkSync } = await import('node:fs');
  for (const fault of ['symlink', 'mode', 'extra', 'directory', 'oversized'] as const) {
    const f = runnerFixture(t);
    const registration = await f.runner.launch('desired\n');
    const child = f.children[0]!;
    const directory = dirname(child.documentPath);
    if (fault === 'symlink') {
      const target = join(f.tempBase, 'external.txt');
      writeFileSync(target, 'desired\n', { mode: 0o600 });
      unlinkSync(child.documentPath); symlinkSync(target, child.documentPath);
    } else if (fault === 'mode') chmodSync(child.documentPath, 0o644);
    else if (fault === 'extra') writeFileSync(join(directory, 'extra.txt'), 'preserve', { mode: 0o600 });
    else if (fault === 'oversized') writeFileSync(child.documentPath, 'x'.repeat(2049), { mode: 0o600 });
    else {
      renameSync(directory, directory + '-original');
      mkdirSync(directory, { mode: 0o700 });
      writeFileSync(child.documentPath, 'desired\n', { mode: 0o600 });
    }
    assert.equal(registration.savedContentsMatch('desired\n'), false);
    assert.equal(child.stopCalls, 0);
    child.kill();
  }
});

test('diagnostic cleanup may retry a default cleanup failure with proven child closure', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('initial\n');
  const child = f.children[0]!;
  const replacement = join(dirname(child.documentPath), 'replacement.txt');
  writeFileSync(replacement, 'saved\n', { mode: 0o600 });
  renameSync(replacement, child.documentPath);
  assert.equal(await registration.stop(), 'unknown');
  assert.equal(child.closed, true);
  assert.equal(await registration.stopDiagnostic('saved\n'), 'stopped');
  assert.equal(child.stopCalls, 1);
});

test('diagnostic cleanup rejects mismatched replacement bytes and cannot switch its expected value', async (t) => {
  const f = runnerFixture(t);
  const registration = await f.runner.launch('initial\n');
  const child = f.children[0]!;
  const replacement = join(dirname(child.documentPath), 'replacement.txt');
  writeFileSync(replacement, 'unexpected\n', { mode: 0o600 });
  renameSync(replacement, child.documentPath);
  assert.equal(await registration.stopDiagnostic('expected\n'), 'unknown');
  assert.equal(readFileSync(child.documentPath, 'utf8'), 'unexpected\n');
  assert.equal(await registration.stopDiagnostic('unexpected\n'), 'unknown');
  assert.equal(readFileSync(child.documentPath, 'utf8'), 'unexpected\n');
});

test('diagnostic cleanup retains a replaced directory and unrelated extra files', async (t) => {
  for (const fault of ['directory', 'extra'] as const) {
    const f = runnerFixture(t);
    const registration = await f.runner.launch('initial\n');
    const child = f.children[0]!;
    const directory = dirname(child.documentPath);
    if (fault === 'directory') {
      renameSync(directory, directory + '-original');
      mkdirSync(directory, { mode: 0o700 });
      writeFileSync(child.documentPath, 'expected\n', { mode: 0o600 });
    } else {
      const replacement = join(directory, 'replacement.txt');
      writeFileSync(replacement, 'expected\n', { mode: 0o600 });
      renameSync(replacement, child.documentPath);
      writeFileSync(join(directory, 'unrelated.txt'), 'preserve', { mode: 0o600 });
    }
    assert.equal(await registration.stopDiagnostic('expected\n'), 'unknown');
    assert.equal(readFileSync(child.documentPath, 'utf8'), 'expected\n');
  }
});

test('diagnostic cleanup rejects symlinks, exposed modes and unconfirmed target exit', async (t) => {
  const { symlinkSync, unlinkSync } = await import('node:fs');
  for (const fault of ['symlink', 'mode', 'still_running'] as const) {
    const f = runnerFixture(t, child => { if (fault === 'still_running') child.firstStopStatus = 'still_running'; });
    const registration = await f.runner.launch('initial\n');
    const child = f.children[0]!;
    const directory = dirname(child.documentPath);
    const replacement = join(directory, 'replacement.txt');
    writeFileSync(replacement, 'expected\n', { mode: 0o600 });
    renameSync(replacement, child.documentPath);
    if (fault === 'symlink') {
      const target = join(f.tempBase, 'external.txt');
      writeFileSync(target, 'expected\n', { mode: 0o600 });
      unlinkSync(child.documentPath); symlinkSync(target, child.documentPath);
    }
    if (fault === 'mode') chmodSync(child.documentPath, 0o644);
    assert.equal(await registration.stopDiagnostic('expected\n'), 'unknown');
    assert.equal(readFileSync(child.documentPath, 'utf8'), 'expected\n');
    child.kill();
  }
});
