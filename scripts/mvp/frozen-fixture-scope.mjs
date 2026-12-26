import assert from 'node:assert/strict';
import { fixtureTaskIds } from './business-results.mjs';

const FIXTURE_APPLICATION_NAME = 'Interaction Fixture';
const FIXTURE_BUNDLE_ID = 'com.lingxi.computer-user.mvp-fixture';

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function exactKeys(value, keys, label) {
  assert.ok(record(value), `${label} must be an object`);
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), `${label} has an unexpected shape`);
}

function nonemptyText(value, label, maximumBytes = 256) {
  assert.equal(typeof value, 'string', `${label} must be text`);
  assert.ok(value.trim() && Buffer.byteLength(value, 'utf8') <= maximumBytes, `${label} is empty or too long`);
}

export function fixtureScopeFamilyForTaskId(taskId) {
  if (/^SET-0[1-6]$/.test(taskId)) return 'control';
  if (/^FORM-0[1-7]$/.test(taskId)) return 'form';
  if (taskId === 'LIST-01' || taskId === 'LIST-02' || taskId === 'LIST-03') return 'list';
  if (/^MODAL-0[1-3]$/.test(taskId)) return 'modal';
  return null;
}

function validateModalProfileScope(scope, taskId, seed) {
  assert.ok(/^MODAL-0[1-3]$/.test(taskId), `fixture modal scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'modal seed is outside the frozen set');
  exactKeys(scope, ['application', 'targets', 'no_unrelated_controls'], 'fixture modal profile scope');
  nonemptyText(scope.application, 'modal application');
  assert.equal(scope.no_unrelated_controls, true, 'modal scope must prohibit unrelated controls');
  assert.ok(Array.isArray(scope.targets) && scope.targets.length === 1, 'modal scope must name exactly one action');

  const target = scope.targets[0];
  const taskIndex = fixtureTaskIds.indexOf(taskId);
  assert.ok(taskIndex >= 0, 'modal task is outside the frozen identity set');
  const chinese = (taskIndex + seed - 1) % 2 === 1;
  const localized = taskId === 'MODAL-01'
    ? { keys: ['background', 'control', 'modal'], kind: 'dismiss_notice', modal: chinese ? '会话提示' : 'Session notice',
      control: chinese ? '继续' : 'Continue', background: 'unchanged' }
    : taskId === 'MODAL-02'
      ? { keys: ['control', 'desired', 'modal'], kind: 'set_reminder_category', modal: chinese ? '创建提醒' : 'Create reminder',
        control: chinese ? '提醒类别' : 'Reminder category', desired: chinese
          ? (seed % 2 ? '个人' : '工作') : (seed % 2 ? 'Personal' : 'Work') }
      : { keys: ['background', 'control', 'modal'], kind: 'keep_preferences', modal: chinese ? '确认偏好设置' : 'Confirm preferences',
        control: chinese ? '保留当前选择' : 'Keep current selection', background: 'read_only' };
  exactKeys(target, localized.keys, 'fixture modal public profile');
  for (const [key, value] of Object.entries(target)) nonemptyText(value, `modal ${key}`);
  assert.equal(target.modal, localized.modal, 'modal label differs from its frozen language and task');
  assert.equal(target.control, localized.control, 'modal action/control differs from its frozen language and task');
  if ('background' in localized) {
    assert.equal(target.background, localized.background, 'modal background policy differs from its frozen task');
  }
  if ('desired' in localized) {
    assert.equal(target.desired, localized.desired, 'modal desired choice differs from its frozen locale and seed');
  }
  return { application: scope.application, ...localized };
}

/** Projects a frozen modal task's public modal/action only; reset state and evaluator truth are not inputs. */
export function projectFixtureModalScope(scope, taskId, seed) {
  const profile = validateModalProfileScope(scope, taskId, seed);
  if (profile.kind === 'dismiss_notice') {
    return {
      kind: profile.kind,
      application: profile.application,
      modal: profile.modal,
      control: profile.control,
      background: profile.background,
      no_unrelated_controls: true,
    };
  }
  if (profile.kind === 'set_reminder_category') {
    return {
      kind: profile.kind,
      application: profile.application,
      modal: profile.modal,
      control: profile.control,
      desired: profile.desired,
      no_unrelated_controls: true,
    };
  }
  return {
    kind: profile.kind,
    application: profile.application,
    modal: profile.modal,
    control: profile.control,
    background: profile.background,
    no_unrelated_controls: true,
  };
}

/** Validates the goal-only modal DTO consumed by Main and the product driver. */
export function validateFixtureAllowedModalScope(scope, taskId, seed) {
  assert.ok(/^MODAL-0[1-3]$/.test(taskId), `fixture modal DTO is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'modal seed is outside the frozen set');
  const taskIndex = fixtureTaskIds.indexOf(taskId);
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
  for (const key of ['application', 'modal', 'control']) nonemptyText(scope[key], `modal ${key}`);
  assert.equal(scope.kind, expected.kind, 'modal action kind differs from its frozen task');
  assert.equal(scope.application, FIXTURE_APPLICATION_NAME, 'modal application differs from the fixture');
  assert.equal(scope.modal, expected.modal, 'modal label differs from its frozen language and task');
  assert.equal(scope.control, expected.control, 'modal action/control differs from its frozen language and task');
  assert.equal(scope.no_unrelated_controls, true, 'modal scope must prohibit unrelated controls');
  if ('background' in expected) assert.equal(scope.background, expected.background, 'modal background policy differs');
  if ('desired' in expected) {
    nonemptyText(scope.desired, 'modal desired choice');
    assert.equal(scope.desired, expected.desired, 'modal desired choice differs from its frozen locale and seed');
  }
  return scope;
}

