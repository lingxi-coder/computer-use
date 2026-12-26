import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureTaskIds } from './business-results.mjs';
import { projectFixtureList02RowScope, projectFixtureList03RowScope, projectFixtureList04RowEditScope,
  projectFixtureListRowScope, projectFixtureModalScope } from './frozen-fixture-scope.mjs';
import { buildTaskProfileBundle, canonicalSha256, sha256, stableJson, writeFrozenTaskProfiles } from './task-profiles.mjs';
import { FIXTURE_APPLICATION, loadFixtureReset, projectFixtureReset } from './fixture-reset.mjs';

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mvp-reset-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const asset_root = join(root, 'assets'); mkdirSync(asset_root);
  const artifact_assets = Object.fromEntries(['app', 'textedit_app', 'model', 'graph', 'preprocess', 'program', 'knowledge'].map(name => {
    const bytes = Buffer.from(`synthetic reset regression ${name}`);
    writeFileSync(join(asset_root, name), bytes);
    return [name, { relative_path: name, sha256: sha256(bytes), max_bytes: 1024 }];
  }));
  const environment = {
    version: 1, os: { name: 'macOS', build: 'synthetic-build' },
    display: { width_px: 3024, height_px: 1964, dpi_x: 255, dpi_y: 255 }, power_mode: 'synthetic',
    hardware: { model: 'synthetic', architecture: 'arm64', memory_gib: 64 }, app: FIXTURE_APPLICATION,
    textedit_app: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit', version: '1.0.0' },
    model: { name: 'synthetic', version: '1' }, graph: { release: 'synthetic' },
    preprocess: { release: 'synthetic' }, program: { release: 'synthetic' },
    knowledge: { release: 'synthetic', task_workflows_included: false }, asset_root, artifact_assets,
  };
  const bundle = buildTaskProfileBundle({ environment, taskOutputDirectory: join(root, 'text-output') });
  const requestBytes = bundle.files['task-requests.json'];
  const freezeBytes = bundle.files['task-profile-freeze.json'];
  return { root, bundle, requestBytes, freezeBytes, taskId: 'SET-02', seed: 1 };
}

// Refreezing here models a structurally self-consistent but invalid driver artifact.
function alter(input, mutate) {
  const requests = JSON.parse(input.requestBytes);
  const freeze = JSON.parse(input.freezeBytes);
  mutate(requests, freeze);
  const requestBytes = Buffer.from(stableJson(requests));
  freeze.export_hashes.online_requests_sha256 = sha256(requestBytes);
  freeze.environment_sha256 = canonicalSha256(freeze.environment);
  delete freeze.freeze_content_sha256;
  freeze.freeze_content_sha256 = canonicalSha256(freeze);
  return { ...input, requestBytes, freezeBytes: Buffer.from(stableJson(freeze)) };
}

test('all 100 frozen fixture resets omit the goal; every model projection omits reset and truth', t => {
  const input = setup(t);
  for (const taskId of fixtureTaskIds) for (const seed of [1, 2, 3, 4, 5]) {
    const output = projectFixtureReset({ ...input, taskId, seed });
    assert.deepEqual(Object.keys(output.resetProfile).sort(), ['initial_state', 'seed', 'task_id', 'version']);
    const isRowGoal = taskId === 'LIST-01' || taskId === 'LIST-02' || taskId === 'LIST-03';
    const isRowEditGoal = taskId === 'LIST-04';
    const isModalGoal = taskId.startsWith('MODAL-');
    assert.deepEqual(Object.keys(output.modelGoal).sort(), isRowGoal
      ? ['allowed_row_scope', 'objective'] : isRowEditGoal ? ['allowed_row_edit_scope', 'objective']
        : isModalGoal ? ['allowed_modal_scope', 'objective'] : ['allowed_scope', 'objective']);
    assert.equal(output.resetProfile.task_id, taskId);
    assert.equal(output.resetProfile.seed, seed);
    if (isRowGoal) {
      const record = input.bundle.onlineRequests.records.find(item => item.task_id === taskId && item.seed === seed);
      const project = taskId === 'LIST-01' ? projectFixtureListRowScope
        : taskId === 'LIST-02' ? projectFixtureList02RowScope : projectFixtureList03RowScope;
      assert.deepEqual(output.modelGoal.allowed_row_scope,
        project(record.task_request.allowed_scope, taskId, seed));
    }
    if (isModalGoal) {
      const record = input.bundle.onlineRequests.records.find(item => item.task_id === taskId && item.seed === seed);
      assert.deepEqual(output.modelGoal.allowed_modal_scope,
        projectFixtureModalScope(record.task_request.allowed_scope, taskId, seed));
    }
    if (isRowEditGoal) {
      const record = input.bundle.onlineRequests.records.find(item => item.task_id === taskId && item.seed === seed);
      assert.deepEqual(output.modelGoal.allowed_row_edit_scope,
        projectFixtureList04RowEditScope(record.task_request.allowed_scope, taskId, seed));
    }
    assert.doesNotMatch(JSON.stringify(output.modelGoal), /initial_state|evaluator_truth|expected_|driver_answer/);
    assert.equal(output.pins.request_sha256, sha256(input.requestBytes));
  }
});

