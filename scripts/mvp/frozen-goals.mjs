import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fixtureTaskIds, textEditTaskIds } from './business-results.mjs';
import {
  canonicalModelDescriptorSha256,
  modelRevisionUnpinned,
  validateModelDescriptor,
} from './model-descriptor.mjs';

const FORMAT_VERSION = 1;
const TASK_PROFILE_VERSION = 1;
const FIXTURE_SEEDS = Object.freeze([1, 2, 3, 4, 5]);
const IDENTITY_COUNT = 120;
const FIXTURE_RUNS = 100;
const TEXTEDIT_RUNS = 20;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_FREEZE_BYTES = 1024 * 1024;
const FORBIDDEN_GOAL_KEY = /^(?:initial_state|evaluator(?:_truth)?|truth|oracle|expected(?:_|$)|driver_answer|confirmation_id|workflow|navigation|steps|selectors?|coordinates?|reset|environment|seed|task_id|suite)$/i;
const FORBIDDEN_PATH_KEY = /path|file|directory|folder|url|uri/i;
const PRIVATE_STATE_KEY = /^(?:evaluator(?:_truth)?|truth|oracle|expected_(?:result|final_state|value)|driver_answer|confirmation_id)$/i;

const asObject = (value, label) => {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`);
  return value;
};

function exactKeys(value, expected, label) {
  asObject(value, label);
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort(), `${label} has an unexpected shape`);
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  const serialized = JSON.stringify(value);
  assert.notEqual(serialized, undefined, 'unsupported JSON value');
  return serialized;
}

export function frozenGoalStableJson(value) { return `${canonical(value)}\n`; }

export function frozenGoalSha256(value) { return createHash('sha256').update(value).digest('hex'); }

const canonicalSha256 = value => frozenGoalSha256(frozenGoalStableJson(value));

function validateJsonTree(value, label, depth = 0) {
  assert.ok(depth <= 24, `${label} nesting exceeds the profile bound`);
  if (typeof value === 'string') {
    assert.ok(Buffer.byteLength(value, 'utf8') <= 32768
      && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value), `${label} string is invalid`);
  } else if (typeof value === 'number') assert.ok(Number.isFinite(value), `${label} number is invalid`);
  else if (Array.isArray(value)) {
    assert.ok(value.length <= 256, `${label} array exceeds the profile bound`);
    for (const child of value) validateJsonTree(child, label, depth + 1);
  } else if (value && typeof value === 'object') {
    assert.ok(Object.keys(value).length <= 128, `${label} object exceeds the profile bound`);
    for (const [key, child] of Object.entries(value)) {
      assert.ok(Buffer.byteLength(key, 'utf8') <= 256, `${label} key is too long`);
      validateJsonTree(child, label, depth + 1);
    }
  }
}

function rejectPrivateStateKeys(value, location = 'initial state') {
  if (Array.isArray(value)) {
    for (const child of value) rejectPrivateStateKeys(child, location);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      assert.ok(!PRIVATE_STATE_KEY.test(key), `${location} contains evaluator-only material`);
      rejectPrivateStateKeys(child, location);
    }
  }
}

function parseCanonicalJson(bytes, label, maxBytes) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maxBytes, `${label} bytes are missing or exceed the bound`);
  const value = JSON.parse(bytes.toString('utf8'));
  validateJsonTree(value, label);
  assert.deepEqual(Buffer.from(frozenGoalStableJson(value), 'utf8'), bytes, `${label} must use canonical JSON bytes`);
  return value;
}

function nonemptyString(value, label, maxBytes = 4096) {
  assert.equal(typeof value, 'string', `${label} must be a string`);
  assert.ok(value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= maxBytes
    && !/[\u0000-\u001f\u007f-\u009f]/.test(value), `${label} is invalid`);
  return value;
}

function validateObjective(value) {
  assert.equal(typeof value, 'string', 'goal objective must be a string');
  assert.ok(value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= 32768
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value), 'goal objective is invalid');
}

function rejectForbiddenGoalMaterial(value, location = 'goal') {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) rejectForbiddenGoalMaterial(value[index], `${location}[${index}]`);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert.ok(!FORBIDDEN_GOAL_KEY.test(key), `${location} contains reset, evaluator, workflow, or identity material`);
    const allowedScopedPathKey = location === 'goal.allowed_scope'
      && (['file_name', 'output_directory'].includes(key) || (key === 'no_other_files' && child === true));
    const allowedPublicRowScrollPath = location === 'goal.allowed_row_scope.target.table_scope' && key === 'scroll_path';
    const allowedPublicRowEditScrollPath = location === 'goal.allowed_row_edit_scope.target.table_scope' && key === 'scroll_path';
    if (FORBIDDEN_PATH_KEY.test(key) && !allowedScopedPathKey && !allowedPublicRowScrollPath && !allowedPublicRowEditScrollPath) {
      assert.fail(`${location}.${key} contains an unapproved path-like field`);
    }
    rejectForbiddenGoalMaterial(child, `${location}.${key}`);
  }
}

function expectedFixtureTargetKeys(taskId) {
  if (taskId.startsWith('SET-')) return taskId === 'SET-06' ? ['control', 'disambiguator', 'group'] : ['control', 'group'];
  if (taskId.startsWith('FORM-')) return ['control', 'form'];
  if (taskId === 'LIST-02') return ['context', 'list', 'owner', 'status', 'target'];
  if (taskId.startsWith('LIST-')) return ['list', 'target'];
  if (taskId === 'MODAL-02') return ['control', 'modal'];
  if (taskId.startsWith('MODAL-')) return ['background', 'modal'];
  assert.fail(`unsupported frozen fixture identity ${taskId}`);
}

function validateFixtureGoalScope(scope, taskId, appName) {
  exactKeys(scope, ['application', 'no_unrelated_controls', 'targets'], 'fixture allowed scope');
  assert.equal(scope.application, appName, 'fixture scope application does not match frozen profile');
  assert.equal(scope.no_unrelated_controls, true, 'fixture scope must exclude unrelated controls');
  assert.ok(Array.isArray(scope.targets) && scope.targets.length === 1, 'fixture scope must contain exactly one target');
  const target = scope.targets[0];
  exactKeys(target, expectedFixtureTargetKeys(taskId), 'fixture target scope');
  for (const [key, value] of Object.entries(target)) nonemptyString(value, `fixture target ${key}`, 256);
}

function validateFixtureModalGoalScope(scope, taskId, seed, appName) {
  assert.ok(/^MODAL-0[1-3]$/.test(taskId), `modal goal scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'modal seed is outside the frozen set');
  const taskIndex = fixtureTaskIds.indexOf(taskId);
  assert.ok(taskIndex >= 0, 'modal task is outside the frozen identity set');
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
  exactKeys(scope, expected.keys, 'fixture allowed modal scope');
  assert.equal(scope.application, appName, 'modal application differs from the frozen profile');
  assert.equal(scope.kind, expected.kind, 'modal action differs from the frozen task');
  assert.equal(scope.modal, expected.modal, 'modal label differs from the frozen locale and seed');
  assert.equal(scope.control, expected.control, 'modal control differs from the frozen locale and task');
  assert.equal(scope.no_unrelated_controls, true, 'modal scope permits unrelated controls');
  if ('background' in expected) assert.equal(scope.background, expected.background, 'modal background policy differs');
  if ('desired' in expected) assert.equal(scope.desired, expected.desired, 'modal desired choice differs from locale and seed');
  for (const key of ['application', 'modal', 'control']) nonemptyString(scope[key], `modal ${key}`, 256);
  if ('desired' in expected) nonemptyString(scope.desired, 'modal desired choice', 256);
}

