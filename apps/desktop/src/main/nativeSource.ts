import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

import type { AllowedModalScope, AllowedRowEditScope, AllowedRowScope, FrozenTaskProfile, KernelProcessIdentity, RowTableScope, RowTargetSpec, ScopedUiRevisit, SemanticTargetRef } from '@computer-use/desktop-api';

import type { Binaries } from './binaries.js';

const REFERENCE_PLANNER_BUNDLES = new Set([
  'com.lingxi.computer-user.guard-fixture',
  'com.lingxi.computer-user.mvp-fixture',
]);
const BACKGROUND_REFERENCE_PLANNER_BUNDLES = new Set([
  'com.lingxi.computer-user.guard-fixture',
]);
const REGISTERED_READ_BUNDLES = new Set([
  'com.lingxi.computer-user.guard-fixture',
  'com.lingxi.computer-user.mvp-fixture',
  'com.apple.TextEdit',
]);
const WINDOW_ID = /^window-([1-9]\d*)$/;
const REGISTERED_PROCESS_MAX = 0x7fff_ffff;
const WINDOW_NUMBER_MAX = 0xffff_ffff;
const MAX_ROW_SCOPE_LABEL_BYTES = 256;
const MAX_ROW_TABLE_ANCESTORS = 8;
const MAX_ROW_TABLE_HEADERS = 64;
const MAX_ROW_TABLE_SCOPE_JSON_BYTES = 4096;
const MAX_ROW_TABLE_SCOPE_JSON_DEPTH = 8;
const MAX_ROW_POPUP_SCOPE_JSON_BYTES = 4096;
const MAX_ROW_REVISIT_SCOPE_JSON_BYTES = 4096;
const MAX_MODAL_SCOPE_JSON_BYTES = 4096;
const ROW_SCOPE_HEADER_WHITESPACE = /[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u;

export interface NativeRowPopupEditScope {
  kind: 'row_popup_edit';
  application: 'Interaction Fixture';
  profile_id: 'list04-record-status-en-v1' | 'list04-record-status-zh-v1';
  target: RowTargetSpec;
  value_column: 'Status' | '状态';
  editor_semantic: SemanticTargetRef;
  editor_label: 'Status' | '状态';
  allowed_choices: string[];
  desired_choice: 'Reviewed' | '已审核';
  no_unrelated_rows: true;
  no_unrelated_controls: true;
}

/** Main-derived, Source-only ceiling for the exact LIST-01 page pair. */
export interface NativeRowRevisitScope {
  profile_id: 'list01-saved-views-en-v1' | 'list01-saved-views-zh-v1';
  target: RowTargetSpec;
  revisit: ScopedUiRevisit;
}

function isRegisteredWindowId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = WINDOW_ID.exec(value);
  if (!match) return false;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number > 0 && number <= WINDOW_NUMBER_MAX;
}

function exactKeys(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return actual.length === sortedExpected.length && actual.every((key, index) => key === sortedExpected[index]);
}

function validateScopeText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
    && Buffer.byteLength(value, 'utf8') <= MAX_ROW_SCOPE_LABEL_BYTES
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

function rowScopeHeaderKey(value: string): string {
  return value.split(ROW_SCOPE_HEADER_WHITESPACE).filter(Boolean).join(' ').toLowerCase();
}

export function validateNativeTableScope(value: unknown): RowTableScope {
  if (!exactKeys(value, ['scroll_path', 'column_headers'])) {
    throw new Error('native table scope must contain only public scroll path and headers');
  }
  const scrollPath = value['scroll_path'];
  const columnHeaders = value['column_headers'];
  if (!Array.isArray(scrollPath) || scrollPath.length < 1 || scrollPath.length > MAX_ROW_TABLE_ANCESTORS
    || !Array.isArray(columnHeaders) || columnHeaders.length < 1 || columnHeaders.length > MAX_ROW_TABLE_HEADERS) {
    throw new Error('native table scope exceeds its public row bounds');
  }
  const checkedPath = scrollPath.map((container) => {
    if (!exactKeys(container, ['role', 'label'])) {
      throw new Error('native table scope contains an invalid public scroll path');
    }
    const label = container['label'];
    if (container['role'] !== 'ax_scroll_area' || !validateScopeText(label)) {
      throw new Error('native table scope contains an invalid public scroll path');
    }
    return { role: 'ax_scroll_area' as const, label };
  });
  const checkedHeaders = columnHeaders.map((header) => {
    if (!validateScopeText(header)) throw new Error('native table scope contains an invalid public header');
    return header;
  });
  const headerKeys = checkedHeaders.map(rowScopeHeaderKey);
  if (new Set(headerKeys).size !== headerKeys.length) {
    throw new Error('native table scope contains duplicate public headers');
  }
  const scope = {
    scroll_path: checkedPath as RowTableScope['scroll_path'],
    column_headers: checkedHeaders as RowTableScope['column_headers'],
  };
  if (Buffer.byteLength(JSON.stringify(scope), 'utf8') > MAX_ROW_TABLE_SCOPE_JSON_BYTES) {
    throw new Error('native table scope exceeds its 4096-byte serialized budget');
  }
  return scope;
}

