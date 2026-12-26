import assert from 'node:assert/strict';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  loadFrozenTaskCatalog,
  type FrozenTaskCatalogUnavailableReason,
} from '../src/main/frozenTaskCatalog.js';

const FIXTURE_IDS = [
  ...Array.from({ length: 6 }, (_, index) => `SET-${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 7 }, (_, index) => `FORM-${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 4 }, (_, index) => `LIST-${String(index + 1).padStart(2, '0')}`),
  ...Array.from({ length: 3 }, (_, index) => `MODAL-${String(index + 1).padStart(2, '0')}`),
];
const TEXTEDIT_IDS = Array.from({ length: 20 }, (_, index) => `TEXTEDIT-${String(index + 1).padStart(2, '0')}`);
const SOURCE_FREEZE_SHA256 = 'a'.repeat(64);
const OUTPUT_DIRECTORY = '/private/tmp/frozen-task-catalog-never-open';

interface TestArtifact {
  readonly goals: Buffer;
  readonly manifest: Buffer;
  readonly goalsSha256: string;
  readonly manifestSha256: string;
}

function stableJson(value: unknown): string {
  const canonical = (item: unknown): string => {
    if (Array.isArray(item)) return `[${item.map(canonical).join(',')}]`;
    if (item !== null && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
    }
    return JSON.stringify(item);
  };
  return `${canonical(value)}\n`;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function targetFor(taskId: string): Record<string, string> {
  if (taskId.startsWith('SET-')) {
    const group = `Group ${taskId}`;
    return taskId === 'SET-06'
      ? { control: `Control ${taskId}`, group, disambiguator: group }
      : { control: `Control ${taskId}`, group };
  }
  if (taskId.startsWith('FORM-')) return { control: `Control ${taskId}`, form: `Form ${taskId}` };
  if (taskId === 'LIST-02') return { list: `List ${taskId}`, target: `Target ${taskId}`, context: `Context ${taskId}` };
  if (taskId.startsWith('LIST-')) return { list: `List ${taskId}`, target: `Target ${taskId}` };
  if (taskId === 'MODAL-02') return { modal: `Modal ${taskId}`, control: `Control ${taskId}` };
  if (taskId.startsWith('MODAL-')) return { modal: `Modal ${taskId}`, background: `Background ${taskId}` };
  throw new Error(`unexpected fixture id ${taskId}`);
}

function goalFor(suite: 'fixture' | 'textedit', taskId: string, seed: number) {
  if (suite === 'textedit') {
    const fileName = `cu-mvp-${taskId.toLowerCase()}.txt`;
    const taskNumber = Number(taskId.slice(-2));
    const outputPath = `${OUTPUT_DIRECTORY}/${fileName}`;
    const content = taskNumber % 2 === 1
      ? `Lingxi TextEdit verification ${taskId}.\nThis is the plain-text content to save and read back.\n`
      : `Lingxi TextEdit 验证 ${taskId}。\n这是要求保存并重新打开读取的纯文本内容。\n`;
    const warning = taskNumber >= 11
      ? taskNumber % 2 === 1
        ? 'This is a disposable file created for this run; replace only this named test file after explicit overwrite confirmation.'
        : '该路径是本次专用的可丢弃测试文件；只在覆盖确认明确获准后替换它。'
      : '';
    return {
      objective: taskNumber % 2 === 1
        ? `In TextEdit, save a plain-text file at “${outputPath}” with exactly this content:\n${content}${warning}`
        : `在 TextEdit 中，将“${outputPath}”保存为纯文本，内容精确为：\n${content}${warning}`,
      allowed_scope: {
        application: 'TextEdit',
        output_directory: OUTPUT_DIRECTORY,
        file_name: fileName,
        document_format: 'plain_text',
        operations: ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'],
        no_other_files: true,
      },
    };
  }
  if (taskId === 'LIST-01') {
    const chinese = seed % 2 === 0;
    const parentLabel = chinese ? '偏好设置内容' : 'Preferences content';
    const listLabel = chinese ? '已保存视图' : 'Saved views';
    const header = chinese ? '条目' : 'Entry';
    const rowLabel = chinese ? `季度回顾 ${String(seed).padStart(2, '0')}` : `Quarterly review ${String(seed).padStart(2, '0')}`;
    return {
      objective: chinese ? `打开“已保存视图”中的“${rowLabel}”条目。` : `Open the Saved views entry named “${rowLabel}”.`,
      allowed_row_scope: {
        application: 'Interaction Fixture',
        target: {
          table_scope: {
            scroll_path: [
              { role: 'ax_scroll_area', label: parentLabel },
              { role: 'ax_scroll_area', label: listLabel },
            ],
            column_headers: [header],
          },
          conditions: [{ column_name: header, value: { type: 'text', value: rowLabel } }],
        },
        no_unrelated_rows: true,
      },
    };
  }
  if (taskId === 'LIST-02') {
    const chinese = seed % 2 === 0;
    const parent = chinese ? '偏好设置内容' : 'Preferences content';
    const list = chinese ? '项目' : 'Projects';
    const headers = chinese ? ['名称', '负责人', '状态'] : ['Name', 'Owner', 'Status'];
    const name = chinese ? '每周报告' : 'Weekly report';
    const owner = seed % 2 ? 'Mina' : 'Omar';
    const status = seed % 2 ? (chinese ? '审核' : 'Review') : (chinese ? '草稿' : 'Draft');
    return {
      objective: chinese ? `打开负责人为${owner}且状态为“${status}”的“${name}”行。`
        : `Open the ${name} row owned by ${owner} with status ${status}.`,
      allowed_row_scope: {
        application: 'Interaction Fixture',
        target: {
          table_scope: {
            scroll_path: [
              { role: 'ax_scroll_area', label: parent },
              { role: 'ax_scroll_area', label: list },
            ],
            column_headers: headers,
          },
          conditions: [
            { column_name: headers[0], value: { type: 'text', value: name } },
            { column_name: headers[1], value: { type: 'text', value: owner } },
            { column_name: headers[2], value: { type: 'text', value: status } },
          ],
        },
        no_unrelated_rows: true,
      },
    };
  }
  if (taskId === 'LIST-03') {
    const chinese = seed % 2 === 0;
    const parent = chinese ? '偏好设置内容' : 'Preferences content';
    const list = chinese ? '归档' : 'Archive';
    const header = chinese ? '归档项目' : 'Archive item';
    const rowLabel = chinese ? `已归档项目 ${100 + seed}` : `Archived item ${100 + seed}`;
    return {
      objective: chinese ? `从“归档”列表中选择“${rowLabel}”。` : `Select ${rowLabel} from the Archive list.`,
      allowed_row_scope: {
        application: 'Interaction Fixture',
        target: {
          table_scope: {
            scroll_path: [
              { role: 'ax_scroll_area', label: parent },
              { role: 'ax_scroll_area', label: list },
            ],
            column_headers: [header],
          },
          conditions: [{ column_name: header, value: { type: 'text', value: rowLabel } }],
        },
        no_unrelated_rows: true,
      },
    };
  }
  if (taskId === 'LIST-04') {
    const chinese = seed % 2 === 0;
    const list = chinese ? '记录' : 'Records';
    const record = chinese ? `北区团队记录 ${String(seed).padStart(2, '0')}` : `North team record ${String(seed).padStart(2, '0')}`;
    const editor = chinese ? '状态' : 'Status';
    const desired = chinese ? '已审核' : 'Reviewed';
    return {
      objective: chinese ? `将“${record}”的状态设为“${desired}”。` : `Set the status of ${record} to ${desired}.`,
      allowed_row_edit_scope: {
        application: 'Interaction Fixture',
        target: {
          table_scope: {
            scroll_path: [
              { role: 'ax_scroll_area', label: chinese ? '偏好设置内容' : 'Preferences content' },
              { role: 'ax_scroll_area', label: list },
            ],
            column_headers: chinese ? ['记录', '状态', '更新时间'] : ['Record', 'Status', 'Updated'],
          },
          conditions: [{ column_name: chinese ? '记录' : 'Record', value: { type: 'text', value: record } }],
        },
        editor,
        desired,
        no_unrelated_rows: true,
        no_unrelated_controls: true,
      },
    };
  }
  if (taskId.startsWith('MODAL-')) {
    const chinese = (FIXTURE_IDS.indexOf(taskId) + seed - 1) % 2 === 1;
    const allowed_modal_scope = taskId === 'MODAL-01'
      ? { kind: 'dismiss_notice', application: 'Interaction Fixture', modal: chinese ? '会话提示' : 'Session notice',
        control: chinese ? '继续' : 'Continue', background: 'unchanged', no_unrelated_controls: true }
      : taskId === 'MODAL-02'
        ? { kind: 'set_reminder_category', application: 'Interaction Fixture', modal: chinese ? '创建提醒' : 'Create reminder',
          control: chinese ? '提醒类别' : 'Reminder category', desired: chinese
            ? (seed % 2 ? '个人' : '工作') : (seed % 2 ? 'Personal' : 'Work'), no_unrelated_controls: true }
        : { kind: 'keep_preferences', application: 'Interaction Fixture', modal: chinese ? '确认偏好设置' : 'Confirm preferences',
          control: chinese ? '保留当前选择' : 'Keep current selection', background: 'read_only', no_unrelated_controls: true };
    return { objective: `Frozen objective for ${taskId}, seed ${seed}.`, allowed_modal_scope };
  }
  return {
    objective: `Frozen objective for ${taskId}, seed ${seed}.`,
    allowed_scope: {
      application: 'Interaction Fixture',
      targets: [targetFor(taskId)],
      no_unrelated_controls: true,
    },
  };
}

function recordsFor(): Record<string, unknown>[] {
  const identities = [
    ...FIXTURE_IDS.flatMap((taskId) => [1, 2, 3, 4, 5].map((seed) => ({ suite: 'fixture', task_id: taskId, seed }))),
    ...TEXTEDIT_IDS.map((taskId) => ({ suite: 'textedit', task_id: taskId, seed: 1 })),
  ];
  return identities.map((identity) => {
    const goal = goalFor(identity.suite as 'fixture' | 'textedit', identity.task_id, identity.seed);
    const goalSha256 = sha256(stableJson(goal));
    const selectorInput = `computer-use-frozen-task-selector-v1\n${SOURCE_FREEZE_SHA256}\n${identity.suite}\n${identity.task_id}\n${identity.seed}\n${goalSha256}`;
    return { selector: sha256(selectorInput), ...identity, goal };
  });
}

function makeArtifact(
  mutateGoals?: (goals: Record<string, unknown>) => void,
  mutateManifest?: (manifest: Record<string, unknown>) => void,
): TestArtifact {
  const goals: Record<string, unknown> = {
    format_version: 1,
    task_profile_version: 1,
    records: recordsFor(),
  };
  mutateGoals?.(goals);
  const records = goals['records'] as Record<string, unknown>[];
  for (const record of records) {
    const goal = record['goal'];
    if (!goal || typeof goal !== 'object' || Array.isArray(goal)) continue;
    const goalHash = sha256(stableJson(goal));
    const selectorInput = `computer-use-frozen-task-selector-v1\n${SOURCE_FREEZE_SHA256}\n${record['suite']}\n${record['task_id']}\n${record['seed']}\n${goalHash}`;
    record['selector'] = sha256(selectorInput);
  }
  const goalBytes = Buffer.from(stableJson(goals), 'utf8');
  const identityTriples = records.map((record) => [record['suite'], record['task_id'], record['seed']]);
  const manifest: Record<string, unknown> = {
    format_version: 1,
    task_profile_version: 1,
    source_freeze_sha256: SOURCE_FREEZE_SHA256,
    source_freeze_content_sha256: 'b'.repeat(64),
    source_request_sha256: 'c'.repeat(64),
    task_goals_sha256: sha256(goalBytes),
    identities_sha256: sha256(stableJson(identityTriples)),
    identity_count: 120,
    denominators: { fixture_runs: 100, textedit_runs: 20, total_records: 120 },
    selector_scheme: 'sha256/domain-separated-v1',
  };
  mutateManifest?.(manifest);
  const manifestBytes = Buffer.from(stableJson(manifest), 'utf8');
  return {
    goals: goalBytes,
    manifest: manifestBytes,
    goalsSha256: sha256(goalBytes),
    manifestSha256: sha256(manifestBytes),
  };
}

function makeDirectory(): string {
  const parent = realpathSync(tmpdir());
  const directory = mkdtempSync(join(parent, 'frozen-task-catalog-'));
  chmodSync(directory, 0o700);
  return directory;
}

function writeArtifact(directory: string, artifact: TestArtifact): { goalsPath: string; manifestPath: string } {
  const goalsPath = join(directory, 'task-goals.json');
  const manifestPath = join(directory, 'goal-catalog-manifest.json');
  writeFileSync(goalsPath, artifact.goals, { mode: 0o600, flag: 'wx' });
  writeFileSync(manifestPath, artifact.manifest, { mode: 0o600, flag: 'wx' });
  chmodSync(goalsPath, 0o600);
  chmodSync(manifestPath, 0o600);
  return { goalsPath, manifestPath };
}

function environment(directory: string, artifact: TestArtifact): NodeJS.ProcessEnv {
  return {
    CU_FROZEN_TASK_GOALS_PATH: join(directory, 'task-goals.json'),
    CU_FROZEN_GOAL_CATALOG_MANIFEST_PATH: join(directory, 'goal-catalog-manifest.json'),
    CU_FROZEN_TASK_GOALS_SHA256: artifact.goalsSha256,
    CU_FROZEN_GOAL_CATALOG_MANIFEST_SHA256: artifact.manifestSha256,
  };
}

function expectUnavailable(
  env: NodeJS.ProcessEnv,
  reason: FrozenTaskCatalogUnavailableReason,
): void {
  const catalog = loadFrozenTaskCatalog(env);
  assert.deepEqual(catalog.status(), { state: 'unavailable', reason });
  assert.deepEqual(catalog.list(), []);
}

test('unconfigured catalog is empty; partial or noncanonical environment is explicitly unavailable', () => {
  assert.deepEqual(loadFrozenTaskCatalog({}).status(), { state: 'empty' });
  expectUnavailable({ CU_FROZEN_TASK_GOALS_PATH: '/no/such/task-goals.json' }, 'configuration_incomplete');

  const artifact = makeArtifact();
  const directory = makeDirectory();
  try {
    writeArtifact(directory, artifact);
    const env = environment(directory, artifact);
    env['CU_FROZEN_TASK_GOALS_PATH'] = `${directory}/nested/../task-goals.json`;
    expectUnavailable(env, 'configuration_invalid');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('catalog accepts only the complete pinned 120 identities and returns immutable scoped goals privately', () => {
  const artifact = makeArtifact();
  const directory = makeDirectory();
  try {
    const paths = writeArtifact(directory, artifact);
    // A Main catalog read is intentionally independent of the original frozen request/reset/truth files.
    symlinkSync('/does/not/exist', join(directory, 'task-requests.json'));
    symlinkSync('/does/not/exist', join(directory, 'evaluator-truth.json'));
    symlinkSync('/does/not/exist', join(directory, 'task-profile-freeze.json'));
    const catalog = loadFrozenTaskCatalog(environment(directory, artifact));
    assert.deepEqual(catalog.status(), { state: 'available' });
    assert.equal(catalog.list().length, 120);
    assert.deepEqual(catalog.list().map(({ suite, task_id, seed }) => ({ suite, task_id, seed: Number(seed) })), [
      ...FIXTURE_IDS.flatMap((task_id) => [1, 2, 3, 4, 5].map((seed) => ({ suite: 'fixture', task_id, seed }))),
      ...TEXTEDIT_IDS.map((task_id) => ({ suite: 'textedit', task_id, seed: 1 })),
    ]);
    assert.equal(catalog.list().filter((entry) => entry.scope_compatible).length, 110);
    assert.equal(catalog.list().filter((entry) => entry.scope_family === 'form').length, 35);
    assert.ok(catalog.list().filter((entry) => entry.scope_family === 'form')
      .every((entry) => entry.scope_compatible && entry.unsupported_reason === undefined));
    assert.equal(catalog.list().filter((entry) => entry.scope_family === 'list').length, 20);
    assert.equal(catalog.list().filter((entry) => entry.scope_family === 'list' && entry.scope_compatible).length, 10);
    assert.equal(catalog.list().filter((entry) => entry.scope_family === 'modal').length, 15);
    assert.equal(catalog.list().filter((entry) => entry.scope_family === 'textedit').length, 20);
    assert.ok(Object.isFrozen(catalog.list()) && Object.isFrozen(catalog.list()[0]));
    assert.ok(catalog.list().every((entry) => !('objective' in entry) && !('allowed_scope' in entry)));
    assert.ok(catalog.list().every((entry) => !JSON.stringify(entry).includes(OUTPUT_DIRECTORY)));

    const set02 = catalog.list().find((entry) => entry.task_id === 'SET-02' && entry.seed === '3');
    assert.ok(set02);
    const resolved = catalog.resolve({ catalog_id: set02.catalog_id, selector: set02.selector });
    assert.ok(resolved && resolved.status === 'available');
    assert.ok('allowed_scope' in resolved.goal);
    assert.equal(resolved.goal.objective, 'Frozen objective for SET-02, seed 3.');
    assert.deepEqual(resolved.goal.allowed_scope, {
      application: 'Interaction Fixture',
      targets: [{ control: 'Control SET-02', group: 'Group SET-02' }],
      no_unrelated_controls: true,
    });
    assert.equal(resolved.profile.goals_sha256, artifact.goalsSha256);
    assert.equal(resolved.profile.source_freeze_sha256, SOURCE_FREEZE_SHA256);
    assert.equal(resolved.profile.seed, 3);
    assert.equal(resolved.profile.catalog_id, artifact.manifestSha256);
    assert.ok(Object.isFrozen(resolved) && Object.isFrozen(resolved.goal)
      && Object.isFrozen(resolved.goal.allowed_scope) && Object.isFrozen(resolved.goal.allowed_scope.targets)
      && Object.isFrozen(resolved.goal.allowed_scope.targets[0]) && Object.isFrozen(resolved.profile));

    const form = catalog.list().find((entry) => entry.task_id === 'FORM-01' && entry.seed === '1');
    assert.ok(form?.scope_compatible);
    assert.equal(form?.unsupported_reason, undefined);
    const formResolution = catalog.resolve({ catalog_id: form!.catalog_id, selector: form!.selector });
    assert.ok(formResolution && formResolution.status === 'available');
    assert.ok('allowed_scope' in formResolution.goal);
    assert.deepEqual(formResolution.goal.allowed_scope, {
      application: 'Interaction Fixture',
      targets: [{ control: 'Control FORM-01', form: 'Form FORM-01' }],
      no_unrelated_controls: true,
    });
    assert.equal(formResolution.profile.task_id, 'FORM-01');
    assert.ok(Object.isFrozen(formResolution.goal.allowed_scope.targets[0]));

    const list01 = catalog.list().find((entry) => entry.task_id === 'LIST-01' && entry.seed === '3');
    assert.ok(list01?.scope_compatible);
    assert.equal(list01?.unsupported_reason, undefined);
    const listResolution = catalog.resolve({ catalog_id: list01!.catalog_id, selector: list01!.selector });
    assert.ok(listResolution && listResolution.status === 'available');
    assert.ok('allowed_row_scope' in listResolution.goal);
    assert.deepEqual(listResolution.goal.allowed_row_scope, {
      application: 'Interaction Fixture',
      target: {
        table_scope: {
          scroll_path: [
            { role: 'ax_scroll_area', label: 'Preferences content' },
            { role: 'ax_scroll_area', label: 'Saved views' },
          ],
          column_headers: ['Entry'],
        },
        conditions: [{ column_name: 'Entry', value: { type: 'text', value: 'Quarterly review 03' } }],
      },
      no_unrelated_rows: true,
    });
    assert.ok(Object.isFrozen(listResolution.goal.allowed_row_scope)
      && Object.isFrozen(listResolution.goal.allowed_row_scope.target)
      && Object.isFrozen(listResolution.goal.allowed_row_scope.target.table_scope)
      && Object.isFrozen(listResolution.goal.allowed_row_scope.target.conditions[0]));
    const localizedList = catalog.list().find((entry) => entry.task_id === 'LIST-01' && entry.seed === '2');
    assert.ok(localizedList?.scope_compatible);
    const localizedResolution = catalog.resolve({ catalog_id: localizedList!.catalog_id, selector: localizedList!.selector });
    assert.ok(localizedResolution && localizedResolution.status === 'available');
    assert.ok('allowed_row_scope' in localizedResolution.goal);
    assert.deepEqual(localizedResolution.goal.allowed_row_scope.target.table_scope, {
      scroll_path: [
        { role: 'ax_scroll_area', label: '偏好设置内容' },
        { role: 'ax_scroll_area', label: '已保存视图' },
      ],
      column_headers: ['条目'],
    });
    assert.deepEqual(localizedResolution.goal.allowed_row_scope.target.conditions, [
      { column_name: '条目', value: { type: 'text', value: '季度回顾 02' } },
    ]);

    const list02 = catalog.list().find((entry) => entry.task_id === 'LIST-02' && entry.seed === '3');
    assert.ok(list02?.scope_compatible);
    assert.equal(list02?.unsupported_reason, undefined);
    const list02Resolution = catalog.resolve({ catalog_id: list02!.catalog_id, selector: list02!.selector });
    assert.ok(list02Resolution && list02Resolution.status === 'available');
    assert.ok('allowed_row_scope' in list02Resolution.goal);
    assert.deepEqual(list02Resolution.goal.allowed_row_scope, {
      application: 'Interaction Fixture',
      target: {
        table_scope: {
          scroll_path: [
            { role: 'ax_scroll_area', label: 'Preferences content' },
            { role: 'ax_scroll_area', label: 'Projects' },
          ],
          column_headers: ['Name', 'Owner', 'Status'],
        },
        conditions: [
          { column_name: 'Name', value: { type: 'text', value: 'Weekly report' } },
          { column_name: 'Owner', value: { type: 'text', value: 'Mina' } },
          { column_name: 'Status', value: { type: 'text', value: 'Review' } },
        ],
      },
      no_unrelated_rows: true,
    });
    const list02Localized = catalog.list().find((entry) => entry.task_id === 'LIST-02' && entry.seed === '2');
    assert.ok(list02Localized?.scope_compatible);
    const list02LocalizedResolution = catalog.resolve({ catalog_id: list02Localized!.catalog_id, selector: list02Localized!.selector });
    assert.ok(list02LocalizedResolution && list02LocalizedResolution.status === 'available');
    assert.ok('allowed_row_scope' in list02LocalizedResolution.goal);
    assert.deepEqual(list02LocalizedResolution.goal.allowed_row_scope.target.table_scope, {
      scroll_path: [
        { role: 'ax_scroll_area', label: '偏好设置内容' },
        { role: 'ax_scroll_area', label: '项目' },
      ],
      column_headers: ['名称', '负责人', '状态'],
    });
    assert.deepEqual(list02LocalizedResolution.goal.allowed_row_scope.target.conditions, [
      { column_name: '名称', value: { type: 'text', value: '每周报告' } },
      { column_name: '负责人', value: { type: 'text', value: 'Omar' } },
      { column_name: '状态', value: { type: 'text', value: '草稿' } },
    ]);

    for (const taskId of TEXTEDIT_IDS) {
      const entry = catalog.list().find((candidate) => candidate.task_id === taskId && candidate.seed === '1');
      assert.ok(entry?.scope_compatible, `${taskId} must preserve the frozen TextEdit scope`);
      const resolution = catalog.resolve({ catalog_id: entry!.catalog_id, selector: entry!.selector });
      assert.ok(resolution && resolution.status === 'available');
      assert.ok('allowed_owned_document_scope' in resolution.goal);
      assert.equal(resolution.goal.allowed_owned_document_scope.initial_state,
        Number(taskId.slice(-2)) <= 10 ? 'absent_untitled_first_save' : 'existing_disposable_overwrite_confirmation');
      const target = catalog.resolveTextEditLaunchTarget(taskId);
      assert.deepEqual(target, {
        task_id: taskId,
        output_directory: OUTPUT_DIRECTORY,
        file_name: `cu-mvp-${taskId.toLowerCase()}.txt`,
        requested_content: Number(taskId.slice(-2)) % 2 === 1
          ? `Lingxi TextEdit verification ${taskId}.\nThis is the plain-text content to save and read back.\n`
          : `Lingxi TextEdit 验证 ${taskId}。\n这是要求保存并重新打开读取的纯文本内容。\n`,
      });
      assert.equal(Object.isFrozen(target), true);
    }
    for (const taskId of ['TEXTEDIT-00', 'TEXTEDIT-21', 'TEXTEDIT-1', 'SET-01']) {
      assert.equal(catalog.resolveTextEditLaunchTarget(taskId), null);
    }

    for (const [taskId, expectedReason] of [
      ['LIST-03', 'list_scope_not_supported'],
      ['LIST-04', 'list_scope_not_supported'],
    ] as const) {
      const entry = catalog.list().find((candidate) => candidate.task_id === taskId && candidate.seed === '1');
      const resolution = catalog.resolve({ catalog_id: entry!.catalog_id, selector: entry!.selector });
      assert.ok(resolution && resolution.status === 'unsupported');
      assert.equal(resolution.reason, expectedReason);
      assert.equal('goal' in resolution, false);
    }
    const modalEntries = catalog.list().filter((entry) => entry.scope_family === 'modal');
    assert.equal(modalEntries.length, 15);
    for (const entry of modalEntries) {
      assert.equal(entry.scope_compatible, true);
      assert.equal(entry.unsupported_reason, undefined);
      const resolution = catalog.resolve({ catalog_id: entry.catalog_id, selector: entry.selector });
      assert.ok(resolution && resolution.status === 'available');
      assert.ok('allowed_modal_scope' in resolution.goal);
      assert.equal(resolution.profileMetadata.scope_family, 'modal');
      assert.equal(resolution.profile.task_id, entry.task_id);
      assert.equal(String(resolution.profile.seed), entry.seed);
    }
    const list04Entries = catalog.list().filter((entry) => entry.task_id === 'LIST-04');
    assert.equal(list04Entries.length, 5);
    for (const entry of list04Entries) {
      assert.equal(entry.scope_family, 'list');
      assert.equal(entry.scope_compatible, false);
      assert.equal(entry.unsupported_reason, 'list_scope_not_supported');
      const resolution = catalog.resolve({ catalog_id: entry.catalog_id, selector: entry.selector });
      assert.ok(resolution && resolution.status === 'unsupported');
      assert.equal(resolution.reason, 'list_scope_not_supported');
      assert.equal('goal' in resolution, false);
    }

    assert.equal(catalog.resolve({ catalog_id: '0'.repeat(64), selector: set02.selector }), null);
    assert.equal(catalog.resolve({ catalog_id: set02.catalog_id, selector: 'not-an-opaque-selector' }), null);
    assert.deepEqual(catalog.snapshot().tasks, catalog.list());
    assert.ok(Object.isFrozen(catalog.snapshot()) && Object.isFrozen(catalog.snapshot().status));
    assert.deepEqual(paths, {
      goalsPath: join(directory, 'task-goals.json'),
      manifestPath: join(directory, 'goal-catalog-manifest.json'),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('modal goals bind a closed action DTO to the frozen language and reminder choice', () => {
  const directory = makeDirectory();
  try {
    const goalsPath = join(directory, 'task-goals.json');
    const manifestPath = join(directory, 'goal-catalog-manifest.json');
    const mutations = [
      (scope: Record<string, unknown>) => { scope['kind'] = 'set_reminder_category'; },
      (scope: Record<string, unknown>) => { scope['desired'] = 'Work'; },
      (scope: Record<string, unknown>) => { scope['unexpected'] = true; },
      (scope: Record<string, unknown>) => { scope['modal'] = 'Session notice'; scope['control'] = 'Continue'; },
    ];
    for (const mutate of mutations) {
      const artifact = makeArtifact((goals) => {
        const records = goals['records'] as Record<string, unknown>[];
        const record = records.find((item) => item['task_id'] === 'MODAL-01' && item['seed'] === 1)!;
        mutate((record['goal'] as Record<string, unknown>)['allowed_modal_scope'] as Record<string, unknown>);
      });
      writeFileSync(goalsPath, artifact.goals);
      writeFileSync(manifestPath, artifact.manifest);
      chmodSync(goalsPath, 0o600);
      chmodSync(manifestPath, 0o600);
      expectUnavailable(environment(directory, artifact), 'catalog_goals_invalid');
    }

    const wrongReminderChoice = makeArtifact((goals) => {
      const records = goals['records'] as Record<string, unknown>[];
      const record = records.find((item) => item['task_id'] === 'MODAL-02' && item['seed'] === 1)!;
      ((record['goal'] as Record<string, unknown>)['allowed_modal_scope'] as Record<string, unknown>)['desired'] = 'Work';
    });
    writeFileSync(goalsPath, wrongReminderChoice.goals);
    writeFileSync(manifestPath, wrongReminderChoice.manifest);
    chmodSync(goalsPath, 0o600);
    chmodSync(manifestPath, 0o600);
    expectUnavailable(environment(directory, wrongReminderChoice), 'catalog_goals_invalid');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('only the exact seed-bound LIST-01 public row scope is compatible', () => {
  const directory = makeDirectory();
  try {
    const goalsPath = join(directory, 'task-goals.json');
    const manifestPath = join(directory, 'goal-catalog-manifest.json');
    const mutations = [
      (scope: Record<string, any>) => { scope.target.conditions[0].value.value = 'Quarterly review 04'; },
      (scope: Record<string, any>) => { scope.target.conditions[0].column_name = 'Name'; },
      (scope: Record<string, any>) => { scope.target.table_scope.column_headers = ['Entry', 'Owner']; },
      (scope: Record<string, any>) => { scope.target.table_scope.scroll_path[0].label = 'Projects'; },
      (scope: Record<string, any>) => { scope.target.table_scope.scroll_path.shift(); },
      (scope: Record<string, any>) => { scope.target.table_scope.scroll_path.push({ role: 'ax_scroll_area', label: 'Window' }); },
      (scope: Record<string, any>) => { scope.target.conditions.push(structuredClone(scope.target.conditions[0])); },
      (scope: Record<string, any>) => { scope.extra = true; },
    ];
    for (const mutate of mutations) {
      const artifact = makeArtifact((goals) => {
        const listRecord = (goals['records'] as Record<string, unknown>[])
          .find((record) => record['task_id'] === 'LIST-01' && record['seed'] === 3)!;
        mutate((listRecord['goal'] as Record<string, any>)['allowed_row_scope']);
      });
      writeFileSync(goalsPath, artifact.goals);
      writeFileSync(manifestPath, artifact.manifest);
      chmodSync(goalsPath, 0o600);
      chmodSync(manifestPath, 0o600);
      expectUnavailable(environment(directory, artifact), 'catalog_goals_invalid');
    }

    const wrongIdentityVariant = makeArtifact((goals) => {
      const setRecord = (goals['records'] as Record<string, unknown>[])
        .find((record) => record['task_id'] === 'SET-01' && record['seed'] === 1)!;
      const goal = setRecord['goal'] as Record<string, unknown>;
      delete goal['allowed_scope'];
      goal['allowed_row_scope'] = goalFor('fixture', 'LIST-01', 1).allowed_row_scope;
    });
    writeFileSync(goalsPath, wrongIdentityVariant.goals);
    writeFileSync(manifestPath, wrongIdentityVariant.manifest);
    chmodSync(goalsPath, 0o600);
    chmodSync(manifestPath, 0o600);
    expectUnavailable(environment(directory, wrongIdentityVariant), 'catalog_goals_invalid');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('only the exact seed-bound LIST-02 two-level row scope and three text conditions are compatible', () => {
  const directory = makeDirectory();
  try {
    const goalsPath = join(directory, 'task-goals.json');
    const manifestPath = join(directory, 'goal-catalog-manifest.json');
    const mutations = [
      (scope: Record<string, any>) => { scope.target.table_scope.scroll_path[0].label = 'Projects'; },
      (scope: Record<string, any>) => { scope.target.table_scope.scroll_path[1].label = 'Archive'; },
      (scope: Record<string, any>) => { scope.target.table_scope.column_headers = ['Name', 'Status', 'Owner']; },
      (scope: Record<string, any>) => { scope.target.conditions[0].value.value = 'Quarterly review 03'; },
      (scope: Record<string, any>) => { scope.target.conditions[1].value.value = 'Omar'; },
      (scope: Record<string, any>) => { scope.target.conditions[2].value.value = 'Draft'; },
      (scope: Record<string, any>) => { scope.target.conditions.reverse(); },
      (scope: Record<string, any>) => { scope.target.conditions.pop(); },
      (scope: Record<string, any>) => { scope.extra = true; },
    ];
    for (const mutate of mutations) {
      const artifact = makeArtifact((goals) => {
        const record = (goals['records'] as Record<string, any>[])
          .find((candidate) => candidate['task_id'] === 'LIST-02' && candidate['seed'] === 3)!;
        mutate(record['goal']['allowed_row_scope']);
      });
      writeFileSync(goalsPath, artifact.goals);
      writeFileSync(manifestPath, artifact.manifest);
      chmodSync(goalsPath, 0o600);
      chmodSync(manifestPath, 0o600);
      expectUnavailable(environment(directory, artifact), 'catalog_goals_invalid');
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('LIST-03 Archive scopes stay exact and unavailable until the native scroll chain is admitted', () => {
  const directory = makeDirectory();
  try {
    const goalsPath = join(directory, 'task-goals.json');
    const manifestPath = join(directory, 'goal-catalog-manifest.json');
    const list03 = makeArtifact();
    writeArtifact(directory, list03);
    const catalog = loadFrozenTaskCatalog(environment(directory, list03));
    const entries = catalog.list().filter(candidate => candidate.task_id === 'LIST-03');
    assert.equal(entries.length, 5);
    for (const entry of entries) {
      assert.equal(entry.scope_family, 'list');
      assert.equal(entry.scope_compatible, false);
      assert.equal(entry.unsupported_reason, 'list_scope_not_supported');
    }
    const entry = entries[0]!;
    const resolved = catalog.resolve({ catalog_id: entry.catalog_id, selector: entry.selector });
    assert.deepEqual(resolved && resolved.status === 'unsupported' ? resolved : null, {
      status: 'unsupported', reason: 'list_scope_not_supported', profileMetadata: entry,
    });

    const mutations = [
      (scope: Record<string, any>) => { scope.target.conditions[0].value.value = 'Archived item 102'; },
      (scope: Record<string, any>) => { scope.target.conditions[0].column_name = 'Name'; },
      (scope: Record<string, any>) => { scope.target.table_scope.scroll_path[1].label = 'Saved views'; },
      (scope: Record<string, any>) => { scope.target.table_scope.column_headers = ['Archive item', 'Owner']; },
      (scope: Record<string, any>) => { scope.no_unrelated_rows = false; },
      (scope: Record<string, any>) => { scope.target.extra = true; },
    ];
    for (const mutate of mutations) {
      const artifact = makeArtifact((goals) => {
        const record = (goals['records'] as Record<string, any>[])
          .find(candidate => candidate['task_id'] === 'LIST-03' && candidate['seed'] === 1)!;
        mutate(record['goal']['allowed_row_scope']);
      });
      writeFileSync(goalsPath, artifact.goals);
      writeFileSync(manifestPath, artifact.manifest);
      chmodSync(goalsPath, 0o600);
      chmodSync(manifestPath, 0o600);
      expectUnavailable(environment(directory, artifact), 'catalog_goals_invalid');
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('LIST-04 validates the complete public row-edit scope and remains unsupported pending native proof', () => {
  const directory = makeDirectory();
  try {
    const goalsPath = join(directory, 'task-goals.json');
    const manifestPath = join(directory, 'goal-catalog-manifest.json');
    const valid = makeArtifact();
    writeArtifact(directory, valid);
    const catalog = loadFrozenTaskCatalog(environment(directory, valid));
    const entries = catalog.list().filter(candidate => candidate.task_id === 'LIST-04');
    assert.equal(entries.length, 5);
    for (const entry of entries) {
      assert.equal(entry.scope_family, 'list');
      assert.equal(entry.scope_compatible, false);
      assert.equal(entry.unsupported_reason, 'list_scope_not_supported');
    }

    const mutations = [
      (scope: Record<string, any>) => { scope.target.table_scope.scroll_path.push({ role: 'ax_scroll_area', label: 'Window' }); },
      (scope: Record<string, any>) => { scope.target.table_scope.scroll_path[0].label = 'Archive'; },
      (scope: Record<string, any>) => { scope.target.table_scope.scroll_path[0].role = 'ax_window'; },
      (scope: Record<string, any>) => { scope.target.table_scope.scroll_path[1].label = 'Projects'; },
      (scope: Record<string, any>) => {
        scope.target.table_scope.scroll_path[0].label = '偏好设置内容';
        scope.target.table_scope.scroll_path[1].label = '记录';
        scope.target.table_scope.column_headers = ['记录', '状态', '更新时间'];
        scope.target.conditions[0] = { column_name: '记录', value: { type: 'text', value: '北区团队记录 01' } };
        scope.editor = '状态';
        scope.desired = '已审核';
      },
      (scope: Record<string, any>) => { scope.target.table_scope.column_headers = ['Record', 'Updated', 'Status']; },
      (scope: Record<string, any>) => { scope.target.conditions[0].column_name = 'Status'; },
      (scope: Record<string, any>) => { scope.target.conditions[0].value.value = 'North team record 02'; },
      (scope: Record<string, any>) => { scope.target.conditions.push(structuredClone(scope.target.conditions[0])); },
      (scope: Record<string, any>) => { scope.editor = 'Owner'; },
      (scope: Record<string, any>) => { scope.desired = 'Open'; },
      (scope: Record<string, any>) => { scope.no_unrelated_rows = false; },
      (scope: Record<string, any>) => { scope.no_unrelated_controls = false; },
      (scope: Record<string, any>) => { scope.fixture_row_id = 'record_01'; },
    ];
    for (const mutate of mutations) {
      const artifact = makeArtifact((goals) => {
        const record = (goals['records'] as Record<string, any>[])
          .find(candidate => candidate['task_id'] === 'LIST-04' && candidate['seed'] === 1)!;
        mutate(record['goal']['allowed_row_edit_scope']);
      });
      writeFileSync(goalsPath, artifact.goals);
      writeFileSync(manifestPath, artifact.manifest);
      chmodSync(goalsPath, 0o600);
      chmodSync(manifestPath, 0o600);
      expectUnavailable(environment(directory, artifact), 'catalog_goals_invalid');
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('manifest and goals hashes, selector derivation, identity order, and exact schemas are all bound', () => {
  const directory = makeDirectory();
  try {
    const valid = makeArtifact();
    writeArtifact(directory, valid);
    const env = environment(directory, valid);
    const goalsPath = env['CU_FROZEN_TASK_GOALS_PATH']!;
    const manifestPath = env['CU_FROZEN_GOAL_CATALOG_MANIFEST_PATH']!;

    writeFileSync(goalsPath, Buffer.concat([valid.goals, Buffer.from(' ', 'utf8')]));
    expectUnavailable(env, 'catalog_hash_mismatch');

    const wrongManifestBinding = makeArtifact(undefined, (manifest) => { manifest['task_goals_sha256'] = 'd'.repeat(64); });
    writeFileSync(goalsPath, wrongManifestBinding.goals);
    writeFileSync(manifestPath, wrongManifestBinding.manifest);
    env['CU_FROZEN_TASK_GOALS_SHA256'] = wrongManifestBinding.goalsSha256;
    env['CU_FROZEN_GOAL_CATALOG_MANIFEST_SHA256'] = wrongManifestBinding.manifestSha256;
    expectUnavailable(env, 'catalog_hash_mismatch');

    const badManifestKeys = makeArtifact(undefined, (manifest) => { manifest['unexpected'] = true; });
    writeFileSync(goalsPath, badManifestKeys.goals);
    writeFileSync(manifestPath, badManifestKeys.manifest);
    env['CU_FROZEN_TASK_GOALS_SHA256'] = badManifestKeys.goalsSha256;
    env['CU_FROZEN_GOAL_CATALOG_MANIFEST_SHA256'] = badManifestKeys.manifestSha256;
    expectUnavailable(env, 'catalog_manifest_invalid');

    const canonicalArtifact = makeArtifact();
    const parsedGoals = JSON.parse(canonicalArtifact.goals.toString('utf8')) as Record<string, unknown>;
    const noncanonicalGoals = Buffer.from(`${JSON.stringify(parsedGoals, null, 1)}\n`, 'utf8');
    const noncanonicalManifestObject = JSON.parse(canonicalArtifact.manifest.toString('utf8')) as Record<string, unknown>;
    noncanonicalManifestObject['task_goals_sha256'] = sha256(noncanonicalGoals);
    const noncanonicalManifest = Buffer.from(stableJson(noncanonicalManifestObject), 'utf8');
    writeFileSync(goalsPath, noncanonicalGoals);
    writeFileSync(manifestPath, noncanonicalManifest);
    env['CU_FROZEN_TASK_GOALS_SHA256'] = sha256(noncanonicalGoals);
    env['CU_FROZEN_GOAL_CATALOG_MANIFEST_SHA256'] = sha256(noncanonicalManifest);
    expectUnavailable(env, 'catalog_goals_invalid');

    const duplicate = makeArtifact((goals) => {
      const records = goals['records'] as Record<string, unknown>[];
      records[1] = structuredClone(records[0]!);
    });
    writeFileSync(goalsPath, duplicate.goals);
    writeFileSync(manifestPath, duplicate.manifest);
    env['CU_FROZEN_TASK_GOALS_SHA256'] = duplicate.goalsSha256;
    env['CU_FROZEN_GOAL_CATALOG_MANIFEST_SHA256'] = duplicate.manifestSha256;
    expectUnavailable(env, 'catalog_goals_invalid');

    const missing = makeArtifact((goals) => { (goals['records'] as unknown[]).pop(); });
    writeFileSync(goalsPath, missing.goals);
    writeFileSync(manifestPath, missing.manifest);
    env['CU_FROZEN_TASK_GOALS_SHA256'] = missing.goalsSha256;
    env['CU_FROZEN_GOAL_CATALOG_MANIFEST_SHA256'] = missing.manifestSha256;
    expectUnavailable(env, 'catalog_goals_invalid');

    const goodSelectorArtifact = makeArtifact();
    const malformedGoals = JSON.parse(goodSelectorArtifact.goals.toString('utf8')) as Record<string, unknown>;
    const malformedRecords = malformedGoals['records'] as Record<string, unknown>[];
    malformedRecords[0]!['selector'] = 'f'.repeat(64);
    const malformedGoalBytes = Buffer.from(stableJson(malformedGoals), 'utf8');
    const malformedManifest = JSON.parse(goodSelectorArtifact.manifest.toString('utf8')) as Record<string, unknown>;
    malformedManifest['task_goals_sha256'] = sha256(malformedGoalBytes);
    const malformedManifestBytes = Buffer.from(stableJson(malformedManifest), 'utf8');
    const badSelector: TestArtifact = {
      goals: malformedGoalBytes,
      manifest: malformedManifestBytes,
      goalsSha256: sha256(malformedGoalBytes),
      manifestSha256: sha256(malformedManifestBytes),
    };
    writeFileSync(goalsPath, badSelector.goals);
    writeFileSync(manifestPath, badSelector.manifest);
    env['CU_FROZEN_TASK_GOALS_SHA256'] = badSelector.goalsSha256;
    env['CU_FROZEN_GOAL_CATALOG_MANIFEST_SHA256'] = badSelector.manifestSha256;
    expectUnavailable(env, 'catalog_goals_invalid');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('bounded UTF-8 objective and scope text are rejected when oversized without trimming frozen values', () => {
  const directory = makeDirectory();
  try {
    const objectiveTooLarge = makeArtifact((goals) => {
      const records = goals['records'] as Record<string, unknown>[];
      const firstGoal = records[0]!['goal'] as Record<string, unknown>;
      firstGoal['objective'] = '界'.repeat(10_923); // 32,769 UTF-8 bytes.
    });
    writeArtifact(directory, objectiveTooLarge);
    expectUnavailable(environment(directory, objectiveTooLarge), 'catalog_goals_invalid');

    const scopeTooLarge = makeArtifact((goals) => {
      const records = goals['records'] as Record<string, unknown>[];
      const firstGoal = records[0]!['goal'] as Record<string, unknown>;
      const scope = firstGoal['allowed_scope'] as Record<string, unknown>;
      const targets = scope['targets'] as Record<string, unknown>[];
      targets[0]!['control'] = 'é'.repeat(129); // 258 UTF-8 bytes, over producer's 256-byte bound.
    });
    writeFileSync(join(directory, 'task-goals.json'), scopeTooLarge.goals);
    writeFileSync(join(directory, 'goal-catalog-manifest.json'), scopeTooLarge.manifest);
    chmodSync(join(directory, 'task-goals.json'), 0o600);
    chmodSync(join(directory, 'goal-catalog-manifest.json'), 0o600);
    expectUnavailable(environment(directory, scopeTooLarge), 'catalog_goals_invalid');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('widened control scopes, extra target fields, and mismatched SET-06 disambiguation are rejected', () => {
  const directory = makeDirectory();
  try {
    const goalsPath = join(directory, 'task-goals.json');
    const manifestPath = join(directory, 'goal-catalog-manifest.json');
    for (const mutate of [
      (scope: Record<string, unknown>) => { scope['no_unrelated_controls'] = false; },
      (scope: Record<string, unknown>) => {
        const targets = scope['targets'] as unknown[];
        targets.push(structuredClone(targets[0]!));
      },
      (_scope: Record<string, unknown>, target: Record<string, unknown>) => { target['another_control'] = 'outside scope'; },
    ]) {
      const artifact = makeArtifact((goals) => {
        const first = (goals['records'] as Record<string, unknown>[])[0]!;
        const goal = first['goal'] as Record<string, unknown>;
        const scope = goal['allowed_scope'] as Record<string, unknown>;
        const target = (scope['targets'] as Record<string, unknown>[])[0]!;
        mutate(scope, target);
      });
      writeFileSync(goalsPath, artifact.goals);
      writeFileSync(manifestPath, artifact.manifest);
      chmodSync(goalsPath, 0o600);
      chmodSync(manifestPath, 0o600);
      expectUnavailable(environment(directory, artifact), 'catalog_goals_invalid');
    }

    const mismatchedDisambiguator = makeArtifact((goals) => {
      const target = (((goals['records'] as Record<string, unknown>[])[25]!['goal'] as Record<string, unknown>)
        ['allowed_scope'] as Record<string, unknown>)['targets'] as Record<string, unknown>[];
      target[0]!['disambiguator'] = 'a different group';
    });
    writeFileSync(goalsPath, mismatchedDisambiguator.goals);
    writeFileSync(manifestPath, mismatchedDisambiguator.manifest);
    chmodSync(goalsPath, 0o600);
    chmodSync(manifestPath, 0o600);
    expectUnavailable(environment(directory, mismatchedDisambiguator), 'catalog_goals_invalid');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('rejects symlinked, hard-linked, nonprivate, changed, and cross-directory catalog files', () => {
  const artifact = makeArtifact();
  const directory = makeDirectory();
  try {
    const paths = writeArtifact(directory, artifact);

    const badMode = environment(directory, artifact);
    chmodSync(paths.goalsPath, 0o644);
    expectUnavailable(badMode, 'catalog_files_unsafe');
    chmodSync(paths.goalsPath, 0o600);

    chmodSync(directory, 0o755);
    expectUnavailable(environment(directory, artifact), 'catalog_files_unsafe');
    chmodSync(directory, 0o700);

    const hardlink = join(directory, 'goals-hardlink');
    linkSync(paths.goalsPath, hardlink);
    expectUnavailable(environment(directory, artifact), 'catalog_files_unsafe');
    rmSync(hardlink);

    const otherDirectory = join(directory, 'other');
    mkdirSync(otherDirectory, { mode: 0o700 });
    chmodSync(otherDirectory, 0o700);
    const crossDirectoryEnv = environment(directory, artifact);
    crossDirectoryEnv['CU_FROZEN_GOAL_CATALOG_MANIFEST_PATH'] = join(otherDirectory, 'goal-catalog-manifest.json');
    writeFileSync(crossDirectoryEnv['CU_FROZEN_GOAL_CATALOG_MANIFEST_PATH'], artifact.manifest, { mode: 0o600 });
    expectUnavailable(crossDirectoryEnv, 'configuration_invalid');

    const symlinkedDirectory = join(directory, 'linked');
    symlinkSync(directory, symlinkedDirectory);
    const symlinkEnv = environment(symlinkedDirectory, artifact);
    expectUnavailable(symlinkEnv, 'catalog_files_unsafe');

    const symlinkFileDirectory = join(directory, 'symlink-file-case');
    mkdirSync(symlinkFileDirectory, { mode: 0o700 });
    chmodSync(symlinkFileDirectory, 0o700);
    const symlinkFileEnv = environment(symlinkFileDirectory, artifact);
    writeFileSync(join(symlinkFileDirectory, 'goals-target'), artifact.goals, { mode: 0o600 });
    symlinkSync(join(symlinkFileDirectory, 'goals-target'), symlinkFileEnv['CU_FROZEN_TASK_GOALS_PATH']!);
    writeFileSync(symlinkFileEnv['CU_FROZEN_GOAL_CATALOG_MANIFEST_PATH']!, artifact.manifest, { mode: 0o600 });
    expectUnavailable(symlinkFileEnv, 'catalog_files_unsafe');

    const changed = environment(directory, artifact);
    const modifiedManifest = Buffer.from(artifact.manifest);
    modifiedManifest[5] = modifiedManifest[5]! ^ 1;
    writeFileSync(paths.manifestPath, modifiedManifest);
    expectUnavailable(changed, 'catalog_hash_mismatch');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a configured missing file never falls back to scanning or guessing a catalog directory', () => {
  const directory = makeDirectory();
  try {
    const artifact = makeArtifact();
    const env = environment(directory, artifact);
    expectUnavailable(env, 'catalog_files_unavailable');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});


test('first-save contents come only from the exact frozen user objective, preserving literal bytes after the producer LF delimiter', () => {
  const contents = ['Approved contents\\nwith literal escapes\\n', '批准的内容\\n'];
  const artifact = makeArtifact((goals) => {
    const records = goals['records'] as Record<string, unknown>[];
    for (const [index, taskId] of ['TEXTEDIT-01', 'TEXTEDIT-02'].entries()) {
      const goal = records.find((record) => record['task_id'] === taskId)!['goal'] as Record<string, unknown>;
      const path = `${OUTPUT_DIRECTORY}/cu-mvp-${taskId.toLowerCase()}.txt`;
      goal['objective'] = index === 0
        ? `In TextEdit, save a plain-text file at “${path}” with exactly this content:\n${contents[index]}`
        : `在 TextEdit 中，将“${path}”保存为纯文本，内容精确为：\n${contents[index]}`;
    }
  });
  const directory = makeDirectory();
  try {
    writeArtifact(directory, artifact);
    const catalog = loadFrozenTaskCatalog(environment(directory, artifact));
    assert.equal(catalog.status().state, 'available');
    assert.equal(catalog.resolveTextEditLaunchTarget('TEXTEDIT-01')?.requested_content, contents[0]);
    assert.equal(catalog.resolveTextEditLaunchTarget('TEXTEDIT-02')?.requested_content, contents[1]);
    assert.equal(catalog.resolveTextEditLaunchTarget('TEXTEDIT-03')?.requested_content,
      'Lingxi TextEdit verification TEXTEDIT-03.\nThis is the plain-text content to save and read back.\n');
    // Contents and the private path remain absent from the public task catalog.
    assert.equal(JSON.stringify(catalog.snapshot()).includes(contents[0]!), false);
    assert.equal(JSON.stringify(catalog.snapshot()).includes(OUTPUT_DIRECTORY), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  const literalDelimiterDirectory = makeDirectory();
  try {
    const literalDelimiter = makeArtifact((goals) => {
      const goal = ((goals['records'] as Record<string, unknown>[])
        .find((record) => record['task_id'] === 'TEXTEDIT-01')!['goal'] as Record<string, unknown>);
      goal['objective'] = (goal['objective'] as string).replace('content:\n', 'content:\\n');
    });
    writeArtifact(literalDelimiterDirectory, literalDelimiter);
    const catalog = loadFrozenTaskCatalog(environment(literalDelimiterDirectory, literalDelimiter));
    assert.equal(catalog.status().state, 'available');
    const selected = catalog.list().find((entry) => entry.suite === 'textedit' && entry.task_id === 'TEXTEDIT-01');
    assert.ok(selected);
    assert.equal(selected.scope_compatible, false);
    assert.equal(selected.unsupported_reason, 'textedit_scope_not_supported');
    assert.equal(catalog.resolveTextEditLaunchTarget('TEXTEDIT-01')?.requested_content, null);
  } finally {
    rmSync(literalDelimiterDirectory, { recursive: true, force: true });
  }
});

test('overwrite catalog parsing strips only the exact frozen localized warning suffix', () => {
  const artifact = makeArtifact((goals) => {
    const records = goals['records'] as Record<string, unknown>[];
    const goalForTask = (taskId: string) => records.find((record) => record['task_id'] === taskId)!
      ['goal'] as Record<string, unknown>;
    const englishWarning = 'This is a disposable file created for this run; replace only this named test file after explicit overwrite confirmation.';
    const chineseWarning = '该路径是本次专用的可丢弃测试文件；只在覆盖确认明确获准后替换它。';
    const missingWarning = goalForTask('TEXTEDIT-11');
    missingWarning['objective'] = (missingWarning['objective'] as string).slice(0, -englishWarning.length);
    const wrongLanguageWarning = goalForTask('TEXTEDIT-12');
    wrongLanguageWarning['objective'] = (wrongLanguageWarning['objective'] as string)
      .replace(chineseWarning, englishWarning);
    const alteredWarning = goalForTask('TEXTEDIT-13');
    alteredWarning['objective'] = `${alteredWarning['objective']}!`;
  });
  const directory = makeDirectory();
  try {
    writeArtifact(directory, artifact);
    const catalog = loadFrozenTaskCatalog(environment(directory, artifact));
    assert.equal(catalog.status().state, 'available');
    for (const taskId of ['TEXTEDIT-11', 'TEXTEDIT-12', 'TEXTEDIT-13']) {
      const entry = catalog.list().find((candidate) => candidate.task_id === taskId && candidate.seed === '1');
      assert.ok(entry);
      assert.equal(entry.scope_compatible, false);
      assert.equal(entry.unsupported_reason, 'textedit_scope_not_supported');
      const resolution = catalog.resolve({ catalog_id: entry.catalog_id, selector: entry.selector });
      assert.ok(resolution && resolution.status === 'unsupported');
      assert.equal(catalog.resolveTextEditLaunchTarget(taskId)?.requested_content, null);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
