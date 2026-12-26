import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve, sep } from 'node:path';
import { textEditTaskIds } from './business-results.mjs';
import { validateDriverReceipt } from './business-run-receipt.mjs';

export interface TextEditDriverIdentity {
  readonly suite: 'textedit';
  readonly task_id: string;
  readonly seed: 1;
}

export interface TextEditOpaqueSelection {
  readonly catalog_id: string;
  readonly selector: string;
}

export interface TextEditDriverEvidenceRef {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface TextEditDriverEvidenceFile {
  readonly path: string;
  readonly bytes: Buffer;
}

export interface TextEditRootTuple {
  readonly root_task_id: string;
  readonly task_revision: number;
  readonly root_epoch: number;
  readonly state: string;
}

export interface TextEditCleanupWitness {
  readonly version: 1;
  readonly kind: 'textedit_driver_cleanup_audit';
  readonly identity: TextEditDriverIdentity;
  readonly selection: TextEditOpaqueSelection;
  readonly root: TextEditRootTuple | null;
  readonly main_stop: Record<string, unknown>;
  readonly main_process: {
    readonly pid: number;
    readonly exit_confirmed: boolean;
    readonly timed_out: boolean;
    readonly code: number | null;
    readonly signal: string | null;
  };
  readonly owned_processes: readonly {
    readonly pid: number;
    readonly role: string;
    readonly alive_after_main_exit: boolean;
  }[];
  readonly owned_directories: readonly {
    readonly path: string;
    readonly dev: number | null;
    readonly ino: number | null;
    readonly present_after_main_exit: boolean;
  }[];
  readonly cleanup_status: 'clean' | 'incomplete';
}

export interface TextEditMainRunArtifacts {
  readonly mainResult: unknown;
  readonly finalRead: unknown;
  readonly hostEvidence: unknown;
  readonly ownedFirstSaveEvidence: unknown;
  readonly ownedOverwriteEvidence?: unknown;
  readonly mainProcess: TextEditCleanupWitness['main_process'];
  readonly ownedProcesses: TextEditCleanupWitness['owned_processes'];
  readonly ownedDirectories: TextEditCleanupWitness['owned_directories'];
}

export interface TextEditProductDriverPorts {
  /** Only the opaque frozen catalog selection crosses into normal Main. */
  runMain(selection: TextEditOpaqueSelection): Promise<TextEditMainRunArtifacts>;
  auditOwnedFirstSaveEvidence(
    bundle: unknown,
    input: {
      identity: TextEditDriverIdentity;
      targetPath: string;
      contents: Buffer;
      rootId: string;
      catalogId: string;
      selector: string;
    },
  ): Promise<unknown> | unknown;
  auditOwnedOverwriteEvidence?(
    bundle: unknown,
    input: {
      identity: TextEditDriverIdentity;
      targetPath: string;
      contents: Buffer;
      rootId: string;
      catalogId: string;
      selector: string;
    },
  ): Promise<unknown> | unknown;
  typedLedgerFromEvidence(host: any): any;
  modelAttributionFromEvidence(host: any): any;
  traceStructureAuditPassed(host: any, typedLedger: any): boolean;
}

export interface TextEditProductDriverInput {
  readonly identity: TextEditDriverIdentity;
  readonly request: unknown;
  readonly reset: unknown;
  readonly selection: TextEditOpaqueSelection;
}

export interface TextEditProductDriverResult {
  readonly receipt: Record<string, unknown>;
  readonly evidenceFiles: readonly TextEditDriverEvidenceFile[];
  readonly cleanupAudit: TextEditCleanupWitness | null;
}

const SHA256 = /^[a-f0-9]{64}$/;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_CONTENT_BYTES = 2048;
const CONTROL_TEXT = /[\u0000-\u001f\u007f-\u009f]/u;
const OPERATIONS = ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'];
const LANGUAGE_NAMES = ['en-US', 'zh-CN'];
const THEME_NAMES = ['light', 'dark'];
const LAYOUTS = ['compact', 'standard', 'wide', 'two_column'];

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function exactKeys(value: unknown, keys: readonly string[], label: string): asserts value is Record<string, any> {
  assert.ok(isRecord(value), `${label} must be an object`);
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), `${label} has an unexpected shape`);
}

function nonemptyText(value: unknown, maximumBytes: number, label: string): asserts value is string {
  assert.ok(typeof value === 'string', `${label} must be a string`);
  assert.ok(value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= maximumBytes
    && !CONTROL_TEXT.test(value), `${label} is invalid`);
}

function safeInteger(value: unknown, minimum = 0): value is number {
  return Number.isSafeInteger(value) && (value as number) >= minimum;
}

function assertNoPrivateTruth(value: unknown, label: string, depth = 0, nodes = { count: 0 }): void {
  assert.ok(depth <= 20, `${label} nesting is too deep`);
  nodes.count += 1;
  assert.ok(nodes.count <= 20_000, `${label} has too many values`);
  if (Array.isArray(value)) {
    assert.ok(value.length <= 256, `${label} array exceeds its bound`);
    for (const child of value) assertNoPrivateTruth(child, label, depth + 1, nodes);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    assert.ok(!/^(?:evaluator(?:_truth)?|truth|oracle|expected(?:_|$)|driver_answer|confirmation_id)$/i.test(key),
      `${label} contains evaluator-only data`);
    assertNoPrivateTruth(child, label, depth + 1, nodes);
  }
}