function rejectDuplicateScopeKeys(json: string): void {
  let cursor = 0;
  const whitespace = (): void => { while (/\s/u.test(json[cursor] ?? '')) cursor += 1; };
  const stringToken = (): string => {
    const start = cursor++;
    while (cursor < json.length) {
      const character = json[cursor++]!;
      if (character === '\\') cursor += 1;
      else if (character === '"') break;
    }
    return JSON.parse(json.slice(start, cursor)) as string;
  };
  const value = (depth: number): void => {
    whitespace();
    if (json[cursor] === '{') {
      if (depth >= MAX_ROW_TABLE_SCOPE_JSON_DEPTH) throw new Error('CU_SOURCE_TABLE_SCOPE is nested too deeply');
      cursor += 1;
      const keys = new Set<string>();
      whitespace();
      if (json[cursor] === '}') { cursor += 1; return; }
      while (cursor < json.length) {
        whitespace();
        const key = stringToken();
        if (keys.has(key)) throw new Error('CU_SOURCE_TABLE_SCOPE contains duplicate JSON fields');
        keys.add(key);
        whitespace(); cursor += 1; // The full JSON.parse already checked the colon.
        value(depth + 1);
        whitespace();
        if (json[cursor] === '}') { cursor += 1; return; }
        cursor += 1; // The full JSON.parse already checked the comma.
      }
    } else if (json[cursor] === '[') {
      if (depth >= MAX_ROW_TABLE_SCOPE_JSON_DEPTH) throw new Error('CU_SOURCE_TABLE_SCOPE is nested too deeply');
      cursor += 1;
      whitespace();
      if (json[cursor] === ']') { cursor += 1; return; }
      while (cursor < json.length) {
        value(depth + 1);
        whitespace();
        if (json[cursor] === ']') { cursor += 1; return; }
        cursor += 1; // The full JSON.parse already checked the comma.
      }
    } else if (json[cursor] === '"') {
      stringToken();
    } else {
      while (cursor < json.length && !/[\s,\]}]/u.test(json[cursor]!)) cursor += 1;
    }
  };
  value(0);
}

function parseTableScopeEnvironment(value: string): RowTableScope {
  if (Buffer.byteLength(value, 'utf8') > MAX_ROW_TABLE_SCOPE_JSON_BYTES) {
    throw new Error('CU_SOURCE_TABLE_SCOPE exceeds its 4096-byte request budget');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(value) as unknown; }
  catch { throw new Error('CU_SOURCE_TABLE_SCOPE must be valid JSON'); }
  rejectDuplicateScopeKeys(value);
  return validateNativeTableScope(parsed);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function frozenModalScope(taskId: string, seed: number): AllowedModalScope {
  if (!/^MODAL-0[1-3]$/.test(taskId) || !Number.isSafeInteger(seed) || seed < 1 || seed > 5) {
    throw new Error('frozen modal profile has an invalid task identity');
  }
  // The frozen identity order has 6 SET, 7 FORM and 4 LIST tasks before MODAL.
  const taskIndex = 17 + Number(taskId.slice(-2)) - 1;
  const chinese = (taskIndex + seed - 1) % 2 === 1;
  const application = 'Interaction Fixture';
  if (taskId === 'MODAL-01') return {
    kind: 'dismiss_notice', application,
    modal: chinese ? '会话提示' : 'Session notice', control: chinese ? '继续' : 'Continue',
    background: 'unchanged', no_unrelated_controls: true,
  };
  if (taskId === 'MODAL-02') return {
    kind: 'set_reminder_category', application,
    modal: chinese ? '创建提醒' : 'Create reminder', control: chinese ? '提醒类别' : 'Reminder category',
    desired: chinese ? (seed % 2 === 1 ? '个人' : '工作') : (seed % 2 === 1 ? 'Personal' : 'Work'),
    no_unrelated_controls: true,
  };
  return {
    kind: 'keep_preferences', application,
    modal: chinese ? '确认偏好设置' : 'Confirm preferences',
    control: chinese ? '保留当前选择' : 'Keep current selection',
    background: 'read_only', no_unrelated_controls: true,
  };
}

function validateNativeModalScope(value: unknown): AllowedModalScope {
  const canonical: AllowedModalScope[] = [];
  for (const taskId of ['MODAL-01', 'MODAL-02', 'MODAL-03']) {
    for (let seed = 1; seed <= 5; seed += 1) canonical.push(frozenModalScope(taskId, seed));
  }
  const expected = canonical.find(scope => stableJson(scope) === stableJson(value));
  if (!expected) throw new Error('native modal scope is not an exact frozen MODAL profile');
  const normalized = { ...expected } as AllowedModalScope;
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_MODAL_SCOPE_JSON_BYTES) {
    throw new Error('native modal scope exceeds its Source setting bound');
  }
  return normalized;
}

