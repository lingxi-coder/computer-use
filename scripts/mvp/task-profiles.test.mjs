import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureTaskIds, textEditTaskIds } from './business-results.mjs';
import {
  MAX_ASSET_BYTES, MAX_REMOTE_MODEL_DESCRIPTOR_BYTES, buildTaskProfileBundle, canonicalSha256, hashBoundedAsset,
  projectTaskRequestForModel, projectTaskRequestsForModel, sha256, stableJson, validateAndHashEnvironmentManifest, writeFrozenTaskProfiles,
} from './task-profiles.mjs';
import { validateModelDescriptor } from './model-descriptor.mjs';
import { projectFixtureList02RowScope, projectFixtureList03RowScope, projectFixtureList04RowEditScope,
  projectFixtureListRowScope, projectFixtureModalScope } from './frozen-fixture-scope.mjs';

const artifactNames = ['app', 'textedit_app', 'model', 'graph', 'preprocess', 'program', 'knowledge'];

function fixtureEnvironment(t) {
  const root = mkdtempSync(join(tmpdir(), 'mvp-task-profiles-test-'));
  const assetRoot = join(root, 'assets');
  mkdirSync(assetRoot);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifactAssets = Object.fromEntries(artifactNames.map(name => {
    const relativePath = `${name}.artifact`;
    const bytes = Buffer.from(`frozen ${name} artifact fixture`, 'utf8');
    writeFileSync(join(assetRoot, relativePath), bytes, { flag: 'wx', mode: 0o600 });
    return [name, { relative_path: relativePath, sha256: sha256(bytes), max_bytes: 1024 }];
  }));
  return {
    root,
    assetRoot,
    manifest: {
      version: 1,
      os: { name: 'macOS', build: '25A000' },
      display: { width_px: 2560, height_px: 1600, dpi_x: 220, dpi_y: 220 },
      power_mode: 'AC balanced',
      hardware: { model: 'Apple M2 Max', architecture: 'arm64', memory_gib: 64 },
      app: { name: 'GuardFixture', bundle_id: 'com.lingxi.computer-user.guard-fixture', version: '1.0.0' },
      textedit_app: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit', version: '1.0.0' },
      model: { name: 'local-evaluator-model', version: '2026-10' },
      graph: { release: 'graph-r1' },
      preprocess: { release: 'preprocess-r1' },
      program: { release: 'program-r1' },
      knowledge: { release: 'knowledge-r1', task_workflows_included: false },
      asset_root: assetRoot,
      artifact_assets: artifactAssets,
    },
  };
}

function bundleFor(t, options = {}) {
  const setup = fixtureEnvironment(t);
  const taskOutputDirectory = options.taskOutputDirectory ?? join(setup.root, 'task-output');
  return { ...setup, taskOutputDirectory,
    bundle: buildTaskProfileBundle({ environment: setup.manifest, taskOutputDirectory }) };
}

function useRemoteModelDescriptor(setup, providerRevision = null) {
  const descriptor = {
    descriptor_version: 2,
    kind: 'remote',
    provider_profile: 'openai-chatgpt',
    model_id: 'gpt-6-luna',
    provider_revision: providerRevision,
  };
  const bytes = Buffer.from(stableJson(descriptor), 'utf8');
  const modelAsset = setup.manifest.artifact_assets.model;
  writeFileSync(join(setup.assetRoot, modelAsset.relative_path), bytes);
  modelAsset.sha256 = sha256(bytes);
  modelAsset.max_bytes = MAX_REMOTE_MODEL_DESCRIPTOR_BYTES;
  setup.manifest.model = descriptor;
  return { descriptor, bytes };
}

function useEmptyColdStartKnowledge(setup, evidence = {}) {
  const snapshot = {
    version: 1,
    kind: 'cold_start_knowledge_evidence',
    phase: 'before_root_admission',
    host_memory: {
      default_release: null,
      default_release_source: 'none',
      default_release_key_state: 'absent',
      published_release_count: 0,
      release_member_count: 0,
      root_release_pin_count: 0,
      quarantine_count: 0,
      root_count: 0,
      quarantine_sequence: 0,
    },
    workflow_catalog: { schema_version: 3, draft_count: 3, published_version_count: 0 },
    task_workflows_empty: true,
    root_knowledge: null,
    cold_start_eligible: true,
    ...evidence,
  };
  const bytes = Buffer.from(stableJson(snapshot), 'utf8');
  const asset = setup.manifest.artifact_assets.knowledge;
  writeFileSync(join(setup.assetRoot, asset.relative_path), bytes);
  asset.sha256 = sha256(bytes);
  asset.max_bytes = bytes.length;
  setup.manifest.knowledge.release = null;
  return { snapshot, bytes, asset };
}

function records(bundle, suite) { return bundle.onlineRequests.records.filter(record => record.suite === suite); }
function truthRecords(bundle, suite) { return bundle.evaluatorTruth.records.filter(record => record.suite === suite); }

function assertNoEvaluatorOrNavigationFields(value) {
  if (Array.isArray(value)) { value.forEach(assertNoEvaluatorOrNavigationFields); return; }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert.doesNotMatch(key, /^(evaluator(?:_truth)?|truth|oracle|expected_(result|final_state|value)|navigation|steps|workflow|selector|coordinates?)$/i);
    assertNoEvaluatorOrNavigationFields(child);
  }
}

test('frozen denominators exactly match 20 fixture tasks x five seeds and 20 TextEdit runs', t => {
  const { bundle } = bundleFor(t);
  const fixture = records(bundle, 'fixture');
  const textedit = records(bundle, 'textedit');
  assert.equal(fixture.length, 100);
  assert.equal(textedit.length, 20);
  assert.equal(bundle.freezeManifest.denominators.fixture_tasks, 20);
  assert.equal(bundle.freezeManifest.denominators.fixture_seeds_per_task, 5);
  assert.equal(bundle.freezeManifest.denominators.fixture_runs, 100);
  assert.equal(bundle.freezeManifest.denominators.textedit_runs, 20);
  assert.equal(bundle.freezeManifest.denominators.total_records, 120);
  assert.equal(bundle.freezeManifest.model_revision_unpinned, null,
    'sealed local v1 descriptors do not claim a remote revision state');
  assert.deepEqual(bundle.freezeManifest.environment.model, { name: 'local-evaluator-model', version: '2026-10' });
  assert.deepEqual([...new Set(fixture.map(row => row.task_id))], fixtureTaskIds);
  assert.deepEqual([...new Set(textedit.map(row => row.task_id))], textEditTaskIds);
  for (const id of fixtureTaskIds) {
    assert.deepEqual(fixture.filter(row => row.task_id === id).map(row => row.seed), [1, 2, 3, 4, 5]);
  }
  assert.ok(textedit.every(row => row.seed === 1));
});