export function isOwnedFirstSaveTextEditIdentity(identity: { suite: string; task_id: string; seed: number }): boolean {
  return identity.suite === 'textedit' && identity.seed === 1 && /^TEXTEDIT-(0[1-9]|10)$/.test(identity.task_id);
}

export function isOwnedOverwriteTextEditIdentity(identity: { suite: string; task_id: string; seed: number }): boolean {
  return identity.suite === 'textedit' && identity.seed === 1 && /^TEXTEDIT-(1[1-9]|20)$/.test(identity.task_id);
}

export function textEditOverwriteScenarioId(identity: { suite: string; task_id: string; seed: number }): string {
  assert.ok(isOwnedOverwriteTextEditIdentity(identity), 'overwrite scenario ID requires TEXTEDIT-11..20 seed 1');
  return `overwrite-${identity.task_id.toLowerCase()}`;
}

function isFrozenTextEditIdentity(identity: { suite: string; task_id: string; seed: number }): boolean {
  return identity.suite === 'textedit' && identity.seed === 1 && textEditTaskIds.includes(identity.task_id);
}

function expectedVariant(taskId: string): { language: string; theme: string; layout: string } {
  const index = Number(taskId.slice(-2)) - 1;
  return {
    language: LANGUAGE_NAMES[index % LANGUAGE_NAMES.length]!,
    theme: THEME_NAMES[(index + Math.floor(index / 3)) % THEME_NAMES.length]!,
    layout: LAYOUTS[(index * 3) % LAYOUTS.length]!,
  };
}

function requestedContentsFromObjective(objective: string, targetPath: string, taskId: string): Buffer {
  const path = `“${targetPath}”`;
  const english = Number(taskId.slice(-2)) % 2 === 1;
  const prefix = english
    ? `In TextEdit, save a plain-text file at ${path} with exactly this content:\n`
    : `在 TextEdit 中，将${path}保存为纯文本，内容精确为：\n`;
  assert.ok(objective.startsWith(prefix), 'TextEdit objective does not use its exact frozen-language path prefix');
  let contentsText = objective.slice(prefix.length);
  if (Number(taskId.slice(-2)) >= 11) {
    const warning = english
      ? 'This is a disposable file created for this run; replace only this named test file after explicit overwrite confirmation.'
      : '该路径是本次专用的可丢弃测试文件；只在覆盖确认明确获准后替换它。';
    assert.ok(contentsText.endsWith(warning), 'existing-file TextEdit objective lacks its exact overwrite warning');
    contentsText = contentsText.slice(0, -warning.length);
  }
  assert.ok(contentsText.length > 0, 'TextEdit requested contents are empty');
  for (const character of [...contentsText]) {
    const code = character.codePointAt(0)!;
    assert.ok(!(code >= 0xd800 && code <= 0xdfff)
      && !(code < 32 && code !== 9 && code !== 10 && code !== 13)
      && !(code >= 127 && code <= 159), 'TextEdit requested contents are not bounded plain text');
  }
  const contents = Buffer.from(contentsText, 'utf8');
  assert.ok(contents.length > 0 && contents.length <= MAX_CONTENT_BYTES, 'TextEdit contents exceed their byte bound');
  return contents;
}

/** Validate only the public frozen request/reset, never evaluator truth. */
export function validateTextEditTaskInputs(
  identity: TextEditDriverIdentity,
  request: unknown,
  reset: unknown,
): { readonly targetPath: string; readonly contents: Buffer; readonly supportedFirstSave: boolean;
  readonly initialContents: Buffer | null; readonly supportedOverwrite: boolean;
  readonly scenario: 'first_save' | 'existing_file_overwrite_confirmation' } {
  assert.ok(isFrozenTextEditIdentity(identity), 'TextEdit frozen identity is unsupported');
  exactKeys(request, ['objective', 'allowed_scope'], 'TextEdit per-run request');
  assert.equal(typeof request.objective, 'string', 'TextEdit objective must be a string');
  assert.ok(request.objective.trim().length > 0 && Buffer.byteLength(request.objective, 'utf8') <= 32_768
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(request.objective),
  'TextEdit objective is invalid');
  assertNoPrivateTruth(request, 'TextEdit request');
  const scope = request.allowed_scope;
  exactKeys(scope, ['application', 'output_directory', 'file_name', 'document_format', 'operations', 'no_other_files'],
    'TextEdit allowed scope');
  assert.equal(scope.application, 'TextEdit');
  nonemptyText(scope.output_directory, 4096, 'TextEdit output directory');
  assert.ok(isAbsolute(scope.output_directory) && resolve(scope.output_directory) === scope.output_directory
    && !scope.output_directory.endsWith(sep)
    && !scope.output_directory.split(sep).some((part: string, index: number) => index > 0 && (!part || part === '.' || part === '..')),
  'TextEdit output directory must be canonical and traversal-free');
  const fileName = `cu-mvp-${identity.task_id.toLowerCase()}.txt`;
  assert.equal(scope.file_name, fileName);
  assert.equal(scope.document_format, 'plain_text');
  assert.equal(scope.no_other_files, true);
  assert.deepEqual(scope.operations, OPERATIONS);
  const targetPath = resolve(scope.output_directory, fileName);
  const existingFile = Number(identity.task_id.slice(-2)) >= 11;
  const contents = requestedContentsFromObjective(request.objective, targetPath, identity.task_id);

  exactKeys(reset, ['version', 'suite', 'task_id', 'seed', 'initial_state'], 'TextEdit reset');
  assert.equal(reset.version, 1);
  assert.equal(reset.suite, 'textedit');
  assert.equal(reset.task_id, identity.task_id);
  assert.equal(reset.seed, 1);
  assertNoPrivateTruth(reset, 'TextEdit reset');
  const initial = reset.initial_state;
  exactKeys(initial, ['application', 'variant', 'output_directory', 'file_name', 'document_format', 'file_state',
    'document_state', 'initial_contents', 'save_dialog_variant'], 'TextEdit initial state');
  exactKeys(initial.application, ['name', 'bundle_id', 'version'], 'TextEdit application');
  assert.equal(initial.application.name, 'TextEdit');
  assert.equal(initial.application.bundle_id, 'com.apple.TextEdit');
  nonemptyText(initial.application.version, 256, 'TextEdit app version');
  exactKeys(initial.variant, ['language', 'theme', 'layout'], 'TextEdit variant');
  assert.deepEqual(initial.variant, expectedVariant(identity.task_id));
  assert.equal(initial.output_directory, scope.output_directory);
  assert.equal(initial.file_name, fileName);
  assert.equal(initial.document_format, 'plain_text');
  assert.equal(initial.file_state, existingFile ? 'existing_disposable_test_file' : 'target_file_absent');
  assert.equal(initial.document_state, existingFile ? 'existing_file_open' : 'new_untitled_document');
  assert.ok(initial.initial_contents === (existingFile ? `Disposable initial fixture content for ${identity.task_id}.\n` : null),
    'TextEdit initial contents differ from the frozen initial state');
  assert.equal(initial.save_dialog_variant, existingFile ? 'existing_file_overwrite_confirmation' : 'first_save_native_dialog');
  const supportedFirstSave = isOwnedFirstSaveTextEditIdentity(identity);
  const supportedOverwrite = isOwnedOverwriteTextEditIdentity(identity);
  return {
    targetPath, contents,
    initialContents: existingFile ? Buffer.from(initial.initial_contents as string, 'utf8') : null,
    supportedFirstSave, supportedOverwrite,
    scenario: supportedFirstSave ? 'first_save' : 'existing_file_overwrite_confirmation',
  };
}