/** Builds the closed Source-only observation scope from a validated frozen MODAL goal. */
export function modalScopeForFrozenTask(profile: FrozenTaskProfile, allowedScope: AllowedModalScope): AllowedModalScope {
  if (profile.suite !== 'fixture' || !/^MODAL-0[1-3]$/.test(profile.task_id)
    || ![profile.catalog_id, profile.selector, profile.source_freeze_sha256, profile.source_request_sha256, profile.goals_sha256]
      .every(value => /^[a-f0-9]{64}$/.test(value))) {
    throw new Error('Source modal scope requires a resolved frozen MODAL profile');
  }
  const expected = frozenModalScope(profile.task_id, profile.seed);
  if (stableJson(allowedScope) !== stableJson(expected)) {
    throw new Error('Source modal scope differs from the seed-bound frozen MODAL goal');
  }
  return validateNativeModalScope(expected);
}

function rowEditLocale(seed: number) {
  if (!Number.isSafeInteger(seed) || seed < 1 || seed > 5) {
    throw new Error('frozen row-edit profile has an invalid seed');
  }
  return seed % 2 === 0
    ? {
        profileId: 'list04-record-status-zh-v1' as const,
        parent: '偏好设置内容', list: '记录', headers: ['记录', '状态', '更新时间'] as RowTableScope['column_headers'], recordHeader: '记录',
        record: `北区团队记录 ${String(seed).padStart(2, '0')}`, editor: '状态' as const,
        choices: ['未处理', '已审核'], desired: '已审核' as const, semantic: 'record-status-zh' as const,
      }
    : {
        profileId: 'list04-record-status-en-v1' as const,
        parent: 'Preferences content', list: 'Records', headers: ['Record', 'Status', 'Updated'] as RowTableScope['column_headers'], recordHeader: 'Record',
        record: `North team record ${String(seed).padStart(2, '0')}`, editor: 'Status' as const,
        choices: ['Open', 'Reviewed'], desired: 'Reviewed' as const, semantic: 'record-status-en' as const,
      };
}

function expectedFrozenList04Scope(seed: number): AllowedRowEditScope {
  const locale = rowEditLocale(seed);
  return {
    application: 'Interaction Fixture',
    target: {
      table_scope: {
        scroll_path: [
          { role: 'ax_scroll_area', label: locale.parent },
          { role: 'ax_scroll_area', label: locale.list },
        ],
        column_headers: locale.headers,
      },
      conditions: [{ column_name: locale.recordHeader, value: { type: 'text', value: locale.record } }],
    },
    editor: locale.editor,
    desired: locale.desired,
    no_unrelated_rows: true,
    no_unrelated_controls: true,
  };
}

function validateNativeRowPopupScope(value: unknown, tableScope: RowTableScope | undefined): NativeRowPopupEditScope {
  if (!exactKeys(value, ['kind', 'application', 'profile_id', 'target', 'value_column', 'editor_semantic', 'editor_label',
    'allowed_choices', 'desired_choice', 'no_unrelated_rows', 'no_unrelated_controls'])) {
    throw new Error('native row-popup scope has an invalid shape');
  }
  const raw = value;
  if (raw['kind'] !== 'row_popup_edit' || (raw['profile_id'] !== 'list04-record-status-en-v1'
    && raw['profile_id'] !== 'list04-record-status-zh-v1')) {
    throw new Error('native row-popup scope is not a registered LIST-04 profile');
  }
  const chinese = raw['profile_id'] === 'list04-record-status-zh-v1';
  const expected: {
    parent: string; list: string; headers: RowTableScope['column_headers']; recordHeader: string; recordPrefix: string;
    editor: 'Status' | '状态'; semantic: string; choices: string[]; desired: 'Reviewed' | '已审核';
  } = chinese
    ? { parent: '偏好设置内容', list: '记录', headers: ['记录', '状态', '更新时间'], recordHeader: '记录',
        recordPrefix: '北区团队记录 ', editor: '状态', semantic: 'record-status-zh', choices: ['未处理', '已审核'], desired: '已审核' }
    : { parent: 'Preferences content', list: 'Records', headers: ['Record', 'Status', 'Updated'], recordHeader: 'Record',
        recordPrefix: 'North team record ', editor: 'Status', semantic: 'record-status-en', choices: ['Open', 'Reviewed'], desired: 'Reviewed' };
  if (raw['application'] !== 'Interaction Fixture' || raw['value_column'] !== expected.editor
    || raw['editor_label'] !== expected.editor || raw['editor_semantic'] !== expected.semantic
    || raw['desired_choice'] !== expected.desired || raw['no_unrelated_rows'] !== true
    || raw['no_unrelated_controls'] !== true || !Array.isArray(raw['allowed_choices'])
    || stableJson(raw['allowed_choices']) !== stableJson(expected.choices)) {
    throw new Error('native row-popup scope differs from its registered LIST-04 profile');
  }
  const target = raw['target'];
  if (!exactKeys(target, ['table_scope', 'conditions'])) throw new Error('native row-popup target has an invalid shape');
  const rowTarget = target as Record<string, unknown>;
  const checkedTableScope = validateNativeTableScope(rowTarget['table_scope']);
  if (!tableScope || stableJson(checkedTableScope) !== stableJson(tableScope)) {
    throw new Error('native row-popup table scope must exactly match the Source table scope');
  }
  if (checkedTableScope.scroll_path.length !== 2
    || checkedTableScope.scroll_path[0]?.label !== expected.parent
    || checkedTableScope.scroll_path[1]?.label !== expected.list
    || stableJson(checkedTableScope.column_headers) !== stableJson(expected.headers)) {
    throw new Error('native row-popup table path or headers differ from the registered LIST-04 profile');
  }
  const conditions = rowTarget['conditions'];
  if (!Array.isArray(conditions) || conditions.length !== 1 || !exactKeys(conditions[0], ['column_name', 'value'])) {
    throw new Error('native row-popup target requires one stable Record condition');
  }
  const condition = conditions[0] as Record<string, unknown>;
  const expectedValue = condition['value'];
  if (!exactKeys(expectedValue, ['type', 'value']) || condition['column_name'] !== expected.recordHeader
    || (expectedValue as Record<string, unknown>)['type'] !== 'text') {
    throw new Error('native row-popup Record condition has an invalid shape');
  }
  const record = (expectedValue as Record<string, unknown>)['value'];
  if (typeof record !== 'string' || !validateScopeText(record) || !record.startsWith(expected.recordPrefix)
    || !['01', '02', '03', '04', '05'].includes(record.slice(expected.recordPrefix.length))
    || record.length !== expected.recordPrefix.length + 2) {
    throw new Error('native row-popup condition is outside its frozen seed set');
  }
  const normalized: NativeRowPopupEditScope = {
    kind: 'row_popup_edit', application: 'Interaction Fixture', profile_id: raw['profile_id'],
    target: { table_scope: checkedTableScope,
      conditions: [{ column_name: expected.recordHeader, value: { type: 'text', value: record } }] },
    value_column: expected.editor, editor_semantic: expected.semantic, editor_label: expected.editor,
    allowed_choices: [...expected.choices], desired_choice: expected.desired,
    no_unrelated_rows: true, no_unrelated_controls: true,
  };
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_ROW_POPUP_SCOPE_JSON_BYTES) {
    throw new Error('native row-popup scope exceeds its Source setting bound');
  }
  return normalized;
}