function validateFixtureRowGoalScope(scope, taskId, seed, appName) {
  assert.equal(taskId, 'LIST-01', `row goal scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-01 seed is outside the frozen set');
  exactKeys(scope, ['application', 'no_unrelated_rows', 'target'], 'fixture allowed row scope');
  assert.equal(scope.application, appName, 'fixture row scope application does not match frozen profile');
  assert.equal(scope.no_unrelated_rows, true, 'fixture row scope must exclude unrelated rows');
  exactKeys(scope.target, ['conditions', 'table_scope'], 'fixture row target');
  exactKeys(scope.target.table_scope, ['column_headers', 'scroll_path'], 'fixture row table scope');
  assert.ok(Array.isArray(scope.target.table_scope.scroll_path) && scope.target.table_scope.scroll_path.length === 2,
    'LIST-01 requires the exact two-level table scroll path');
  const [parent, container] = scope.target.table_scope.scroll_path;
  exactKeys(parent, ['label', 'role'], 'fixture row parent scroll ancestor');
  exactKeys(container, ['label', 'role'], 'fixture row scroll ancestor');
  assert.equal(parent.role, 'ax_scroll_area', 'LIST-01 parent scroll ancestor role differs');
  assert.equal(container.role, 'ax_scroll_area', 'LIST-01 scroll ancestor role differs');
  const suffix = String(seed).padStart(2, '0');
  const localized = container.label === 'Saved views'
    ? { parent: 'Preferences content', header: 'Entry', rowLabel: `Quarterly review ${suffix}` }
    : container.label === '已保存视图'
      ? { parent: '偏好设置内容', header: '条目', rowLabel: `季度回顾 ${suffix}` }
      : null;
  assert.ok(localized, 'LIST-01 table scroll path label is not one of the frozen locales');
  assert.equal(parent.label, localized.parent, 'LIST-01 parent scroll path differs from its locale');
  assert.deepEqual(scope.target.table_scope.column_headers, [localized.header], 'LIST-01 table header set differs from its locale');
  assert.ok(Array.isArray(scope.target.conditions) && scope.target.conditions.length === 1,
    'LIST-01 requires exactly one row condition');
  const condition = scope.target.conditions[0];
  exactKeys(condition, ['column_name', 'value'], 'fixture row condition');
  assert.equal(condition.column_name, localized.header, 'LIST-01 condition column differs from the frozen header');
  exactKeys(condition.value, ['type', 'value'], 'fixture row condition value');
  assert.equal(condition.value.type, 'text', 'LIST-01 row condition must use text');
  assert.equal(condition.value.value, localized.rowLabel, 'LIST-01 row label differs from public locale and seed');
  nonemptyString(condition.value.value, 'LIST-01 row condition text', 2048);
}

function validateFixtureList02RowGoalScope(scope, taskId, seed, appName) {
  assert.equal(taskId, 'LIST-02', `row goal scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-02 seed is outside the frozen set');
  exactKeys(scope, ['application', 'no_unrelated_rows', 'target'], 'LIST-02 fixture allowed row scope');
  assert.equal(scope.application, appName, 'LIST-02 fixture row application does not match frozen profile');
  assert.equal(scope.no_unrelated_rows, true, 'LIST-02 fixture row scope must exclude unrelated rows');
  exactKeys(scope.target, ['conditions', 'table_scope'], 'LIST-02 fixture row target');
  exactKeys(scope.target.table_scope, ['column_headers', 'scroll_path'], 'LIST-02 fixture table scope');
  const tableScope = scope.target.table_scope;
  assert.ok(Array.isArray(tableScope.scroll_path) && tableScope.scroll_path.length === 2,
    'LIST-02 requires the exact two-level table scroll path');
  const [parent, list] = tableScope.scroll_path;
  exactKeys(parent, ['label', 'role'], 'LIST-02 parent scroll ancestor');
  exactKeys(list, ['label', 'role'], 'LIST-02 table scroll ancestor');
  assert.equal(parent.role, 'ax_scroll_area', 'LIST-02 parent scroll ancestor role differs');
  assert.equal(list.role, 'ax_scroll_area', 'LIST-02 table scroll ancestor role differs');
  const chinese = list.label === '项目';
  const localized = chinese ? {
    parent: '偏好设置内容', list: '项目', headers: ['名称', '负责人', '状态'], name: '每周报告',
    owner: seed % 2 ? 'Mina' : 'Omar', status: seed % 2 ? '审核' : '草稿',
  } : list.label === 'Projects' ? {
    parent: 'Preferences content', list: 'Projects', headers: ['Name', 'Owner', 'Status'], name: 'Weekly report',
    owner: seed % 2 ? 'Mina' : 'Omar', status: seed % 2 ? 'Review' : 'Draft',
  } : null;
  assert.ok(localized, 'LIST-02 table path label is not one of the frozen locales');
  assert.equal(parent.label, localized.parent, 'LIST-02 parent path differs from its locale');
  assert.deepEqual(tableScope.column_headers, localized.headers, 'LIST-02 table headers differ from their locale');
  assert.ok(Array.isArray(scope.target.conditions) && scope.target.conditions.length === 3,
    'LIST-02 requires exactly three row conditions');
  const expected = [
    { column_name: localized.headers[0], value: { type: 'text', value: localized.name } },
    { column_name: localized.headers[1], value: { type: 'text', value: localized.owner } },
    { column_name: localized.headers[2], value: { type: 'text', value: localized.status } },
  ];
  scope.target.conditions.forEach((condition, index) => {
    exactKeys(condition, ['column_name', 'value'], 'LIST-02 fixture row condition');
    exactKeys(condition.value, ['type', 'value'], 'LIST-02 fixture row condition value');
    assert.equal(condition.value.type, 'text', 'LIST-02 row condition must use public text');
    assert.deepEqual(condition, expected[index], `LIST-02 row condition ${index} differs from locale and seed`);
    nonemptyString(condition.value.value, 'LIST-02 row condition text', 2048);
  });
}

function validateFixtureList03RowGoalScope(scope, taskId, seed, appName) {
  assert.equal(taskId, 'LIST-03', `row goal scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-03 seed is outside the frozen set');
  exactKeys(scope, ['application', 'no_unrelated_rows', 'target'], 'LIST-03 fixture allowed row scope');
  assert.equal(scope.application, appName, 'LIST-03 row scope application does not match frozen profile');
  assert.equal(scope.no_unrelated_rows, true, 'LIST-03 row scope must exclude unrelated rows');
  exactKeys(scope.target, ['conditions', 'table_scope'], 'LIST-03 fixture row target');
  exactKeys(scope.target.table_scope, ['column_headers', 'scroll_path'], 'LIST-03 fixture table scope');
  const { scroll_path: path, column_headers: headers } = scope.target.table_scope;
  assert.ok(Array.isArray(path) && path.length === 2, 'LIST-03 requires the exact two-level table scroll path');
  const [parent, list] = path;
  exactKeys(parent, ['label', 'role'], 'LIST-03 parent scroll ancestor');
  exactKeys(list, ['label', 'role'], 'LIST-03 table scroll ancestor');
  const chinese = list.label === '归档';
  const localized = chinese ? {
    parent: '偏好设置内容', list: '归档', header: '归档项目', rowLabel: `已归档项目 ${100 + seed}`,
  } : list.label === 'Archive' ? {
    parent: 'Preferences content', list: 'Archive', header: 'Archive item', rowLabel: `Archived item ${100 + seed}`,
  } : null;
  assert.ok(localized, 'LIST-03 table path label is not one of the frozen locales');
  assert.equal(parent.role, 'ax_scroll_area', 'LIST-03 parent path role differs');
  assert.equal(list.role, 'ax_scroll_area', 'LIST-03 table path role differs');
  assert.equal(parent.label, localized.parent, 'LIST-03 parent path differs from its locale');
  assert.equal(list.label, localized.list, 'LIST-03 table path differs from its locale');
  assert.deepEqual(headers, [localized.header], 'LIST-03 table header differs from its locale');
  assert.ok(Array.isArray(scope.target.conditions) && scope.target.conditions.length === 1,
    'LIST-03 requires exactly one row condition');
  const [condition] = scope.target.conditions;
  exactKeys(condition, ['column_name', 'value'], 'LIST-03 fixture row condition');
  assert.equal(condition.column_name, localized.header, 'LIST-03 condition column differs from its locale');
  exactKeys(condition.value, ['type', 'value'], 'LIST-03 fixture row condition value');
  assert.equal(condition.value.type, 'text', 'LIST-03 row condition must use public text');
  assert.equal(condition.value.value, localized.rowLabel, 'LIST-03 row label differs from its locale and seed');
  nonemptyString(condition.value.value, 'LIST-03 row condition text', 2048);
}

function validateFixtureList04RowEditGoalScope(scope, taskId, seed, appName) {
  assert.equal(taskId, 'LIST-04', `row-edit goal scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-04 seed is outside the frozen set');
  exactKeys(scope, ['application', 'target', 'editor', 'desired', 'no_unrelated_rows', 'no_unrelated_controls'],
    'LIST-04 allowed row-edit scope');
  assert.equal(scope.application, appName, 'LIST-04 row-edit scope application does not match frozen profile');
  assert.equal(scope.no_unrelated_rows, true, 'LIST-04 row-edit scope must exclude unrelated rows');
  assert.equal(scope.no_unrelated_controls, true, 'LIST-04 row-edit scope must exclude unrelated controls');
  exactKeys(scope.target, ['conditions', 'table_scope'], 'LIST-04 row-edit target');
  exactKeys(scope.target.table_scope, ['column_headers', 'scroll_path'], 'LIST-04 row-edit table scope');
  const tableScope = scope.target.table_scope;
  assert.ok(Array.isArray(tableScope.scroll_path) && tableScope.scroll_path.length === 2,
    'LIST-04 requires the Preferences content and Records scroll containers');
  const [parent, container] = tableScope.scroll_path;
  exactKeys(parent, ['label', 'role'], 'LIST-04 outer scroll container');
  assert.equal(parent.role, 'ax_scroll_area', 'LIST-04 outer scroll container role differs');
  exactKeys(container, ['label', 'role'], 'LIST-04 row-edit scroll container');
  assert.equal(container.role, 'ax_scroll_area', 'LIST-04 scroll container role differs');
  const suffix = String(seed).padStart(2, '0');
  const chinese = seed % 2 === 0;
  const localized = chinese ? {
    parent: '偏好设置内容', list: '记录', headers: ['记录', '状态', '更新时间'], recordHeader: '记录',
    record: `北区团队记录 ${suffix}`, editor: '状态', desired: '已审核',
  } : {
    parent: 'Preferences content', list: 'Records', headers: ['Record', 'Status', 'Updated'], recordHeader: 'Record',
    record: `North team record ${suffix}`, editor: 'Status', desired: 'Reviewed',
  };
  nonemptyString(parent.label, 'LIST-04 outer table container', 256);
  assert.equal(parent.label, localized.parent, 'LIST-04 outer container differs from its locale');
  nonemptyString(container.label, 'LIST-04 table container', 256);
  assert.equal(container.label, localized.list, 'LIST-04 container differs from its locale');
  assert.deepEqual(tableScope.column_headers, localized.headers, 'LIST-04 table headers differ from their locale');
  assert.equal(scope.editor, localized.editor, 'LIST-04 editor differs from its locale');
  assert.equal(scope.desired, localized.desired, 'LIST-04 requested edit value differs from its locale');
  assert.ok(Array.isArray(scope.target.conditions) && scope.target.conditions.length === 1,
    'LIST-04 must condition the row on its stable Record label only');
  const [condition] = scope.target.conditions;
  exactKeys(condition, ['column_name', 'value'], 'LIST-04 record condition');
  assert.equal(condition.column_name, localized.recordHeader, 'LIST-04 row identity column differs');
  exactKeys(condition.value, ['type', 'value'], 'LIST-04 record condition value');
  assert.equal(condition.value.type, 'text', 'LIST-04 row identity must use public text');
  assert.equal(condition.value.value, localized.record, 'LIST-04 row label differs from its locale and seed');
  nonemptyString(condition.value.value, 'LIST-04 row label', 2048);
}

function validateTextEditGoalScope(scope, taskId, textEditAppName, objective) {
  exactKeys(scope, ['application', 'document_format', 'file_name', 'no_other_files', 'operations', 'output_directory'], 'TextEdit allowed scope');
  assert.equal(scope.application, textEditAppName, 'TextEdit scope application does not match frozen profile');
  assert.equal(scope.document_format, 'plain_text', 'TextEdit scope format is not the frozen plain-text format');
  assert.equal(scope.no_other_files, true, 'TextEdit scope must exclude other files');
  const expectedFileName = `cu-mvp-${taskId.toLowerCase()}.txt`;
  assert.equal(scope.file_name, expectedFileName, 'TextEdit scope file name does not match frozen identity');
  nonemptyString(scope.output_directory, 'TextEdit output directory', 4096);
  assert.ok(isAbsolute(scope.output_directory) && !scope.output_directory.split(/[\\/]/).includes('..'), 'TextEdit output directory must be absolute and traversal-free');
  assert.deepEqual(scope.operations, ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'], 'TextEdit operations differ from the frozen operation set');
  assert.ok(objective.includes(`${scope.output_directory}/${scope.file_name}`), 'TextEdit objective does not name the scoped output file');
}

function validateGoal(goal, suite, taskId, seed, freeze) {
  // This catalog freezes user goals and authority only; generated execution
  // plans are validated later from Host's durable plan record.
  const isFrozenListRow = suite === 'fixture' && (taskId === 'LIST-01' || taskId === 'LIST-02' || taskId === 'LIST-03');
  const isFrozenListEdit = suite === 'fixture' && taskId === 'LIST-04';
  const isFrozenModal = suite === 'fixture' && /^MODAL-0[1-3]$/.test(taskId);
  const goalKeys = isFrozenListRow ? ['allowed_row_scope', 'objective']
    : isFrozenListEdit ? ['allowed_row_edit_scope', 'objective']
      : isFrozenModal ? ['allowed_modal_scope', 'objective'] : ['allowed_scope', 'objective'];
  exactKeys(goal, goalKeys, 'projected task goal');
  validateObjective(goal.objective);
  rejectForbiddenGoalMaterial(goal);
  if (taskId === 'LIST-01' && isFrozenListRow) {
    validateFixtureRowGoalScope(goal.allowed_row_scope, taskId, seed, freeze.environment.app.name);
  } else if (taskId === 'LIST-02' && isFrozenListRow) {
    validateFixtureList02RowGoalScope(goal.allowed_row_scope, taskId, seed, freeze.environment.app.name);
  } else if (taskId === 'LIST-03' && isFrozenListRow) {
    validateFixtureList03RowGoalScope(goal.allowed_row_scope, taskId, seed, freeze.environment.app.name);
  } else if (isFrozenListEdit) {
    validateFixtureList04RowEditGoalScope(goal.allowed_row_edit_scope, taskId, seed, freeze.environment.app.name);
  } else if (isFrozenModal) {
    validateFixtureModalGoalScope(goal.allowed_modal_scope, taskId, seed, freeze.environment.app.name);
  }
  else if (suite === 'fixture') validateFixtureGoalScope(goal.allowed_scope, taskId, freeze.environment.app.name);
  else validateTextEditGoalScope(goal.allowed_scope, taskId, freeze.environment.textedit_app.name, goal.objective);
}

function validateFreezeAndRequests(requestBytes, freezeBytes) {
  const requestExport = parseCanonicalJson(requestBytes, 'task request export', MAX_REQUEST_BYTES);
  const freeze = parseCanonicalJson(freezeBytes, 'task profile freeze', MAX_FREEZE_BYTES);
  exactKeys(requestExport, ['format_version', 'records', 'task_profile_version'], 'task request export');
  const freezeKeys = ['business_results', 'denominators', 'environment', 'environment_sha256', 'execution_started', 'export_hashes',
    'format_version', 'freeze_content_sha256', 'plan_only', 'task_profile_version'];
  const hasRevisionFlag = Object.hasOwn(freeze, 'model_revision_unpinned');
  exactKeys(freeze, hasRevisionFlag ? [...freezeKeys, 'model_revision_unpinned'] : freezeKeys, 'task profile freeze');
  assert.equal(requestExport.format_version, FORMAT_VERSION, 'task request export format is unsupported');
  assert.equal(requestExport.task_profile_version, TASK_PROFILE_VERSION, 'task request profile version is unsupported');
  assert.equal(freeze.format_version, FORMAT_VERSION, 'task profile freeze format is unsupported');
  assert.equal(freeze.task_profile_version, TASK_PROFILE_VERSION, 'task profile freeze version is unsupported');
  assert.equal(freeze.plan_only, true, 'task profile freeze must remain plan-only');
  assert.equal(freeze.execution_started, false, 'task profile freeze cannot claim execution');
  assert.equal(freeze.business_results, 'not_run', 'task profile freeze cannot contain business results');
  exactKeys(freeze.denominators, ['fixture_runs', 'fixture_seeds_per_task', 'fixture_tasks', 'textedit_runs', 'total_records'], 'frozen denominators');
  assert.deepEqual(freeze.denominators, {
    fixture_tasks: fixtureTaskIds.length,
    fixture_seeds_per_task: FIXTURE_SEEDS.length,
    fixture_runs: FIXTURE_RUNS,
    textedit_runs: TEXTEDIT_RUNS,
    total_records: IDENTITY_COUNT,
  }, 'frozen denominators differ from the complete task catalog');
  exactKeys(freeze.export_hashes, ['evaluator_truth_sha256', 'online_requests_sha256'], 'frozen export hashes');
  assert.ok(SHA256.test(freeze.export_hashes.online_requests_sha256), 'frozen request hash is invalid');
  assert.ok(SHA256.test(freeze.export_hashes.evaluator_truth_sha256), 'frozen evaluator hash marker is invalid');
  assert.equal(frozenGoalSha256(requestBytes), freeze.export_hashes.online_requests_sha256, 'task request bytes do not match the frozen request hash');
  assert.ok(SHA256.test(freeze.environment_sha256), 'frozen environment hash is invalid');
  assert.equal(canonicalSha256(freeze.environment), freeze.environment_sha256, 'frozen environment hash does not match');
  assert.ok(SHA256.test(freeze.freeze_content_sha256), 'freeze content hash is invalid');
  const { freeze_content_sha256: _hash, ...freezeContent } = freeze;
  assert.equal(canonicalSha256(freezeContent), freeze.freeze_content_sha256, 'freeze content hash does not match');
  exactKeys(freeze.environment, ['app', 'artifact_hashes', 'display', 'graph', 'hardware', 'knowledge', 'model', 'os', 'power_mode', 'preprocess', 'program', 'textedit_app', 'version'], 'frozen environment');
  const model = validateModelDescriptor(freeze.environment.model);
  const revisionUnpinned = modelRevisionUnpinned(model);
  if (hasRevisionFlag) {
    assert.equal(freeze.model_revision_unpinned, revisionUnpinned, 'remote model revision flag does not match its descriptor');
  } else {
    assert.equal(revisionUnpinned, null, 'remote model freeze must record whether its revision is unpinned');
  }
  exactKeys(freeze.environment.app, ['bundle_id', 'name', 'version'], 'frozen fixture application');
  exactKeys(freeze.environment.textedit_app, ['bundle_id', 'name', 'version'], 'frozen TextEdit application');
  nonemptyString(freeze.environment.app.name, 'fixture application name', 256);
  nonemptyString(freeze.environment.textedit_app.name, 'TextEdit application name', 256);
  assert.equal(freeze.environment.textedit_app.bundle_id, 'com.apple.TextEdit', 'frozen TextEdit bundle identifier is invalid');
  exactKeys(freeze.environment.knowledge, ['release', 'task_workflows_included'], 'frozen knowledge release');
  if (freeze.environment.knowledge.release === null) {
    assert.ok(SHA256.test(freeze.environment.artifact_hashes?.knowledge),
      'an absent frozen knowledge release requires a hash of its cold-start evidence asset');
  } else {
    nonemptyString(freeze.environment.knowledge.release, 'frozen knowledge release', 256);
  }
  assert.equal(freeze.environment.knowledge.task_workflows_included, false, 'frozen cold-start knowledge includes task workflows');
  assert.ok(freeze.environment.artifact_hashes && typeof freeze.environment.artifact_hashes === 'object'
    && !Array.isArray(freeze.environment.artifact_hashes), 'frozen artifact hashes are missing');
  for (const [name, hash] of Object.entries(freeze.environment.artifact_hashes)) {
    assert.ok(/^[a-z][a-z0-9_-]{0,63}$/.test(name) && SHA256.test(hash), 'frozen artifact hash entry is invalid');
  }
  if (model.descriptor_version === 2) {
    assert.equal(freeze.environment.artifact_hashes.model,
      canonicalModelDescriptorSha256(model), 'frozen remote model asset hash does not match its descriptor');
  }

  assert.ok(Array.isArray(requestExport.records) && requestExport.records.length === IDENTITY_COUNT, 'frozen request export must contain all 120 identities');
  const expected = [
    ...fixtureTaskIds.flatMap(taskId => FIXTURE_SEEDS.map(seed => ['fixture', taskId, seed])),
    ...textEditTaskIds.map(taskId => ['textedit', taskId, 1]),
  ];
  for (let index = 0; index < expected.length; index += 1) {
    const record = requestExport.records[index];
    exactKeys(record, ['seed', 'suite', 'task_id', 'task_request'], `task request record ${index}`);
    assert.deepEqual([record.suite, record.task_id, record.seed], expected[index], `task request identity at index ${index} is not frozen`);
    exactKeys(record.task_request, ['allowed_scope', 'initial_state', 'objective'], `task request body ${index}`);
    assert.ok(record.task_request.initial_state && typeof record.task_request.initial_state === 'object'
      && !Array.isArray(record.task_request.initial_state), `task request reset record ${index} is malformed`);
    rejectPrivateStateKeys(record.task_request.initial_state);
  }
  return { requestExport, freeze };
}

function selectorFor(sourceFreezeSha256, suite, taskId, seed, goal) {
  const goalSha256 = frozenGoalSha256(Buffer.from(frozenGoalStableJson(goal), 'utf8'));
  const input = `computer-use-frozen-task-selector-v1\n${sourceFreezeSha256}\n${suite}\n${taskId}\n${seed}\n${goalSha256}`;
  return frozenGoalSha256(Buffer.from(input, 'utf8'));
}

/**
 * Produces the Main-readable catalog from the frozen request and freeze bytes.
 * It never opens evaluator-truth.json; only the freeze's syntactic hash marker
 * is checked. The projection callback must be the task-profile request projector.
 */
export function buildFrozenGoalCatalog({ requestBytes, freezeBytes, projectGoal }) {
  assert.equal(typeof projectGoal, 'function', 'trusted task goal projector is required');
  const { requestExport, freeze } = validateFreezeAndRequests(requestBytes, freezeBytes);
  const sourceFreezeSha256 = frozenGoalSha256(freezeBytes);
  const identities = [];
  const records = requestExport.records.map(record => {
    const goal = projectGoal(record);
    validateGoal(goal, record.suite, record.task_id, record.seed, freeze);
    const selector = selectorFor(sourceFreezeSha256, record.suite, record.task_id, record.seed, goal);
    identities.push([record.suite, record.task_id, record.seed]);
    return {
      selector,
      suite: record.suite,
      task_id: record.task_id,
      seed: record.seed,
      goal,
    };
  });
  assert.equal(records.length, IDENTITY_COUNT, 'goal catalog lost frozen task identities');

  const taskGoals = { format_version: FORMAT_VERSION, task_profile_version: TASK_PROFILE_VERSION, records };
  const taskGoalsBytes = Buffer.from(frozenGoalStableJson(taskGoals), 'utf8');
  const manifest = {
    format_version: FORMAT_VERSION,
    task_profile_version: TASK_PROFILE_VERSION,
    source_freeze_sha256: sourceFreezeSha256,
    source_freeze_content_sha256: freeze.freeze_content_sha256,
    source_request_sha256: frozenGoalSha256(requestBytes),
    task_goals_sha256: frozenGoalSha256(taskGoalsBytes),
    identities_sha256: canonicalSha256(identities),
    identity_count: IDENTITY_COUNT,
    denominators: { fixture_runs: FIXTURE_RUNS, textedit_runs: TEXTEDIT_RUNS, total_records: IDENTITY_COUNT },
    selector_scheme: 'sha256/domain-separated-v1',
  };
  const manifestBytes = Buffer.from(frozenGoalStableJson(manifest), 'utf8');
  const files = {
    'task-goals.json': taskGoalsBytes,
    'goal-catalog-manifest.json': manifestBytes,
  };
  return {
    taskGoals,
    manifest,
    files,
    hashes: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, frozenGoalSha256(bytes)])),
    catalogId: frozenGoalSha256(manifestBytes),
  };
}

