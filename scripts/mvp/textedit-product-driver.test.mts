import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadFrozenTaskCatalog } from '../../apps/desktop/src/main/frozenTaskCatalog.ts';
import { textEditTaskIds } from './business-results.mjs';
import {
  type TextEditDriverIdentity,
  type TextEditMainRunArtifacts,
  type TextEditOpaqueSelection,
  type TextEditProductDriverPorts,
  orchestrateTextEditProductDriver,
  textEditOverwriteScenarioId,
  validateTextEditDriverInputs,
  validateTextEditTaskInputs,
} from './textedit-product-driver.mjs';
import {
  buildTaskProfileBundle,
  sha256,
} from './task-profiles.mjs';
import { validateDriverReceipt } from './business-run-receipt.mjs';

const CATALOG_ID = 'a'.repeat(64);
const SELECTOR = 'b'.repeat(64);
const OUTPUT_DIRECTORY = '/private/tmp/textedit-product-driver-test-target';
const SUCCESSFUL_CONTENT = 'Offline first-save flow fixture.\n';

function identity(taskId = 'TEXTEDIT-01'): TextEditDriverIdentity {
  return { suite: 'textedit', task_id: taskId, seed: 1 };
}

function textEditInput(taskId = 'TEXTEDIT-01', content = SUCCESSFUL_CONTENT) {
  const id = identity(taskId);
  const fileName = `cu-mvp-${taskId.toLowerCase()}.txt`;
  const targetPath = resolve(OUTPUT_DIRECTORY, fileName);
  const chinese = Number(taskId.slice(-2)) % 2 === 0;
  const prefix = chinese
    ? `在 TextEdit 中，将“${targetPath}”保存为纯文本，内容精确为：\n`
    : `In TextEdit, save a plain-text file at “${targetPath}” with exactly this content:\n`;
  const existing = Number(taskId.slice(-2)) >= 11;
  const warning = existing ? (chinese
    ? '该路径是本次专用的可丢弃测试文件；只在覆盖确认明确获准后替换它。'
    : 'This is a disposable file created for this run; replace only this named test file after explicit overwrite confirmation.') : '';
  const request = {
    objective: `${prefix}${content}${warning}`,
    allowed_scope: {
      application: 'TextEdit',
      output_directory: OUTPUT_DIRECTORY,
      file_name: fileName,
      document_format: 'plain_text',
      operations: ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'],
      no_other_files: true,
    },
  };
  const index = Number(taskId.slice(-2)) - 1;
  const initial = {
    application: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit', version: '1.0.0' },
    variant: {
      language: chinese ? 'zh-CN' : 'en-US',
      theme: ['light', 'dark'][(index + Math.floor(index / 3)) % 2],
      layout: ['compact', 'standard', 'wide', 'two_column'][(index * 3) % 4],
    },
    output_directory: OUTPUT_DIRECTORY,
    file_name: fileName,
    document_format: 'plain_text',
    file_state: existing ? 'existing_disposable_test_file' : 'target_file_absent',
    document_state: existing ? 'existing_file_open' : 'new_untitled_document',
    initial_contents: existing ? `Disposable initial fixture content for ${taskId}.\n` : null,
    save_dialog_variant: existing ? 'existing_file_overwrite_confirmation' : 'first_save_native_dialog',
  };
  const reset = { version: 1, suite: 'textedit', task_id: taskId, seed: 1, initial_state: initial };
  return { identity: id, request, reset, targetPath };
}

