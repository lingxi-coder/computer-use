// Test-only fixture builder for the pure TextEdit evaluator. The saved-document
// and Root evidence must come from the local Engine/Main test; only the outer
// coordinator phase receipt is synthetic and must not be reported as business
// or formal process-cleanup acceptance.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, rmdirSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { validateDriverReceipt } from './business-run-receipt.mjs';
import { createOwnedTempScope, createProcessGroupWitness, probeOwnedResources } from './owned-resource-probe.mjs';
import { modelRevisionUnpinned } from './model-descriptor.mjs';
import { buildTaskProfileBundle, sha256, stableJson } from './task-profiles.mjs';

const TEXTEDIT_OUTPUT_NAME = taskId => `cu-mvp-${taskId.toLowerCase()}.txt`;

export function requestedTextFromFrozenTextEditObjective(taskId, objective, targetPath) {
  assert.ok(/^TEXTEDIT-(0[1-9]|1[0-9]|20)$/.test(taskId), 'TextEdit objective identity is outside the frozen denominator');
  assert.ok(typeof objective === 'string' && typeof targetPath === 'string');
  const isEnglish = Number(taskId.slice(-2)) % 2 === 1;
  const prefix = isEnglish
    ? `In TextEdit, save a plain-text file at “${targetPath}” with exactly this content:\n`
    : `在 TextEdit 中，将“${targetPath}”保存为纯文本，内容精确为：\n`;
  assert.ok(objective.startsWith(prefix), 'frozen TextEdit objective has an unexpected language or target prefix');
  let content = objective.slice(prefix.length);
  if (Number(taskId.slice(-2)) >= 11) {
    const warning = isEnglish
      ? 'This is a disposable file created for this run; replace only this named test file after explicit overwrite confirmation.'
      : '该路径是本次专用的可丢弃测试文件；只在覆盖确认明确获准后替换它。';
    assert.ok(content.endsWith(warning), 'frozen overwrite objective has an unexpected confirmation warning suffix');
    content = content.slice(0, -warning.length);
  }
  assert.ok(content.length > 0 && Buffer.byteLength(content, 'utf8') <= 2048, 'frozen TextEdit content is outside its byte bound');
  for (const character of [...content]) {
    const code = character.codePointAt(0);
    assert.ok(!(code >= 0xd800 && code <= 0xdfff)
      && !(code < 32 && code !== 9 && code !== 10 && code !== 13)
      && !(code >= 127 && code <= 159), 'frozen TextEdit content is not bounded plain text');
  }
  return Buffer.from(content, 'utf8');
}

function assertPrivateDirectory(path, label) {
  assert.ok(typeof path === 'string' && isAbsolute(path) && resolve(path) === path, `${label} must be canonical absolute`);
  const stat = lstatSync(path);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), `${label} must be a real directory`);
  assert.equal(realpathSync(path), path, `${label} must not contain symlink components`);
  if (typeof process.getuid === 'function') assert.equal(stat.uid, process.getuid(), `${label} owner differs`);
  assert.equal(stat.mode & 0o777, 0o700, `${label} must have mode 0700`);
  return stat;
}

function assertFrozenOutputDirectory(path) {
  assert.ok(typeof path === 'string' && isAbsolute(path) && resolve(path) === path);
  const stat = lstatSync(path);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink());
  assert.equal(realpathSync(path), path);
  if (typeof process.getuid === 'function') assert.equal(stat.uid, process.getuid());
  assert.equal(stat.mode & 0o200, 0o200, 'frozen output directory must be owner writable');
  assert.equal(stat.mode & 0o022, 0, 'frozen output directory cannot be group- or other-writable');
  return stat;
}

function writePrivateJson(path, value) {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, bytes);
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1);
  if (typeof process.getuid === 'function') assert.equal(stat.uid, process.getuid());
  assert.equal(stat.mode & 0o777, 0o600);
}