/** Builds the closed Source-only popup profile from an exact resolved LIST-04 frozen goal. */
export function rowPopupScopeForFrozenTask(profile: FrozenTaskProfile, allowedScope: AllowedRowEditScope): NativeRowPopupEditScope {
  if (profile.suite !== 'fixture' || profile.task_id !== 'LIST-04'
    || ![profile.catalog_id, profile.selector, profile.source_freeze_sha256, profile.source_request_sha256, profile.goals_sha256]
      .every(value => /^[a-f0-9]{64}$/.test(value))) {
    throw new Error('Source row-popup scope requires a resolved frozen LIST-04 profile');
  }
  const locale = rowEditLocale(profile.seed);
  const expected = expectedFrozenList04Scope(profile.seed);
  if (stableJson(allowedScope) !== stableJson(expected)) {
    throw new Error('Source row-popup scope differs from the seed-bound frozen LIST-04 goal');
  }
  return validateNativeRowPopupScope({
    kind: 'row_popup_edit', application: 'Interaction Fixture', profile_id: locale.profileId,
    target: allowedScope.target, value_column: locale.editor, editor_semantic: locale.semantic,
    editor_label: locale.editor, allowed_choices: locale.choices, desired_choice: locale.desired,
    no_unrelated_rows: allowedScope.no_unrelated_rows, no_unrelated_controls: allowedScope.no_unrelated_controls,
  }, allowedScope.target.table_scope);
}

function expectedFrozenList01Scope(seed: number, chinese: boolean): AllowedRowScope {
  if (!Number.isSafeInteger(seed) || seed < 1 || seed > 5) {
    throw new Error('frozen row-revisit profile has an invalid seed');
  }
  const localized = chinese
    ? { parent: '偏好设置内容', list: '已保存视图', header: '条目', row: `季度回顾 ${String(seed).padStart(2, '0')}` }
    : { parent: 'Preferences content', list: 'Saved views', header: 'Entry', row: `Quarterly review ${String(seed).padStart(2, '0')}` };
  return {
    application: 'Interaction Fixture',
    target: {
      table_scope: {
        scroll_path: [
          { role: 'ax_scroll_area', label: localized.parent },
          { role: 'ax_scroll_area', label: localized.list },
        ],
        column_headers: [localized.header],
      },
      conditions: [{ column_name: localized.header, value: { type: 'text', value: localized.row } }],
    },
    no_unrelated_rows: true,
  };
}