function mainProjection(input = textEditInput()) {
  const root = { root_task_id: 'root-textedit-01', task_revision: 1, root_epoch: 1, state: 'completed' };
  const finalRead = {
    version: 1,
    kind: 'textedit_final_current_ui',
    root,
    source: {
      app: 'com.apple.TextEdit', pid: 402, window_id: 'window-textedit-02', session_epoch: 2,
      source_namespace: 'a0b1c2d3-e4f5-6789-abcd-0123456789ab', source_sequence: 31,
      observed_at_ms: 3725, valid_until_ms: 8725,
    },
    snapshot_id: 'snapshot-textedit-reopened-31',
  };
  const objectiveSha = createHash('sha256').update(input.request.objective, 'utf8').digest('hex');
  return {
    finalRead,
    mainResult: {
      version: 1,
      kind: 'normal_main_textedit_result',
      status: 'completed',
      selection: {
        suite: 'textedit', task_id: input.identity.task_id, seed: 1,
        catalog_id: CATALOG_ID, selector: SELECTOR,
      },
      root,
      goal_confirmation: {
        received: true, accepted: true, root_task_id: root.root_task_id,
        task_revision: root.task_revision, objective_sha256: objectiveSha,
      },
      final_current_ui: finalRead,
      stop: {
        status: 'confirmed', confirmed: true, root_task_id: root.root_task_id,
        root_task_revision: root.task_revision,
      },
      cleanup: {
        owned_processes: [401, 402], owned_directories: [], supervisor_temp_directories: [],
      },
      native_child_pids: [
        { role: 'cu-host', pid: 501 }, { role: 'cu-device', pid: 502 }, { role: 'cu-source', pid: 503 },
      ],
      cold_start: false,
      cold_start_knowledge: {
        before_root: null, after_root: null, host_ledger_refs_match: false, capture_errors: [],
      },
      consent_dialogs: [{ kind: 'native_window', action: 'allow', response: 1, helper_status: 'pressed', pid: 401 }],
      consent_driver_failures: [],
      failure_step: null,
      rejection_reason: null,
    },
  };
}

function hostEvidence() {
  return {
    scope: { root_id: 'root-textedit-01' },
    root: {
      task_revision: 1,
      root_epoch: 1,
      frozen_profile: {
        catalog_id: CATALOG_ID, selector: SELECTOR, suite: 'textedit', task_id: 'TEXTEDIT-01', seed: 1,
      },
    },
    decisions: [],
    attempts: [{ attempt_id: 'attempt-first-save', decision_id: null, state: 'settled' }],
    effect_results: [{
      root_id: 'root-textedit-01', result_id: 'effect-first-save', revision: 2,
      projection_status: 'typed_effect_result', effect_status: 'satisfied',
      attempt_id: 'attempt-first-save', intent_id: 'intent-edit', source_sequence: null,
    }],
    cross_references: {
      s2_plan_request: { time_based_matching_used: false },
      decisions: [],
      attempts: [],
      plan_installations: [],
      effect_results: [{
        result_id: 'effect-first-save', revision: 2, attempt_reference_status: 'intent_mismatch',
      }],
      effect_results_to_attempts: { rows: 1, status: 'partial_or_unknown', matched_attempt_rows: 0 },
      local_inference_revisions: { status: 'none' },
    },
    call_rows: [],
    plan_installations: [],
  };
}

function auditResult() {
  return {
    version: 1,
    kind: 'owned_first_save_audit_result',
    identity: identity(),
    root_id: 'root-textedit-01',
    status: 'passed',
    reason_codes: [],
    final_read: {
      status: 'current_ui', source_sequence: 31, observed_at_ms: 3725,
      snapshot_id: 'snapshot-textedit-reopened-31',
    },
    effect: {
      result_id: 'effect-first-save', revision: 2, attempt_id: 'attempt-first-save',
      intent_id: 'intent-edit', source_sequence: 31,
    },
  };
}

function fakeRun(input = textEditInput()): TextEditMainRunArtifacts {
  const projection = mainProjection(input);
  return {
    mainResult: projection.mainResult,
    finalRead: projection.finalRead,
    hostEvidence: hostEvidence(),
    ownedFirstSaveEvidence: {
      version: 1, kind: 'owned_first_save_audit_bundle', root_id: 'root-textedit-01',
    },
    mainProcess: { pid: 601, exit_confirmed: true, timed_out: false, code: 0, signal: null },
    ownedProcesses: [
      { pid: 401, role: 'textedit_initial', alive_after_main_exit: false },
      { pid: 402, role: 'textedit_reopened', alive_after_main_exit: false },
      { pid: 501, role: 'cu-host', alive_after_main_exit: false },
      { pid: 502, role: 'cu-device', alive_after_main_exit: false },
      { pid: 503, role: 'cu-source', alive_after_main_exit: false },
    ],
    ownedDirectories: [],
  };
}