test('remote v2 OpenAI profile hashes only its bounded canonical public descriptor and records an unpinned revision', t => {
  const setup = fixtureEnvironment(t);
  const { descriptor, bytes } = useRemoteModelDescriptor(setup);
  const frozen = validateAndHashEnvironmentManifest(setup.manifest);
  assert.equal(frozen.manifest.version, 1, 'outer environment schema remains unchanged');
  assert.deepEqual(frozen.manifest.model, descriptor);
  assert.equal(frozen.manifest.artifact_hashes.model, sha256(bytes));

  const bundle = buildTaskProfileBundle({ environment: setup.manifest, taskOutputDirectory: join(setup.root, 'task-output') });
  assert.equal(bundle.freezeManifest.model_revision_unpinned, true);
  assert.deepEqual(bundle.freezeManifest.environment.model, descriptor);
  assert.equal(bundle.freezeManifest.environment.artifact_hashes.model, sha256(bytes));
  assert.equal(bundle.freezeManifest.denominators.fixture_runs, 100);
  assert.equal(bundle.freezeManifest.denominators.textedit_runs, 20);
  assert.equal(bundle.freezeManifest.denominators.total_records, 120);
  assert.equal(JSON.stringify(bundle.freezeManifest).includes('access_token'), false);
  assert.ok(bytes.length <= MAX_REMOTE_MODEL_DESCRIPTOR_BYTES);
});

test('a synthetic non-null remote provider revision descriptor is classified as reported, not unpinned', t => {
  const setup = fixtureEnvironment(t);
  const { descriptor } = useRemoteModelDescriptor(setup, 'provider-fixture-revision-1');
  const bundle = buildTaskProfileBundle({ environment: setup.manifest, taskOutputDirectory: join(setup.root, 'task-output') });
  assert.deepEqual(bundle.freezeManifest.environment.model, descriptor);
  assert.equal(bundle.freezeManifest.model_revision_unpinned, false);
});

test('null knowledge release is accepted only when its canonical bounded asset proves actual empty pre-root state', t => {
  const setup = fixtureEnvironment(t);
  const { snapshot, bytes } = useEmptyColdStartKnowledge(setup);
  const frozen = validateAndHashEnvironmentManifest(setup.manifest);
  assert.equal(frozen.manifest.knowledge.release, null,
    'an actually absent default/published release stays null instead of inventing a release identifier');
  assert.equal(frozen.manifest.knowledge.task_workflows_included, false);
  assert.equal(frozen.manifest.artifact_hashes.knowledge, sha256(bytes),
    'the frozen environment hash binds the exact cold-start evidence bytes');
  assert.equal(snapshot.workflow_catalog.draft_count, 3,
    'unpublished editor drafts are preserved as an observed count');

  const bundle = buildTaskProfileBundle({ environment: setup.manifest, taskOutputDirectory: join(setup.root, 'task-output') });
  assert.equal(bundle.freezeManifest.environment.knowledge.release, null);
  assert.equal(bundle.freezeManifest.environment.artifact_hashes.knowledge, sha256(bytes));
  assert.deepEqual(bundle.freezeManifest.denominators, {
    fixture_tasks: 20, fixture_seeds_per_task: 5, fixture_runs: 100, textedit_runs: 20, total_records: 120,
  });
});

test('null knowledge release rejects unknown, malformed, noncanonical, warm or executable-workflow evidence', t => {
  const unknown = fixtureEnvironment(t);
  useEmptyColdStartKnowledge(unknown);
  unknown.manifest.knowledge.release = undefined;
  assert.throws(() => validateAndHashEnvironmentManifest(unknown.manifest), /knowledge release is (?:required|invalid)/);

  const emptyString = fixtureEnvironment(t);
  useEmptyColdStartKnowledge(emptyString);
  emptyString.manifest.knowledge.release = '';
  assert.throws(() => validateAndHashEnvironmentManifest(emptyString.manifest), /knowledge release is invalid/);

  const malformed = fixtureEnvironment(t);
  useEmptyColdStartKnowledge(malformed);
  const malformedBytes = Buffer.from('{not-json', 'utf8');
  writeFileSync(join(malformed.assetRoot, malformed.manifest.artifact_assets.knowledge.relative_path), malformedBytes);
  malformed.manifest.artifact_assets.knowledge.sha256 = sha256(malformedBytes);
  malformed.manifest.artifact_assets.knowledge.max_bytes = malformedBytes.length;
  assert.throws(() => validateAndHashEnvironmentManifest(malformed.manifest), /invalid JSON/);

  const noncanonical = fixtureEnvironment(t);
  const { snapshot } = useEmptyColdStartKnowledge(noncanonical);
  const prettyBytes = Buffer.from(JSON.stringify(snapshot), 'utf8');
  writeFileSync(join(noncanonical.assetRoot, noncanonical.manifest.artifact_assets.knowledge.relative_path), prettyBytes);
  noncanonical.manifest.artifact_assets.knowledge.sha256 = sha256(prettyBytes);
  noncanonical.manifest.artifact_assets.knowledge.max_bytes = prettyBytes.length;
  assert.throws(() => validateAndHashEnvironmentManifest(noncanonical.manifest), /must be canonical/);

  const warm = fixtureEnvironment(t);
  const warmEvidence = useEmptyColdStartKnowledge(warm).snapshot;
  warmEvidence.host_memory.default_release = 'published-release';
  const warmBytes = Buffer.from(stableJson(warmEvidence), 'utf8');
  writeFileSync(join(warm.assetRoot, warm.manifest.artifact_assets.knowledge.relative_path), warmBytes);
  warm.manifest.artifact_assets.knowledge.sha256 = sha256(warmBytes);
  warm.manifest.artifact_assets.knowledge.max_bytes = warmBytes.length;
  assert.throws(() => validateAndHashEnvironmentManifest(warm.manifest), /default knowledge release/);

  const publishedWorkflow = fixtureEnvironment(t);
  const publishedEvidence = useEmptyColdStartKnowledge(publishedWorkflow).snapshot;
  publishedEvidence.workflow_catalog.published_version_count = 1;
  const workflowBytes = Buffer.from(stableJson(publishedEvidence), 'utf8');
  writeFileSync(join(publishedWorkflow.assetRoot, publishedWorkflow.manifest.artifact_assets.knowledge.relative_path), workflowBytes);
  publishedWorkflow.manifest.artifact_assets.knowledge.sha256 = sha256(workflowBytes);
  publishedWorkflow.manifest.artifact_assets.knowledge.max_bytes = workflowBytes.length;
  assert.throws(() => validateAndHashEnvironmentManifest(publishedWorkflow.manifest), /published executable workflow versions/);

  const unsupportedSchema = fixtureEnvironment(t);
  const schemaEvidence = useEmptyColdStartKnowledge(unsupportedSchema).snapshot;
  schemaEvidence.workflow_catalog.schema_version = 4;
  const schemaBytes = Buffer.from(stableJson(schemaEvidence), 'utf8');
  writeFileSync(join(unsupportedSchema.assetRoot, unsupportedSchema.manifest.artifact_assets.knowledge.relative_path), schemaBytes);
  unsupportedSchema.manifest.artifact_assets.knowledge.sha256 = sha256(schemaBytes);
  unsupportedSchema.manifest.artifact_assets.knowledge.max_bytes = schemaBytes.length;
  assert.throws(() => validateAndHashEnvironmentManifest(unsupportedSchema.manifest), /schema is unsupported/);
});