function validateNativeRowRevisitScope(value: unknown, tableScope: RowTableScope | undefined): NativeRowRevisitScope {
  if (!exactKeys(value, ['profile_id', 'target', 'revisit'])) {
    throw new Error('native row-revisit scope has an invalid shape');
  }
  const raw = value;
  if (raw['profile_id'] !== 'list01-saved-views-en-v1' && raw['profile_id'] !== 'list01-saved-views-zh-v1') {
    throw new Error('native row-revisit scope is not a registered LIST-01 profile');
  }
  const chinese = raw['profile_id'] === 'list01-saved-views-zh-v1';
  const expected = chinese
    ? { parent: '偏好设置内容', list: '已保存视图', header: '条目', prefix: '季度回顾 ' }
    : { parent: 'Preferences content', list: 'Saved views', header: 'Entry', prefix: 'Quarterly review ' };
  const target = raw['target'];
  if (!exactKeys(target, ['table_scope', 'conditions'])) throw new Error('native row-revisit target has an invalid shape');
  const rowTarget = target as Record<string, unknown>;
  const checkedTableScope = validateNativeTableScope(rowTarget['table_scope']);
  if (!tableScope || stableJson(checkedTableScope) !== stableJson(tableScope)) {
    throw new Error('native row-revisit table scope must exactly match the Source table scope');
  }
  if (checkedTableScope.scroll_path.length !== 2
    || checkedTableScope.scroll_path[0]?.label !== expected.parent
    || checkedTableScope.scroll_path[1]?.label !== expected.list
    || stableJson(checkedTableScope.column_headers) !== stableJson([expected.header])) {
    throw new Error('native row-revisit table path or header differs from its registered LIST-01 profile');
  }
  const conditions = rowTarget['conditions'];
  if (!Array.isArray(conditions) || conditions.length !== 1 || !exactKeys(conditions[0], ['column_name', 'value'])) {
    throw new Error('native row-revisit target requires one exact public row condition');
  }
  const condition = conditions[0] as Record<string, unknown>;
  const conditionValue = condition['value'];
  if (!exactKeys(conditionValue, ['type', 'value']) || condition['column_name'] !== expected.header
    || (conditionValue as Record<string, unknown>)['type'] !== 'text') {
    throw new Error('native row-revisit row condition has an invalid shape');
  }
  const row = (conditionValue as Record<string, unknown>)['value'];
  if (typeof row !== 'string' || !validateScopeText(row) || !row.startsWith(expected.prefix)
    || !['01', '02', '03', '04', '05'].includes(row.slice(expected.prefix.length))
    || row.length !== expected.prefix.length + 2) {
    throw new Error('native row-revisit row differs from the frozen LIST-01 seed set');
  }
  const revisit = raw['revisit'];
  if (!exactKeys(revisit, ['home', 'away'])) throw new Error('native row-revisit endpoints have an invalid shape');
  const endpointValues = chinese
    ? { homeSemantic: 'page-settings-zh', homeLabel: '设置', awaySemantic: 'page-overview-zh', awayLabel: '概览' }
    : { homeSemantic: 'page-settings', homeLabel: 'Settings', awaySemantic: 'page-overview', awayLabel: 'Overview' };
  const expectedEndpoint = (semantic: string, label: string) => ({
    semantic_target: semantic,
    label,
    group: null,
    role_hint: 'AXRadioButton',
    row: null,
  });
  if (!exactKeys((revisit as Record<string, unknown>)['home'], ['semantic_target', 'label', 'group', 'role_hint', 'row'])
    || !exactKeys((revisit as Record<string, unknown>)['away'], ['semantic_target', 'label', 'group', 'role_hint', 'row'])
    || stableJson((revisit as Record<string, unknown>)['home'])
      !== stableJson(expectedEndpoint(endpointValues.homeSemantic, endpointValues.homeLabel))
    || stableJson((revisit as Record<string, unknown>)['away'])
      !== stableJson(expectedEndpoint(endpointValues.awaySemantic, endpointValues.awayLabel))) {
    throw new Error('native row-revisit endpoints differ from the exact bilingual page-radio pair');
  }
  const normalized: NativeRowRevisitScope = {
    profile_id: raw['profile_id'],
    target: {
      table_scope: checkedTableScope,
      conditions: [{ column_name: expected.header, value: { type: 'text', value: row } }],
    },
    revisit: {
      home: expectedEndpoint(endpointValues.homeSemantic, endpointValues.homeLabel),
      away: expectedEndpoint(endpointValues.awaySemantic, endpointValues.awayLabel),
    },
  };
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_ROW_REVISIT_SCOPE_JSON_BYTES) {
    throw new Error('native row-revisit scope exceeds its 4096-byte Source setting bound');
  }
  return normalized;
}

/** Builds the closed Source-only LIST-01 profile from the trusted frozen profile and public Goal. */
export function rowRevisitScopeForFrozenTask(profile: FrozenTaskProfile, allowedScope: AllowedRowScope): NativeRowRevisitScope {
  if (profile.suite !== 'fixture' || profile.task_id !== 'LIST-01'
    || ![profile.catalog_id, profile.selector, profile.source_freeze_sha256,
      profile.source_request_sha256, profile.goals_sha256].every(value => /^[a-f0-9]{64}$/.test(value))) {
    throw new Error('Source row-revisit scope requires a resolved frozen LIST-01 profile');
  }
  const candidates = [false, true].map(chinese => ({
    chinese,
    scope: expectedFrozenList01Scope(profile.seed, chinese),
  })).filter(candidate => stableJson(allowedScope) === stableJson(candidate.scope));
  if (candidates.length !== 1) {
    throw new Error('Source row-revisit scope differs from the seed-bound frozen LIST-01 Goal');
  }
  const { chinese, scope } = candidates[0]!;
  return validateNativeRowRevisitScope({
    profile_id: chinese ? 'list01-saved-views-zh-v1' : 'list01-saved-views-en-v1',
    target: scope.target,
    revisit: chinese
      ? {
        home: { semantic_target: 'page-settings-zh', label: '设置', group: null, role_hint: 'AXRadioButton', row: null },
        away: { semantic_target: 'page-overview-zh', label: '概览', group: null, role_hint: 'AXRadioButton', row: null },
      }
      : {
        home: { semantic_target: 'page-settings', label: 'Settings', group: null, role_hint: 'AXRadioButton', row: null },
        away: { semantic_target: 'page-overview', label: 'Overview', group: null, role_hint: 'AXRadioButton', row: null },
      },
  }, scope.target.table_scope);
}