/** Writes only goal-catalog artifacts to a new pair of filenames. */
export function writeFrozenGoalCatalog(outputDirectory, catalog) {
  assert.ok(typeof outputDirectory === 'string' && isAbsolute(outputDirectory), 'goal catalog output directory must be absolute');
  const outputStat = lstatSync(outputDirectory);
  assert.ok(outputStat.isDirectory() && !outputStat.isSymbolicLink(), 'goal catalog output must be a real directory');
  exactKeys(catalog?.files, ['goal-catalog-manifest.json', 'task-goals.json'], 'goal catalog files');
  const names = Object.keys(catalog.files).sort();
  for (const name of names) {
    assert.ok(Buffer.isBuffer(catalog.files[name]), `goal catalog ${name} bytes are invalid`);
    assert.equal(frozenGoalSha256(catalog.files[name]), catalog.hashes?.[name], `goal catalog ${name} bytes changed after validation`);
  }
  assert.equal(catalog.catalogId, frozenGoalSha256(catalog.files['goal-catalog-manifest.json']), 'goal catalog ID does not match its manifest bytes');
  const manifest = parseCanonicalJson(catalog.files['goal-catalog-manifest.json'], 'goal catalog manifest', MAX_FREEZE_BYTES);
  assert.equal(manifest.task_goals_sha256, frozenGoalSha256(catalog.files['task-goals.json']), 'goal catalog manifest does not bind goal bytes');
  for (const name of names) assert.throws(() => lstatSync(resolve(outputDirectory, name)), { code: 'ENOENT' }, 'goal catalog output already exists');
  const written = [];
  try {
    for (const name of names) {
      const target = resolve(outputDirectory, name);
      const fd = openSync(target, 'wx', 0o600);
      const identity = fstatSync(fd);
      written.push({ name, dev: identity.dev, ino: identity.ino });
      try {
        const bytes = catalog.files[name];
        let offset = 0;
        while (offset < bytes.length) {
          const count = writeSync(fd, bytes, offset, bytes.length - offset, offset);
          assert.ok(count > 0, 'goal catalog write made no progress');
          offset += count;
        }
        fsyncSync(fd);
      } finally { closeSync(fd); }
    }
  } catch (error) {
    for (const item of written.reverse()) {
      const target = resolve(outputDirectory, item.name);
      try {
        const stat = lstatSync(target);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1
          && stat.dev === item.dev && stat.ino === item.ino) unlinkSync(target);
      } catch { /* Leave uncertain files for inspection. */ }
    }
    throw error;
  }
  return { files: names, hashes: { ...catalog.hashes }, catalog_id: catalog.catalogId, frozen_without_overwrite: true };
}