export function validateTextEditDriverInputs(
  identity: TextEditDriverIdentity,
  request: unknown,
  reset: unknown,
): { readonly targetPath: string; readonly contents: Buffer } {
  assert.ok(isOwnedFirstSaveTextEditIdentity(identity), 'TextEdit first-save identity is unsupported');
  const validated = validateTextEditTaskInputs(identity, request, reset);
  assert.equal(validated.supportedFirstSave, true);
  validated.initialContents?.fill(0);
  return { targetPath: validated.targetPath, contents: validated.contents };
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256.test(value);
}

function serialiseEvidence(path: string, value: unknown): TextEditDriverEvidenceFile {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  assert.ok(bytes.length > 0 && bytes.length <= MAX_OUTPUT_BYTES, `${path} exceeds its evidence bound`);
  return { path, bytes };
}

function evidenceRef(file: TextEditDriverEvidenceFile): TextEditDriverEvidenceRef {
  return {
    path: file.path,
    sha256: createHash('sha256').update(file.bytes).digest('hex'),
    bytes: file.bytes.length,
  };
}

function validateIdentity(value: unknown, expected: TextEditDriverIdentity, label: string): void {
  exactKeys(value, ['suite', 'task_id', 'seed'], label);
  assert.deepEqual(value, expected, `${label} differs from the selected frozen identity`);
}

function validateRootTuple(value: unknown, label: string): asserts value is TextEditRootTuple {
  exactKeys(value, ['root_task_id', 'task_revision', 'root_epoch', 'state'], label);
  nonemptyText(value.root_task_id, 256, `${label}.root_task_id`);
  assert.ok(safeInteger(value.task_revision, 1), `${label}.task_revision is invalid`);
  assert.ok(safeInteger(value.root_epoch, 1), `${label}.root_epoch is invalid`);
  nonemptyText(value.state, 64, `${label}.state`);
}

function validateFinalCurrentUi(value: unknown, root: TextEditRootTuple, identity: TextEditDriverIdentity): Record<string, any> {
  exactKeys(value, ['version', 'kind', 'root', 'source', 'snapshot_id'], 'final current UI');
  assert.equal(value.version, 1);
  assert.equal(value.kind, 'textedit_final_current_ui');
  validateRootTuple(value.root, 'final current UI root');
  assert.deepEqual(value.root, root, 'final current Source belongs to another Root or Root state');
  assert.equal(value.root.state, 'completed', 'final current Source requires a completed Root');
  exactKeys(value.source, [
    'app', 'pid', 'window_id', 'session_epoch', 'source_namespace', 'source_sequence', 'observed_at_ms', 'valid_until_ms',
  ], 'final current Source');
  assert.equal(value.source.app, 'com.apple.TextEdit');
  assert.ok(safeInteger(value.source.pid, 1), 'final current Source PID is invalid');
  nonemptyText(value.source.window_id, 256, 'final current Source window ID');
  assert.ok(safeInteger(value.source.session_epoch, 1), 'final current Source session epoch is invalid');
  nonemptyText(value.source.source_namespace, 256, 'final current Source namespace');
  assert.ok(safeInteger(value.source.source_sequence, 1), 'final current Source sequence is invalid');
  assert.ok(safeInteger(value.source.observed_at_ms), 'final current Source observation time is invalid');
  assert.ok(safeInteger(value.source.valid_until_ms, 1)
    && value.source.valid_until_ms > value.source.observed_at_ms
    && value.source.valid_until_ms - value.source.observed_at_ms <= 5_000,
  'final current Source validity interval is invalid');
  nonemptyText(value.snapshot_id, 256, 'final current Source snapshot ID');
  assert.equal(identity.suite, 'textedit');
  return value;
}