export interface NativeSourceOptions {
  helperPath: string;
  bundleId: string;
  pid?: number;
  /** Optional passive guard executable; this does not enable native input. */
  guardHelperPath?: string;
  /** Set only by a trusted, explicit authorization for this process/window. */
  authorizedWindowId?: string;
  /** Trusted Main-only kernel birth stamp for a scoped window authorization. */
  authorizedProcessIdentity?: KernelProcessIdentity;
  /** Fixed Source-only read policy; it grants no Device or Host window authority. */
  sourceReadWindowId?: string;
  /** Initial bounded read scope for a registered Native Source watch. */
  tableScope?: RowTableScope;
  /** Source-only LIST-04 popup census ceiling, derived from a resolved frozen row-edit profile. */
  rowPopupScope?: NativeRowPopupEditScope;
  /** Source-only LIST-01 page-radio census ceiling, derived from its frozen profile and public Goal. */
  rowRevisitScope?: NativeRowRevisitScope;
  /** Source-only MODAL observation ceiling, derived from a resolved frozen profile. */
  modalScope?: AllowedModalScope;
  /** Fixed parent window for the modal watch; it never grants Device authority. */
  modalParentWindowId?: string;
  /** Fixed Source-only background AX target. It does not imply global focus or input authority. */
  backgroundWindowId?: string;
  /** Main-only, separately consented BackgroundAx window grant. */
  authorizedBackgroundWindowId?: string;
  /** Deterministic planner for the explicitly owned Guard/MVP fixtures; never a live model fallback. */
  referencePlanner?: boolean;
}

