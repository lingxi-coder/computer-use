import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { evaluateTextEdit, parseTextEditEvaluatorArgs } from './textedit-evaluator.mjs';

function setup(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'cu-textedit-evaluator-'));
  chmodSync(root, 0o700);
  const runDirectory = join(root, 'run'); mkdirSync(runDirectory, { mode: 0o700 });
  const evaluationDirectory = join(root, 'evaluation'); mkdirSync(evaluationDirectory, { mode: 0o700 });
  const outputDirectory = join(root, 'documents'); mkdirSync(outputDirectory, { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    suite: 'textedit', taskId: 'TEXTEDIT-01', seed: 1,
    truthFile: join(evaluationDirectory, 'evaluator-truth.json'),
    receiptFile: join(runDirectory, 'driver-receipt.json'),
    evaluationInputFile: join(evaluationDirectory, 'evaluation-input.json'),
    runDirectory,
    phaseCompleteFile: join(root, 'driver-phase-complete.json'),
    resultFile: join(evaluationDirectory, 'evaluation-result.json'),
    documentOutputDirectory: outputDirectory,
  };
}

function writePrivateJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
}

function completedPhase(overrides = {}) {
  return {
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
    driver_child_count: 10,
    selected_identity_count: 10,
    completed_driver_phase_at: '2026-10-24T12:00:00.000Z',
    stopped_reason: null,
    ...overrides,
  };
}

function standardArgs(value) {
  return [
    '--suite', value.suite,
    '--task-id', value.taskId,
    '--seed', String(value.seed),
    '--truth-file', value.truthFile,
    '--driver-receipt-file', value.receiptFile,
    '--evaluation-input-file', value.evaluationInputFile,
    '--run-directory', value.runDirectory,
    '--driver-phase-complete-file', value.phaseCompleteFile,
    '--result-file', value.resultFile,
    '--document-output-directory', value.documentOutputDirectory,
  ];
}

test('standard CLI requires every coordinator argument and the pinned document directory', t => {
  const value = setup(t);
  assert.deepEqual(parseTextEditEvaluatorArgs(standardArgs(value)), value);
  assert.throws(() => parseTextEditEvaluatorArgs(standardArgs(value).slice(0, -2)), /missing --document-output-directory/);
  assert.throws(() => parseTextEditEvaluatorArgs([...standardArgs(value), '--unknown', 'value']), /unexpected evaluator argument/);
  assert.throws(() => parseTextEditEvaluatorArgs([...standardArgs(value), '--seed', '1']), /duplicate evaluator argument/);
});

test('truth is not opened until a complete coordinator driver-phase marker passes', t => {
  const value = setup(t);
  writePrivateJson(value.phaseCompleteFile, completedPhase({ coordinator_scope_cleanup_probe_complete: false }));
  const result = evaluateTextEdit(value);
  assert.equal(result.verdict, 'unknown');
  assert.equal(result.evidence_validity, 'unknown');
  assert.ok(result.reason_codes.includes('driver_phase_incomplete'));
  assert.deepEqual(result.auditors, {
    independent_truth: 'unknown', trace: 'unknown', current_ui: 'unknown', scope: 'unknown', stop_cleanup: 'unknown',
  });
});

test('a successful phase marker does not turn missing truth or evidence into a pass', t => {
  const value = setup(t);
  writePrivateJson(value.phaseCompleteFile, completedPhase());
  const result = evaluateTextEdit(value);
  assert.equal(result.verdict, 'unknown');
  assert.equal(result.evidence_validity, 'unknown');
  assert.ok(result.reason_codes.includes('textedit_evidence_incomplete_or_invalid'));
  assert.equal(Object.hasOwn(result, 'mvp_complete'), false);
});

test('frozen output-directory policy accepts owned 0755 directories but rejects writeable or linked scopes', t => {
  const readable = setup(t);
  chmodSync(readable.documentOutputDirectory, 0o755);
  writePrivateJson(readable.phaseCompleteFile, completedPhase({ coordinator_scope_cleanup_probe_complete: false }));
  const readableResult = evaluateTextEdit(readable);
  assert.ok(readableResult.reason_codes.includes('driver_phase_incomplete'),
    'owned 0755 output directory must pass its path gate before the independent phase gate');

  const writable = setup(t);
  chmodSync(writable.documentOutputDirectory, 0o777);
  writePrivateJson(writable.phaseCompleteFile, completedPhase());
  const writableResult = evaluateTextEdit(writable);
  assert.ok(writableResult.reason_codes.includes('textedit_evidence_incomplete_or_invalid'));
  assert.ok(!writableResult.reason_codes.includes('driver_phase_incomplete'));

  const linked = setup(t);
  const alias = `${linked.documentOutputDirectory}-link`;
  symlinkSync(linked.documentOutputDirectory, alias);
  const linkedResult = evaluateTextEdit({ ...linked, documentOutputDirectory: alias });
  assert.ok(linkedResult.reason_codes.includes('textedit_evidence_incomplete_or_invalid'));
});

test('TextEdit 11 through 20 remain unknown denominator slots outside local 01 through 10 acceptance', t => {
  for (let index = 11; index <= 20; index += 1) {
    const value = {
      suite: 'textedit', taskId: `TEXTEDIT-${String(index).padStart(2, '0')}`, seed: 1,
      truthFile: '/missing/truth.json', receiptFile: '/missing/driver-receipt.json',
      evaluationInputFile: '/missing/evaluation-input.json', runDirectory: '/missing/run',
      phaseCompleteFile: '/missing/phase.json', resultFile: '/missing/result.json',
      documentOutputDirectory: '/missing/documents',
    };
    const result = evaluateTextEdit(value);
    assert.equal(result.verdict, 'unknown', value.taskId);
    assert.equal(result.evidence_validity, 'unknown', value.taskId);
    assert.ok(result.reason_codes.includes('outside_local_textedit_01_10_acceptance_subset'), value.taskId);
  }
});