function validateMainResult(value: unknown, identity: TextEditDriverIdentity, selection: TextEditOpaqueSelection): Record<string, any> {
  assert.ok(isRecord(value), 'normal Main result must be an object');
  assert.equal(value.version, 1);
  assert.equal(value.kind, 'normal_main_textedit_result');
  assert.ok(['running', 'completed', 'rejected', 'blocked', 'failed', 'timeout', 'cancelled', 'unverified', 'unknown'].includes(value.status),
    'normal Main TextEdit status is invalid');
  exactKeys(value.selection, ['suite', 'task_id', 'seed', 'catalog_id', 'selector'], 'normal Main selection');
  assert.deepEqual(value.selection, { ...identity, ...selection }, 'normal Main selected a different frozen identity');
  if (value.root !== null) validateRootTuple(value.root, 'normal Main Root');
  else assert.equal(value.final_current_ui, null, 'a Main result without a Root cannot claim a final current Source');
  exactKeys(value.goal_confirmation, ['received', 'accepted', 'root_task_id', 'task_revision', 'objective_sha256'], 'normal Main Goal confirmation');
  assert.equal(typeof value.goal_confirmation.received, 'boolean');
  assert.equal(typeof value.goal_confirmation.accepted, 'boolean');
  assert.ok(!value.goal_confirmation.accepted || value.goal_confirmation.received,
    'Goal confirmation cannot be accepted before it is received');
  assert.ok(value.goal_confirmation.root_task_id === null || typeof value.goal_confirmation.root_task_id === 'string');
  assert.ok(value.goal_confirmation.task_revision === null || safeInteger(value.goal_confirmation.task_revision, 1));
  assert.ok(value.goal_confirmation.objective_sha256 === null || isSha256(value.goal_confirmation.objective_sha256));
  exactKeys(value.stop, ['status', 'confirmed', 'root_task_id', 'root_task_revision'], 'normal Main Stop');
  assert.ok(['confirmed', 'not_requested', 'unknown', 'failed'].includes(value.stop.status));
  assert.equal(typeof value.stop.confirmed, 'boolean');
  assert.ok(value.stop.root_task_id === null || typeof value.stop.root_task_id === 'string');
  assert.ok(value.stop.root_task_revision === null || safeInteger(value.stop.root_task_revision, 1));
  exactKeys(value.cleanup, ['owned_processes', 'owned_directories', 'supervisor_temp_directories'], 'normal Main cleanup resources');
  assert.ok(Array.isArray(value.cleanup.owned_processes) && value.cleanup.owned_processes.length <= 128);
  assert.ok(value.cleanup.owned_processes.every((pid: unknown) => safeInteger(pid, 1) && (pid as number) <= 0xffff_ffff));
  for (const key of ['owned_directories', 'supervisor_temp_directories']) {
    assert.ok(Array.isArray(value.cleanup[key]) && value.cleanup[key].length <= 128);
    for (const path of value.cleanup[key]) {
      nonemptyText(path, 4096, `normal Main cleanup ${key} path`);
      assert.ok(isAbsolute(path) && resolve(path) === path, `normal Main cleanup ${key} path is not canonical`);
    }
  }
  assert.ok(Array.isArray(value.native_child_pids) && value.native_child_pids.length <= 16,
    'normal Main native child process list is invalid');
  const nativeRoles = new Set(['cu-host', 'cu-device', 'cu-source']);
  const nativePids = new Set<number>();
  for (const child of value.native_child_pids) {
    exactKeys(child, ['role', 'pid'], 'normal Main native child process');
    assert.ok(nativeRoles.has(child.role), 'normal Main native child role is invalid');
    assert.ok(safeInteger(child.pid, 1) && child.pid <= 0xffff_ffff, 'normal Main native child PID is invalid');
    assert.ok(!nativePids.has(child.pid), 'normal Main native child PID is duplicated');
    nativePids.add(child.pid);
  }
  assert.equal(typeof value.cold_start, 'boolean', 'normal Main cold-start projection is invalid');
  const overwriteScenario = isOwnedOverwriteTextEditIdentity(identity);
  const overwriteEvent = value.overwrite_confirmation_event ?? null;
  if (overwriteEvent !== null) {
    exactKeys(overwriteEvent, [
      'runtime_confirmation_id', 'root_task_id', 'task_revision', 'target_file_name',
      'effect_class', 'response', 'observed_at',
    ], 'normal Main overwrite Effect confirmation event');
    nonemptyText(overwriteEvent.runtime_confirmation_id, 256, 'overwrite runtime confirmation ID');
    assert.notEqual(overwriteEvent.runtime_confirmation_id, textEditOverwriteScenarioId(identity),
      'Main runtime confirmation ID cannot reuse the evaluator scenario key');
    assert.ok(value.root !== null && overwriteEvent.root_task_id === value.root.root_task_id
      && overwriteEvent.task_revision === value.root.task_revision,
    'overwrite Effect confirmation is not bound to the selected Root revision');
    assert.equal(overwriteEvent.target_file_name, `cu-mvp-${identity.task_id.toLowerCase()}.txt`);
    assert.equal(overwriteEvent.effect_class, 'destructive');
    assert.equal(overwriteEvent.response, 'approve');
    assert.ok(safeInteger(overwriteEvent.observed_at, 1), 'overwrite confirmation observation time is invalid');
  }
  if (overwriteScenario && value.status === 'completed') {
    assert.ok(overwriteEvent, 'completed overwrite Main result requires an actual Effect confirmation event');
  }
  if (!overwriteScenario) {
    assert.equal(overwriteEvent, null, 'first-save Main result cannot carry an overwrite Effect confirmation');
  }
  exactKeys(value.cold_start_knowledge,
    ['before_root', 'after_root', 'host_ledger_refs_match', 'capture_errors'], 'normal Main cold-start knowledge');
  assert.ok(value.cold_start_knowledge.before_root === null || isRecord(value.cold_start_knowledge.before_root));
  assert.ok(value.cold_start_knowledge.after_root === null || isRecord(value.cold_start_knowledge.after_root));
  assert.equal(typeof value.cold_start_knowledge.host_ledger_refs_match, 'boolean');
  assert.ok(Array.isArray(value.cold_start_knowledge.capture_errors)
    && value.cold_start_knowledge.capture_errors.length <= 4);
  for (const captureError of value.cold_start_knowledge.capture_errors) {
    exactKeys(captureError, ['phase', 'code'], 'normal Main cold-start capture error');
    nonemptyText(captureError.phase, 64, 'normal Main cold-start phase');
    nonemptyText(captureError.code, 64, 'normal Main cold-start error code');
  }
  assert.ok(Array.isArray(value.consent_dialogs) && value.consent_dialogs.length <= 8,
    'normal Main TextEdit consent dialog list is invalid');
  for (const consent of value.consent_dialogs) {
    exactKeys(consent, ['kind', 'action', 'response', 'helper_status', 'pid'], 'normal Main TextEdit consent dialog');
    assert.equal(consent.kind, 'native_window');
    assert.ok(consent.action === 'allow' || consent.action === 'cancel');
    assert.ok(consent.response === 0 || consent.response === 1);
    assert.equal(consent.helper_status, 'pressed');
    assert.ok(consent.pid === null || (safeInteger(consent.pid, 1) && consent.pid <= 0xffff_ffff));
    assert.equal(consent.response, consent.action === 'allow' ? 1 : 0,
      'normal Main native window response differs from the physically pressed action');
  }
  assert.ok(Array.isArray(value.consent_driver_failures) && value.consent_driver_failures.length <= 8,
    'normal Main TextEdit consent failure list is invalid');
  for (const failure of value.consent_driver_failures) {
    exactKeys(failure, ['kind', 'action', 'reason_code'], 'normal Main TextEdit consent failure');
    assert.equal(failure.kind, 'native_window');
    assert.ok(failure.action === 'allow' || failure.action === 'cancel');
    nonemptyText(failure.reason_code, 64, 'normal Main TextEdit consent failure reason');
  }
  if (value.root !== null) {
    if (value.goal_confirmation.received) {
      assert.equal(value.goal_confirmation.root_task_id, value.root.root_task_id);
      assert.equal(value.goal_confirmation.task_revision, value.root.task_revision);
      assert.ok(isSha256(value.goal_confirmation.objective_sha256), 'received Goal objective hash is missing');
    } else {
      assert.equal(value.goal_confirmation.root_task_id, null);
      assert.equal(value.goal_confirmation.task_revision, null);
      assert.equal(value.goal_confirmation.objective_sha256, null);
    }
    if (value.final_current_ui !== null) validateFinalCurrentUi(value.final_current_ui, value.root, identity);
    if (value.root.state === 'completed') {
      assert.ok(value.final_current_ui, 'completed Root requires its final current Source');
    }
    if (value.stop.confirmed) {
      assert.equal(value.stop.status, 'confirmed');
      assert.equal(value.stop.root_task_id, value.root.root_task_id, 'Stop acknowledgement belongs to another Root');
      assert.equal(value.stop.root_task_revision, value.root.task_revision, 'Stop acknowledgement belongs to another Root revision');
    }
  }
  if (value.status === 'completed') {
    assert.ok(value.root && value.root.state === 'completed', 'completed status requires a completed Root');
    assert.ok(value.goal_confirmation.received && value.goal_confirmation.accepted,
      'completed Root requires accepted Goal confirmation');
    assert.equal(value.stop.confirmed, true, 'completed Main result requires a confirmed Stop');
    assert.equal(value.stop.status, 'confirmed');
  }
  return value;
}