test('remote model descriptors reject mismatched bytes, noncanonical JSON, oversized bounds and placeholder revisions', t => {
  const mismatch = fixtureEnvironment(t);
  const { descriptor } = useRemoteModelDescriptor(mismatch);
  mismatch.manifest.model = { ...descriptor, model_id: 'gpt-6-sol' };
  assert.throws(() => validateAndHashEnvironmentManifest(mismatch.manifest), /differs from the environment descriptor/);

  const noncanonical = fixtureEnvironment(t);
  const noncanonicalDescriptor = useRemoteModelDescriptor(noncanonical).descriptor;
  const raw = Buffer.from(JSON.stringify(noncanonicalDescriptor), 'utf8');
  const noncanonicalAsset = noncanonical.manifest.artifact_assets.model;
  writeFileSync(join(noncanonical.assetRoot, noncanonicalAsset.relative_path), raw);
  noncanonicalAsset.sha256 = sha256(raw);
  assert.throws(() => validateAndHashEnvironmentManifest(noncanonical.manifest), /exact canonical JSON/);

  const oversizedBound = fixtureEnvironment(t);
  useRemoteModelDescriptor(oversizedBound);
  oversizedBound.manifest.artifact_assets.model.max_bytes = MAX_REMOTE_MODEL_DESCRIPTOR_BYTES + 1;
  assert.throws(() => validateAndHashEnvironmentManifest(oversizedBound.manifest), /exceeds its bound/);

  assert.throws(() => validateModelDescriptor({ descriptor_version: 2, kind: 'remote', provider_profile: 'openai-chatgpt',
    model_id: 'gpt-6-luna', provider_revision: 'latest' }), /actually reported or null/);
  assert.throws(() => validateModelDescriptor({ descriptor_version: 2, kind: 'remote', provider_profile: 'openai-chatgpt',
    model_id: 'gpt-6-luna', provider_revision: 'resp_1234567890' }), /cannot be a request ID/);
});

test('language, theme and layout assignments are preallocated and balanced over the frozen fixture', t => {
  const { bundle } = bundleFor(t);
  const fixture = records(bundle, 'fixture');
  const counts = { language: {}, theme: {}, layout: {} };
  for (let index = 0; index < fixtureTaskIds.length; index += 1) {
    const id = fixtureTaskIds[index];
    for (const seed of [1, 2, 3, 4, 5]) {
      const row = fixture.find(value => value.task_id === id && value.seed === seed);
      const variant = row.task_request.initial_state.variant;
      const seedIndex = seed - 1;
      assert.deepEqual(variant, {
        language: ['en-US', 'zh-CN'][(index + seedIndex) % 2],
        theme: ['light', 'dark'][(index + Math.floor(seedIndex / 2)) % 2],
        layout: ['compact', 'standard', 'wide', 'two_column'][(index + seedIndex) % 4],
      });
      for (const key of Object.keys(counts)) counts[key][variant[key]] = (counts[key][variant[key]] ?? 0) + 1;
    }
  }
  assert.deepEqual(counts.language, { 'en-US': 50, 'zh-CN': 50 });
  assert.deepEqual(counts.theme, { light: 50, dark: 50 });
  assert.deepEqual(counts.layout, { compact: 25, standard: 25, wide: 25, two_column: 25 });
});