function buildIndependentTruthProfile(identity, documentOutputDirectory, assetRoot) {
  mkdirSync(assetRoot, { mode: 0o700 });
  const model = {
    descriptor_version: 2, kind: 'remote', provider_profile: 'openai-chatgpt', model_id: 'gpt-6-luna', provider_revision: null,
  };
  const assetBytes = {
    app: Buffer.from('local test fixture app asset\n'),
    textedit_app: Buffer.from('local TextEdit identity asset\n'),
    model: Buffer.from(stableJson(model), 'utf8'),
    graph: Buffer.from('local graph release asset\n'),
    preprocess: Buffer.from('local preprocessing release asset\n'),
    program: Buffer.from('local decision program release asset\n'),
    knowledge: Buffer.from('local generic knowledge release asset\n'),
  };
  const artifactAssets = Object.fromEntries(Object.entries(assetBytes).map(([name, bytes]) => {
    const relativePath = `${name}.asset`;
    writeFileSync(join(assetRoot, relativePath), bytes, { flag: 'wx', mode: 0o600 });
    return [name, { relative_path: relativePath, sha256: sha256(bytes), max_bytes: bytes.length }];
  }));
  const bundle = buildTaskProfileBundle({
    taskOutputDirectory: documentOutputDirectory,
    environment: {
      version: 1,
      os: { name: 'macOS', build: 'local-engine-test' },
      display: { width_px: 2560, height_px: 1600, dpi_x: 220, dpi_y: 220 },
      power_mode: 'AC balanced',
      hardware: { model: 'Local test Mac', architecture: 'arm64', memory_gib: 64 },
      app: { name: 'Interaction Fixture', bundle_id: 'com.lingxi.computer-user.mvp-fixture', version: '1.0.0' },
      textedit_app: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit', version: 'local-test' },
      model,
      graph: { release: 'local-graph' },
      preprocess: { release: 'local-preprocess' },
      program: { release: 'local-program' },
      knowledge: { release: 'generic-interaction-local', task_workflows_included: false },
      asset_root: assetRoot,
      artifact_assets: artifactAssets,
    },
  });
  const truthRecord = bundle.evaluatorTruth.records.find(item => item.suite === identity.suite
    && item.task_id === identity.task_id && item.seed === identity.seed);
  const requestRecord = bundle.onlineRequests.records.find(item => item.suite === identity.suite
    && item.task_id === identity.task_id && item.seed === identity.seed);
  assert.ok(truthRecord && requestRecord, 'canonical TextEdit profile is missing the selected identity');
  const fileName = TEXTEDIT_OUTPUT_NAME(identity.task_id);
  const targetPath = join(documentOutputDirectory, fileName);
  const contents = requestedTextFromFrozenTextEditObjective(
    identity.task_id, requestRecord.task_request.objective, targetPath,
  );
  assert.equal(sha256(contents), truthRecord.evaluator_truth.expected_content_sha256);
  assert.equal(contents.length, truthRecord.evaluator_truth.expected_content_byte_length);
  return truthRecord;
}

async function createExitedDetachedProbeChild(token) {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
    detached: true,
    stdio: 'ignore',
  });
  assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0, 'test coordinator child PID is missing');
  const witness = createProcessGroupWitness({ pid: child.pid, token });
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0, 'test coordinator child failed');
  assert.equal(signal, null, 'test coordinator child exited by signal');
  return { childPid: child.pid, witness, code, signal };
}

function relativeReceiptPath(suiteRoot, receiptPath) {
  const path = relative(suiteRoot, receiptPath).split(sep).join('/');
  assert.ok(!isAbsolute(path));
  assert.equal(resolve(suiteRoot, ...path.split('/')), receiptPath);
  return path;
}

/**
 * Create private evaluator-side inputs for one local TextEdit run. Driver
 * receipt and evidence files must already have been written by
 * orchestrateTextEditProductDriver. The coordinator process-group witness
 * below covers this helper's short-lived detached test child only; it does not
 * substitute for a production business-suite coordinator run.
 */