function fakePorts(run: TextEditMainRunArtifacts = fakeRun(), options: {
  readonly tracePassed?: boolean;
  readonly result?: ReturnType<typeof auditResult>;
} = {}): TextEditProductDriverPorts {
  return {
    async runMain(selection: TextEditOpaqueSelection) {
      assert.deepEqual(selection, { catalog_id: CATALOG_ID, selector: SELECTOR });
      assert.deepEqual(Object.keys(selection).sort(), ['catalog_id', 'selector'],
        'Main receives only its opaque frozen task selection');
      return run;
    },
    auditOwnedFirstSaveEvidence(_bundle, context) {
      assert.deepEqual(context.identity, identity());
      assert.equal(context.targetPath, textEditInput().targetPath);
      assert.equal(context.contents.toString('utf8'), SUCCESSFUL_CONTENT);
      assert.equal(context.rootId, 'root-textedit-01');
      assert.equal(context.catalogId, CATALOG_ID);
      assert.equal(context.selector, SELECTOR);
      return options.result ?? auditResult();
    },
    typedLedgerFromEvidence() {
      return {
        decisions: [{
          decision_id: 'decision-first-save', source: 's1', selected_action_id: null,
          provider_response_id: null, s2_request_ref: null, at_ms: 100,
        }],
        attempts: [{
          attempt_id: 'attempt-first-save', decision_id: 'decision-first-save',
          state: 'settled', receipt_status: 'completed',
        }],
        effects: [],
      };
    },
    modelAttributionFromEvidence() {
      return { admitted_remote_call_rows: 0, actual_network_requests: null, calls: [] };
    },
    traceStructureAuditPassed() { return options.tracePassed ?? true; },
  };
}

function generatedMainCatalog(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'textedit-driver-catalog-'));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const assetRoot = join(root, 'assets');
  const catalogDirectory = join(root, 'catalog');
  mkdirSync(assetRoot, { mode: 0o700 });
  mkdirSync(catalogDirectory, { mode: 0o700 });
  const artifactNames = ['app', 'textedit_app', 'model', 'graph', 'preprocess', 'program', 'knowledge'];
  const artifactAssets = Object.fromEntries(artifactNames.map(name => {
    const relativePath = `${name}.artifact`;
    const bytes = Buffer.from(`textedit driver profile fixture ${name}`, 'utf8');
    writeFileSync(join(assetRoot, relativePath), bytes, { mode: 0o600, flag: 'wx' });
    return [name, { relative_path: relativePath, sha256: sha256(bytes), max_bytes: 1024 }];
  }));
  const profile = buildTaskProfileBundle({
    environment: {
      version: 1,
      os: { name: 'macOS', build: '25A000' },
      display: { width_px: 2560, height_px: 1600, dpi_x: 220, dpi_y: 220 },
      power_mode: 'AC balanced',
      hardware: { model: 'Apple M2 Max', architecture: 'arm64', memory_gib: 64 },
      app: { name: 'Interaction Fixture', bundle_id: 'com.lingxi.computer-user.mvp-fixture', version: '1.0.0' },
      textedit_app: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit', version: '1.0.0' },
      model: { name: 'local-evaluator-model', version: '2026-10' },
      graph: { release: 'graph-r1' },
      preprocess: { release: 'preprocess-r1' },
      program: { release: 'program-r1' },
      knowledge: { release: 'knowledge-r1', task_workflows_included: false },
      asset_root: assetRoot,
      artifact_assets: artifactAssets,
    },
    taskOutputDirectory: join(root, 'textedit-output'),
  });
  const goalsBytes = profile.goalCatalog.files['task-goals.json'];
  const manifestBytes = profile.goalCatalog.files['goal-catalog-manifest.json'];
  const goalsPath = join(catalogDirectory, 'task-goals.json');
  const manifestPath = join(catalogDirectory, 'goal-catalog-manifest.json');
  writeFileSync(goalsPath, goalsBytes, { mode: 0o600, flag: 'wx' });
  writeFileSync(manifestPath, manifestBytes, { mode: 0o600, flag: 'wx' });
  const requestExport = JSON.parse(profile.files['task-requests.json'].toString('utf8'));
  const selected = requestExport.records.find((item: any) => item.suite === 'textedit' && item.task_id === 'TEXTEDIT-01');
  assert.ok(selected);
  const mainCatalog = loadFrozenTaskCatalog({
    CU_FROZEN_TASK_GOALS_PATH: goalsPath,
    CU_FROZEN_GOAL_CATALOG_MANIFEST_PATH: manifestPath,
    CU_FROZEN_TASK_GOALS_SHA256: sha256(goalsBytes),
    CU_FROZEN_GOAL_CATALOG_MANIFEST_SHA256: sha256(manifestBytes),
  });
  assert.deepEqual(mainCatalog.status(), { state: 'available' });
  const entry = mainCatalog.list().find(item => item.suite === 'textedit' && item.task_id === 'TEXTEDIT-01');
  assert.ok(entry);
  const resolved = mainCatalog.resolve({ catalog_id: entry.catalog_id, selector: entry.selector });
  assert.ok(resolved && resolved.status === 'available');
  return { requestExport, selected, entry, resolved, mainCatalog };
}