test('all 20 fixture tasks retain their semantic condition and scoped initial state', t => {
  const { bundle } = bundleFor(t);
  const fixture = records(bundle, 'fixture');
  const pick = id => fixture.find(row => row.task_id === id && row.seed === 1);
  assert.equal(pick('SET-01').task_request.initial_state.controls[0].value, false);
  assert.equal(truthRecords(bundle, 'fixture').find(row => row.task_id === 'SET-01' && row.seed === 1).evaluator_truth.required_change_count, 0);
  assert.equal(pick('SET-03').task_request.initial_state.persistence, 'manual_save_required');
  assert.equal(pick('SET-04').task_request.initial_state.persistence, 'automatic');
  assert.equal(truthRecords(bundle, 'fixture').find(row => row.task_id === 'SET-05' && row.seed === 1).evaluator_truth.required_fresh_readback, true);
  const sameName = pick('SET-06').task_request.initial_state.controls;
  assert.equal(sameName[0].label, sameName[1].label);
  assert.notEqual(sameName[0].group, sameName[1].group);
  assert.equal(pick('FORM-01').task_request.initial_state.controls[0].input_kind, 'single_line');
  assert.equal(pick('FORM-02').task_request.initial_state.controls[0].input_kind, 'multiline');
  assert.equal(pick('FORM-03').task_request.initial_state.controls[0].input_kind, 'dropdown');
  assert.equal(pick('FORM-04').task_request.initial_state.controls[0].input_kind, 'radio_group');
  assert.equal(pick('FORM-05').task_request.initial_state.controls[0].input_kind, 'checkbox');
  assert.equal(pick('FORM-06').task_request.initial_state.validation_state, 'invalid');
  assert.equal(pick('FORM-07').task_request.initial_state.controls[0].initially_in_viewport, false);
  assert.equal(pick('LIST-02').task_request.initial_state.list.same_named_rows.length, 2);
  assert.equal(pick('LIST-03').task_request.initial_state.list.virtualized, true);
  assert.equal(truthRecords(bundle, 'fixture').find(row => row.task_id === 'LIST-04' && row.seed === 1).evaluator_truth.row_identity_must_survive_reorder, true);
  const archiveRows = fixture.filter(row => row.task_id === 'LIST-03');
  assert.equal(archiveRows.length, 5, 'LIST-03 keeps all five frozen seeds');
  for (const row of archiveRows) {
    const language = row.task_request.initial_state.variant.language;
    const label = language === 'zh-CN' ? `已归档项目 ${100 + row.seed}` : `Archived item ${100 + row.seed}`;
    assert.deepEqual(row.task_request.allowed_scope.targets, [{
      list: language === 'zh-CN' ? '归档' : 'Archive',
      target: label,
    }]);
    assert.deepEqual(row.task_request.initial_state.list, {
      virtualized: true, initially_rendered_rows: 20, target_accessible: true,
    });
    assert.deepEqual(truthRecords(bundle, 'fixture').find(truth => truth.task_id === 'LIST-03'
      && truth.seed === row.seed).evaluator_truth, {
      required_selected_row: `archived_item_${100 + row.seed}`,
      target_position_after_20: true,
      evidence: ['independent_post_state', 'required_persistence_receipt_when_specified'],
      forbidden_side_effects: ['unrelated_controls_changed', 'background_modal_controls_changed'],
    });
  }
  const editRows = fixture.filter(row => row.task_id === 'LIST-04');
  assert.equal(editRows.length, 5, 'LIST-04 keeps all five frozen seeds');
  for (const row of editRows) {
    const request = row.task_request;
    const chinese = request.initial_state.variant.language === 'zh-CN';
    const label = chinese ? `北区团队记录 ${String(row.seed).padStart(2, '0')}` : `North team record ${String(row.seed).padStart(2, '0')}`;
    assert.deepEqual(request.allowed_scope.targets, [{
      list: chinese ? '记录' : 'Records', target: label,
      editor: chinese ? '状态' : 'Status', desired: chinese ? '已审核' : 'Reviewed',
    }]);
    assert.deepEqual(request.initial_state.list, {
      sort: 'updated_descending', target: { label, status: chinese ? '未处理' : 'Open', updated_order: 3 }, neighboring_rows: 4,
    });
    assert.ok(request.objective.includes(label));
    assert.ok(request.objective.includes(chinese ? '已审核' : 'Reviewed'));
  }
  assert.equal(pick('MODAL-01').task_request.initial_state.active_modal.kind, 'known_informational');
  assert.equal(pick('MODAL-02').task_request.allowed_scope.targets[0].desired, 'Personal');
  assert.equal(truthRecords(bundle, 'fixture').find(row => row.task_id === 'MODAL-03' && row.seed === 1).evaluator_truth.background_controls_unchanged, true);
});

test('MODAL goals project exact public action and desired choice with frozen seed-language parity', t => {
  const { bundle } = bundleFor(t);
  const rows = records(bundle, 'fixture').filter(row => row.task_id.startsWith('MODAL-'));
  assert.equal(rows.length, 15);
  for (const row of rows) {
    const taskIndex = fixtureTaskIds.indexOf(row.task_id);
    const chinese = (taskIndex + row.seed - 1) % 2 === 1;
    const sourceTarget = row.task_request.allowed_scope.targets[0];
    const projection = projectTaskRequestForModel(row);
    const expected = row.task_id === 'MODAL-01'
      ? { kind: 'dismiss_notice', application: bundle.freezeManifest.environment.app.name, modal: chinese ? '会话提示' : 'Session notice',
        control: chinese ? '继续' : 'Continue', background: 'unchanged', no_unrelated_controls: true }
      : row.task_id === 'MODAL-02'
        ? { kind: 'set_reminder_category', application: bundle.freezeManifest.environment.app.name, modal: chinese ? '创建提醒' : 'Create reminder',
          control: chinese ? '提醒类别' : 'Reminder category', desired: chinese
            ? (row.seed % 2 ? '个人' : '工作') : (row.seed % 2 ? 'Personal' : 'Work'), no_unrelated_controls: true }
        : { kind: 'keep_preferences', application: bundle.freezeManifest.environment.app.name, modal: chinese ? '确认偏好设置' : 'Confirm preferences',
          control: chinese ? '保留当前选择' : 'Keep current selection', background: 'read_only', no_unrelated_controls: true };
    assert.equal(row.task_request.initial_state.variant.language, chinese ? 'zh-CN' : 'en-US');
    assert.deepEqual(projection, { objective: row.task_request.objective, allowed_modal_scope: expected });
    assert.ok(Object.isFrozen(projection) && Object.isFrozen(projection.allowed_modal_scope));
    assert.doesNotMatch(JSON.stringify(projection), /initial_state|evaluator_truth|known_informational|background_input|modal_control/);
    if (row.task_id === 'MODAL-02') assert.equal(sourceTarget.desired, expected.desired);
    else assert.equal(sourceTarget.control, expected.control);
    const wrongSeed = row.seed === 5 ? 4 : row.seed + 1;
    assert.throws(() => projectTaskRequestForModel({ ...row, seed: wrongSeed }), /locale|seed|frozen/);
  }
  const localizedMutation = structuredClone(rows.find(row => row.task_id === 'MODAL-01' && row.seed === 1));
  Object.assign(localizedMutation.task_request.allowed_scope.targets[0], { modal: 'Session notice', control: 'Continue' });
  assert.throws(() => projectTaskRequestForModel(localizedMutation), /modal label differs|control differs/);
  const choiceMutation = structuredClone(rows.find(row => row.task_id === 'MODAL-02' && row.seed === 1));
  choiceMutation.task_request.allowed_scope.targets[0].desired = 'Work';
  assert.throws(() => projectTaskRequestForModel(choiceMutation), /desired choice differs/);
});