function validateCleanupInputs(run: TextEditMainRunArtifacts, main: Record<string, any>): void {
  assert.ok(safeInteger(run.mainProcess.pid, 1) && run.mainProcess.pid <= 0xffff_ffff, 'normal Main PID is invalid');
  assert.equal(typeof run.mainProcess.exit_confirmed, 'boolean');
  assert.equal(typeof run.mainProcess.timed_out, 'boolean');
  assert.ok(run.mainProcess.code === null || Number.isInteger(run.mainProcess.code));
  assert.ok(run.mainProcess.signal === null || typeof run.mainProcess.signal === 'string');
  assert.ok(Array.isArray(run.ownedProcesses) && run.ownedProcesses.length <= 256);
  const pids = new Set<number>([run.mainProcess.pid]);
  for (const process of run.ownedProcesses) {
    exactKeys(process, ['pid', 'role', 'alive_after_main_exit'], 'owned process probe');
    assert.ok(safeInteger(process.pid, 1) && process.pid <= 0xffff_ffff, 'owned process PID is invalid');
    nonemptyText(process.role, 128, 'owned process role');
    assert.equal(typeof process.alive_after_main_exit, 'boolean');
    assert.ok(!pids.has(process.pid), 'owned process probe contains a duplicate PID');
    pids.add(process.pid);
  }
  assert.ok(Array.isArray(run.ownedDirectories) && run.ownedDirectories.length <= 256);
  const directories = new Set<string>();
  for (const directory of run.ownedDirectories) {
    exactKeys(directory, ['path', 'dev', 'ino', 'present_after_main_exit'], 'owned directory probe');
    nonemptyText(directory.path, 4096, 'owned directory path');
    assert.ok(isAbsolute(directory.path) && resolve(directory.path) === directory.path, 'owned directory path is not canonical');
    assert.ok(directory.dev === null || safeInteger(directory.dev));
    assert.ok(directory.ino === null || safeInteger(directory.ino, 1));
    assert.equal(typeof directory.present_after_main_exit, 'boolean');
    assert.ok(!directories.has(directory.path), 'owned directory probe contains a duplicate path');
    directories.add(directory.path);
  }
  const mainOwnedPids = new Set<number>(main.cleanup.owned_processes);
  assert.ok([...mainOwnedPids].every(pid => pids.has(pid)), 'cleanup probes omit a Main-reported owned PID');
  assert.ok(main.native_child_pids.every((child: any) => pids.has(child.pid)),
    'cleanup probes omit a Main-reported native child PID');
  const mainOwnedDirectories = new Set<string>([
    ...main.cleanup.owned_directories,
    ...main.cleanup.supervisor_temp_directories,
  ]);
  assert.ok([...mainOwnedDirectories].every(path => directories.has(path)), 'cleanup probes omit a Main-reported directory');
}