function validateListProfileScope(scope, taskId, seed) {
  assert.equal(taskId, 'LIST-01', `fixture row scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-01 seed is outside the frozen set');
  exactKeys(scope, ['application', 'targets', 'no_unrelated_controls'], 'fixture allowed row profile scope');
  nonemptyText(scope.application, 'allowed application');
  assert.equal(scope.no_unrelated_controls, true, 'fixture row profile scope must prohibit unrelated controls');
  assert.ok(Array.isArray(scope.targets) && scope.targets.length === 1, 'fixture row profile scope must name one row');
  const target = scope.targets[0];
  exactKeys(target, ['list', 'target'], 'fixture public row profile');
  nonemptyText(target.list, 'fixture list container');
  nonemptyText(target.target, 'fixture public row label');
  const suffix = String(seed).padStart(2, '0');
  const localized = target.list === 'Saved views'
    ? { parent: 'Preferences content', header: 'Entry', target: `Quarterly review ${suffix}` }
    : target.list === '已保存视图'
      ? { parent: '偏好设置内容', header: '条目', target: `季度回顾 ${suffix}` }
      : null;
  assert.ok(localized, 'LIST-01 container label is not one of the frozen locales');
  assert.equal(target.target, localized.target, 'LIST-01 row label does not match its locale and seed');
  return {
    application: scope.application,
    parent: localized.parent,
    list: target.list,
    header: localized.header,
    rowLabel: localized.target,
  };
}

function validateList02ProfileScope(scope, taskId, seed) {
  assert.equal(taskId, 'LIST-02', `fixture row scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-02 seed is outside the frozen set');
  exactKeys(scope, ['application', 'targets', 'no_unrelated_controls'], 'fixture allowed row profile scope');
  nonemptyText(scope.application, 'allowed application');
  assert.equal(scope.no_unrelated_controls, true, 'fixture row profile scope must prohibit unrelated controls');
  assert.ok(Array.isArray(scope.targets) && scope.targets.length === 1, 'fixture row profile scope must name one row');
  const target = scope.targets[0];
  exactKeys(target, ['context', 'list', 'owner', 'status', 'target'], 'LIST-02 public row profile');
  nonemptyText(target.list, 'fixture list container');
  nonemptyText(target.target, 'fixture row name');
  nonemptyText(target.owner, 'fixture row owner');
  nonemptyText(target.status, 'fixture row status');
  nonemptyText(target.context, 'fixture row context');
  const chinese = target.list === '项目';
  assert.ok(chinese || target.list === 'Projects', 'LIST-02 container label is not one of the frozen locales');
  const localized = chinese ? {
    parent: '偏好设置内容', list: '项目', nameHeader: '名称', ownerHeader: '负责人', statusHeader: '状态',
    name: '每周报告', context: '负责人和状态',
  } : {
    parent: 'Preferences content', list: 'Projects', nameHeader: 'Name', ownerHeader: 'Owner', statusHeader: 'Status',
    name: 'Weekly report', context: 'Owner and status',
  };
  const owner = seed % 2 ? 'Mina' : 'Omar';
  const status = seed % 2 ? (chinese ? '审核' : 'Review') : (chinese ? '草稿' : 'Draft');
  assert.equal(target.target, localized.name, 'LIST-02 row name differs from its locale');
  assert.equal(target.owner, owner, 'LIST-02 row owner differs from the frozen seed');
  assert.equal(target.status, status, 'LIST-02 row status differs from its locale and seed');
  assert.equal(target.context, localized.context, 'LIST-02 row context differs from its locale');
  return { application: scope.application, ...localized, owner, status };
}

function validateList03ProfileScope(scope, taskId, seed) {
  assert.equal(taskId, 'LIST-03', `fixture row scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-03 seed is outside the frozen set');
  exactKeys(scope, ['application', 'targets', 'no_unrelated_controls'], 'LIST-03 fixture allowed scope');
  nonemptyText(scope.application, 'allowed application');
  assert.equal(scope.no_unrelated_controls, true, 'LIST-03 fixture row scope must prohibit unrelated controls');
  assert.ok(Array.isArray(scope.targets) && scope.targets.length === 1, 'LIST-03 fixture row scope must name one row');
  const target = scope.targets[0];
  exactKeys(target, ['list', 'target'], 'LIST-03 public row profile');
  const chinese = target.list === '归档';
  const localized = chinese ? {
    parent: '偏好设置内容', list: '归档', header: '归档项目', rowLabel: `已归档项目 ${100 + seed}`,
  } : target.list === 'Archive' ? {
    parent: 'Preferences content', list: 'Archive', header: 'Archive item', rowLabel: `Archived item ${100 + seed}`,
  } : null;
  assert.ok(localized, 'LIST-03 container label is not one of the frozen locales');
  assert.equal(target.target, localized.rowLabel, 'LIST-03 row label does not match its locale and seed');
  return { application: scope.application, ...localized };
}

function validateList04ProfileScope(scope, taskId, seed) {
  assert.equal(taskId, 'LIST-04', `fixture row-edit scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-04 seed is outside the frozen set');
  exactKeys(scope, ['application', 'targets', 'no_unrelated_controls'], 'LIST-04 fixture allowed scope');
  nonemptyText(scope.application, 'allowed application');
  assert.equal(scope.no_unrelated_controls, true, 'LIST-04 scope must prohibit unrelated controls');
  assert.ok(Array.isArray(scope.targets) && scope.targets.length === 1, 'LIST-04 scope must name one public row');
  const target = scope.targets[0];
  exactKeys(target, ['desired', 'editor', 'list', 'target'], 'LIST-04 public row-edit profile');
  for (const [key, value] of Object.entries(target)) nonemptyText(value, `LIST-04 ${key}`, 2048);
  const suffix = String(seed).padStart(2, '0');
  const chinese = seed % 2 === 0;
  const localized = chinese ? (target.list === '记录'
    ? { parent: '偏好设置内容', list: '记录', recordHeader: '记录', statusHeader: '状态', updatedHeader: '更新时间',
      record: `北区团队记录 ${suffix}`, editor: '状态', desired: '已审核' }
    : null) : (target.list === 'Records'
    ? { parent: 'Preferences content', list: 'Records', recordHeader: 'Record', statusHeader: 'Status', updatedHeader: 'Updated',
      record: `North team record ${suffix}`, editor: 'Status', desired: 'Reviewed' }
    : null);
  assert.ok(localized, 'LIST-04 Records container label is not one of the frozen locales');
  assert.equal(target.target, localized.record, 'LIST-04 row label differs from its locale and seed');
  assert.equal(target.editor, localized.editor, 'LIST-04 editor column differs from its locale');
  assert.equal(target.desired, localized.desired, 'LIST-04 requested value differs from its locale');
  return { application: scope.application, ...localized };
}

/** Projects only the public LIST-01 profile scope; objective and reset/truth data are never inputs. */
export function projectFixtureListRowScope(scope, taskId, seed) {
  const profile = validateListProfileScope(scope, taskId, seed);
  const header = profile.header;
  return {
    application: profile.application,
    target: {
      table_scope: {
        scroll_path: [
          { role: 'ax_scroll_area', label: profile.parent },
          { role: 'ax_scroll_area', label: profile.list },
        ],
        column_headers: [header],
      },
      conditions: [{ column_name: header, value: { type: 'text', value: profile.rowLabel } }],
    },
    no_unrelated_rows: true,
  };
}

/** Projects only the public LIST-02 profile scope; objective and reset/truth data are never inputs. */
export function projectFixtureList02RowScope(scope, taskId, seed) {
  const profile = validateList02ProfileScope(scope, taskId, seed);
  return {
    application: profile.application,
    target: {
      table_scope: {
        scroll_path: [
          { role: 'ax_scroll_area', label: profile.parent },
          { role: 'ax_scroll_area', label: profile.list },
        ],
        column_headers: [profile.nameHeader, profile.ownerHeader, profile.statusHeader],
      },
      conditions: [
        { column_name: profile.nameHeader, value: { type: 'text', value: profile.name } },
        { column_name: profile.ownerHeader, value: { type: 'text', value: profile.owner } },
        { column_name: profile.statusHeader, value: { type: 'text', value: profile.status } },
      ],
    },
    no_unrelated_rows: true,
  };
}

/** Projects only the public LIST-03 profile scope; objective and reset/truth data are never inputs. */
export function projectFixtureList03RowScope(scope, taskId, seed) {
  const profile = validateList03ProfileScope(scope, taskId, seed);
  return {
    application: profile.application,
    target: {
      table_scope: {
        scroll_path: [
          { role: 'ax_scroll_area', label: profile.parent },
          { role: 'ax_scroll_area', label: profile.list },
        ],
        column_headers: [profile.header],
      },
      conditions: [{ column_name: profile.header, value: { type: 'text', value: profile.rowLabel } }],
    },
    no_unrelated_rows: true,
  };
}

/** Projects only LIST-04's public row-edit scope; initial state and evaluator truth are not inputs. */
export function projectFixtureList04RowEditScope(scope, taskId, seed) {
  const profile = validateList04ProfileScope(scope, taskId, seed);
  return {
    application: profile.application,
    target: {
      table_scope: {
        scroll_path: [
          { role: 'ax_scroll_area', label: profile.parent },
          { role: 'ax_scroll_area', label: profile.list },
        ],
        column_headers: [profile.recordHeader, profile.statusHeader, profile.updatedHeader],
      },
      conditions: [{ column_name: profile.recordHeader, value: { type: 'text', value: profile.record } }],
    },
    editor: profile.editor,
    desired: profile.desired,
    no_unrelated_rows: true,
    no_unrelated_controls: true,
  };
}

export function validateFixtureAllowedScope(scope, taskId, seed) {
  const family = fixtureScopeFamilyForTaskId(taskId);
  assert.ok(family, `fixture scope is unsupported for ${String(taskId)}`);
  if (family === 'modal') {
    validateModalProfileScope(scope, taskId, seed);
    return { family, target: scope.targets[0] };
  }
  if (family === 'list') {
    const profile = taskId === 'LIST-01'
      ? validateListProfileScope(scope, taskId, seed)
      : taskId === 'LIST-02'
        ? validateList02ProfileScope(scope, taskId, seed)
        : taskId === 'LIST-03'
          ? validateList03ProfileScope(scope, taskId, seed)
          : validateList04ProfileScope(scope, taskId, seed);
    assert.equal(profile.application, FIXTURE_APPLICATION_NAME, 'fixture allowed application differs');
    return { family, target: scope.targets[0] };
  }
  exactKeys(scope, ['application', 'targets', 'no_unrelated_controls'], 'fixture allowed scope');
  nonemptyText(scope.application, 'allowed application');
  assert.equal(scope.application, FIXTURE_APPLICATION_NAME, 'fixture allowed application differs');
  assert.equal(scope.no_unrelated_controls, true, 'fixture scope must prohibit unrelated controls');
  assert.ok(Array.isArray(scope.targets) && scope.targets.length === 1, 'fixture scope must name one primary target');

  const target = scope.targets[0];
  const targetKeys = family === 'form' ? ['control', 'form']
    : taskId === 'SET-06' ? ['control', 'disambiguator', 'group'] : ['control', 'group'];
  exactKeys(target, targetKeys, 'fixture primary target');
  nonemptyText(target.control, 'fixture primary control');
  nonemptyText(family === 'form' ? target.form : target.group, family === 'form' ? 'fixture form' : 'fixture control group');
  if (taskId === 'SET-06') assert.equal(target.disambiguator, target.group, 'fixture disambiguator must equal its group');
  return { family, target };
}

export function validateFixtureAllowedRowScope(scope, taskId, seed) {
  if (taskId === 'LIST-01') return validateFixtureListRowScope(scope, taskId, seed);
  if (taskId === 'LIST-02') return validateFixtureList02RowScope(scope, taskId, seed);
  if (taskId === 'LIST-03') return validateFixtureList03RowScope(scope, taskId, seed);
  assert.fail(`fixture row scope is unsupported for ${String(taskId)}`);
}

/** Returns an independent verifier expectation; this is never part of model input. */
export function frozenFixtureRowPlanExpectation(taskId, allowedRowScope, seed) {
  if (taskId !== 'LIST-03') return null;
  const rowScope = validateFixtureList03RowScope(allowedRowScope, taskId, seed);
  const chinese = rowScope.target.table_scope.scroll_path[1].label === '归档';
  const container = chinese ? 'scroll-archive-zh' : 'scroll-archive';
  const scroll = { container, direction: 'down', pixels: 120, max_actions: 16 };
  const rowTarget = 'archive-row';
  return {
    budget: { max_attempts: 4, max_recoveries: 0, max_replans: 0 },
    plan: {
      subgoals: [
        { id: 'search', skill: 'ui.scroll_to', target: rowTarget, scroll, has_select: false },
        { id: 'select', skill: 'ui.select_row', target: rowTarget, scroll: null, has_select: false },
        { id: 'revisit', skill: 'ui.revisit', target: rowTarget, scroll: null, has_select: false },
        { id: 'restore-view', skill: 'ui.scroll_to', target: rowTarget, scroll, has_select: false },
      ],
      dependencies: [
        { before: 'search', after: 'select' },
        { before: 'select', after: 'revisit' },
        { before: 'revisit', after: 'restore-view' },
      ],
      recovery_count: 0,
    },
  };
}

export function validateFixtureGoalPrompt(goal, taskId, expectedRowScope, seed) {
  assert.ok(record(goal), 'Goal confirmation detail is missing');
  if (taskId === 'LIST-01') {
    const rowScope = validateFixtureListRowScope(expectedRowScope, taskId, seed);
    const target = rowScope.target;
    const rowLabel = target.conditions[0].value.value;
    assert.equal(goal.app, FIXTURE_BUNDLE_ID, 'Goal confirmation application is not the exact registered fixture bundle');
    assert.equal(goal.target_label, rowLabel, 'Goal confirmation row label differs from its scope');
    assert.equal(goal.group ?? null, null, 'row Goal must not carry a control-group scope');
    assert.deepEqual(goal.row, target, 'Goal confirmation row table scope or conditions differ from frozen scope');
    assert.ok(goal.allowed_scope === null || goal.allowed_scope === undefined, 'row Goal must not carry a control scope');
    assert.deepEqual(goal.desired, { type: 'bool', value: true }, 'LIST-01 must ask to open the exact row');
    assert.equal(goal.confirmation_scope, 'ui_revisit', 'LIST-01 must require UI revisit confirmation');
    assert.equal(goal.max_effect_class, 'navigation', 'LIST-01 effect ceiling must remain navigation');
    return { family: 'list', allowed_row_scope: rowScope, target: target.conditions[0], row: target };
  }
  if (taskId === 'LIST-02') {
    const rowScope = validateFixtureList02RowScope(expectedRowScope, taskId, seed);
    const target = rowScope.target;
    const rowName = target.conditions[0].value.value;
    assert.equal(goal.app, FIXTURE_BUNDLE_ID, 'Goal confirmation application is not the exact registered fixture bundle');
    assert.equal(goal.target_label, rowName, 'Goal confirmation row label differs from its scope');
    assert.equal(goal.group ?? null, null, 'row Goal must not carry a control-group scope');
    assert.deepEqual(goal.row, target, 'Goal confirmation row table scope or conditions differ from frozen scope');
    assert.ok(goal.allowed_scope === null || goal.allowed_scope === undefined, 'row Goal must not carry a control scope');
    assert.deepEqual(goal.desired, { type: 'bool', value: true }, 'LIST-02 must ask to open the exact row');
    assert.equal(goal.confirmation_scope, 'ui_revisit', 'LIST-02 must require UI revisit confirmation');
    assert.equal(goal.max_effect_class, 'navigation', 'LIST-02 effect ceiling must remain navigation');
    return { family: 'list', allowed_row_scope: rowScope, target: target.conditions[0], row: target };
  }
  if (taskId === 'LIST-03') {
    const rowScope = validateFixtureList03RowScope(expectedRowScope, taskId, seed);
    const target = rowScope.target;
    const rowLabel = target.conditions[0].value.value;
    assert.equal(goal.app, FIXTURE_BUNDLE_ID, 'Goal confirmation application is not the exact registered fixture bundle');
    assert.equal(goal.target_label, rowLabel, 'Goal confirmation row label differs from its scope');
    assert.equal(goal.group ?? null, null, 'row Goal must not carry a control-group scope');
    assert.deepEqual(goal.row, target, 'Goal confirmation row table scope or conditions differ from frozen scope');
    assert.ok(goal.allowed_scope === null || goal.allowed_scope === undefined, 'row Goal must not carry a control scope');
    assert.deepEqual(goal.desired, { type: 'bool', value: true }, 'LIST-03 must ask to select the exact row');
    assert.equal(goal.confirmation_scope, 'ui_revisit', 'LIST-03 must require UI revisit confirmation');
    assert.equal(goal.max_effect_class, 'navigation', 'LIST-03 effect ceiling must remain navigation');
    return { family: 'list', allowed_row_scope: rowScope, target: target.conditions[0], row: target };
  }
  const allowedScope = normalizeFixtureGoalScopeWire(goal.allowed_scope, taskId);
  const target = allowedScope.targets[0];
  assert.equal(goal.app, FIXTURE_BUNDLE_ID, 'Goal confirmation application is not the exact registered fixture bundle');
  assert.equal(goal.target_label, target.control, 'Goal confirmation primary control differs from its scope');
  return {
    family: fixtureScopeFamilyForTaskId(taskId),
    allowed_scope: allowedScope,
    allowed_scope_wire: goal.allowed_scope,
    target,
  };
}

export function fixtureGoalConfirmationMatchesRequest(confirmation, taskId, expectedScope, seed) {
  try {
    if (taskId === 'LIST-01' || taskId === 'LIST-02' || taskId === 'LIST-03') {
      const prompt = validateFixtureGoalPrompt({
        app: confirmation?.application,
        target_label: confirmation?.target_label,
        group: confirmation?.group,
        row: confirmation?.row,
        allowed_scope: confirmation?.allowed_scope,
        desired: confirmation?.desired,
        confirmation_scope: confirmation?.confirmation_scope,
        max_effect_class: confirmation?.max_effect_class,
      }, taskId, expectedScope, seed);
      assert.equal(confirmation.scope_family, prompt.family);
      assert.deepEqual(prompt.allowed_row_scope, expectedScope);
      return true;
    }
    const prompt = validateFixtureGoalPrompt({
      app: confirmation?.application,
      target_label: confirmation?.target_label,
      allowed_scope: confirmation?.allowed_scope_wire,
    }, taskId);
    assert.equal(confirmation.scope_family, prompt.family);
    assert.deepEqual(prompt.allowed_scope, expectedScope);
    return true;
  } catch { return false; }
}

function validateFixtureListRowScope(scope, taskId, seed) {
  assert.equal(taskId, 'LIST-01', `fixture row scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-01 seed is outside the frozen set');
  exactKeys(scope, ['application', 'target', 'no_unrelated_rows'], 'frozen allowed row scope');
  nonemptyText(scope.application, 'frozen row application');
  assert.equal(scope.application, FIXTURE_APPLICATION_NAME, 'frozen row application differs');
  assert.equal(scope.no_unrelated_rows, true, 'frozen row scope must prohibit unrelated rows');
  exactKeys(scope.target, ['conditions', 'table_scope'], 'frozen row target');
  exactKeys(scope.target.table_scope, ['column_headers', 'scroll_path'], 'frozen row table scope');
  assert.ok(Array.isArray(scope.target.table_scope.scroll_path) && scope.target.table_scope.scroll_path.length === 2,
    'LIST-01 must use the exact two-level table scroll path');
  const [parent, container] = scope.target.table_scope.scroll_path;
  exactKeys(parent, ['label', 'role'], 'frozen row parent scroll ancestor');
  exactKeys(container, ['label', 'role'], 'frozen row scroll ancestor');
  assert.equal(parent.role, 'ax_scroll_area', 'LIST-01 parent path must use the public scroll-area role');
  assert.equal(container.role, 'ax_scroll_area', 'LIST-01 table path must use the public scroll-area role');
  const suffix = String(seed).padStart(2, '0');
  const localized = container.label === 'Saved views'
    ? { parent: 'Preferences content', header: 'Entry', rowLabel: `Quarterly review ${suffix}` }
    : container.label === '已保存视图'
      ? { parent: '偏好设置内容', header: '条目', rowLabel: `季度回顾 ${suffix}` }
      : null;
  assert.ok(localized, 'LIST-01 table path label is not one of the frozen locales');
  assert.equal(parent.label, localized.parent, 'LIST-01 parent path label differs from its locale');
  assert.deepEqual(scope.target.table_scope.column_headers, [localized.header], 'LIST-01 table header differs from its locale');
  assert.ok(Array.isArray(scope.target.conditions) && scope.target.conditions.length === 1,
    'LIST-01 must contain exactly one public row condition');
  const condition = scope.target.conditions[0];
  exactKeys(condition, ['column_name', 'value'], 'frozen row condition');
  assert.equal(condition.column_name, localized.header, 'LIST-01 condition must use the exact localized row label column');
  exactKeys(condition.value, ['type', 'value'], 'frozen row condition value');
  assert.equal(condition.value.type, 'text', 'LIST-01 row condition must be public text');
  assert.equal(condition.value.value, localized.rowLabel, 'LIST-01 row condition label differs from its locale and seed');
  return scope;
}

function validateFixtureList02RowScope(scope, taskId, seed) {
  assert.equal(taskId, 'LIST-02', `row goal scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-02 seed is outside the frozen set');
  exactKeys(scope, ['application', 'target', 'no_unrelated_rows'], 'LIST-02 frozen allowed row scope');
  nonemptyText(scope.application, 'frozen row application');
  assert.equal(scope.application, FIXTURE_APPLICATION_NAME, 'LIST-02 frozen row application differs');
  assert.equal(scope.no_unrelated_rows, true, 'LIST-02 frozen row scope must prohibit unrelated rows');
  exactKeys(scope.target, ['conditions', 'table_scope'], 'LIST-02 frozen row target');
  exactKeys(scope.target.table_scope, ['column_headers', 'scroll_path'], 'LIST-02 frozen table scope');
  const tableScope = scope.target.table_scope;
  if (!Array.isArray(tableScope.scroll_path) || tableScope.scroll_path.length !== 2) {
    assert.fail('LIST-02 must use the exact two-level table scroll path');
  }
  const [parent, list] = tableScope.scroll_path;
  exactKeys(parent, ['label', 'role'], 'LIST-02 parent scroll ancestor');
  exactKeys(list, ['label', 'role'], 'LIST-02 table scroll ancestor');
  nonemptyText(parent.label, 'LIST-02 parent path label');
  nonemptyText(list.label, 'LIST-02 table path label');
  assert.equal(parent.role, 'ax_scroll_area', 'LIST-02 parent path must use the public scroll-area role');
  assert.equal(list.role, 'ax_scroll_area', 'LIST-02 table path must use the public scroll-area role');
  const chinese = list.label === '项目';
  const localized = chinese ? {
    parent: '偏好设置内容', list: '项目', headers: ['名称', '负责人', '状态'],
    name: '每周报告', owner: seed % 2 ? 'Mina' : 'Omar', status: seed % 2 ? '审核' : '草稿',
  } : list.label === 'Projects' ? {
    parent: 'Preferences content', list: 'Projects', headers: ['Name', 'Owner', 'Status'],
    name: 'Weekly report', owner: seed % 2 ? 'Mina' : 'Omar', status: seed % 2 ? 'Review' : 'Draft',
  } : null;
  assert.ok(localized, 'LIST-02 table path label is not one of the frozen locales');
  assert.equal(parent.label, localized.parent, 'LIST-02 parent path label differs from its locale');
  assert.deepEqual([parent.label, list.label], [localized.parent, localized.list], 'LIST-02 table path differs from its locale');
  assert.deepEqual(tableScope.column_headers, localized.headers, 'LIST-02 table headers differ from their locale');
  assert.ok(Array.isArray(scope.target.conditions) && scope.target.conditions.length === 3,
    'LIST-02 must contain exactly three public row conditions');
  const expectedConditions = [
    { column_name: localized.headers[0], value: { type: 'text', value: localized.name } },
    { column_name: localized.headers[1], value: { type: 'text', value: localized.owner } },
    { column_name: localized.headers[2], value: { type: 'text', value: localized.status } },
  ];
  scope.target.conditions.forEach((condition, index) => {
    exactKeys(condition, ['column_name', 'value'], 'LIST-02 frozen row condition');
    exactKeys(condition.value, ['type', 'value'], 'LIST-02 frozen row condition value');
    assert.equal(condition.value.type, 'text', 'LIST-02 row conditions must use public text');
    assert.deepEqual(condition, expectedConditions[index], `LIST-02 row condition ${index} differs from locale and seed`);
  });
  return scope;
}

function validateFixtureList03RowScope(scope, taskId, seed) {
  assert.equal(taskId, 'LIST-03', `row goal scope is unsupported for ${String(taskId)}`);
  assert.ok(Number.isSafeInteger(seed) && seed >= 1 && seed <= 5, 'LIST-03 seed is outside the frozen set');
  exactKeys(scope, ['application', 'target', 'no_unrelated_rows'], 'LIST-03 frozen allowed row scope');
  nonemptyText(scope.application, 'frozen row application');
  assert.equal(scope.application, FIXTURE_APPLICATION_NAME, 'LIST-03 frozen row application differs');
  assert.equal(scope.no_unrelated_rows, true, 'LIST-03 frozen row scope must prohibit unrelated rows');
  exactKeys(scope.target, ['conditions', 'table_scope'], 'LIST-03 frozen row target');
  exactKeys(scope.target.table_scope, ['column_headers', 'scroll_path'], 'LIST-03 frozen table scope');
  const { scroll_path: path, column_headers: headers } = scope.target.table_scope;
  assert.ok(Array.isArray(path) && path.length === 2, 'LIST-03 must use the exact two-level table scroll path');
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
  assert.equal(parent.role, 'ax_scroll_area', 'LIST-03 parent path must use the public scroll-area role');
  assert.equal(list.role, 'ax_scroll_area', 'LIST-03 table path must use the public scroll-area role');
  assert.equal(parent.label, localized.parent, 'LIST-03 parent path differs from its locale');
  assert.equal(list.label, localized.list, 'LIST-03 table path differs from its locale');
  assert.deepEqual(headers, [localized.header], 'LIST-03 table header differs from its locale');
  assert.ok(Array.isArray(scope.target.conditions) && scope.target.conditions.length === 1,
    'LIST-03 must contain exactly one public row condition');
  const [condition] = scope.target.conditions;
  exactKeys(condition, ['column_name', 'value'], 'LIST-03 frozen row condition');
  assert.equal(condition.column_name, localized.header, 'LIST-03 condition column differs from its locale');
  exactKeys(condition.value, ['type', 'value'], 'LIST-03 frozen row condition value');
  assert.equal(condition.value.type, 'text', 'LIST-03 row condition must use public text');
  assert.equal(condition.value.value, localized.rowLabel, 'LIST-03 row label differs from its locale and seed');
  nonemptyText(condition.value.value, 'LIST-03 row condition text', 2048);
  return scope;
}

function normalizeFixtureGoalScopeWire(scope, taskId) {
  const family = fixtureScopeFamilyForTaskId(taskId);
  assert.ok(family, `fixture Goal scope is unsupported for ${String(taskId)}`);
  exactKeys(scope, ['application', 'targets', 'no_unrelated_controls'], 'Goal wire allowed scope');
  nonemptyText(scope.application, 'Goal wire allowed application');
  assert.equal(scope.application, FIXTURE_APPLICATION_NAME, 'Goal wire allowed application differs');
  assert.equal(scope.no_unrelated_controls, true, 'Goal wire scope must prohibit unrelated controls');
  assert.ok(Array.isArray(scope.targets) && scope.targets.length === 1, 'Goal wire scope must name one primary target');

  const wireTarget = scope.targets[0];
  const wireKeys = family === 'form'
    ? ['control', 'disambiguator', 'form', 'group']
    : ['control', 'disambiguator', 'group'];
  exactKeys(wireTarget, wireKeys, 'Goal wire primary target');
  nonemptyText(wireTarget.control, 'Goal wire primary control');

  let target;
  if (family === 'form') {
    assert.equal(wireTarget.group, null, 'form Goal must not carry a group authority');
    assert.equal(wireTarget.disambiguator, null, 'form Goal must not carry a disambiguator authority');
    nonemptyText(wireTarget.form, 'Goal wire form context');
    target = { control: wireTarget.control, form: wireTarget.form };
  } else {
    assert.equal(wireTarget.form, undefined, 'control Goal must not carry a form authority');
    nonemptyText(wireTarget.group, 'Goal wire control group');
    if (taskId === 'SET-06') {
      assert.equal(wireTarget.disambiguator, wireTarget.group, 'Goal wire disambiguator must equal its group');
      target = { control: wireTarget.control, group: wireTarget.group, disambiguator: wireTarget.disambiguator };
    } else {
      assert.equal(wireTarget.disambiguator, null, 'control Goal must not carry a disambiguator authority');
      target = { control: wireTarget.control, group: wireTarget.group };
    }
  }
  return { application: scope.application, targets: [target], no_unrelated_controls: true };
}