export async function createTextEditEvaluationInputs({ runDirectory, receipt, documentOutputDirectory } = {}) {
  assertPrivateDirectory(runDirectory, 'local test run directory');
  assertFrozenOutputDirectory(documentOutputDirectory);
  const runsDirectory = dirname(runDirectory);
  assert.equal(basename(runsDirectory), 'runs', 'local run directory must use the coordinator runs layout');
  assertPrivateDirectory(runsDirectory, 'local test runs directory');
  const suiteRoot = dirname(runsDirectory);
  assertPrivateDirectory(suiteRoot, 'local test suite output directory');
  const runRelativePath = relative(runsDirectory, runDirectory);
  assert.ok(runRelativePath && runRelativePath !== '..' && !runRelativePath.startsWith(`..${sep}`)
    && !isAbsolute(runRelativePath), 'local run directory is outside its suite runs directory');
  const identity = { suite: receipt?.suite, task_id: receipt?.task_id, seed: receipt?.seed };
  assert.equal(identity.suite, 'textedit');
  assert.ok(/^TEXTEDIT-(0[1-9]|1[0-9]|20)$/.test(identity.task_id), 'local TextEdit test helper accepts only frozen TEXTEDIT-01..20');
  assert.equal(identity.seed, 1);
  const receiptPath = join(runDirectory, 'driver-receipt.json');
  const persistedReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.deepEqual(persistedReceipt, receipt, 'persisted driver receipt differs from the orchestrator result');
  validateDriverReceipt(persistedReceipt, identity);
  assert.equal(persistedReceipt.admission.accepted, true);
  assert.equal(persistedReceipt.system_reported_completed, true);
  assert.equal(persistedReceipt.status, 'completed');

  const evaluationDirectory = join(suiteRoot, `evaluation-test-${randomUUID()}`);
  mkdirSync(evaluationDirectory, { mode: 0o700 });
  assertPrivateDirectory(evaluationDirectory, 'local test evaluator directory');
  const truthPath = join(evaluationDirectory, 'evaluator-truth.json');
  const evaluationInputPath = join(evaluationDirectory, 'evaluation-input.json');
  const phaseCompletePath = join(suiteRoot, 'driver-phase-complete.json');
  const resultPath = join(evaluationDirectory, 'evaluation-result.json');
  const coordinatorPath = join(runDirectory, 'coordinator-driver-result.json');
  let tempScope = null;
  let phaseCreated = false;
  try {
    const truthRecord = buildIndependentTruthProfile(
      identity, documentOutputDirectory, join(evaluationDirectory, 'profile-assets'),
    );
    const expectedTargetPath = join(documentOutputDirectory, TEXTEDIT_OUTPUT_NAME(identity.task_id));
    assert.equal(resolve(expectedTargetPath), expectedTargetPath);

    const modelDescriptor = {
      descriptor_version: 2,
      kind: 'remote',
      provider_profile: 'openai-chatgpt',
      model_id: 'gpt-6-luna',
      provider_revision: null,
    };
    const evaluationInput = {
      version: 1,
      ...identity,
      driver_receipt_file: receiptPath,
      evidence_refs: receipt.evidence_refs,
      evidence_files_verified: true,
      model_baseline: {
        descriptor: modelDescriptor,
        model_revision_unpinned: modelRevisionUnpinned(modelDescriptor),
      },
      model_call_evidence: {
        calls: receipt.model_call_attribution.calls.map(call => ({
          scope: call.scope, provider: call.provider, model: call.model, outcome: call.outcome,
        })),
        actual_network_requests: receipt.model_call_attribution.actual_network_requests,
      },
    };

    // This is a synthetic single-run phase envelope. Its child/group/temp facts
    // below are independently probed by this test helper but do not certify a
    // production driver or global product resource coverage.
    tempScope = createOwnedTempScope(runDirectory, 'driver');
    const testChild = await createExitedDetachedProbeChild(tempScope.token);
    const ownedResourceProbe = await probeOwnedResources({
      processWitness: testChild.witness,
      tempScope,
      directChildClosed: true,
    });
    assert.equal(ownedResourceProbe.status, 'passed');
    const processSummary = {
      pid: testChild.childPid,
      exit_code: testChild.code,
      signal: testChild.signal,
      spawned: true,
      spawn_error: null,
      timed_out: false,
      exit_confirmed: true,
      term_requested: false,
      kill_requested: false,
      owned_resource_scope: {
        token: tempScope.token,
        temp_path: tempScope.path,
        temp_device: tempScope.device,
        temp_inode: tempScope.inode,
        process_group_witness: testChild.witness,
      },
      owned_resource_probe: ownedResourceProbe,
      declared_command_artifact_set_matches_hashes_after_child: true,
      stdout: { saved_bytes: 0, discarded_bytes: 0 },
      stderr: { saved_bytes: 0, discarded_bytes: 0 },
    };
    const coordinatorResult = {
      version: 1,
      identity,
      process: processSummary,
      receipt_path: relativeReceiptPath(suiteRoot, receiptPath),
      failure_code: null,
      owned_resource_probe: ownedResourceProbe,
    };
    const phase = {
      version: 1,
      all_driver_children_terminated: true,
      all_owned_resources_cleanup_self_reported_clean: true,
      cleanup_evidence_mode: 'independent_coordinator_process_group_and_private_temp_subtree',
      all_group_cleanup_probes_passed: true,
      coordinator_scope_cleanup_probe_complete: true,
      product_owned_resource_coverage_verified: false,
      product_owned_resource_coverage_status: 'unknown',
      driver_declared_command_artifact_set_matches_hashes_after_phase: true,
      evaluator_declared_command_artifact_set_matches_hashes_before_truth_load: true,
      driver_child_count: 1,
      selected_identity_count: 1,
      completed_driver_phase_at: new Date().toISOString(),
      stopped_reason: null,
    };

    writePrivateJson(truthPath, truthRecord);
    writePrivateJson(evaluationInputPath, evaluationInput);
    writePrivateJson(coordinatorPath, coordinatorResult);
    writePrivateJson(phaseCompletePath, phase);
    phaseCreated = true;

    return {
      options: {
        suite: identity.suite,
        taskId: identity.task_id,
        seed: identity.seed,
        truthFile: truthPath,
        receiptFile: receiptPath,
        evaluationInputFile: evaluationInputPath,
        runDirectory,
        phaseCompleteFile: phaseCompletePath,
        resultFile: resultPath,
        documentOutputDirectory,
      },
      fixtureKind: 'synthetic_local_coordinator_envelope',
      cleanup() {
        if (tempScope) {
          try { rmdirSync(tempScope.path); } catch { /* Preserve test evidence if the scope is unexpectedly nonempty. */ }
          tempScope = null;
        }
        rmSync(evaluationDirectory, { recursive: true, force: true });
        if (phaseCreated) rmSync(phaseCompletePath, { force: true });
      },
    };
  } catch (error) {
    if (tempScope) {
      try { rmdirSync(tempScope.path); } catch { /* Preserve the original setup failure. */ }
    }
    rmSync(evaluationDirectory, { recursive: true, force: true });
    if (phaseCreated) rmSync(phaseCompletePath, { force: true });
    throw error;
  }
}