/** Validate before the supervisor starts any child process or allocates a session. */
export function validateNativeSource(options: NativeSourceOptions): NativeSourceOptions {
  if (typeof options.helperPath !== 'string' || !isAbsolute(options.helperPath)) {
    throw new Error('native source helper must have an absolute path');
  }
  if (!existsSync(options.helperPath) || !statSync(options.helperPath).isFile()) {
    throw new Error(`native source helper was not found at ${options.helperPath}`);
  }
  if (options.guardHelperPath !== undefined && (!isAbsolute(options.guardHelperPath)
    || !existsSync(options.guardHelperPath) || !statSync(options.guardHelperPath).isFile())) {
    throw new Error('native device guard requires an absolute executable file path');
  }
  if (typeof options.bundleId !== 'string' || !options.bundleId.trim()
    || Buffer.byteLength(options.bundleId, 'utf8') > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(options.bundleId)) {
    throw new Error('native source requires a target bundle ID');
  }
  if (options.pid !== undefined && (!Number.isSafeInteger(options.pid) || options.pid <= 0 || options.pid > 0xffff_ffff)) {
    throw new Error('native source target PID must be a positive integer in the u32 range');
  }
  const bundleId = options.bundleId.trim();
  const registeredReadTarget = options.pid !== undefined && Number.isSafeInteger(options.pid)
    && options.pid > 0 && options.pid <= REGISTERED_PROCESS_MAX
    && REGISTERED_READ_BUNDLES.has(bundleId);
  if (options.authorizedWindowId !== undefined
    && (!isRegisteredWindowId(options.authorizedWindowId) || !registeredReadTarget)) {
    throw new Error('native editing requires a registered fixed process and window');
  }
  if (options.sourceReadWindowId !== undefined
    && (!isRegisteredWindowId(options.sourceReadWindowId) || !registeredReadTarget)) {
    throw new Error('Source read policy requires a registered fixed process and window');
  }
  if (options.sourceReadWindowId !== undefined && options.authorizedWindowId !== undefined
    && options.sourceReadWindowId !== options.authorizedWindowId) {
    throw new Error('Source read and authorized windows must match');
  }
  if (options.backgroundWindowId !== undefined
    && (!isRegisteredWindowId(options.backgroundWindowId) || !registeredReadTarget)) {
    throw new Error('Background AX read policy requires a registered fixed process and window');
  }
  if (options.backgroundWindowId !== undefined
    && (options.sourceReadWindowId !== undefined || options.tableScope !== undefined
      || options.authorizedWindowId !== undefined)) {
    throw new Error('Background AX read policy cannot be mixed with foreground text, table, or fixture policy');
  }
  if (options.authorizedBackgroundWindowId !== undefined
    && (!isRegisteredWindowId(options.authorizedBackgroundWindowId) || !registeredReadTarget
      || options.backgroundWindowId !== options.authorizedBackgroundWindowId
      || options.authorizedWindowId !== undefined)) {
    throw new Error('Background AX authorization requires its exact fixed Source process and window');
  }
  if (options.authorizedProcessIdentity !== undefined) {
    const identity = options.authorizedProcessIdentity;
    const authorizedWindowId = options.authorizedWindowId ?? options.authorizedBackgroundWindowId;
    if (authorizedWindowId === undefined || options.pid === undefined || !registeredReadTarget
      || !exactKeys(identity, ['pid', 'start_seconds', 'start_micros'])
      || !Number.isSafeInteger(identity['pid']) || identity['pid'] !== options.pid
      || !Number.isSafeInteger(identity['start_seconds']) || identity['start_seconds'] <= 0
      || !Number.isSafeInteger(identity['start_micros']) || identity['start_micros'] < 0 || identity['start_micros'] > 999_999) {
      throw new Error('authorized native process identity requires its fixed process/window and a valid kernel start stamp');
    }
  }
  if (options.authorizedBackgroundWindowId !== undefined && options.authorizedProcessIdentity === undefined) {
    throw new Error('Background AX authorization requires the exact kernel process start stamp');
  }
  const tableScope = options.tableScope === undefined ? undefined : validateNativeTableScope(options.tableScope);
  if (tableScope !== undefined && options.sourceReadWindowId === undefined) {
    throw new Error('native table scope requires a Source-only fixed window read policy');
  }
  const rowPopupScope = options.rowPopupScope === undefined
    ? undefined : validateNativeRowPopupScope(options.rowPopupScope, tableScope);
  const rowRevisitScope = options.rowRevisitScope === undefined
    ? undefined : validateNativeRowRevisitScope(options.rowRevisitScope, tableScope);
  if (rowPopupScope !== undefined && (bundleId !== 'com.lingxi.computer-user.mvp-fixture'
    || !registeredReadTarget || options.sourceReadWindowId === undefined || tableScope === undefined
    || options.backgroundWindowId !== undefined || rowRevisitScope !== undefined)) {
    throw new Error('native row-popup scope requires the fixed foreground Interaction Fixture Source read policy');
  }
  if (rowRevisitScope !== undefined && (bundleId !== 'com.lingxi.computer-user.mvp-fixture'
    || !registeredReadTarget || options.sourceReadWindowId === undefined || tableScope === undefined
    || options.backgroundWindowId !== undefined || options.authorizedBackgroundWindowId !== undefined
    || options.referencePlanner === true || options.modalScope !== undefined || options.rowPopupScope !== undefined)) {
    throw new Error('native row-revisit scope requires the fixed foreground Interaction Fixture Source read policy');
  }
  const modalScope = options.modalScope === undefined ? undefined : validateNativeModalScope(options.modalScope);
  const modalParentWindowId = options.modalParentWindowId;
  if ((modalScope === undefined) !== (modalParentWindowId === undefined)) {
    throw new Error('native modal scope and fixed parent window must be configured together');
  }
  const fixedModalParent = options.sourceReadWindowId ?? options.authorizedWindowId;
  if (modalScope !== undefined && (bundleId !== 'com.lingxi.computer-user.mvp-fixture'
    || !registeredReadTarget || !isRegisteredWindowId(modalParentWindowId)
    || fixedModalParent !== modalParentWindowId
    || (options.authorizedWindowId !== undefined && options.authorizedWindowId !== modalParentWindowId)
    || options.tableScope !== undefined || options.rowPopupScope !== undefined || options.rowRevisitScope !== undefined
    || options.backgroundWindowId !== undefined || options.authorizedBackgroundWindowId !== undefined
    || options.referencePlanner === true)) {
    throw new Error('native modal scope requires one fixed foreground Interaction Fixture Source window');
  }
  if (options.referencePlanner !== undefined && typeof options.referencePlanner !== 'boolean') throw new Error('native reference planner must be a boolean');
  if (options.referencePlanner && !REFERENCE_PLANNER_BUNDLES.has(bundleId)) {
    throw new Error('the native reference planner is restricted to registered owned fixtures');
  }
  if (options.backgroundWindowId !== undefined && options.referencePlanner === true
    && !BACKGROUND_REFERENCE_PLANNER_BUNDLES.has(bundleId)) {
    throw new Error('Background AX reference planning is restricted to the registered Guard fixture');
  }
  return { ...options, bundleId, ...(tableScope === undefined ? {} : { tableScope }),
    ...(rowPopupScope === undefined ? {} : { rowPopupScope }),
    ...(rowRevisitScope === undefined ? {} : { rowRevisitScope }),
    ...(modalScope === undefined ? {} : { modalScope, sourceReadWindowId: modalParentWindowId }) };
}