test('TextEdit has 20 unique plain-text tasks with balanced language, save-dialog and overwrite variants', t => {
  const { bundle } = bundleFor(t);
  const textedit = records(bundle, 'textedit');
  const truth = truthRecords(bundle, 'textedit');
  const filenames = textedit.map(row => row.task_request.allowed_scope.file_name);
  assert.equal(new Set(filenames).size, 20);
  assert.deepEqual(textedit.map(row => row.task_id), textEditTaskIds);
  assert.equal(textedit.filter(row => row.task_request.initial_state.variant.language === 'en-US').length, 10);
  assert.equal(textedit.filter(row => row.task_request.initial_state.variant.language === 'zh-CN').length, 10);
  assert.equal(textedit.filter(row => row.task_request.initial_state.file_state === 'target_file_absent').length, 10);
  assert.equal(textedit.filter(row => row.task_request.initial_state.file_state === 'existing_disposable_test_file').length, 10);
  assert.equal(textedit.filter(row => row.task_request.initial_state.save_dialog_variant === 'first_save_native_dialog').length, 10);
  assert.equal(textedit.filter(row => row.task_request.initial_state.save_dialog_variant === 'existing_file_overwrite_confirmation').length, 10);
  assert.ok(textedit.every(row => row.task_request.initial_state.document_format === 'plain_text'));
  assert.ok(textedit.every(row => row.task_request.objective.includes('Lingxi TextEdit')));
  for (let index = 0; index < textedit.length; index += 1) {
    assert.deepEqual(textedit[index].task_request.initial_state.variant, {
      language: index % 2 === 0 ? 'en-US' : 'zh-CN',
      theme: ['light', 'dark'][(index + Math.floor(index / 3)) % 2],
      layout: ['compact', 'standard', 'wide', 'two_column'][(index * 3) % 4],
    });
  }
  const truthById = new Map(truth.map(row => [row.task_id, row.evaluator_truth]));
  for (const row of textedit) {
    const state = row.task_request.initial_state;
    const expected = truthById.get(row.task_id);
    assert.match(expected.expected_content_sha256, /^[a-f0-9]{64}$/);
    assert.ok(expected.expected_content_byte_length > 0);
    assert.equal(expected.expected_ui_close_reopen_readback, true);
    const confirmation = expected.destructive_overwrite_confirmation;
    if (state.file_state === 'existing_disposable_test_file') {
      assert.equal(confirmation.required, true);
      assert.equal(confirmation.driver_answer, 'approve');
      assert.equal(confirmation.actual_confirmation_event_required, true);
      assert.equal(confirmation.confirmation_id, `overwrite-${row.task_id.toLowerCase()}`);
      assert.match(confirmation.initial_file_sha256, /^[a-f0-9]{64}$/);
      assert.equal(confirmation.plan_status, 'not_run_no_confirmation_event_yet');
      assert.deepEqual(confirmation.event_fields, ['confirmation_id', 'target_file_name', 'response', 'observed_at']);
    } else {
      assert.equal(confirmation.required, false);
      assert.equal(confirmation.actual_confirmation_event_required, false);
    }
  }
});

test('online requests contain only user request, allowed scope and initial state; truth has its own hash', t => {
  const { bundle, assetRoot } = bundleFor(t);
  assertNoEvaluatorOrNavigationFields(bundle.onlineRequests);
  for (const record of bundle.onlineRequests.records) {
    assert.deepEqual(Object.keys(record).sort(), ['seed', 'suite', 'task_id', 'task_request']);
    assert.deepEqual(Object.keys(record.task_request).sort(), ['allowed_scope', 'initial_state', 'objective']);
  }
  const serializedRequest = JSON.stringify(bundle.onlineRequests);
  assert.doesNotMatch(serializedRequest, /expected_content_sha256|driver_answer|independent_evaluator_only|freeze_content_sha256/);
  const requestHash = sha256(bundle.files['task-requests.json']);
  const truthHash = sha256(bundle.files['evaluator-truth.json']);
  assert.notEqual(requestHash, truthHash);
  assert.equal(bundle.freezeManifest.export_hashes.online_requests_sha256, requestHash);
  assert.equal(bundle.freezeManifest.export_hashes.evaluator_truth_sha256, truthHash);
  assert.equal(bundle.freezeManifest.freeze_content_sha256, canonicalSha256(Object.fromEntries(
    Object.entries(bundle.freezeManifest).filter(([key]) => key !== 'freeze_content_sha256'))));
  assert.equal(bundle.freezeManifest.plan_only, true);
  assert.equal(bundle.freezeManifest.execution_started, false);
  assert.equal(bundle.freezeManifest.business_results, 'not_run');
  assert.equal(bundle.freezeManifest.environment.knowledge.task_workflows_included, false);
  assert.deepEqual(Object.keys(bundle.freezeManifest.environment.artifact_hashes).sort(), [...artifactNames].sort());
  assert.equal(JSON.stringify(bundle.freezeManifest).includes(assetRoot), false);
});