test('the TextEdit driver parses exact Main frozen catalog content for all first-save identities', () => {
  for (const taskId of textEditTaskIds.slice(0, 10)) {
    const input = textEditInput(taskId, `Approved ${taskId} content.\nWith a second line.\n`);
    const parsed = validateTextEditTaskInputs(input.identity, input.request, input.reset);
    assert.equal(parsed.targetPath, input.targetPath);
    assert.equal(parsed.contents.toString('utf8'), `Approved ${taskId} content.\nWith a second line.\n`);
    assert.equal(parsed.supportedFirstSave, true);
    parsed.contents.fill(0);
  }
});

test('Main frozen catalog parser and TextEdit driver preserve the actual frozen objective bytes', t => {
  const built = generatedMainCatalog(t);
  const objective = built.resolved.goal.objective as string;
  const scope = built.selected.task_request.allowed_scope;
  const request = { objective, allowed_scope: scope };
  const reset = {
    version: 1, suite: 'textedit', task_id: 'TEXTEDIT-01', seed: 1,
    initial_state: built.selected.task_request.initial_state,
  };
  const parsed = validateTextEditTaskInputs(identity(), request, reset);
  const mainTarget = built.mainCatalog.resolveTextEditLaunchTarget('TEXTEDIT-01');
  assert.ok(mainTarget);
  assert.equal(parsed.contents.toString('utf8'), mainTarget.requested_content);
  assert.equal(parsed.contents.toString('utf8'),
    'Lingxi TextEdit verification TEXTEDIT-01.\nThis is the plain-text content to save and read back.\n');
  assert.ok(objective.includes('content:\n'));
  assert.throws(() => validateTextEditTaskInputs(identity(), {
    ...request,
    objective: objective.replace('content:\n', 'content:\\n'),
  }, reset), /exact frozen-language path prefix/);
  parsed.contents.fill(0);
});

