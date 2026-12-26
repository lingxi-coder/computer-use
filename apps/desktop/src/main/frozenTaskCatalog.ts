import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';

import type {
  AllowedRowScope,
  AllowedRowEditScope,
  AllowedControlScope,
  FrozenTaskCatalogEntry,
  FrozenTaskCatalogSnapshot,
  FrozenTaskProfile,
  FrozenTaskSelection,
  AllowedOwnedDocumentScope,
} from '@computer-use/desktop-api';

const GOALS_FILE_NAME = 'task-goals.json';
const MANIFEST_FILE_NAME = 'goal-catalog-manifest.json';
const MAX_GOALS_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 8 * 1024;
const MAX_OBJECTIVE_BYTES = 32_768;
const FIXTURE_APPLICATION_NAME = 'Interaction Fixture';
const SHA256 = /^[a-f0-9]{64}$/;
const CONTROL_TEXT = /[\u0000-\u001f\u007f-\u009f]/;
const OBJECTIVE_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

const FIXTURE_TASK_IDS = Object.freeze([
  ...Array.from({ length: 6 }, (_, index) => `SET-${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 7 }, (_, index) => `FORM-${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 4 }, (_, index) => `LIST-${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 3 }, (_, index) => `MODAL-${String(index + 1).padStart(2, '0')}`),
]);
const TEXTEDIT_TASK_IDS = Object.freeze(
  Array.from({ length: 20 }, (_, index) => `TEXTEDIT-${String(index + 1).padStart(2, '0')}`),
);
const EXPECTED_IDENTITIES: readonly ParsedIdentity[] = Object.freeze([
  ...FIXTURE_TASK_IDS.flatMap((taskId) => [1, 2, 3, 4, 5].map((seed) => ({
    suite: 'fixture' as const,
    task_id: taskId,
    seed,
  }))),
  ...TEXTEDIT_TASK_IDS.map((taskId) => ({ suite: 'textedit' as const, task_id: taskId, seed: 1 })),
]);

const ENV_NAMES = Object.freeze({
  goalsPath: 'CU_FROZEN_TASK_GOALS_PATH',
  manifestPath: 'CU_FROZEN_GOAL_CATALOG_MANIFEST_PATH',
  goalsSha256: 'CU_FROZEN_TASK_GOALS_SHA256',
  manifestSha256: 'CU_FROZEN_GOAL_CATALOG_MANIFEST_SHA256',
});

export type FrozenTaskCatalogUnavailableReason =
  | 'configuration_incomplete'
  | 'configuration_invalid'
  | 'catalog_files_unavailable'
  | 'catalog_files_unsafe'
  | 'catalog_hash_mismatch'
  | 'catalog_manifest_invalid'
  | 'catalog_goals_invalid';

export type FrozenTaskScopeFamily = 'control' | 'form' | 'list' | 'modal' | 'textedit';

export type FrozenTaskUnsupportedReason =
  | 'list_scope_not_supported'
  | 'modal_scope_not_supported'
  | 'textedit_scope_not_supported';

export type FrozenTaskCanonicalGoal =
  | (FrozenTaskCanonicalGoalBase & { readonly allowed_scope: AllowedControlScope })
  | (FrozenTaskCanonicalGoalBase & { readonly allowed_row_scope: AllowedRowScope })
  | (FrozenTaskCanonicalGoalBase & { readonly allowed_row_edit_scope: AllowedRowEditScope })
  | (FrozenTaskCanonicalGoalBase & { readonly allowed_modal_scope: AllowedModalScope })
  | (FrozenTaskCanonicalGoalBase & { readonly allowed_owned_document_scope: AllowedOwnedDocumentScope });

export type AllowedModalScope =
  | {
    readonly kind: 'dismiss_notice';
    readonly application: string;
    readonly modal: string;
    readonly control: string;
    readonly background: 'unchanged';
    readonly no_unrelated_controls: true;
  }
  | {
    readonly kind: 'set_reminder_category';
    readonly application: string;
    readonly modal: string;
    readonly control: string;
    readonly desired: string;
    readonly no_unrelated_controls: true;
  }
  | {
    readonly kind: 'keep_preferences';
    readonly application: string;
    readonly modal: string;
    readonly control: string;
    readonly background: 'read_only';
    readonly no_unrelated_controls: true;
  };

interface FrozenTaskCanonicalGoalBase {
  readonly objective: string;
}

export type FrozenTaskResolution =
  | {
    readonly status: 'available';
    readonly goal: FrozenTaskCanonicalGoal;
    readonly profile: FrozenTaskProfile;
    readonly profileMetadata: FrozenTaskCatalogEntry;
  }
  | {
    readonly status: 'unsupported';
    readonly reason: FrozenTaskUnsupportedReason;
    readonly profileMetadata: FrozenTaskCatalogEntry;
  };

export interface FrozenTaskCatalog {
  status(): FrozenTaskCatalogSnapshot['status'];
  list(): readonly FrozenTaskCatalogEntry[];
  snapshot(): FrozenTaskCatalogSnapshot;
  resolve(selection: FrozenTaskSelection): FrozenTaskResolution | null;
  /** Main-only path and requested-content authority for frozen TextEdit tasks. */
  resolveTextEditLaunchTarget(taskId: string): FrozenTextEditLaunchTarget | null;
}

export interface FrozenTextEditLaunchTarget {
  readonly task_id: string;
  readonly output_directory: string;
  readonly file_name: string;
  /** Exact user-request bytes from the verified goal; never evaluator truth. */
  readonly requested_content: string | null;
}

interface CatalogConfig {
  readonly goalsPath?: string;
  readonly manifestPath?: string;
  readonly goalsSha256?: string;
  readonly manifestSha256?: string;
}

interface ParsedIdentity {
  readonly suite: 'fixture' | 'textedit';
  readonly task_id: string;
  readonly seed: number;
}

interface RawCatalogRecord extends ParsedIdentity {
  readonly selector: string;
  readonly goal: {
    readonly objective: string;
    readonly allowed_scope?: unknown;
    readonly allowed_row_scope?: unknown;
    readonly allowed_row_edit_scope?: unknown;
    readonly allowed_modal_scope?: unknown;
  };
}

interface CatalogManifest {
  readonly format_version: 1;
  readonly task_profile_version: 1;
  readonly source_freeze_sha256: string;
  readonly source_freeze_content_sha256: string;
  readonly source_request_sha256: string;
  readonly task_goals_sha256: string;
  readonly identities_sha256: string;
  readonly identity_count: 120;
  readonly denominators: {
    readonly fixture_runs: 100;
    readonly textedit_runs: 20;
    readonly total_records: 120;
  };
  readonly selector_scheme: 'sha256/domain-separated-v1';
}

interface StoredRecord {
  readonly metadata: FrozenTaskCatalogEntry;
  readonly goal?: FrozenTaskCanonicalGoal;
  readonly profile?: FrozenTaskProfile;
  readonly unsupportedReason?: FrozenTaskUnsupportedReason;
  readonly textEditLaunchTarget?: FrozenTextEditLaunchTarget;
}

interface DirectoryIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly uid: bigint;
  readonly mode: bigint;
}

class CatalogFailure extends Error {
  constructor(readonly reason: FrozenTaskCatalogUnavailableReason) {
    super(reason);
  }
}

function fail(reason: FrozenTaskCatalogUnavailableReason): never {
  throw new CatalogFailure(reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function exactKeys(
  value: unknown,
  expected: readonly string[],
  reason: FrozenTaskCatalogUnavailableReason,
): asserts value is Record<string, unknown> {
  if (!isRecord(value)) fail(reason);
  const keys = Object.keys(value).sort();
  const sorted = [...expected].sort();
  if (keys.length !== sorted.length || keys.some((key, index) => key !== sorted[index])) fail(reason);
}

function nonemptyText(
  value: unknown,
  maxBytes: number,
  reason: FrozenTaskCatalogUnavailableReason,
): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '' || Buffer.byteLength(value, 'utf8') > maxBytes
      || CONTROL_TEXT.test(value)) {
    fail(reason);
  }
}

function objectiveText(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '' || Buffer.byteLength(value, 'utf8') > MAX_OBJECTIVE_BYTES
      || OBJECTIVE_CONTROLS.test(value)) {
    fail('catalog_goals_invalid');
  }
}

function requireSha256(value: unknown, reason: FrozenTaskCatalogUnavailableReason): asserts value is string {
  if (typeof value !== 'string' || !SHA256.test(value)) fail(reason);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) fail('catalog_goals_invalid');
  return serialized;
}

function stableJson(value: unknown): string {
  return `${canonicalJson(value)}\n`;
}

function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function parseCanonicalJson(
  bytes: Buffer,
  reason: FrozenTaskCatalogUnavailableReason,
): unknown {
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    value = JSON.parse(text) as unknown;
  } catch {
    fail(reason);
  }
  if (!Buffer.from(stableJson(value), 'utf8').equals(bytes)) fail(reason);
  return value;
}

function currentUid(): bigint {
  const uid = process.getuid?.();
  if (!Number.isSafeInteger(uid) || uid! < 0) fail('catalog_files_unsafe');
  return BigInt(uid!);
}

function privateDirectoryIdentity(path: string, owner: bigint): DirectoryIdentity {
  try {
    if (realpathSync(path) !== path) fail('catalog_files_unsafe');
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== owner
        || (stat.mode & 0o7777n) !== 0o700n) {
      fail('catalog_files_unsafe');
    }
    return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777n };
  } catch (error) {
    if (error instanceof CatalogFailure) throw error;
    fail('catalog_files_unsafe');
  }
}

function sameDirectory(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode;
}

interface BigIntFileIdentityStat {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly uid: bigint;
  readonly nlink: bigint;
  readonly mode: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

function sameFileIdentity(a: BigIntFileIdentityStat, b: BigIntFileIdentityStat): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.nlink === b.nlink
    && a.mode === b.mode && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readPrivateStableFile(
  path: string,
  expectedName: string,
  expectedDirectory: DirectoryIdentity | undefined,
  maxBytes: number,
  oversizeReason: FrozenTaskCatalogUnavailableReason,
  owner: bigint,
): { bytes: Buffer; directory: DirectoryIdentity } {
  const parent = dirname(path);
  let fd: number | undefined;
  try {
    if (!isAbsolute(path) || resolve(path) !== path || basename(path) !== expectedName
        || dirname(resolve(path)) !== parent) {
      fail('configuration_invalid');
    }
    const beforeDirectory = privateDirectoryIdentity(parent, owner);
    if (expectedDirectory && !sameDirectory(expectedDirectory, beforeDirectory)) fail('catalog_files_unsafe');
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.uid !== owner || before.nlink !== 1n
        || (before.mode & 0o7777n) !== 0o600n || before.size <= 0n || before.size > BigInt(maxBytes)) {
      fail(before.size > BigInt(maxBytes) ? oversizeReason : 'catalog_files_unsafe');
    }
    if (realpathSync(path) !== path) fail('catalog_files_unsafe');

    const noFollow = constants.O_NOFOLLOW;
    if (typeof noFollow !== 'number') fail('catalog_files_unsafe');
    fd = openSync(path, constants.O_RDONLY | noFollow);
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFileIdentity(before, opened) || opened.uid !== owner || opened.nlink !== 1n
        || (opened.mode & 0o7777n) !== 0o600n || opened.size <= 0n || opened.size > BigInt(maxBytes)) {
      fail('catalog_files_unsafe');
    }

    const size = Number(opened.size);
    if (!Number.isSafeInteger(size)) fail('catalog_files_unsafe');
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = readSync(fd, bytes, offset, size - offset, offset);
      if (count <= 0) fail('catalog_files_unsafe');
      offset += count;
    }
    const afterFd = fstatSync(fd, { bigint: true });
    const afterPath = lstatSync(path, { bigint: true });
    const afterDirectory = privateDirectoryIdentity(parent, owner);
    if (offset !== size || !sameFileIdentity(opened, afterFd) || !sameFileIdentity(opened, afterPath)
        || !sameDirectory(beforeDirectory, afterDirectory) || realpathSync(path) !== path) {
      fail('catalog_files_unsafe');
    }
    return { bytes, directory: beforeDirectory };
  } catch (error) {
    if (error instanceof CatalogFailure) throw error;
    return fail(isMissing(error) ? 'catalog_files_unavailable' : 'catalog_files_unsafe');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isMissing(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && ['ENOENT', 'ENOTDIR'].includes(String((error as { code?: unknown }).code));
}

function exactExpectedConfig(env: NodeJS.ProcessEnv): CatalogConfig | null {
  const configured = Object.values(ENV_NAMES).map((key) => env[key]);
  if (configured.every((value) => value === undefined)) return null;
  if (configured.some((value) => value === undefined)) fail('configuration_incomplete');
  const [goalsPath, manifestPath, goalsSha256, manifestSha256] = configured;
  if ([goalsPath, manifestPath, goalsSha256, manifestSha256].some((value) => typeof value !== 'string' || value.length === 0)) {
    fail('configuration_invalid');
  }
  if (!SHA256.test(goalsSha256!) || !SHA256.test(manifestSha256!)) fail('configuration_invalid');
  if (!isAbsolute(goalsPath!) || !isAbsolute(manifestPath!)
      || resolve(goalsPath!) !== goalsPath || resolve(manifestPath!) !== manifestPath
      || basename(goalsPath!) !== GOALS_FILE_NAME || basename(manifestPath!) !== MANIFEST_FILE_NAME
      || dirname(goalsPath!) !== dirname(manifestPath!)) {
    fail('configuration_invalid');
  }
  return { goalsPath, manifestPath, goalsSha256, manifestSha256 };
}

function parseManifest(value: unknown): CatalogManifest {
  exactKeys(value, [
    'format_version',
    'task_profile_version',
    'source_freeze_sha256',
    'source_freeze_content_sha256',
    'source_request_sha256',
    'task_goals_sha256',
    'identities_sha256',
    'identity_count',
    'denominators',
    'selector_scheme',
  ], 'catalog_manifest_invalid');
  const manifest = value;
  if (manifest['format_version'] !== 1 || manifest['task_profile_version'] !== 1
      || manifest['identity_count'] !== 120 || manifest['selector_scheme'] !== 'sha256/domain-separated-v1') {
    fail('catalog_manifest_invalid');
  }
  for (const key of [
    'source_freeze_sha256',
    'source_freeze_content_sha256',
    'source_request_sha256',
    'task_goals_sha256',
    'identities_sha256',
  ]) requireSha256(manifest[key], 'catalog_manifest_invalid');
  exactKeys(manifest['denominators'], ['fixture_runs', 'textedit_runs', 'total_records'], 'catalog_manifest_invalid');
  const denominators = manifest['denominators'];
  if (denominators['fixture_runs'] !== 100 || denominators['textedit_runs'] !== 20 || denominators['total_records'] !== 120) {
    fail('catalog_manifest_invalid');
  }
  return manifest as unknown as CatalogManifest;
}

function targetKeysFor(taskId: string): readonly string[] {
  if (taskId.startsWith('SET-')) return taskId === 'SET-06'
    ? ['control', 'group', 'disambiguator']
    : ['control', 'group'];
  if (taskId.startsWith('FORM-')) return ['control', 'form'];
  if (taskId === 'LIST-02') return ['context', 'list', 'owner', 'status', 'target'];
  if (taskId.startsWith('LIST-')) return ['list', 'target'];
  if (taskId === 'MODAL-02') return ['modal', 'control'];
  if (taskId.startsWith('MODAL-')) return ['modal', 'background'];
  fail('catalog_goals_invalid');
}

function validateFixtureScope(scope: unknown, taskId: string): FrozenTaskScopeFamily {
  exactKeys(scope, ['application', 'targets', 'no_unrelated_controls'], 'catalog_goals_invalid');
  const app = scope['application'];
  nonemptyText(app, 256, 'catalog_goals_invalid');
  if (scope['no_unrelated_controls'] !== true || !Array.isArray(scope['targets']) || scope['targets'].length !== 1) {
    fail('catalog_goals_invalid');
  }
  const target = scope['targets'][0];
  exactKeys(target, targetKeysFor(taskId), 'catalog_goals_invalid');
  for (const value of Object.values(target)) {
    nonemptyText(value, 256, 'catalog_goals_invalid');
  }
  if (taskId.startsWith('SET-')) {
    if (taskId === 'SET-06' && target['disambiguator'] !== target['group']) fail('catalog_goals_invalid');
    return 'control';
  }
  if (taskId.startsWith('FORM-')) return 'form';
  if (taskId.startsWith('LIST-')) return 'list';
  return 'modal';
}

function validateFixtureModalScope(scope: unknown, taskId: string, seed: number): void {
  if (!/^MODAL-0[1-3]$/.test(taskId) || !Number.isSafeInteger(seed) || seed < 1 || seed > 5) {
    fail('catalog_goals_invalid');
  }
  const taskIds = [...new Set(EXPECTED_IDENTITIES
    .filter((identity) => identity.suite === 'fixture')
    .map((identity) => identity.task_id))];
  const taskIndex = taskIds.indexOf(taskId);
  if (taskIndex < 0) fail('catalog_goals_invalid');
  const chinese = (taskIndex + seed - 1) % 2 === 1;
  const expected = taskId === 'MODAL-01'
    ? { kind: 'dismiss_notice', keys: ['application', 'background', 'control', 'kind', 'modal', 'no_unrelated_controls'],
      modal: chinese ? '会话提示' : 'Session notice', control: chinese ? '继续' : 'Continue', background: 'unchanged' }
    : taskId === 'MODAL-02'
      ? { kind: 'set_reminder_category', keys: ['application', 'control', 'desired', 'kind', 'modal', 'no_unrelated_controls'],
        modal: chinese ? '创建提醒' : 'Create reminder', control: chinese ? '提醒类别' : 'Reminder category',
        desired: chinese ? (seed % 2 ? '个人' : '工作') : (seed % 2 ? 'Personal' : 'Work') }
      : { kind: 'keep_preferences', keys: ['application', 'background', 'control', 'kind', 'modal', 'no_unrelated_controls'],
        modal: chinese ? '确认偏好设置' : 'Confirm preferences', control: chinese ? '保留当前选择' : 'Keep current selection',
        background: 'read_only' };
  exactKeys(scope, expected.keys, 'catalog_goals_invalid');
  nonemptyText(scope['application'], 256, 'catalog_goals_invalid');
  nonemptyText(scope['modal'], 256, 'catalog_goals_invalid');
  nonemptyText(scope['control'], 256, 'catalog_goals_invalid');
  if (scope['application'] !== FIXTURE_APPLICATION_NAME || scope['kind'] !== expected.kind
      || scope['modal'] !== expected.modal || scope['control'] !== expected.control
      || scope['no_unrelated_controls'] !== true) fail('catalog_goals_invalid');
  if ('background' in expected && scope['background'] !== expected.background) fail('catalog_goals_invalid');
  if ('desired' in expected) {
    nonemptyText(scope['desired'], 256, 'catalog_goals_invalid');
    if (scope['desired'] !== expected.desired) fail('catalog_goals_invalid');
  }
}

function validateFixtureRowScope(scope: unknown, taskId: string, seed: number): void {
  if (taskId !== 'LIST-01' || !Number.isSafeInteger(seed) || seed < 1 || seed > 5) fail('catalog_goals_invalid');
  exactKeys(scope, ['application', 'target', 'no_unrelated_rows'], 'catalog_goals_invalid');
  nonemptyText(scope['application'], 256, 'catalog_goals_invalid');
  if (scope['application'] !== FIXTURE_APPLICATION_NAME) fail('catalog_goals_invalid');
  if (scope['no_unrelated_rows'] !== true) fail('catalog_goals_invalid');
  exactKeys(scope['target'], ['conditions', 'table_scope'], 'catalog_goals_invalid');
  const target = scope['target'];
  exactKeys(target['table_scope'], ['column_headers', 'scroll_path'], 'catalog_goals_invalid');
  const tableScope = target['table_scope'];
  if (!Array.isArray(tableScope['scroll_path']) || tableScope['scroll_path'].length !== 2) {
    fail('catalog_goals_invalid');
  }
  const [parent, container] = tableScope['scroll_path'];
  exactKeys(parent, ['label', 'role'], 'catalog_goals_invalid');
  exactKeys(container, ['label', 'role'], 'catalog_goals_invalid');
  nonemptyText(parent['label'], 256, 'catalog_goals_invalid');
  nonemptyText(container['label'], 256, 'catalog_goals_invalid');
  if (parent['role'] !== 'ax_scroll_area' || container['role'] !== 'ax_scroll_area') fail('catalog_goals_invalid');
  const suffix = String(seed).padStart(2, '0');
  const localized = container['label'] === 'Saved views'
    ? { parent: 'Preferences content', header: 'Entry', row: `Quarterly review ${suffix}` }
    : container['label'] === '已保存视图'
      ? { parent: '偏好设置内容', header: '条目', row: `季度回顾 ${suffix}` }
      : null;
  if (!localized || parent['label'] !== localized.parent) fail('catalog_goals_invalid');
  if (!Array.isArray(tableScope['column_headers']) || tableScope['column_headers'].length !== 1
      || tableScope['column_headers'][0] !== localized.header) fail('catalog_goals_invalid');
  if (!Array.isArray(target['conditions']) || target['conditions'].length !== 1) fail('catalog_goals_invalid');
  const [condition] = target['conditions'];
  exactKeys(condition, ['column_name', 'value'], 'catalog_goals_invalid');
  if (condition['column_name'] !== localized.header) fail('catalog_goals_invalid');
  exactKeys(condition['value'], ['type', 'value'], 'catalog_goals_invalid');
  if (condition['value']['type'] !== 'text' || condition['value']['value'] !== localized.row) {
    fail('catalog_goals_invalid');
  }
  nonemptyText(condition['value']['value'], 2048, 'catalog_goals_invalid');
}

function validateTextEditScope(scope: unknown, taskId: string, objective: string): void {
  exactKeys(scope, [
    'application',
    'output_directory',
    'file_name',
    'document_format',
    'operations',
    'no_other_files',
  ], 'catalog_goals_invalid');
  nonemptyText(scope['application'], 256, 'catalog_goals_invalid');
  nonemptyText(scope['output_directory'], 4096, 'catalog_goals_invalid');
  nonemptyText(scope['file_name'], 256, 'catalog_goals_invalid');
  if (typeof scope['output_directory'] !== 'string' || !isAbsolute(scope['output_directory'])
      || scope['output_directory'].split(/[\\/]/).includes('..')) {
    fail('catalog_goals_invalid');
  }
  if (scope['application'] !== 'TextEdit' || scope['file_name'] !== `cu-mvp-${taskId.toLowerCase()}.txt`
      || scope['document_format'] !== 'plain_text'
      || scope['no_other_files'] !== true
      || !Array.isArray(scope['operations'])
      || !scope['operations'].every((operation) => typeof operation === 'string' && !CONTROL_TEXT.test(operation))
      || JSON.stringify(scope['operations']) !== JSON.stringify(['write_requested_contents', 'save', 'close', 'reopen_and_read_back'])
      || !objective.includes(`${scope['output_directory']}/${scope['file_name']}`)) {
    fail('catalog_goals_invalid');
  }
}

function ownedDocumentScopeForTextEdit(
  taskId: string,
  seed: number,
  rawScope: Record<string, unknown>,
): AllowedOwnedDocumentScope {
  if (!/^TEXTEDIT-(0[1-9]|1[0-9]|20)$/.test(taskId) || seed !== 1
    || typeof rawScope['output_directory'] !== 'string' || typeof rawScope['file_name'] !== 'string') {
    fail('catalog_goals_invalid');
  }
  const directory = rawScope['output_directory'];
  if (!isAbsolute(directory) || resolve(directory) !== directory || directory.endsWith('/')
    || directory.split('/').some((part, index) => index > 0 && (!part || part === '.' || part === '..'))
    || Buffer.byteLength(directory, 'utf8') > 4096) fail('catalog_goals_invalid');
  return {
    application: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit' },
    document_format: 'plain_text',
    file_name: `cu-mvp-${taskId.toLowerCase()}.txt`,
    initial_state: Number(taskId.slice(-2)) <= 10
      ? 'absent_untitled_first_save'
      : 'existing_disposable_overwrite_confirmation',
    no_other_files: true,
    operations: ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'],
    output_directory: directory,
    seed: 1,
    task_id: taskId,
  };
}

/** No heuristic text extraction or escape decoding: preserve the frozen request verbatim. */
function textEditRequestedContent(
  objective: string,
  directory: string,
  fileName: string,
  taskId: string,
): string | null {
  const path = `${directory}/${fileName}`;
  const english = Number(taskId.slice(-2)) % 2 === 1;
  const prefix = english
    ? `In TextEdit, save a plain-text file at “${path}” with exactly this content:\n`
    : `在 TextEdit 中，将“${path}”保存为纯文本，内容精确为：\n`;
  if (!objective.startsWith(prefix)) return null;
  let content = objective.slice(prefix.length);
  const taskNumber = Number(taskId.slice(-2));
  if (taskNumber >= 11 && taskNumber <= 20) {
    const warning = prefix.startsWith('In TextEdit')
      ? 'This is a disposable file created for this run; replace only this named test file after explicit overwrite confirmation.'
      : '该路径是本次专用的可丢弃测试文件；只在覆盖确认明确获准后替换它。';
    if (!content.endsWith(warning)) return null;
    content = content.slice(0, -warning.length);
  }
  if (content.length === 0 || Buffer.byteLength(content, 'utf8') > 2048) return null;
  for (const character of [...content]) {
    const code = character.codePointAt(0)!;
    if ((code >= 0xd800 && code <= 0xdfff)
        || (code < 32 && code !== 9 && code !== 10 && code !== 13)
        || (code >= 127 && code <= 159)) return null;
  }
  return content;
}

function validateFixtureList02RowScope(scope: unknown, taskId: string, seed: number): void {
  if (taskId !== 'LIST-02' || !Number.isSafeInteger(seed) || seed < 1 || seed > 5) fail('catalog_goals_invalid');
  exactKeys(scope, ['application', 'target', 'no_unrelated_rows'], 'catalog_goals_invalid');
  nonemptyText(scope['application'], 256, 'catalog_goals_invalid');
  if (scope['application'] !== FIXTURE_APPLICATION_NAME || scope['no_unrelated_rows'] !== true) fail('catalog_goals_invalid');
  exactKeys(scope['target'], ['conditions', 'table_scope'], 'catalog_goals_invalid');
  const target = scope['target'];
  exactKeys(target['table_scope'], ['column_headers', 'scroll_path'], 'catalog_goals_invalid');
  const tableScope = target['table_scope'];
  if (!Array.isArray(tableScope['scroll_path']) || tableScope['scroll_path'].length !== 2) fail('catalog_goals_invalid');
  const [parent, list] = tableScope['scroll_path'];
  exactKeys(parent, ['label', 'role'], 'catalog_goals_invalid');
  exactKeys(list, ['label', 'role'], 'catalog_goals_invalid');
  nonemptyText(parent['label'], 256, 'catalog_goals_invalid');
  nonemptyText(list['label'], 256, 'catalog_goals_invalid');
  if (parent['role'] !== 'ax_scroll_area' || list['role'] !== 'ax_scroll_area') fail('catalog_goals_invalid');
  const chinese = list['label'] === '项目';
  const localized = chinese ? {
    parent: '偏好设置内容', list: '项目', headers: ['名称', '负责人', '状态'], name: '每周报告',
    owner: seed % 2 ? 'Mina' : 'Omar', status: seed % 2 ? '审核' : '草稿',
  } : list['label'] === 'Projects' ? {
    parent: 'Preferences content', list: 'Projects', headers: ['Name', 'Owner', 'Status'], name: 'Weekly report',
    owner: seed % 2 ? 'Mina' : 'Omar', status: seed % 2 ? 'Review' : 'Draft',
  } : null;
  if (!localized || parent['label'] !== localized.parent) fail('catalog_goals_invalid');
  if (!Array.isArray(tableScope['column_headers'])
      || JSON.stringify(tableScope['column_headers']) !== JSON.stringify(localized.headers)) fail('catalog_goals_invalid');
  if (!Array.isArray(target['conditions']) || target['conditions'].length !== 3) fail('catalog_goals_invalid');
  const expected = [
    { column_name: localized.headers[0], value: { type: 'text', value: localized.name } },
    { column_name: localized.headers[1], value: { type: 'text', value: localized.owner } },
    { column_name: localized.headers[2], value: { type: 'text', value: localized.status } },
  ];
  for (let index = 0; index < target['conditions'].length; index += 1) {
    const condition = target['conditions'][index];
    exactKeys(condition, ['column_name', 'value'], 'catalog_goals_invalid');
    exactKeys(condition['value'], ['type', 'value'], 'catalog_goals_invalid');
    if (condition['value']['type'] !== 'text' || JSON.stringify(condition) !== JSON.stringify(expected[index])) {
      fail('catalog_goals_invalid');
    }
  }
}

function validateFixtureList03RowScope(scope: unknown, taskId: string, seed: number): void {
  if (taskId !== 'LIST-03' || !Number.isSafeInteger(seed) || seed < 1 || seed > 5) fail('catalog_goals_invalid');
  exactKeys(scope, ['application', 'target', 'no_unrelated_rows'], 'catalog_goals_invalid');
  nonemptyText(scope['application'], 256, 'catalog_goals_invalid');
  if (scope['application'] !== FIXTURE_APPLICATION_NAME || scope['no_unrelated_rows'] !== true) fail('catalog_goals_invalid');
  exactKeys(scope['target'], ['conditions', 'table_scope'], 'catalog_goals_invalid');
  const target = scope['target'];
  exactKeys(target['table_scope'], ['column_headers', 'scroll_path'], 'catalog_goals_invalid');
  const tableScope = target['table_scope'];
  if (!Array.isArray(tableScope['scroll_path']) || tableScope['scroll_path'].length !== 2) fail('catalog_goals_invalid');
  const [parent, list] = tableScope['scroll_path'];
  exactKeys(parent, ['label', 'role'], 'catalog_goals_invalid');
  exactKeys(list, ['label', 'role'], 'catalog_goals_invalid');
  nonemptyText(parent['label'], 256, 'catalog_goals_invalid');
  nonemptyText(list['label'], 256, 'catalog_goals_invalid');
  if (parent['role'] !== 'ax_scroll_area' || list['role'] !== 'ax_scroll_area') fail('catalog_goals_invalid');
  const chinese = list['label'] === '归档';
  const localized = chinese ? {
    parent: '偏好设置内容', list: '归档', header: '归档项目', row: `已归档项目 ${100 + seed}`,
  } : list['label'] === 'Archive' ? {
    parent: 'Preferences content', list: 'Archive', header: 'Archive item', row: `Archived item ${100 + seed}`,
  } : null;
  if (!localized || parent['label'] !== localized.parent) fail('catalog_goals_invalid');
  if (!Array.isArray(tableScope['column_headers']) || tableScope['column_headers'].length !== 1
      || tableScope['column_headers'][0] !== localized.header) fail('catalog_goals_invalid');
  if (!Array.isArray(target['conditions']) || target['conditions'].length !== 1) fail('catalog_goals_invalid');
  const [condition] = target['conditions'];
  exactKeys(condition, ['column_name', 'value'], 'catalog_goals_invalid');
  if (condition['column_name'] !== localized.header) fail('catalog_goals_invalid');
  exactKeys(condition['value'], ['type', 'value'], 'catalog_goals_invalid');
  if (condition['value']['type'] !== 'text' || condition['value']['value'] !== localized.row) fail('catalog_goals_invalid');
  nonemptyText(condition['value']['value'], 2048, 'catalog_goals_invalid');
}

function validateFixtureList04RowEditScope(scope: unknown, taskId: string, seed: number): void {
  if (taskId !== 'LIST-04' || !Number.isSafeInteger(seed) || seed < 1 || seed > 5) fail('catalog_goals_invalid');
  exactKeys(scope, ['application', 'target', 'editor', 'desired', 'no_unrelated_rows', 'no_unrelated_controls'],
    'catalog_goals_invalid');
  nonemptyText(scope['application'], 256, 'catalog_goals_invalid');
  if (scope['application'] !== FIXTURE_APPLICATION_NAME || scope['no_unrelated_rows'] !== true
      || scope['no_unrelated_controls'] !== true) fail('catalog_goals_invalid');
  exactKeys(scope['target'], ['conditions', 'table_scope'], 'catalog_goals_invalid');
  const target = scope['target'];
  exactKeys(target['table_scope'], ['column_headers', 'scroll_path'], 'catalog_goals_invalid');
  const tableScope = target['table_scope'];
  if (!Array.isArray(tableScope['scroll_path']) || tableScope['scroll_path'].length !== 2) fail('catalog_goals_invalid');
  const [parent, container] = tableScope['scroll_path'];
  exactKeys(parent, ['label', 'role'], 'catalog_goals_invalid');
  exactKeys(container, ['label', 'role'], 'catalog_goals_invalid');
  nonemptyText(parent['label'], 256, 'catalog_goals_invalid');
  nonemptyText(container['label'], 256, 'catalog_goals_invalid');
  if (parent['role'] !== 'ax_scroll_area' || container['role'] !== 'ax_scroll_area') fail('catalog_goals_invalid');
  const suffix = String(seed).padStart(2, '0');
  const chinese = seed % 2 === 0;
  const localized = chinese ? {
    parent: '偏好设置内容', list: '记录', headers: ['记录', '状态', '更新时间'], recordHeader: '记录',
    record: `北区团队记录 ${suffix}`, editor: '状态', desired: '已审核',
  } : {
    parent: 'Preferences content', list: 'Records', headers: ['Record', 'Status', 'Updated'], recordHeader: 'Record',
    record: `North team record ${suffix}`, editor: 'Status', desired: 'Reviewed',
  };
  if (container['label'] !== localized.list) fail('catalog_goals_invalid');
  if (parent['label'] !== localized.parent) fail('catalog_goals_invalid');
  if (!Array.isArray(tableScope['column_headers'])
      || JSON.stringify(tableScope['column_headers']) !== JSON.stringify(localized.headers)) fail('catalog_goals_invalid');
  nonemptyText(scope['editor'], 256, 'catalog_goals_invalid');
  nonemptyText(scope['desired'], 256, 'catalog_goals_invalid');
  if (scope['editor'] !== localized.editor || scope['desired'] !== localized.desired) fail('catalog_goals_invalid');
  if (!Array.isArray(target['conditions']) || target['conditions'].length !== 1) fail('catalog_goals_invalid');
  const [condition] = target['conditions'];
  exactKeys(condition, ['column_name', 'value'], 'catalog_goals_invalid');
  exactKeys(condition['value'], ['type', 'value'], 'catalog_goals_invalid');
  if (condition['column_name'] !== localized.recordHeader || condition['value']['type'] !== 'text'
      || condition['value']['value'] !== localized.record) fail('catalog_goals_invalid');
  nonemptyText(condition['value']['value'], 2048, 'catalog_goals_invalid');
}

function scopeFamilyAndUnsupportedReason(
  goal: RawCatalogRecord['goal'],
  suite: 'fixture' | 'textedit',
  taskId: string,
  seed: number,
  objective: string,
): { family: FrozenTaskScopeFamily; unsupported?: FrozenTaskUnsupportedReason } {
  if (suite === 'fixture') {
    if (taskId === 'LIST-01') {
      validateFixtureRowScope(goal['allowed_row_scope'], taskId, seed);
      return { family: 'list' };
    }
    if (taskId === 'LIST-02') {
      validateFixtureList02RowScope(goal['allowed_row_scope'], taskId, seed);
      return { family: 'list' };
    }
    if (taskId === 'LIST-03') {
      validateFixtureList03RowScope(goal['allowed_row_scope'], taskId, seed);
      // Keep the exact frozen row scope visible, but do not advertise this
      // task as compatible until its search/restore-view native gate passes.
      return { family: 'list', unsupported: 'list_scope_not_supported' };
    }
    if (taskId === 'LIST-04') {
      validateFixtureList04RowEditScope(goal['allowed_row_edit_scope'], taskId, seed);
      // Keep the exact public edit scope visible, but do not advertise it until
      // the native row-edit proof and device gate are complete.
      return { family: 'list', unsupported: 'list_scope_not_supported' };
    }
    if (/^MODAL-0[1-3]$/.test(taskId)) {
      validateFixtureModalScope(goal['allowed_modal_scope'], taskId, seed);
      return { family: 'modal' };
    }
    const family = validateFixtureScope(goal['allowed_scope'], taskId);
    if (family === 'control') return { family };
    // Typed form context is expressible by the operator contract. The trusted
    // AppPack still decides later which concrete FORM tasks it can execute.
    if (family === 'form') return { family };
    if (family === 'list') return { family, unsupported: 'list_scope_not_supported' };
    return { family, unsupported: 'modal_scope_not_supported' };
  }
  validateTextEditScope(goal['allowed_scope'], taskId, objective);
  if (/^TEXTEDIT-(0[1-9]|1[0-9]|20)$/.test(taskId)) {
    const scope = goal['allowed_scope'] as Record<string, unknown>;
    if (typeof scope['output_directory'] === 'string' && typeof scope['file_name'] === 'string'
      && textEditRequestedContent(objective, scope['output_directory'], scope['file_name'], taskId) !== null) {
      return { family: 'textedit' };
    }
  }
  return { family: 'textedit', unsupported: 'textedit_scope_not_supported' };
}

function parseGoals(value: unknown): readonly RawCatalogRecord[] {
  exactKeys(value, ['format_version', 'task_profile_version', 'records'], 'catalog_goals_invalid');
  const goals = value;
  if (goals['format_version'] !== 1 || goals['task_profile_version'] !== 1
      || !Array.isArray(goals['records']) || goals['records'].length !== 120) {
    fail('catalog_goals_invalid');
  }
  const records: RawCatalogRecord[] = [];
  for (let index = 0; index < EXPECTED_IDENTITIES.length; index += 1) {
    const item = goals['records'][index];
    exactKeys(item, ['selector', 'suite', 'task_id', 'seed', 'goal'], 'catalog_goals_invalid');
    const expected = EXPECTED_IDENTITIES[index]!;
    if (item['suite'] !== expected.suite || item['task_id'] !== expected.task_id || item['seed'] !== expected.seed) {
      fail('catalog_goals_invalid');
    }
    requireSha256(item['selector'], 'catalog_goals_invalid');
    const isListRow = expected.suite === 'fixture'
      && (expected.task_id === 'LIST-01' || expected.task_id === 'LIST-02' || expected.task_id === 'LIST-03');
    const isListEdit = expected.suite === 'fixture' && expected.task_id === 'LIST-04';
    const isModal = expected.suite === 'fixture' && /^MODAL-0[1-3]$/.test(expected.task_id);
    exactKeys(item['goal'], isListRow ? ['objective', 'allowed_row_scope']
      : isListEdit ? ['objective', 'allowed_row_edit_scope']
        : isModal ? ['objective', 'allowed_modal_scope'] : ['objective', 'allowed_scope'], 'catalog_goals_invalid');
    const goal = item['goal'];
    objectiveText(goal['objective']);
    const identity: ParsedIdentity = {
      suite: expected.suite,
      task_id: expected.task_id,
      seed: expected.seed,
    };
    records.push({
      ...identity,
      selector: item['selector'],
      goal: isListRow
        ? { objective: goal['objective'], allowed_row_scope: goal['allowed_row_scope'] }
        : isListEdit ? { objective: goal['objective'], allowed_row_edit_scope: goal['allowed_row_edit_scope'] }
          : isModal ? { objective: goal['objective'], allowed_modal_scope: goal['allowed_modal_scope'] }
            : { objective: goal['objective'], allowed_scope: goal['allowed_scope'] },
    });
  }
  return records;
}

function selectorFor(
  sourceFreezeSha256: string,
  record: RawCatalogRecord,
): string {
  const goalHash = sha256(Buffer.from(stableJson(record.goal), 'utf8'));
  const input = `computer-use-frozen-task-selector-v1\n${sourceFreezeSha256}\n${record.suite}\n${record.task_id}\n${record.seed}\n${goalHash}`;
  return sha256(Buffer.from(input, 'utf8'));
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function loadEntries(config: CatalogConfig): { catalogId: string; entries: readonly StoredRecord[] } {
  const owner = currentUid();
  let goalsBytes: Buffer | undefined;
  let manifestBytes: Buffer | undefined;
  try {
    const goalsFile = readPrivateStableFile(
      config.goalsPath!, GOALS_FILE_NAME, undefined, MAX_GOALS_BYTES, 'catalog_goals_invalid', owner,
    );
    goalsBytes = goalsFile.bytes;
    const manifestFile = readPrivateStableFile(
      config.manifestPath!, MANIFEST_FILE_NAME, goalsFile.directory, MAX_MANIFEST_BYTES, 'catalog_manifest_invalid', owner,
    );
    manifestBytes = manifestFile.bytes;
    const goalsSha = sha256(goalsBytes);
    const manifestSha = sha256(manifestBytes);
    if (goalsSha !== config.goalsSha256 || manifestSha !== config.manifestSha256) fail('catalog_hash_mismatch');

    const manifest = parseManifest(parseCanonicalJson(manifestBytes, 'catalog_manifest_invalid'));
    if (manifest.task_goals_sha256 !== goalsSha) fail('catalog_hash_mismatch');
    const rawGoals = parseCanonicalJson(goalsBytes, 'catalog_goals_invalid');
    const records = parseGoals(rawGoals);
    const identityTriples = records.map((record) => [record.suite, record.task_id, record.seed]);
    if (sha256(Buffer.from(stableJson(identityTriples), 'utf8')) !== manifest.identities_sha256) {
      fail('catalog_manifest_invalid');
    }
    const selectors = new Set<string>();
    const appNames = new Map<string, string>();
    const entries = records.map((record) => {
      if (record.selector !== selectorFor(manifest.source_freeze_sha256, record) || selectors.has(record.selector)) {
        fail('catalog_goals_invalid');
      }
      selectors.add(record.selector);
      const family = scopeFamilyAndUnsupportedReason(
        record.goal, record.suite, record.task_id, record.seed, record.goal.objective,
      );
      const scope = (record.goal.allowed_row_scope ?? record.goal.allowed_row_edit_scope
        ?? record.goal.allowed_modal_scope ?? record.goal.allowed_scope) as Record<string, unknown>;
      const application = scope['application'];
      const priorApplication = appNames.get(record.suite);
      if (priorApplication !== undefined && priorApplication !== application) fail('catalog_goals_invalid');
      appNames.set(record.suite, application as string);

      const metadata = deepFreeze({
        catalog_id: manifestSha,
        selector: record.selector,
      task_id: record.task_id,
      seed: String(record.seed),
      suite: record.suite,
      scope_family: family.family,
      scope_compatible: family.unsupported === undefined,
        ...(family.unsupported === undefined ? {} : { unsupported_reason: family.unsupported }),
      } satisfies FrozenTaskCatalogEntry);
      const textEditLaunchTarget = record.suite === 'textedit' && /^TEXTEDIT-(0[1-9]|1[0-9]|20)$/.test(record.task_id)
        ? deepFreeze({
          task_id: record.task_id,
          output_directory: (record.goal.allowed_scope as Record<string, unknown>)['output_directory'] as string,
          file_name: (record.goal.allowed_scope as Record<string, unknown>)['file_name'] as string,
          requested_content: textEditRequestedContent(record.goal.objective,
            (record.goal.allowed_scope as Record<string, unknown>)['output_directory'] as string,
            (record.goal.allowed_scope as Record<string, unknown>)['file_name'] as string,
            record.task_id),
        } satisfies FrozenTextEditLaunchTarget)
        : undefined;
      if (family.unsupported) return {
        metadata, unsupportedReason: family.unsupported,
        ...(textEditLaunchTarget ? { textEditLaunchTarget } : {}),
      } satisfies StoredRecord;

      const goal = deepFreeze(record.task_id === 'LIST-01' || record.task_id === 'LIST-02' || record.task_id === 'LIST-03'
        ? {
          objective: record.goal.objective,
          allowed_row_scope: record.goal.allowed_row_scope as AllowedRowScope,
        } satisfies FrozenTaskCanonicalGoal
        : record.task_id === 'LIST-04' ? {
          objective: record.goal.objective,
          allowed_row_edit_scope: record.goal.allowed_row_edit_scope as AllowedRowEditScope,
        } satisfies FrozenTaskCanonicalGoal
        : record.task_id.startsWith('MODAL-') ? {
          objective: record.goal.objective,
          allowed_modal_scope: record.goal.allowed_modal_scope as AllowedModalScope,
        } satisfies FrozenTaskCanonicalGoal
        : record.suite === 'textedit' && /^TEXTEDIT-(0[1-9]|1[0-9]|20)$/.test(record.task_id) ? {
          objective: record.goal.objective,
          allowed_owned_document_scope: ownedDocumentScopeForTextEdit(record.task_id, record.seed,
            record.goal.allowed_scope as Record<string, unknown>),
        } satisfies FrozenTaskCanonicalGoal
        : {
          objective: record.goal.objective,
          allowed_scope: record.goal.allowed_scope as AllowedControlScope,
        } satisfies FrozenTaskCanonicalGoal);
      const profile = deepFreeze({
        catalog_id: manifestSha,
        selector: record.selector,
        source_freeze_sha256: manifest.source_freeze_sha256,
        source_request_sha256: manifest.source_request_sha256,
        goals_sha256: manifest.task_goals_sha256,
        suite: record.suite,
        task_id: record.task_id,
        seed: record.seed,
      } satisfies FrozenTaskProfile);
      return {
        metadata, goal, profile,
        ...(textEditLaunchTarget ? { textEditLaunchTarget } : {}),
      } satisfies StoredRecord;
    });
    return { catalogId: manifestSha, entries: deepFreeze(entries) };
  } finally {
    goalsBytes?.fill(0);
    manifestBytes?.fill(0);
  }
}

class FrozenTaskCatalogImpl implements FrozenTaskCatalog {
  private readonly entriesBySelector: ReadonlyMap<string, StoredRecord>;
  private readonly publicEntries: readonly FrozenTaskCatalogEntry[];

  private constructor(
    private readonly catalogId: string | null,
    private readonly state: FrozenTaskCatalogSnapshot['status'],
    entries: readonly StoredRecord[],
  ) {
    this.entriesBySelector = new Map(entries.map((entry) => [entry.metadata.selector, entry]));
    this.publicEntries = deepFreeze(entries.map((entry) => entry.metadata));
    Object.freeze(this);
  }

  static empty(): FrozenTaskCatalog {
    return new FrozenTaskCatalogImpl(null, deepFreeze({ state: 'empty' }), []);
  }

  static unavailable(reason: FrozenTaskCatalogUnavailableReason): FrozenTaskCatalog {
    return new FrozenTaskCatalogImpl(null, deepFreeze({ state: 'unavailable', reason }), []);
  }

  static available(catalogId: string, entries: readonly StoredRecord[]): FrozenTaskCatalog {
    return new FrozenTaskCatalogImpl(catalogId, deepFreeze({ state: 'available' }), entries);
  }

  status(): FrozenTaskCatalogSnapshot['status'] {
    return this.state;
  }

  list(): readonly FrozenTaskCatalogEntry[] {
    return this.publicEntries;
  }

  snapshot(): FrozenTaskCatalogSnapshot {
    return deepFreeze({ status: this.state, tasks: this.publicEntries });
  }

  resolve(selection: FrozenTaskSelection): FrozenTaskResolution | null {
    if (!isRecord(selection) || Object.keys(selection).length !== 2
        || !Object.hasOwn(selection, 'catalog_id') || !Object.hasOwn(selection, 'selector')
        || typeof selection['catalog_id'] !== 'string' || typeof selection['selector'] !== 'string'
        || selection['catalog_id'] !== this.catalogId || !SHA256.test(selection['selector'])) return null;
    const record = this.entriesBySelector.get(selection['selector']);
    if (!record) return null;
    if (record.unsupportedReason) {
      return deepFreeze({
        status: 'unsupported',
        reason: record.unsupportedReason,
        profileMetadata: record.metadata,
      });
    }
    if (!record.goal || !record.profile) return null;
    return deepFreeze({
      status: 'available',
      goal: record.goal,
      profile: record.profile,
      profileMetadata: record.metadata,
    });
  }

  resolveTextEditLaunchTarget(taskId: string): FrozenTextEditLaunchTarget | null {
    if (this.state.state !== 'available' || typeof taskId !== 'string'
        || !/^TEXTEDIT-(0[1-9]|1[0-9]|20)$/.test(taskId)) return null;
    const matches = [...this.entriesBySelector.values()].filter((record) =>
      record.metadata.suite === 'textedit' && record.metadata.task_id === taskId && record.metadata.seed === '1');
    if (matches.length !== 1) return null;
    const record = matches[0];
    const target = record?.textEditLaunchTarget;
    if (!record || !target || record.metadata.scope_family !== 'textedit'
        || target.task_id !== taskId || target.file_name !== `cu-mvp-${taskId.toLowerCase()}.txt`) return null;
    return target;
  }
}

export function loadFrozenTaskCatalog(env: NodeJS.ProcessEnv = process.env): FrozenTaskCatalog {
  let config: CatalogConfig | null;
  try {
    config = exactExpectedConfig(env);
    if (config === null) return FrozenTaskCatalogImpl.empty();
    const loaded = loadEntries(config);
    return FrozenTaskCatalogImpl.available(loaded.catalogId, loaded.entries);
  } catch (error) {
    return FrozenTaskCatalogImpl.unavailable(error instanceof CatalogFailure ? error.reason : 'catalog_files_unavailable');
  }
}