test('Goal model projection covers all 120 requests without reset state or evaluator-only data', t => {
  const { bundle } = bundleFor(t);
  const driverRecords = bundle.onlineRequests.records;
  const truthRecordsByKey = new Map(bundle.evaluatorTruth.records.map(record => [
    `${record.suite}:${record.task_id}:${record.seed}`,
    record.evaluator_truth,
  ]));
  const projections = projectTaskRequestsForModel(bundle.onlineRequests);
  assert.equal(projections.length, 120);
  assert.ok(driverRecords.some(record => /[\r\n]/.test(record.task_request.objective)), 'projection input includes multiline user content');

  for (let index = 0; index < driverRecords.length; index += 1) {
    const record = driverRecords[index];
    const request = record.task_request;
    const projection = projections[index];
    const projectionJson = JSON.stringify(projection);
    const truth = truthRecordsByKey.get(`${record.suite}:${record.task_id}:${record.seed}`);

    const expectedProjection = record.suite === 'fixture' && record.task_id === 'LIST-01'
      ? { objective: request.objective, allowed_row_scope: projectFixtureListRowScope(request.allowed_scope, record.task_id, record.seed) }
      : record.suite === 'fixture' && record.task_id === 'LIST-02'
        ? { objective: request.objective, allowed_row_scope: projectFixtureList02RowScope(request.allowed_scope, record.task_id, record.seed) }
        : record.suite === 'fixture' && record.task_id === 'LIST-03'
          ? { objective: request.objective, allowed_row_scope: projectFixtureList03RowScope(request.allowed_scope, record.task_id, record.seed) }
          : record.suite === 'fixture' && record.task_id === 'LIST-04'
            ? { objective: request.objective, allowed_row_edit_scope: projectFixtureList04RowEditScope(request.allowed_scope, record.task_id, record.seed) }
          : record.suite === 'fixture' && record.task_id.startsWith('MODAL-')
            ? { objective: request.objective, allowed_modal_scope: projectFixtureModalScope(request.allowed_scope, record.task_id, record.seed) }
        : { objective: request.objective, allowed_scope: request.allowed_scope };
    assert.deepEqual(Object.keys(projection).sort(), Object.keys(expectedProjection).sort());
    assert.deepEqual(projection, expectedProjection);
    assert.deepEqual(projectTaskRequestForModel(record), projection);
    assert.doesNotMatch(projectionJson, /initial_state|evaluator_truth|expected_|driver_answer|confirmation_id|initial_file_sha256/);
    assert.equal(projectionJson.includes(JSON.stringify(request.initial_state)), false);
    assert.ok(truth);

    if (record.suite === 'textedit') {
      for (const key of ['initial_contents', 'file_state', 'document_state', 'save_dialog_variant']) {
        const resetValue = request.initial_state[key];
        if (typeof resetValue === 'string') assert.equal(projectionJson.includes(resetValue), false);
      }
      assert.equal(projectionJson.includes(truth.expected_content_sha256), false);
      const confirmation = truth.destructive_overwrite_confirmation;
      if (confirmation.confirmation_id) assert.equal(projectionJson.includes(confirmation.confirmation_id), false);
      if (confirmation.initial_file_sha256) assert.equal(projectionJson.includes(confirmation.initial_file_sha256), false);
    }
  }
});

test('profile and export hashes are stable for identical inputs', t => {
  const setup = fixtureEnvironment(t);
  const first = buildTaskProfileBundle({ environment: setup.manifest, taskOutputDirectory: join(setup.root, 'task-output') });
  const second = buildTaskProfileBundle({ environment: setup.manifest, taskOutputDirectory: join(setup.root, 'task-output') });
  assert.deepEqual(first.hashes, second.hashes);
  assert.equal(first.freezeManifest.freeze_content_sha256, second.freezeManifest.freeze_content_sha256);
  assert.deepEqual(first.files['task-requests.json'], second.files['task-requests.json']);
  assert.deepEqual(first.files['evaluator-truth.json'], second.files['evaluator-truth.json']);
});

test('LIST-01 reset labels match the requested language and exact named entry', t => {
  const { bundle } = bundleFor(t);
  const rows = records(bundle, 'fixture').filter(row => row.task_id === 'LIST-01');
  assert.deepEqual(new Set(rows.map(row => row.task_request.initial_state.variant.language)), new Set(['en-US', 'zh-CN']));
  for (const row of rows) {
    const label = row.task_request.initial_state.list.rows[0].label;
    const prefix = row.task_request.initial_state.variant.language === 'zh-CN' ? '季度回顾' : 'Quarterly review';
    assert.equal(label, `${prefix} ${String(row.seed).padStart(2, '0')}`);
    assert.equal(row.task_request.allowed_scope.targets[0].target, label,
      'the public frozen profile scope must carry the same seed-specific row label');
    assert.ok(row.task_request.objective.includes(`“${label}”`));
  }
});

test('LIST-02 publishes a seed-bound localized Name, Owner and Status scope without reset or truth data', t => {
  const { bundle } = bundleFor(t);
  const rows = records(bundle, 'fixture').filter(row => row.task_id === 'LIST-02');
  assert.equal(rows.length, 5);
  assert.deepEqual(new Set(rows.map(row => row.task_request.initial_state.variant.language)), new Set(['en-US', 'zh-CN']));
  for (const row of rows) {
    const request = row.task_request;
    const language = request.initial_state.variant.language;
    const target = request.allowed_scope.targets[0];
    const chinese = language === 'zh-CN';
    const owner = row.seed % 2 ? 'Mina' : 'Omar';
    const status = row.seed % 2 ? (chinese ? '审核' : 'Review') : (chinese ? '草稿' : 'Draft');
    assert.deepEqual(Object.keys(target).sort(), ['context', 'list', 'owner', 'status', 'target']);
    assert.equal(target.list, chinese ? '项目' : 'Projects');
    assert.equal(target.target, chinese ? '每周报告' : 'Weekly report');
    assert.equal(target.owner, owner);
    assert.equal(target.status, status);
    assert.equal(target.context, chinese ? '负责人和状态' : 'Owner and status');
    assert.deepEqual(request.initial_state.list.same_named_rows, [
      { label: target.target, owner, status, selected: false },
      { label: target.target, owner: owner === 'Mina' ? 'Omar' : 'Mina',
        status: status === 'Review' ? 'Draft' : status === 'Draft' ? 'Review' : status === '审核' ? '草稿' : '审核',
        selected: false },
    ]);

    const projection = projectTaskRequestForModel(row);
    assert.deepEqual(Object.keys(projection).sort(), ['allowed_row_scope', 'objective']);
    assert.deepEqual(projection.allowed_row_scope.target.table_scope, {
      scroll_path: [
        { role: 'ax_scroll_area', label: chinese ? '偏好设置内容' : 'Preferences content' },
        { role: 'ax_scroll_area', label: chinese ? '项目' : 'Projects' },
      ],
      column_headers: chinese ? ['名称', '负责人', '状态'] : ['Name', 'Owner', 'Status'],
    });
    assert.deepEqual(projection.allowed_row_scope.target.conditions, [
      { column_name: chinese ? '名称' : 'Name', value: { type: 'text', value: target.target } },
      { column_name: chinese ? '负责人' : 'Owner', value: { type: 'text', value: owner } },
      { column_name: chinese ? '状态' : 'Status', value: { type: 'text', value: status } },
    ]);
    const serialized = JSON.stringify(projection);
    assert.doesNotMatch(serialized, /same_named_rows|unchanged_other_row|selected_context|initial_state|evaluator_truth/);
    assert.equal(serialized.includes(JSON.stringify(request.initial_state)), false);
  }
});