/** Only Source receives the read-only window policy and initial table scope. */
export function nativeSourceReadSettings(options: NativeSourceOptions): Record<string, string> {
  if (options.rowRevisitScope !== undefined) {
    validateNativeRowRevisitScope(options.rowRevisitScope, options.tableScope);
    if (options.bundleId !== 'com.lingxi.computer-user.mvp-fixture'
      || options.pid === undefined || !Number.isSafeInteger(options.pid) || options.pid <= 0
      || options.pid > REGISTERED_PROCESS_MAX || options.sourceReadWindowId === undefined
      || !isRegisteredWindowId(options.sourceReadWindowId)
      || (options.authorizedWindowId !== undefined && options.authorizedWindowId !== options.sourceReadWindowId)
      || options.rowPopupScope !== undefined || options.modalScope !== undefined || options.modalParentWindowId !== undefined
      || options.backgroundWindowId !== undefined || options.authorizedBackgroundWindowId !== undefined
      || options.referencePlanner === true) {
      throw new Error('native row-revisit settings require the exact fixed foreground LIST-01 Source read policy');
    }
  }
  if (options.modalScope !== undefined || options.modalParentWindowId !== undefined) {
    const fixedParent = options.sourceReadWindowId ?? options.authorizedWindowId;
    if (options.modalScope === undefined || !isRegisteredWindowId(options.modalParentWindowId)
      || fixedParent !== options.modalParentWindowId
      || (options.authorizedWindowId !== undefined && options.authorizedWindowId !== options.modalParentWindowId)
      || options.bundleId !== 'com.lingxi.computer-user.mvp-fixture'
      || options.pid === undefined || !Number.isSafeInteger(options.pid) || options.pid <= 0 || options.pid > REGISTERED_PROCESS_MAX
      || options.tableScope !== undefined || options.rowPopupScope !== undefined || options.rowRevisitScope !== undefined || options.backgroundWindowId !== undefined
      || options.authorizedBackgroundWindowId !== undefined || options.referencePlanner === true) {
      throw new Error('native modal settings require the exact fixed foreground modal observation scope');
    }
    const scope = validateNativeModalScope(options.modalScope);
    return {
      native_modal_scope: JSON.stringify(scope),
      native_modal_parent_window_id: options.modalParentWindowId,
    };
  }
  if (options.backgroundWindowId !== undefined) {
    const identity = options.authorizedBackgroundWindowId !== undefined ? options.authorizedProcessIdentity : undefined;
    return {
      native_background_window_id: options.backgroundWindowId,
      ...(identity ? {
        native_target_process_start_seconds: String(identity.start_seconds),
        native_target_process_start_micros: String(identity.start_micros),
      } : {}),
    };
  }
  const readWindowId = options.sourceReadWindowId ?? options.authorizedWindowId;
  const tableScope = options.tableScope === undefined ? undefined : validateNativeTableScope(options.tableScope);
  const rowPopupScope = options.rowPopupScope === undefined
    ? undefined : validateNativeRowPopupScope(options.rowPopupScope, tableScope);
  const rowRevisitScope = options.rowRevisitScope === undefined
    ? undefined : validateNativeRowRevisitScope(options.rowRevisitScope, tableScope);
  if (rowPopupScope !== undefined && rowRevisitScope !== undefined) {
    throw new Error('native LIST-01 and LIST-04 scopes cannot be combined');
  }
  return {
    ...(readWindowId ? { native_text_policy: 'registered_editor', native_text_window_id: readWindowId } : {}),
    ...(tableScope ? { native_table_scope: JSON.stringify(tableScope) } : {}),
    ...(rowPopupScope ? { native_row_popup_scope: JSON.stringify(rowPopupScope) } : {}),
    ...(rowRevisitScope ? { native_row_revisit_scope: JSON.stringify(rowRevisitScope) } : {}),
  };
}

/** Native observation is an explicit configuration; the default remains the fixture. */
export function nativeSourceFromEnvironment(env: NodeJS.ProcessEnv, binaries: Binaries): NativeSourceOptions | undefined {
  const backend = env['CU_SOURCE_BACKEND'];
  if (!backend || backend === 'fixture') return undefined;
  if (backend !== 'native') throw new Error(`unsupported source backend: ${backend}`);
  const bundleId = env['CU_TARGET_BUNDLE_ID'];
  if (!bundleId?.trim()) throw new Error('CU_SOURCE_BACKEND=native requires CU_TARGET_BUNDLE_ID');
  const pid = env['CU_TARGET_PID'];
  const sourceReadWindowId = env['CU_SOURCE_READ_WINDOW_ID'];
  const backgroundWindowId = env['CU_SOURCE_BACKGROUND_WINDOW_ID'];
  const encodedTableScope = env['CU_SOURCE_TABLE_SCOPE'];
  return validateNativeSource({
    helperPath: env['CU_NATIVE_SOURCE_HELPER'] ?? resolve(dirname(binaries.source), 'cu-macos-source'),
    bundleId,
    ...(env['CU_NATIVE_REFERENCE_PLANNER'] === '1' ? { referencePlanner: true } : {}),
    ...(env['CU_NATIVE_DEVICE_GUARD'] ? { guardHelperPath: env['CU_NATIVE_DEVICE_GUARD'] } : {}),
    ...(pid === undefined ? {} : { pid: pid.trim() ? Number(pid) : Number.NaN }),
    ...(sourceReadWindowId === undefined ? {} : { sourceReadWindowId }),
    ...(backgroundWindowId === undefined ? {} : { backgroundWindowId }),
    ...(encodedTableScope === undefined ? {} : { tableScope: parseTableScopeEnvironment(encodedTableScope) }),
  });
}