test('LIST-01 through LIST-03 reset projections reject a valid row scope borrowed from another seed', t => {
  const input = setup(t);
  const mutations = [
    {
      taskId: 'LIST-01',
      mutate(requests) {
        const request = requests.records.find(item => item.task_id === 'LIST-01' && item.seed === 1).task_request;
        const target = request.allowed_scope.targets[0];
        const suffix = '02';
        target.target = target.list === 'Saved views' ? `Quarterly review ${suffix}` : `季度回顾 ${suffix}`;
      },
      message: /locale and seed/,
    },
    {
      taskId: 'LIST-02',
      mutate(requests) {
        const request = requests.records.find(item => item.task_id === 'LIST-02' && item.seed === 1).task_request;
        const target = request.allowed_scope.targets[0];
        target.owner = 'Omar';
        target.status = target.list === '项目' ? '草稿' : 'Draft';
      },
      message: /frozen seed/,
    },
    {
      taskId: 'LIST-03',
      mutate(requests) {
        const request = requests.records.find(item => item.task_id === 'LIST-03' && item.seed === 1).task_request;
        request.allowed_scope.targets[0].target = request.allowed_scope.targets[0].list === '归档'
          ? '已归档项目 102' : 'Archived item 102';
      },
      message: /locale and seed/,
    },
  ];
  for (const row of mutations) {
    const changed = alter(input, row.mutate);
    assert.throws(() => projectFixtureReset({ ...changed, taskId: row.taskId, seed: 1 }), row.message);
  }
});

test('MODAL reset projections bind the action, locale, and desired choice to the frozen task and seed', t => {
  const input = setup(t);
  const cases = [
    {
      taskId: 'MODAL-01',
      mutate(requests) {
        const target = requests.records.find(item => item.task_id === 'MODAL-01' && item.seed === 1)
          .task_request.allowed_scope.targets[0];
        Object.assign(target, { modal: 'Session notice', control: 'Continue' });
      },
      message: /modal label differs|control differs/,
    },
    {
      taskId: 'MODAL-02',
      mutate(requests) {
        const target = requests.records.find(item => item.task_id === 'MODAL-02' && item.seed === 1)
          .task_request.allowed_scope.targets[0];
        target.desired = 'Work';
      },
      message: /desired choice differs/,
    },
    {
      taskId: 'MODAL-03',
      mutate(requests) {
        const target = requests.records.find(item => item.task_id === 'MODAL-03' && item.seed === 1)
          .task_request.allowed_scope.targets[0];
        Object.assign(target, { modal: 'Confirm preferences', control: 'Keep current selection' });
      },
      message: /modal label differs|control differs/,
    },
  ];
  for (const item of cases) {
    const changed = alter(input, item.mutate);
    assert.throws(() => projectFixtureReset({ ...changed, taskId: item.taskId, seed: 1 }), item.message);
  }
});

test('request and freeze tampering are rejected before projection', t => {
  const input = setup(t);
  const changed = JSON.parse(input.requestBytes); changed.records[0].seed = 6;
  assert.throws(() => projectFixtureReset({ ...input, requestBytes: Buffer.from(stableJson(changed)) }), /request export hash mismatch/);
  const freeze = JSON.parse(input.freezeBytes); freeze.business_results = 'completed';
  assert.throws(() => projectFixtureReset({ ...input, freezeBytes: Buffer.from(stableJson(freeze)) }));
});

test('duplicates, removed cases and variant changes cannot reduce or rewrite the denominator', t => {
  const input = setup(t);
  for (const mutate of [
    request => { request.records[1] = request.records[0]; },
    request => { request.records.pop(); },
    request => { request.records[0].task_request.initial_state.variant.language = 'zh-CN'; },
    (_request, freeze) => { freeze.denominators.fixture_runs = 99; },
  ]) assert.throws(() => projectFixtureReset(alter(input, mutate)));
});

test('self-consistent exports still reject oracle, workflow and unregistered applications', t => {
  const input = setup(t);
  for (const mutate of [
    request => { request.records[0].task_request.initial_state.oracle = { value: true }; },
    request => { request.records[0].task_request.allowed_scope.targets[0].steps = ['click']; },
    request => { request.records[0].task_request.initial_state.application.bundle_id = 'unknown.application'; },
    (_request, freeze) => { freeze.environment.app.bundle_id = 'unknown.application'; },
  ]) assert.throws(() => projectFixtureReset(alter(input, mutate)));
});

test('invalid identities, fields, controls and oversized input are rejected', t => {
  const input = setup(t);
  assert.throws(() => projectFixtureReset({ ...input, seed: '1' }));
  assert.throws(() => projectFixtureReset({ ...input, taskId: 'TEXTEDIT-01' }));
  assert.throws(() => projectFixtureReset({ ...input, requestBytes: Buffer.alloc(1024 * 1024 + 1) }));
  assert.throws(() => projectFixtureReset(alter(input, request => { request.records[0].task_request.initial_state.controls[0].label = 'bad\u0000label'; })));
  assert.throws(() => projectFixtureReset(alter(input, request => { request.records[0].task_request.allowed_scope.no_unrelated_controls = false; })));
});

test('file loader reads immutable bounded regular files and rejects symlink inputs', t => {
  const input = setup(t); const out = join(input.root, 'freeze'); mkdirSync(out);
  writeFrozenTaskProfiles(out, input.bundle);
  const requestFile = join(out, 'task-requests.json'); const freezeFile = join(out, 'task-profile-freeze.json');
  const result = loadFixtureReset({ requestFile, freezeFile, taskId: input.taskId, seed: input.seed });
  assert.equal(result.resetProfile.task_id, input.taskId);
  assert.equal(result.pins.freeze_sha256, sha256(readFileSync(freezeFile)));
  const alias = join(input.root, 'alias.json'); symlinkSync(requestFile, alias);
  assert.throws(() => loadFixtureReset({ requestFile: alias, freezeFile, taskId: input.taskId, seed: input.seed }), /bounded regular file/);
});