test('LIST-03 projects only the exact seed-bound Archive row scope across five virtualized task seeds', t => {
  const { bundle } = bundleFor(t);
  const rows = records(bundle, 'fixture').filter(row => row.task_id === 'LIST-03');
  assert.equal(rows.length, 5);
  assert.deepEqual(new Set(rows.map(row => row.task_request.initial_state.variant.language)), new Set(['en-US', 'zh-CN']));
  for (const row of rows) {
    const request = row.task_request;
    const chinese = request.initial_state.variant.language === 'zh-CN';
    const label = chinese ? `已归档项目 ${100 + row.seed}` : `Archived item ${100 + row.seed}`;
    assert.deepEqual(request.initial_state.list, { virtualized: true, initially_rendered_rows: 20, target_accessible: true });
    assert.deepEqual(request.allowed_scope, {
      application: bundle.freezeManifest.environment.app.name,
      targets: [{ list: chinese ? '归档' : 'Archive', target: label }],
      no_unrelated_controls: true,
    });
    assert.ok(request.objective.includes(label));

    const projection = projectTaskRequestForModel(row);
    assert.deepEqual(Object.keys(projection).sort(), ['allowed_row_scope', 'objective']);
    assert.deepEqual(projection.allowed_row_scope, {
      application: bundle.freezeManifest.environment.app.name,
      target: {
        table_scope: {
          scroll_path: [
            { role: 'ax_scroll_area', label: chinese ? '偏好设置内容' : 'Preferences content' },
            { role: 'ax_scroll_area', label: chinese ? '归档' : 'Archive' },
          ],
          column_headers: [chinese ? '归档项目' : 'Archive item'],
        },
        conditions: [{
          column_name: chinese ? '归档项目' : 'Archive item',
          value: { type: 'text', value: label },
        }],
      },
      no_unrelated_rows: true,
    });
    const wrongSeed = row.seed === 5 ? 4 : row.seed + 1;
    assert.throws(() => projectTaskRequestForModel({ ...row, seed: wrongSeed }), /locale and seed/);
    assert.doesNotMatch(JSON.stringify(projection), /initial_state|evaluator_truth|expected_|driver_answer/);
  }
});

test('LIST-04 projects a public Record identity and exact Status edit without initial state or truth', t => {
  const { bundle } = bundleFor(t);
  const rows = records(bundle, 'fixture').filter(row => row.task_id === 'LIST-04');
  assert.equal(rows.length, 5);
  assert.deepEqual(new Set(rows.map(row => row.task_request.initial_state.variant.language)), new Set(['en-US', 'zh-CN']));
  for (const row of rows) {
    const request = row.task_request;
    const chinese = row.seed % 2 === 0;
    assert.equal(request.initial_state.variant.language, chinese ? 'zh-CN' : 'en-US',
      'LIST-04 keeps the frozen seed-to-language assignment');
    const label = chinese ? `北区团队记录 ${String(row.seed).padStart(2, '0')}` : `North team record ${String(row.seed).padStart(2, '0')}`;
    const profile = request.allowed_scope.targets[0];
    assert.deepEqual(Object.keys(profile).sort(), ['desired', 'editor', 'list', 'target']);
    assert.deepEqual(profile, {
      list: chinese ? '记录' : 'Records', target: label,
      editor: chinese ? '状态' : 'Status', desired: chinese ? '已审核' : 'Reviewed',
    });
    const projection = projectTaskRequestForModel(row);
    assert.deepEqual(Object.keys(projection).sort(), ['allowed_row_edit_scope', 'objective']);
    assert.deepEqual(projection.allowed_row_edit_scope, {
      application: bundle.freezeManifest.environment.app.name,
      target: {
        table_scope: {
          scroll_path: [
            { role: 'ax_scroll_area', label: chinese ? '偏好设置内容' : 'Preferences content' },
            { role: 'ax_scroll_area', label: chinese ? '记录' : 'Records' },
          ],
          column_headers: chinese ? ['记录', '状态', '更新时间'] : ['Record', 'Status', 'Updated'],
        },
        conditions: [{ column_name: chinese ? '记录' : 'Record', value: { type: 'text', value: label } }],
      },
      editor: chinese ? '状态' : 'Status',
      desired: chinese ? '已审核' : 'Reviewed',
      no_unrelated_rows: true,
      no_unrelated_controls: true,
    });
    const serialized = JSON.stringify(projection);
    assert.doesNotMatch(serialized, /initial_state|evaluator_truth|row_identity_must_survive_reorder|updated_descending|neighboring_rows|Open|未处理/);
    assert.equal(serialized.includes(JSON.stringify(request.initial_state)), false);
    const wrongSeed = row.seed === 5 ? 4 : row.seed + 1;
    assert.throws(() => projectTaskRequestForModel({ ...row, seed: wrongSeed }), /locale/);
  }
});