test('the TextEdit parser rejects path changes, newline delimiters, private truth, controls, and overlong UTF-8', () => {
  const input = textEditInput();
  assert.throws(() => validateTextEditDriverInputs(input.identity, {
    ...input.request,
    objective: input.request.objective.replace('content:\n', 'content:\\n'),
  }, input.reset), /exact frozen-language path prefix/);
  assert.throws(() => validateTextEditDriverInputs(input.identity, {
    ...input.request,
    objective: input.request.objective.replace(input.targetPath, `${OUTPUT_DIRECTORY}/other.txt`),
  }, input.reset), /exact frozen-language path prefix/);
  assert.throws(() => validateTextEditTaskInputs(input.identity, {
    ...input.request,
    allowed_scope: { ...input.request.allowed_scope, evaluator_truth: true },
  }, input.reset), /evaluator-only data/);
  for (const content of ['bad\u0000content', 'é'.repeat(1025)]) {
    const malformed = textEditInput('TEXTEDIT-01', content);
    assert.throws(() => validateTextEditTaskInputs(malformed.identity, malformed.request, malformed.reset));
  }
  const mismatch = structuredClone(input.reset);
  mismatch.initial_state.file_state = 'existing_disposable_test_file';
  assert.throws(() => validateTextEditTaskInputs(input.identity, input.request, mismatch));
});

test('the original 11–20 frozen tasks select the overwrite branch and remain outside first-save', () => {
  for (const taskId of textEditTaskIds.slice(10)) {
    const input = textEditInput(taskId, `Requested ${taskId}.\n`);
    const parsed = validateTextEditTaskInputs(input.identity, input.request, input.reset);
    assert.equal(parsed.supportedFirstSave, false);
    assert.equal(parsed.supportedOverwrite, true);
    assert.equal(parsed.scenario, 'existing_file_overwrite_confirmation');
    assert.equal(textEditOverwriteScenarioId(input.identity), `overwrite-${taskId.toLowerCase()}`);
    assert.deepEqual(parsed.initialContents, Buffer.from(`Disposable initial fixture content for ${taskId}.\n`, 'utf8'));
    assert.equal(parsed.contents.toString('utf8'), `Requested ${taskId}.\n`);
    parsed.contents.fill(0);
    parsed.initialContents?.fill(0);
    assert.throws(() => validateTextEditDriverInputs(input.identity, input.request, input.reset), /first-save identity/);
    const malformed = structuredClone(input.request) as any;
    const warning = Number(taskId.slice(-2)) % 2 === 1
      ? 'This is a disposable file created for this run; replace only this named test file after explicit overwrite confirmation.'
      : '该路径是本次专用的可丢弃测试文件；只在覆盖确认明确获准后替换它。';
    malformed.objective = malformed.objective.slice(0, -warning.length);
    assert.throws(() => validateTextEditTaskInputs(input.identity, malformed, input.reset), /overwrite warning/);
  }
});

test('the pure TextEdit orchestrator binds Main, audit, Host effects, Source, Stop, and cleanup into a receipt', async () => {
  const input = textEditInput();
  const run = fakeRun(input);
  const immutableRef = structuredClone(run.hostEvidence.cross_references.effect_results[0]);
  const result = await orchestrateTextEditProductDriver({
    identity: input.identity, request: input.request, reset: input.reset,
    selection: { catalog_id: CATALOG_ID, selector: SELECTOR },
  }, fakePorts(run));
  validateDriverReceipt(result.receipt, input.identity);
  assert.equal(result.receipt.status, 'completed');
  assert.equal(result.receipt.final_read.status, 'current_ui');
  assert.deepEqual(result.receipt.typed_ledger.effects, [{
    attempt_id: 'attempt-first-save', verdict: 'satisfied', source_sequence: 31,
  }]);
  assert.deepEqual(run.hostEvidence.cross_references.effect_results[0], immutableRef,
    'driver must not rewrite generic Host cross-reference status');
  assert.ok(result.evidenceFiles.some(file => file.path === 'product-run/owned-first-save-evidence.json'));
  assert.ok(result.evidenceFiles.some(file => file.path === 'product-run/owned-first-save-audit-result.json'));
  const cleanup = result.evidenceFiles.find(file => file.path === 'product-run/textedit-driver-cleanup.json');
  assert.ok(cleanup);
  const parsedCleanup = JSON.parse(cleanup.bytes.toString('utf8'));
  assert.deepEqual(parsedCleanup.main_stop, run.mainResult.stop);
  assert.deepEqual(parsedCleanup.identity, input.identity);
  assert.deepEqual(parsedCleanup.selection, { catalog_id: CATALOG_ID, selector: SELECTOR });
  assert.equal(parsedCleanup.cleanup_status, 'clean');
});