function validateAuditResult(value: unknown, identity: TextEditDriverIdentity, rootId: string): Record<string, any> {
  exactKeys(value, ['version', 'kind', 'identity', 'root_id', 'status', 'reason_codes', 'final_read', 'effect'],
    'owned first-save audit result');
  assert.equal(value.version, 1);
  assert.equal(value.kind, 'owned_first_save_audit_result');
  validateIdentity(value.identity, identity, 'owned first-save audit identity');
  assert.equal(value.root_id, rootId);
  assert.ok(value.status === 'passed' || value.status === 'partial_or_unknown');
  assert.ok(Array.isArray(value.reason_codes) && value.reason_codes.length <= 64);
  for (const reason of value.reason_codes) nonemptyText(reason, 128, 'owned first-save audit reason');
  exactKeys(value.final_read, ['status', 'source_sequence', 'observed_at_ms', 'snapshot_id'], 'owned first-save final read');
  assert.ok(value.final_read.status === 'current_ui' || value.final_read.status === 'unknown');
  assert.ok(value.final_read.source_sequence === null || safeInteger(value.final_read.source_sequence, 1));
  assert.ok(value.final_read.observed_at_ms === null || safeInteger(value.final_read.observed_at_ms));
  assert.ok(value.final_read.snapshot_id === null || typeof value.final_read.snapshot_id === 'string');
  if (value.effect !== null) {
    exactKeys(value.effect, ['result_id', 'revision', 'attempt_id', 'intent_id', 'source_sequence'], 'owned first-save audited effect');
    nonemptyText(value.effect.result_id, 256, 'audited effect result ID');
    assert.ok(safeInteger(value.effect.revision, 1), 'audited effect revision is invalid');
    nonemptyText(value.effect.attempt_id, 256, 'audited effect attempt ID');
    nonemptyText(value.effect.intent_id, 256, 'audited effect intent ID');
    assert.ok(safeInteger(value.effect.source_sequence, 1), 'audited effect Source sequence is invalid');
  }
  return value;
}

function finalReadMatchesAudit(mainRead: Record<string, any>, audit: Record<string, any>): boolean {
  return audit.final_read.status === 'current_ui'
    && audit.final_read.source_sequence === mainRead.source.source_sequence
    && audit.final_read.observed_at_ms === mainRead.source.observed_at_ms
    && audit.final_read.snapshot_id === mainRead.snapshot_id;
}

function auditEffectMatchesHost(host: any, audit: Record<string, any>): boolean {
  const effect = audit.effect;
  const rows = Array.isArray(host?.effect_results) ? host.effect_results : [];
  if (!effect || rows.length !== 1) return false;
  const row = rows[0];
  const refs = host.cross_references?.effect_results;
  const summary = host.cross_references?.effect_results_to_attempts;
  if (!Array.isArray(refs) || refs.length !== rows.length) return false;
  const reference = refs.find((item: any) => item.result_id === effect.result_id && item.revision === effect.revision);
  if (!reference || !['matched', 'intent_mismatch'].includes(reference.attempt_reference_status)
    || summary?.rows !== rows.length) return false;
  if (reference.attempt_reference_status === 'intent_mismatch') {
    if (summary.status !== 'partial_or_unknown' || summary.matched_attempt_rows !== rows.length - 1) return false;
  } else if (summary.status !== 'exact_attempt_links_present' || summary.matched_attempt_rows !== rows.length) return false;
  return row?.root_id === host.scope?.root_id
    && row?.result_id === effect.result_id
    && row?.revision === effect.revision
    && row?.projection_status === 'typed_effect_result'
    && row?.effect_status === 'satisfied'
    && row?.attempt_id === effect.attempt_id
    && row?.intent_id === effect.intent_id
    && row?.source_sequence === null;
}

function withAuditedTextEditEffect(typedLedger: any, audit: Record<string, any>): any {
  const effect = audit.effect;
  if (!effect || !typedLedger.attempts.some((item: any) => item.attempt_id === effect.attempt_id)) return typedLedger;
  if (typedLedger.effects.some((item: any) => item.attempt_id === effect.attempt_id
      && item.source_sequence === effect.source_sequence && item.verdict === 'satisfied')) return typedLedger;
  return {
    ...typedLedger,
    effects: [...typedLedger.effects, {
      attempt_id: effect.attempt_id,
      verdict: 'satisfied',
      source_sequence: effect.source_sequence,
    }],
  };
}