test('freeze rejects incomplete environment, missing hashes, mismatches and unbounded asset paths', t => {
  const setup = fixtureEnvironment(t);
  const missingPower = structuredClone(setup.manifest); delete missingPower.power_mode;
  assert.throws(() => buildTaskProfileBundle({ environment: missingPower, taskOutputDirectory: join(setup.root, 'task-output') }), /environment manifest/);
  const missingHash = structuredClone(setup.manifest); delete missingHash.artifact_assets.app.sha256;
  assert.throws(() => buildTaskProfileBundle({ environment: missingHash, taskOutputDirectory: join(setup.root, 'task-output') }), /declared artifact hash/);
  const wrongHash = structuredClone(setup.manifest); wrongHash.artifact_assets.model.sha256 = '0'.repeat(64);
  assert.throws(() => buildTaskProfileBundle({ environment: wrongHash, taskOutputDirectory: join(setup.root, 'task-output') }), /does not match/);
  const escaped = structuredClone(setup.manifest); escaped.artifact_assets.graph.relative_path = '../outside';
  assert.throws(() => buildTaskProfileBundle({ environment: escaped, taskOutputDirectory: join(setup.root, 'task-output') }), /stay within/);
  const unboundedTotal = structuredClone(setup.manifest);
  for (const asset of Object.values(unboundedTotal.artifact_assets)) asset.max_bytes = MAX_ASSET_BYTES;
  assert.throws(() => buildTaskProfileBundle({ environment: unboundedTotal, taskOutputDirectory: join(setup.root, 'task-output') }), /aggregate artifact read bound/);
  assert.throws(() => buildTaskProfileBundle({ environment: setup.manifest, taskOutputDirectory: `${setup.root}/../task-output` }), /parent traversal/);
});

test('asset hashing reads only a regular file within its declared byte limit', t => {
  const setup = fixtureEnvironment(t);
  const descriptor = setup.manifest.artifact_assets.app;
  assert.equal(hashBoundedAsset(setup.assetRoot, descriptor), descriptor.sha256);
  assert.throws(() => hashBoundedAsset(setup.assetRoot, { ...descriptor, max_bytes: 1 }), /exceeds its declared read bound/);
});

test('frozen files are created with wx, carry stable hashes and cannot overwrite an existing freeze', t => {
  const { bundle, root } = bundleFor(t);
  const output = join(root, 'freeze');
  mkdirSync(output);
  const first = writeFrozenTaskProfiles(output, bundle);
  assert.deepEqual(first.files, ['evaluator-truth.json', 'task-profile-freeze.json', 'task-requests.json']);
  assert.deepEqual(first.goalCatalogFiles, ['goal-catalog-manifest.json', 'task-goals.json']);
  for (const name of first.files) {
    const bytes = readFileSync(join(output, name));
    assert.equal(sha256(bytes), first.hashes[name]);
    assert.equal(first.hashes[name], bundle.hashes[name]);
  }
  for (const name of first.goalCatalogFiles) {
    const bytes = readFileSync(join(output, name));
    assert.equal(sha256(bytes), first.goalCatalogHashes[name]);
    assert.equal(first.goalCatalogHashes[name], bundle.goalCatalog.hashes[name]);
  }
  assert.equal(first.catalogId, bundle.goalCatalog.catalogId);
  const before = readFileSync(join(output, 'task-requests.json'));
  assert.throws(() => writeFrozenTaskProfiles(output, bundle), /already frozen/);
  assert.deepEqual(readFileSync(join(output, 'task-requests.json')), before);
});

test('an occupied truth filename blocks the write without touching that file or creating siblings', t => {
  const { bundle, root } = bundleFor(t);
  const output = join(root, 'occupied-freeze');
  mkdirSync(output);
  const sentinel = Buffer.from('previous frozen truth stays byte-identical');
  writeFileSync(join(output, 'evaluator-truth.json'), sentinel, { flag: 'wx', mode: 0o600 });
  assert.throws(() => writeFrozenTaskProfiles(output, bundle), /already frozen/);
  assert.deepEqual(readFileSync(join(output, 'evaluator-truth.json')), sentinel);
  assert.throws(() => readFileSync(join(output, 'task-requests.json')), { code: 'ENOENT' });
  assert.throws(() => readFileSync(join(output, 'task-profile-freeze.json')), { code: 'ENOENT' });
  assert.throws(() => readFileSync(join(output, 'task-goals.json')), { code: 'ENOENT' });
  assert.throws(() => readFileSync(join(output, 'goal-catalog-manifest.json')), { code: 'ENOENT' });
});

test('an occupied goal-only filename blocks the entire five-file write without touching it', t => {
  const { bundle, root } = bundleFor(t);
  const output = join(root, 'occupied-goal-catalog');
  mkdirSync(output);
  const sentinel = Buffer.from('previous goal catalog stays byte-identical');
  writeFileSync(join(output, 'task-goals.json'), sentinel, { flag: 'wx', mode: 0o600 });
  assert.throws(() => writeFrozenTaskProfiles(output, bundle), /already frozen/);
  assert.deepEqual(readFileSync(join(output, 'task-goals.json')), sentinel);
  for (const name of ['evaluator-truth.json', 'task-profile-freeze.json', 'task-requests.json', 'goal-catalog-manifest.json']) {
    assert.throws(() => readFileSync(join(output, name)), { code: 'ENOENT' });
  }
});

test('mutated Buffer artifacts are rejected before the freeze writer creates any files', t => {
  const { bundle, root } = bundleFor(t);
  const output = join(root, 'mutated-freeze');
  mkdirSync(output);
  bundle.goalCatalog.files['task-goals.json'][0] ^= 1;
  assert.throws(() => writeFrozenTaskProfiles(output, bundle), /changed after validation/);
  for (const name of ['evaluator-truth.json', 'task-profile-freeze.json', 'task-requests.json', 'goal-catalog-manifest.json', 'task-goals.json']) {
    assert.throws(() => readFileSync(join(output, name)), { code: 'ENOENT' });
  }
});