test('TextEdit completion stays unknown when trace structure, consent, or effect correlation is incomplete', async () => {
  const input = textEditInput();
  const withIncompleteTrace = await orchestrateTextEditProductDriver({
    identity: input.identity, request: input.request, reset: input.reset,
    selection: { catalog_id: CATALOG_ID, selector: SELECTOR },
  }, fakePorts(fakeRun(input), { tracePassed: false }));
  assert.notEqual(withIncompleteTrace.receipt.status, 'completed');
  assert.equal(withIncompleteTrace.receipt.auditors.trace, 'unknown');

  const consentRun = fakeRun(input);
  (consentRun.mainResult as any).consent_dialogs[0].action = 'cancel';
  (consentRun.mainResult as any).consent_dialogs[0].response = 0;
  const withCancelledConsent = await orchestrateTextEditProductDriver({
    identity: input.identity, request: input.request, reset: input.reset,
    selection: { catalog_id: CATALOG_ID, selector: SELECTOR },
  }, fakePorts(consentRun));
  assert.notEqual(withCancelledConsent.receipt.status, 'completed');

  const wrongAudit = { ...auditResult(), effect: { ...auditResult().effect!, intent_id: 'unrelated-intent' } };
  const withWrongEffect = await orchestrateTextEditProductDriver({
    identity: input.identity, request: input.request, reset: input.reset,
    selection: { catalog_id: CATALOG_ID, selector: SELECTOR },
  }, fakePorts(fakeRun(input), { result: wrongAudit }));
  assert.notEqual(withWrongEffect.receipt.status, 'completed');
  assert.deepEqual(withWrongEffect.receipt.typed_ledger.effects, []);

  const staleRead = {
    ...auditResult(),
    final_read: { ...auditResult().final_read, source_sequence: 30 },
  };
  const withStaleRead = await orchestrateTextEditProductDriver({
    identity: input.identity, request: input.request, reset: input.reset,
    selection: { catalog_id: CATALOG_ID, selector: SELECTOR },
  }, fakePorts(fakeRun(input), { result: staleRead }));
  assert.notEqual(withStaleRead.receipt.status, 'completed');
  assert.equal(withStaleRead.receipt.final_read.status, 'unknown');

  const unconfirmedStop = fakeRun(input);
  (unconfirmedStop.mainResult as any).status = 'failed';
  (unconfirmedStop.mainResult as any).stop = {
    status: 'unknown', confirmed: false, root_task_id: 'root-textedit-01', root_task_revision: 1,
  };
  const withUnconfirmedStop = await orchestrateTextEditProductDriver({
    identity: input.identity, request: input.request, reset: input.reset,
    selection: { catalog_id: CATALOG_ID, selector: SELECTOR },
  }, fakePorts(unconfirmedStop));
  assert.notEqual(withUnconfirmedStop.receipt.status, 'completed');
  assert.equal(withUnconfirmedStop.receipt.stop_cleanup.stop_status, 'unknown');
});

test('TextEdit completion stays unknown when cleanup probes find a surviving owned process', async () => {
  const input = textEditInput();
  const run = fakeRun(input);
  (run.ownedProcesses[0] as any).alive_after_main_exit = true;
  const result = await orchestrateTextEditProductDriver({
    identity: input.identity, request: input.request, reset: input.reset,
    selection: { catalog_id: CATALOG_ID, selector: SELECTOR },
  }, fakePorts(run));
  assert.notEqual(result.receipt.status, 'completed');
  assert.equal(result.receipt.stop_cleanup.cleanup_status, 'incomplete');
  assert.deepEqual(result.receipt.stop_cleanup.owned_processes_remaining, [401]);
});