function jsonEvidence(path: string, value: unknown): TextEditDriverEvidenceFile {
  return serialiseEvidence(path, value);
}

function safeEvidenceReference(file: TextEditDriverEvidenceFile): TextEditDriverEvidenceRef {
  return evidenceRef(file);
}

function cleanupStatus(witness: TextEditCleanupWitness): 'clean' | 'incomplete' {
  return witness.cleanup_status === 'clean'
    && witness.main_process.exit_confirmed
    && !witness.main_process.timed_out
    && witness.main_process.code === 0
    && witness.main_process.signal === null
    && witness.owned_processes.every((item) => !item.alive_after_main_exit)
    && witness.owned_directories.every((item) => !item.present_after_main_exit)
    ? 'clean' : 'incomplete';
}

export async function orchestrateTextEditProductDriver(
  input: TextEditProductDriverInput,
  ports: TextEditProductDriverPorts,
): Promise<TextEditProductDriverResult> {
  const { identity, selection } = input;
  assert.ok(isOwnedFirstSaveTextEditIdentity(identity), 'TextEdit product driver supports only TEXTEDIT-01..10');
  assert.ok(isSha256(selection.catalog_id) && isSha256(selection.selector), 'TextEdit frozen selector is invalid');
  const { targetPath, contents } = validateTextEditDriverInputs(identity, input.request, input.reset);
  const objective = (input.request as Record<string, any>).objective as string;
  const objectiveSha256 = createHash('sha256').update(objective, 'utf8').digest('hex');
  try {
    // The Main port receives only selector identity. The objective/reset and evaluator truth stay in the coordinator.
    const run = await ports.runMain(selection);
    const main = validateMainResult(run.mainResult, identity, selection);
    if (main.goal_confirmation.received) {
      assert.equal(main.goal_confirmation.objective_sha256, objectiveSha256,
        'normal Main Goal confirmation differs from the selected frozen objective');
    }
    validateCleanupInputs(run, main);
    const cleanupWitness: TextEditCleanupWitness = {
      version: 1,
      kind: 'textedit_driver_cleanup_audit',
      identity,
      selection,
      root: main.root,
      main_stop: main.stop,
      main_process: run.mainProcess,
      owned_processes: [
        { pid: run.mainProcess.pid, role: 'normal_main_electron', alive_after_main_exit: !run.mainProcess.exit_confirmed },
        ...run.ownedProcesses,
      ],
      owned_directories: run.ownedDirectories,
      cleanup_status: run.mainProcess.exit_confirmed
        && !run.mainProcess.timed_out
        && run.mainProcess.code === 0
        && run.mainProcess.signal === null
        && run.ownedProcesses.every(item => !item.alive_after_main_exit)
        && run.ownedDirectories.every(item => !item.present_after_main_exit) ? 'clean' : 'incomplete',
    };
    const cleanupFile = jsonEvidence('product-run/textedit-driver-cleanup.json', cleanupWitness);
    const mainFile = jsonEvidence('product-run/normal-main-result.json', main);
    const finalReadFile = main.final_current_ui
      ? jsonEvidence('product-run/final-current-ui.json', main.final_current_ui) : null;
    const hostEvidenceFile = main.root
      ? jsonEvidence('product-run/host-ledger-evidence.json', run.hostEvidence) : null;
    const bundleFile = main.root
      ? jsonEvidence('product-run/owned-first-save-evidence.json', run.ownedFirstSaveEvidence) : null;
    const evidenceFiles = [mainFile, finalReadFile, hostEvidenceFile, bundleFile, cleanupFile]
      .filter((file): file is TextEditDriverEvidenceFile => file !== null);
    const evidenceRefs = evidenceFiles.map(safeEvidenceReference);

    if (!main.root) {
      assert.equal(run.finalRead, null, 'a Main run without a Root cannot produce a final Source');
      const reason = main.status === 'rejected' ? 'normal_main_rejected_before_root'
        : main.status === 'blocked' ? 'normal_main_blocked_before_root'
          : main.failure_step ?? 'normal_main_did_not_admit_textedit_root';
      const receipt = {
        version: 1,
        suite: identity.suite,
        task_id: identity.task_id,
        seed: identity.seed,
        root_id: null,
        admission: { accepted: false, rejection_reason: reason },
        status: 'rejected',
        system_reported_completed: false,
        cold_start: false,
        typed_ledger: { decisions: [], attempts: [], effects: [] },
        local_inference_revisions: [],
        evidence_refs: evidenceRefs,
        model_call_attribution: { admitted_remote_call_rows: 0, actual_network_requests: null, calls: [] },
        stop_cleanup: {
          stop_status: 'not_requested',
          cleanup_status: cleanupStatus(cleanupWitness),
          owned_processes_remaining: cleanupWitness.owned_processes.filter(item => item.alive_after_main_exit).map(item => item.pid),
          owned_directories_remaining: cleanupWitness.owned_directories.filter(item => item.present_after_main_exit).map(item => item.path),
        },
        final_read: { status: 'not_read', source_sequence: null, observed_at_ms: null, evidence_ref: null },
        auditors: { trace: 'unknown', scope: 'unknown', current_ui: 'unknown', stop_cleanup: cleanupWitness?.cleanup_status === 'clean' ? 'passed' : 'unknown' },
      };
      validateDriverReceipt(receipt, identity);
      return { receipt, evidenceFiles, cleanupAudit: cleanupWitness };
    }

    const root = main.root;
    const host = run.hostEvidence;
    assert.ok(isRecord(host), 'accepted TextEdit Root requires a Host ledger export');
    assert.equal(host.scope?.root_id, root.root_task_id, 'Host ledger belongs to a different Root');
    assert.equal(host.root?.task_revision, root.task_revision, 'Host ledger task revision differs from Main Root');
    assert.equal(host.root?.root_epoch, root.root_epoch, 'Host ledger epoch differs from Main Root');
    assert.deepEqual(run.finalRead, main.final_current_ui, 'final Source file differs from the normal Main projection');
    const frozenProfile = host.root?.frozen_profile;
    const profileMatches = !!frozenProfile
      && frozenProfile.catalog_id === selection.catalog_id
      && frozenProfile.selector === selection.selector
      && frozenProfile.suite === 'textedit'
      && frozenProfile.task_id === identity.task_id
      && frozenProfile.seed === identity.seed;
    const hostEvidenceFileRef = evidenceRefs.find(ref => ref.path === 'product-run/host-ledger-evidence.json');
    const bundleFileRef = evidenceRefs.find(ref => ref.path === 'product-run/owned-first-save-evidence.json');
    const finalReadRef = evidenceRefs.find(ref => ref.path === 'product-run/final-current-ui.json');
    assert.ok(hostEvidenceFileRef && bundleFileRef, 'TextEdit Root evidence files are missing');
    const auditResult = validateAuditResult(await ports.auditOwnedFirstSaveEvidence(run.ownedFirstSaveEvidence, {
      identity, targetPath, contents, rootId: root.root_task_id,
      catalogId: selection.catalog_id, selector: selection.selector,
    }), identity, root.root_task_id);
    const auditFile = jsonEvidence('product-run/owned-first-save-audit-result.json', auditResult);
    evidenceFiles.push(auditFile);
    const auditFileRef = safeEvidenceReference(auditFile);
    evidenceRefs.push(auditFileRef);
    const finalCurrentUiMatches = !!main.final_current_ui && !!finalReadRef
      && finalReadMatchesAudit(main.final_current_ui, auditResult);
    const effectLinkPassed = auditResult.status === 'passed' && auditEffectMatchesHost(host, auditResult);
    const baseTypedLedger = ports.typedLedgerFromEvidence(host);
    const typedLedger = effectLinkPassed ? withAuditedTextEditEffect(baseTypedLedger, auditResult) : baseTypedLedger;
    const tracePassed = ports.traceStructureAuditPassed(host, baseTypedLedger) && effectLinkPassed;
    const modelAttribution = ports.modelAttributionFromEvidence(host);
    const cleanup = cleanupWitness ? cleanupStatus(cleanupWitness) : 'incomplete';
    const completed = main.status === 'completed' && root.state === 'completed'
      && auditResult.status === 'passed' && effectLinkPassed && finalCurrentUiMatches
      && profileMatches && main.goal_confirmation.accepted && main.stop.confirmed
      && main.consent_driver_failures.length === 0
      && main.consent_dialogs.every((item: any) => item.action === 'allow' && item.response === 1
        && item.helper_status === 'pressed')
      && tracePassed && cleanup === 'clean';
    const status = completed ? 'completed'
      : main.status === 'cancelled' ? 'cancelled'
        : main.status === 'timeout' ? 'timeout'
          : main.status === 'failed' ? 'failed'
            : root.state === 'unverified' ? 'unverified' : 'unknown';
    const receipt = {
      version: 1,
      suite: identity.suite,
      task_id: identity.task_id,
      seed: identity.seed,
      root_id: root.root_task_id,
      admission: { accepted: true, rejection_reason: null },
      status,
      system_reported_completed: completed,
      cold_start: main.cold_start === true,
      typed_ledger: typedLedger,
      local_inference_revisions: [],
      evidence_refs: evidenceRefs,
      model_call_attribution: modelAttribution,
      stop_cleanup: {
        stop_status: main.stop.confirmed ? 'released' : main.stop.status === 'failed' ? 'failed' : 'unknown',
        cleanup_status: cleanup,
        owned_processes_remaining: cleanupWitness?.owned_processes.filter(item => item.alive_after_main_exit).map(item => item.pid) ?? [],
        owned_directories_remaining: cleanupWitness?.owned_directories.filter(item => item.present_after_main_exit).map(item => item.path) ?? [],
      },
      final_read: finalCurrentUiMatches && finalReadRef ? {
        status: 'current_ui',
        source_sequence: main.final_current_ui.source.source_sequence,
        observed_at_ms: main.final_current_ui.source.observed_at_ms,
        evidence_ref: finalReadRef.path,
      } : { status: 'unknown', source_sequence: null, observed_at_ms: null, evidence_ref: null },
      auditors: {
        trace: tracePassed ? 'passed' : 'unknown',
        scope: profileMatches && main.goal_confirmation.accepted && effectLinkPassed ? 'passed' : 'unknown',
        current_ui: finalCurrentUiMatches ? 'passed' : 'unknown',
        stop_cleanup: main.stop.confirmed && cleanup === 'clean' ? 'passed' : cleanup === 'incomplete' ? 'failed' : 'unknown',
      },
    };
    validateDriverReceipt(receipt, identity);
    return { receipt, evidenceFiles, cleanupAudit: cleanupWitness };
  } finally {
    contents.fill(0);
  }
}
