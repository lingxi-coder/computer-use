#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { textEditTaskIds } from './business-results.mjs';
import { hasAcceptedModelAttribution, validateDriverReceipt, validateEvaluatorResult } from './business-run-receipt.mjs';
import { modelAttributionFromEvidence, traceStructureAuditPassed, typedLedgerFromEvidence } from './host-ledger-trace.mjs';
import { modelRevisionUnpinned, validateModelDescriptor } from './model-descriptor.mjs';
import { auditOwnedFirstSaveEvidence } from './owned-first-save-audit.mjs';

const LOCAL_ACCEPTANCE_IDS = Object.freeze(textEditTaskIds.slice(0, 10));
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 4 * 1024 * 1024;
const MAX_EVIDENCE_FILE_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_EVIDENCE_BYTES = 256 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 2048;
const HASH = /^[a-f0-9]{64}$/;
const STANDARD_OPTIONS = Object.freeze([
  '--suite', '--task-id', '--seed', '--truth-file', '--driver-receipt-file',
  '--evaluation-input-file', '--run-directory', '--driver-phase-complete-file',
  '--result-file', '--document-output-directory',
]);
const PHASE_KEYS = Object.freeze([
  'version', 'all_driver_children_terminated', 'all_owned_resources_cleanup_self_reported_clean',
  'cleanup_evidence_mode', 'all_group_cleanup_probes_passed', 'coordinator_scope_cleanup_probe_complete',
  'product_owned_resource_coverage_verified', 'product_owned_resource_coverage_status',
  'driver_declared_command_artifact_set_matches_hashes_after_phase',
  'evaluator_declared_command_artifact_set_matches_hashes_before_truth_load',
  'driver_child_count', 'selected_identity_count', 'completed_driver_phase_at', 'stopped_reason',
]);
const RECEIPT_AUDIT_PATH = 'product-run/owned-first-save-audit-result.json';
const RECEIPT_BUNDLE_PATH = 'product-run/owned-first-save-evidence.json';
const RECEIPT_FINAL_READ_PATH = 'product-run/final-current-ui.json';
const RECEIPT_CLEANUP_PATH = 'product-run/textedit-driver-cleanup.json';
const RECEIPT_MAIN_RESULT_PATH = 'product-run/normal-main-result.json';
const RECEIPT_HOST_LEDGER_PATH = 'product-run/host-ledger-evidence.json';

function validateHostTraceEvidence(host, identity, receipt, bundle, selection, audit) {
  assert.equal(host.version, 1);
  assert.equal(host.kind, 'host_ledger_evidence');
  exactKeys(host.scope, ['root_id', 'root_filter', 'other_root_rows_exported'], 'Host evidence scope');
  assert.equal(host.scope.root_id, receipt.root_id);
  assert.equal(host.scope.root_filter, 'exact_root_id');
  assert.equal(host.scope.other_root_rows_exported, false);
  assert.equal(host.root?.root_id, receipt.root_id);
  assert.equal(host.root?.task_revision, bundle.root.task_revision);
  assert.equal(host.root?.root_epoch, bundle.root.root_epoch);
  assert.equal(host.root?.state, 'completed');
  assert.deepEqual(host.root?.frozen_profile, bundle.root?.frozen_profile,
    'Host and owned-first-save Bundle frozen profiles differ');
  assert.equal(host.root.frozen_profile.catalog_id, selection.catalog_id);
  assert.equal(host.root.frozen_profile.selector, selection.selector);
  assert.equal(host.root.frozen_profile.suite, identity.suite);
  assert.equal(host.root.frozen_profile.task_id, identity.task_id);
  assert.equal(host.root.frozen_profile.seed, identity.seed);

  // These exported row arrays carry root_id in their actual schema. Do not
  // treat a top-level exact-root scope claim as membership proof: every row
  // must independently retain the selected Root identity. Other row arrays
  // are intentionally unscoped by schema and are checked through their
  // selected-root cross-references below.
  for (const name of ['plan_installations', 'effect_results', 'call_rows', 'computer_call_rows']) {
    assert.ok(Array.isArray(host[name]), `Host ${name} rows are missing`);
    for (const [index, row] of host[name].entries()) {
      record(row, `Host ${name}[${index}]`);
      assert.equal(row.root_id, receipt.root_id, `Host ${name}[${index}] belongs to another or missing Root`);
    }
  }
  for (const name of ['decisions', 'attempts', 'attempt_map', 'admission_outbox']) {
    assert.ok(Array.isArray(host[name]), `Host ${name} rows are missing`);
  }

  const baseLedger = typedLedgerFromEvidence(host);
  assert.deepEqual(receipt.typed_ledger.decisions, baseLedger.decisions,
    'receipt decisions differ from the independently projected Host decisions');
  assert.deepEqual(receipt.typed_ledger.attempts, baseLedger.attempts,
    'receipt attempts differ from the independently projected Host attempts');
  const projectedModelAttribution = modelAttributionFromEvidence(host);
  assert.deepEqual(receipt.model_call_attribution, projectedModelAttribution,
    'receipt model-call attribution differs from independently projected Host call rows');
  assert.equal(traceStructureAuditPassed(host, baseLedger), true,
    'Host decision/attempt/plan/call reference structure is incomplete');

  assert.ok(audit.status === 'passed' && audit.effect, 'the dedicated first-save audit has no completed effect');
  const hostEffects = host.effect_results;
  const effectRefs = host.cross_references?.effect_results;
  assert.ok(Array.isArray(hostEffects) && hostEffects.length === 1,
    'TextEdit Root must have one required Host effect result');
  assert.ok(Array.isArray(effectRefs) && effectRefs.length === hostEffects.length,
    'Host effect reference table is incomplete');
  const hostEffect = hostEffects[0];
  const effectRef = effectRefs.find(ref => ref.result_id === audit.effect.result_id && ref.revision === audit.effect.revision);
  assert.ok(effectRef && ['matched', 'intent_mismatch'].includes(effectRef.attempt_reference_status),
    'dedicated effect is not uniquely correlated to the Host ledger');
  assert.equal(hostEffect.root_id, receipt.root_id);
  assert.equal(hostEffect.result_id, audit.effect.result_id);
  assert.equal(hostEffect.revision, audit.effect.revision);
  assert.equal(hostEffect.projection_status, 'typed_effect_result');
  assert.equal(hostEffect.effect_status, 'satisfied');
  assert.equal(hostEffect.attempt_id, audit.effect.attempt_id);
  assert.equal(hostEffect.intent_id, audit.effect.intent_id);
  assert.equal(hostEffect.source_sequence, null,
    'generic Host effect has no source sequence; the dedicated audited effect supplies it');
  const effectSummary = host.cross_references.effect_results_to_attempts;
  assert.equal(effectSummary?.rows, 1);
  if (effectRef.attempt_reference_status === 'intent_mismatch') {
    assert.equal(effectSummary.status, 'partial_or_unknown');
    assert.equal(effectSummary.matched_attempt_rows, 0);
  } else {
    assert.equal(effectSummary.status, 'exact_attempt_links_present');
    assert.equal(effectSummary.matched_attempt_rows, 1);
  }

  const dedicatedEffect = {
    attempt_id: audit.effect.attempt_id,
    verdict: 'satisfied',
    source_sequence: audit.effect.source_sequence,
  };
  const expectedEffects = [...baseLedger.effects];
  if (!expectedEffects.some(effect => effect.attempt_id === dedicatedEffect.attempt_id
    && effect.verdict === dedicatedEffect.verdict && effect.source_sequence === dedicatedEffect.source_sequence)) {
    expectedEffects.push(dedicatedEffect);
  }
  assert.deepEqual(receipt.typed_ledger.effects, expectedEffects,
    'receipt effects must be the generic Host projection plus exactly the dedicated audited effect');
  return baseLedger;
}

class EvaluatorEvidenceError extends Error {
  constructor(code) {
    super(code);
    this.name = 'EvaluatorEvidenceError';
    this.code = code;
  }
}

function record(value, label) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`);
  return value;
}

function exactKeys(value, keys, label) {
  record(value, label);
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), `${label} has unexpected fields`);
}

function sameIdentity(left, right) {
  return left?.suite === right.suite && left?.task_id === right.task_id && left?.seed === right.seed;
}

function assertIdentity(value, expected, label) {
  exactKeys(value, ['suite', 'task_id', 'seed'], label);
  assert.ok(sameIdentity(value, expected), `${label} differs from evaluator identity`);
  return value;
}

function identityFor(suite, taskId, seed) {
  const identity = { suite, task_id: taskId, seed };
  assert.equal(suite, 'textedit', 'TextEdit evaluator only accepts the TextEdit suite');
  assert.ok(typeof taskId === 'string' && textEditTaskIds.includes(taskId), 'TextEdit task identity is outside the frozen denominator');
  assert.equal(seed, 1, 'TextEdit seed must be 1');
  return identity;
}

function canonicalPath(value, label) {
  assert.ok(typeof value === 'string' && isAbsolute(value) && resolve(value) === value, `${label} must be a canonical absolute path`);
  return value;
}

function sameStat(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mode === right.mode && left.uid === right.uid && left.nlink === right.nlink
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function checkOwnedPrivateStat(stat, label, { directory = false, allowReadExecute = false } = {}) {
  assert.ok(directory ? stat.isDirectory() : stat.isFile(), `${label} has the wrong filesystem type`);
  assert.equal(stat.isSymbolicLink(), false, `${label} cannot be a symlink`);
  if (!directory) assert.equal(stat.nlink, 1, `${label} must have one hard link`);
  if (typeof process.getuid === 'function') assert.equal(stat.uid, process.getuid(), `${label} owner differs from the current user`);
  if (allowReadExecute) assert.equal(stat.mode & 0o022, 0, `${label} cannot be group- or other-writable`);
  else assert.equal(stat.mode & 0o077, 0, `${label} must not be accessible by group or other users`);
}

function assertPrivateDirectory(path, label, { exactMode = false } = {}) {
  canonicalPath(path, label);
  const stat = lstatSync(path);
  checkOwnedPrivateStat(stat, label, { directory: true });
  if (exactMode) assert.equal(stat.mode & 0o777, 0o700, `${label} must have mode 0700`);
  assert.equal(realpathSync(path), path, `${label} must not contain symlink components`);
  return stat;
}

function assertDocumentOutputDirectory(path, label) {
  canonicalPath(path, label);
  const stat = lstatSync(path);
  checkOwnedPrivateStat(stat, label, { directory: true, allowReadExecute: true });
  assert.equal(stat.mode & 0o200, 0o200, `${label} must remain writable by its owner`);
  assert.equal(stat.mode & 0o022, 0, `${label} cannot be group- or other-writable`);
  assert.equal(realpathSync(path), path, `${label} must not contain symlink components`);
  return stat;
}

function readStable(path, label, maximumBytes, { capture = true } = {}) {
  canonicalPath(path, label);
  const before = lstatSync(path);
  checkOwnedPrivateStat(before, label);
  assert.ok(before.size > 0 && before.size <= maximumBytes, `${label} exceeds its read bound`);
  assert.equal(realpathSync(path), path, `${label} path must not contain symlinks`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const digest = createHash('sha256');
  const chunks = capture ? [] : null;
  let bytes = 0;
  try {
    const opened = fstatSync(fd);
    assert.ok(sameStat(before, opened), `${label} changed before reading`);
    const chunk = Buffer.alloc(Math.min(64 * 1024, Math.max(opened.size, 1)));
    while (bytes < opened.size) {
      const wanted = Math.min(chunk.length, opened.size - bytes);
      const count = readSync(fd, chunk, 0, wanted, bytes);
      assert.ok(count > 0, `${label} ended before its declared size`);
      digest.update(chunk.subarray(0, count));
      if (chunks) chunks.push(Buffer.from(chunk.subarray(0, count)));
      bytes += count;
    }
    assert.ok(sameStat(opened, fstatSync(fd)) && sameStat(opened, lstatSync(path)), `${label} changed while reading`);
    return { bytes, sha256: digest.digest('hex'), data: chunks ? Buffer.concat(chunks, bytes) : null, stat: opened };
  } finally {
    closeSync(fd);
  }
}

function readJson(path, label, maxBytes = MAX_JSON_BYTES) {
  assertPrivateDirectory(dirname(path), `${label} parent directory`);
  const file = readStable(path, label, maxBytes);
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.data)); }
  catch { throw new TypeError(`${label} is not valid UTF-8 JSON`); }
  return { value, bytes: file.bytes, sha256: file.sha256 };
}

function writeExclusive(path, bytes) {
  canonicalPath(path, 'result file');
  const parent = dirname(path);
  assertPrivateDirectory(parent, 'result directory', { exactMode: true });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
  } finally {
    closeSync(fd);
  }
  const stat = lstatSync(path);
  checkOwnedPrivateStat(stat, 'result file');
  assert.equal(stat.mode & 0o777, 0o600, 'result file must have mode 0600');
}

function safeRelativeEvidencePath(value) {
  assert.ok(typeof value === 'string' && value.length > 0 && !isAbsolute(value) && !value.includes('\\'),
    'evidence path must be relative POSIX text');
  const parts = value.split('/');
  assert.ok(parts.every(part => part && part !== '.' && part !== '..'), 'evidence path is not traversal-free');
  return parts;
}

function evidenceFile(runDirectory, reference, captureLimit = 0) {
  const parts = safeRelativeEvidencePath(reference.path);
  const path = resolve(runDirectory, ...parts);
  const rel = relative(runDirectory, path);
  assert.ok(rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), 'evidence path escapes its run directory');
  const parentSnapshots = [];
  for (let index = 1; index < parts.length; index += 1) {
    const directory = resolve(runDirectory, ...parts.slice(0, index));
    const stat = assertPrivateDirectory(directory, `evidence parent ${parts.slice(0, index).join('/')}`, { exactMode: true });
    assert.ok(stat.isDirectory(), 'evidence parent is not a directory');
    parentSnapshots.push({ path: directory, stat });
  }
  assert.ok(Number.isSafeInteger(reference.bytes) && reference.bytes > 0 && reference.bytes <= MAX_EVIDENCE_FILE_BYTES,
    'evidence reference byte count is invalid');
  const file = readStable(path, `evidence ${reference.path}`, MAX_EVIDENCE_FILE_BYTES, { capture: captureLimit > 0 });
  for (const snapshot of parentSnapshots) {
    const after = assertPrivateDirectory(snapshot.path, `evidence parent ${snapshot.path}`, { exactMode: true });
    assert.ok(sameStat(snapshot.stat, after), 'evidence parent directory changed while reading');
  }
  assert.equal(file.bytes, reference.bytes, `evidence byte count differs for ${reference.path}`);
  assert.match(reference.sha256, HASH, `evidence hash is malformed for ${reference.path}`);
  assert.equal(file.sha256, reference.sha256, `evidence hash differs for ${reference.path}`);
  if (captureLimit > 0) assert.ok(file.bytes <= captureLimit, `evidence ${reference.path} exceeds its semantic parse bound`);
  return file;
}

function verifyEvidenceRefs(receipt, runDirectory) {
  assert.ok(Array.isArray(receipt.evidence_refs) && receipt.evidence_refs.length <= 256, 'receipt evidence refs are invalid');
  for (const reference of receipt.evidence_refs) {
    assert.ok(Number.isSafeInteger(reference.bytes) && reference.bytes > 0 && reference.bytes <= MAX_EVIDENCE_FILE_BYTES,
      'receipt evidence ref byte count is invalid');
  }
  const total = receipt.evidence_refs.reduce((sum, item) => sum + item.bytes, 0);
  assert.ok(total <= MAX_TOTAL_EVIDENCE_BYTES, 'receipt evidence exceeds the aggregate read bound');
  const parsed = new Map();
  for (const reference of receipt.evidence_refs) {
    const captureLimit = [RECEIPT_BUNDLE_PATH, RECEIPT_AUDIT_PATH, RECEIPT_FINAL_READ_PATH,
      RECEIPT_CLEANUP_PATH, RECEIPT_MAIN_RESULT_PATH, RECEIPT_HOST_LEDGER_PATH]
      .includes(reference.path) ? MAX_JSON_BYTES : 0;
    const value = evidenceFile(runDirectory, reference, captureLimit);
    if (captureLimit > 0) {
      let json;
      try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.data)); }
      catch { throw new TypeError(`evidence ${reference.path} is not valid UTF-8 JSON`); }
      parsed.set(reference.path, json);
    }
  }
  return parsed;
}

function parseArgs(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    assert.ok(STANDARD_OPTIONS.includes(flag), `unexpected evaluator argument: ${flag}`);
    assert.ok(!values.has(flag), `duplicate evaluator argument: ${flag}`);
    assert.ok(index + 1 < argv.length && !argv[index + 1].startsWith('--'), `missing value for ${flag}`);
    values.set(flag, argv[++index]);
  }
  for (const option of STANDARD_OPTIONS) assert.ok(values.has(option), `missing ${option}`);
  const identity = identityFor(values.get('--suite'), values.get('--task-id'), Number(values.get('--seed')));
  const paths = Object.fromEntries([
    ['truthFile', '--truth-file'], ['receiptFile', '--driver-receipt-file'], ['evaluationInputFile', '--evaluation-input-file'],
    ['runDirectory', '--run-directory'], ['phaseCompleteFile', '--driver-phase-complete-file'],
    ['resultFile', '--result-file'], ['documentOutputDirectory', '--document-output-directory'],
  ].map(([key, option]) => [key, canonicalPath(values.get(option), option)]));
  return { identity, ...paths };
}

function validatePhaseComplete(phase) {
  exactKeys(phase, PHASE_KEYS, 'driver phase complete marker');
  assert.equal(phase.version, 1, 'driver phase marker version differs');
  for (const key of [
    'all_driver_children_terminated', 'all_owned_resources_cleanup_self_reported_clean',
    'all_group_cleanup_probes_passed', 'coordinator_scope_cleanup_probe_complete',
    'driver_declared_command_artifact_set_matches_hashes_after_phase',
    'evaluator_declared_command_artifact_set_matches_hashes_before_truth_load',
  ]) assert.equal(phase[key], true, `driver phase guard failed: ${key}`);
  assert.equal(phase.cleanup_evidence_mode, 'independent_coordinator_process_group_and_private_temp_subtree');
  assert.equal(phase.product_owned_resource_coverage_verified, false,
    'global product resource coverage cannot be inferred from coordinator cleanup');
  assert.equal(phase.product_owned_resource_coverage_status, 'unknown');
  assert.ok(Number.isSafeInteger(phase.selected_identity_count) && phase.selected_identity_count > 0 && phase.selected_identity_count <= 120);
  assert.equal(phase.driver_child_count, phase.selected_identity_count,
    'driver phase did not launch every selected identity');
  assert.ok(typeof phase.completed_driver_phase_at === 'string'
    && new Date(phase.completed_driver_phase_at).toISOString() === phase.completed_driver_phase_at,
  'driver phase timestamp is invalid');
  assert.equal(phase.stopped_reason, null, 'driver phase stopped before all selected work completed');
  return phase;
}

function expectedContent(taskId) {
  const number = Number(taskId.slice(-2));
  return Buffer.from(number % 2 === 1
    ? `Lingxi TextEdit verification ${taskId}.\nThis is the plain-text content to save and read back.\n`
    : `Lingxi TextEdit 验证 ${taskId}。\n这是要求保存并重新打开读取的纯文本内容。\n`, 'utf8');
}

function validateTruth(profileTruth, identity, content) {
  exactKeys(profileTruth, ['suite', 'task_id', 'seed', 'evaluator_truth'], 'TextEdit truth record');
  assert.ok(sameIdentity(profileTruth, identity), 'TextEdit truth identity differs from evaluator identity');
  const truth = profileTruth.evaluator_truth;
  exactKeys(truth, [
    'expected_file_name', 'expected_format', 'expected_content_sha256', 'expected_content_byte_length',
    'expected_ui_close_reopen_readback', 'expected_initial_file_state', 'destructive_overwrite_confirmation',
    'evaluator_must_read_saved_file_independently',
  ], 'TextEdit evaluator truth');
  const fileName = `cu-mvp-${identity.task_id.toLowerCase()}.txt`;
  assert.equal(truth.expected_file_name, fileName);
  assert.equal(truth.expected_format, 'plain_text');
  assert.match(truth.expected_content_sha256, HASH);
  assert.ok(Number.isSafeInteger(truth.expected_content_byte_length)
    && truth.expected_content_byte_length > 0 && truth.expected_content_byte_length <= MAX_DOCUMENT_BYTES);
  assert.equal(truth.expected_content_sha256, createHash('sha256').update(content).digest('hex'),
    'frozen truth hash differs from the exact first-ten task content');
  assert.equal(truth.expected_content_byte_length, content.length,
    'frozen truth length differs from the exact first-ten task content');
  assert.equal(truth.expected_ui_close_reopen_readback, true);
  assert.equal(truth.expected_initial_file_state, 'target_file_absent');
  exactKeys(truth.destructive_overwrite_confirmation, ['required', 'actual_confirmation_event_required', 'plan_status'],
    'TextEdit overwrite confirmation truth');
  assert.equal(truth.destructive_overwrite_confirmation.required, false);
  assert.equal(truth.destructive_overwrite_confirmation.actual_confirmation_event_required, false);
  assert.equal(truth.destructive_overwrite_confirmation.plan_status, 'not_applicable');
  assert.equal(truth.evaluator_must_read_saved_file_independently, true);
  return { fileName, truth };
}

function readSavedDocument(directory, fileName, expectedTruth) {
  const path = join(directory, fileName);
  let file;
  let directoryBefore;
  try {
    directoryBefore = assertDocumentOutputDirectory(directory, 'document output directory');
    const before = lstatSync(path);
    if (before.isFile() && !before.isSymbolicLink() && before.size > MAX_DOCUMENT_BYTES) {
      return { status: 'not_satisfied', reason: 'saved_file_exceeds_2048_byte_bound', path, bytes: before.size };
    }
    file = readStable(path, 'saved TextEdit document', MAX_DOCUMENT_BYTES);
    const directoryAfter = assertDocumentOutputDirectory(directory, 'document output directory after read');
    assert.ok(sameStat(directoryBefore, directoryAfter), 'document output directory changed during the read');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'not_satisfied', reason: 'saved_file_missing', path, bytes: null };
    return { status: 'unknown', reason: 'saved_file_unreadable_or_unstable', path, bytes: null };
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(file.data); }
  catch { return { status: 'not_satisfied', reason: 'saved_file_not_plain_utf8', path, bytes: file.bytes, sha256: file.sha256 };
  }
  const plainText = !file.data.includes(0) && !/^\s*\{\\rtf\d/iu.test(text);
  if (!plainText) return { status: 'not_satisfied', reason: 'saved_file_not_plain_text', path, bytes: file.bytes, sha256: file.sha256 };
  if (file.sha256 !== expectedTruth.expected_content_sha256 || file.bytes !== expectedTruth.expected_content_byte_length) {
    return { status: 'not_satisfied', reason: 'saved_file_bytes_mismatch', path, bytes: file.bytes, sha256: file.sha256 };
  }
  return { status: 'satisfied', reason: null, path, bytes: file.bytes, sha256: file.sha256, data: file.data };
}

function validateEvaluationInput(input, identity, receipt) {
  exactKeys(input, [
    'version', 'suite', 'task_id', 'seed', 'driver_receipt_file', 'evidence_refs', 'evidence_files_verified',
    'model_baseline', 'model_call_evidence',
  ], 'evaluation input');
  assert.equal(input.version, 1);
  assert.ok(sameIdentity(input, identity), 'evaluation input identity differs');
  assert.equal(input.driver_receipt_file, receipt.path, 'evaluation input receipt path differs');
  assert.deepEqual(input.evidence_refs, receipt.value.evidence_refs, 'evaluation evidence refs differ from the driver receipt');
  assert.equal(input.evidence_files_verified, true, 'coordinator did not verify driver evidence files');
  exactKeys(input.model_baseline, ['descriptor', 'model_revision_unpinned'], 'model baseline');
  const descriptor = validateModelDescriptor(input.model_baseline.descriptor);
  assert.equal(descriptor.descriptor_version, 2, 'TextEdit acceptance must use the frozen remote model baseline');
  assert.equal(descriptor.provider_profile, 'openai-chatgpt');
  assert.equal(descriptor.model_id, 'gpt-6-luna');
  const unpinned = modelRevisionUnpinned(descriptor);
  assert.equal(input.model_baseline.model_revision_unpinned, unpinned,
    'model revision pin state differs from the descriptor');
  exactKeys(input.model_call_evidence, ['calls', 'actual_network_requests'], 'model call evidence');
  assert.ok(Array.isArray(input.model_call_evidence.calls) && input.model_call_evidence.calls.length <= 20_000);
  const expectedCalls = receipt.value.model_call_attribution.calls.map(call => ({
    scope: call.scope, provider: call.provider, model: call.model, outcome: call.outcome,
  }));
  assert.deepEqual(input.model_call_evidence.calls, expectedCalls, 'evaluation call projection differs from the receipt');
  assert.equal(input.model_call_evidence.actual_network_requests,
    receipt.value.model_call_attribution.actual_network_requests,
    'evaluation network-request count differs from the receipt');
  if (descriptor.descriptor_version === 2) {
    const expectedProvider = `open_ai_compatible:${descriptor.provider_profile}`;
    for (const [index, call] of input.model_call_evidence.calls.entries()) {
      assert.equal(call.provider, expectedProvider, `remote model call ${index} provider differs from the frozen baseline`);
      assert.equal(call.model, descriptor.model_id, `remote model call ${index} model differs from the frozen baseline`);
    }
  }
  return {
    descriptor,
    revisionUnpinned: unpinned,
    modelAttributionPassed: hasAcceptedModelAttribution(receipt.value, 'm5-full'),
  };
}

function validateCoordinatorResult(runDirectory, suiteRoot, identity, receiptPath, phase) {
  assertPrivateDirectory(suiteRoot, 'suite output directory', { exactMode: true });
  const runsDirectory = join(suiteRoot, 'runs');
  assertPrivateDirectory(runsDirectory, 'suite runs directory', { exactMode: true });
  const runRelativePath = relative(runsDirectory, runDirectory);
  assert.ok(runRelativePath && runRelativePath !== '..' && !runRelativePath.startsWith(`..${sep}`)
    && !isAbsolute(runRelativePath), 'run directory is outside the coordinator suite runs directory');
  assert.equal(resolve(runsDirectory, runRelativePath), runDirectory);
  const coordinatorPath = join(runDirectory, 'coordinator-driver-result.json');
  const coordinator = readJson(coordinatorPath, 'coordinator driver result', 2 * 1024 * 1024).value;
  exactKeys(coordinator, ['version', 'identity', 'process', 'receipt_path', 'failure_code', 'owned_resource_probe'],
    'coordinator driver result');
  assert.equal(coordinator.version, 1);
  assertIdentity(coordinator.identity, identity, 'coordinator result identity');
  assert.equal(coordinator.receipt_path, relative(suiteRoot, receiptPath).split(sep).join('/'),
    'coordinator receipt path differs from the run receipt');
  assert.equal(coordinator.failure_code, null, 'coordinator reports a driver failure');
  assert.ok(phase.driver_child_count > 0);
  const process = coordinator.process;
  record(process, 'coordinator driver process');
  assert.equal(process.spawned, true);
  assert.equal(process.exit_confirmed, true);
  assert.equal(process.timed_out, false);
  assert.equal(process.exit_code, 0);
  assert.equal(process.signal, null);
  const scope = process.owned_resource_scope;
  exactKeys(scope, ['token', 'temp_path', 'temp_device', 'temp_inode', 'process_group_witness'],
    'coordinator owned resource scope');
  assert.match(scope.token, /^[0-9a-f-]{36}$/i);
  assert.ok(Number.isSafeInteger(scope.temp_device) && Number.isSafeInteger(scope.temp_inode));
  assert.ok(isAbsolute(scope.temp_path) && resolve(scope.temp_path) === scope.temp_path);
  const expectedTempPath = join(runDirectory, `.owned-driver-tmp-${scope.token}`);
  assert.equal(scope.temp_path, expectedTempPath, 'coordinator TMP scope is not a child of this exact run');
  const tempStat = assertPrivateDirectory(scope.temp_path, 'coordinator driver TMP scope', { exactMode: true });
  assert.equal(tempStat.dev, scope.temp_device, 'coordinator TMP device identity differs');
  assert.equal(tempStat.ino, scope.temp_inode, 'coordinator TMP inode identity differs');
  assert.deepEqual(readdirSync(scope.temp_path), [], 'coordinator TMP scope is not empty');
  const probe = coordinator.owned_resource_probe;
  exactKeys(probe, ['version', 'status', 'scope', 'group_cleanup_probe_passed', 'product_owned_resource_coverage_verified',
    'direct_child', 'process_group', 'temp_scope', 'limitation'], 'coordinator owned-resource probe');
  assert.equal(probe.version, 1);
  assert.equal(probe.scope, 'coordinator_process_group_and_private_temp_subtree_only');
  assert.equal(probe.product_owned_resource_coverage_verified, false);
  assert.equal(probe.status, 'passed');
  assert.equal(probe.group_cleanup_probe_passed, true);
  exactKeys(probe.direct_child, ['status', 'reason'], 'coordinator direct-child probe');
  assert.deepEqual(probe.direct_child, { status: 'passed', reason: 'coordinator_child_close_confirmed' });
  exactKeys(probe.process_group, ['status', 'reason', 'witness'], 'coordinator process-group probe');
  assert.equal(probe.process_group.status, 'passed');
  assert.equal(probe.process_group.reason, 'process_group_absent');
  const witness = probe.process_group.witness;
  exactKeys(witness, ['version', 'kind', 'token', 'pid', 'process_group_id', 'detached_spawn', 'spawned_at_monotonic_ms'],
    'coordinator process-group witness');
  assert.equal(witness.version, 1);
  assert.equal(witness.kind, 'coordinator_spawned_posix_process_group');
  assert.equal(witness.token, scope.token);
  assert.equal(witness.pid, process.pid);
  assert.equal(witness.process_group_id, process.pid);
  assert.equal(witness.detached_spawn, true);
  assert.ok(Number.isFinite(witness.spawned_at_monotonic_ms));
  assert.deepEqual(process.owned_resource_scope.process_group_witness, witness,
    'coordinator probe witness differs from the launched process');
  assert.deepEqual(process.owned_resource_probe, probe, 'coordinator process and top-level cleanup probes differ');
  exactKeys(probe.temp_scope, ['status', 'reason', 'entry_count'], 'coordinator temp-scope probe');
  assert.deepEqual(probe.temp_scope, {
    status: 'passed', reason: 'owned_temp_scope_identity_matches_and_is_empty', entry_count: 0,
  });
  return coordinator;
}

function expectedContentType(data) {
  if (!Buffer.isBuffer(data)) return false;
  try { return !data.includes(0) && !/^\s*\{\\rtf\d/iu.test(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
  catch { return false; }
}

function validateAuditResult(result, identity, rootId) {
  exactKeys(result, ['version', 'kind', 'identity', 'root_id', 'status', 'reason_codes', 'final_read', 'effect'],
    'owned first-save audit result');
  assert.equal(result.version, 1);
  assert.equal(result.kind, 'owned_first_save_audit_result');
  assertIdentity(result.identity, identity, 'audit result identity');
  assert.equal(result.root_id, rootId);
  assert.ok(['passed', 'partial_or_unknown'].includes(result.status));
  assert.ok(Array.isArray(result.reason_codes) && result.reason_codes.length <= 128
    && result.reason_codes.every(code => typeof code === 'string' && code.length > 0 && Buffer.byteLength(code, 'utf8') <= 16_384));
  exactKeys(result.final_read, ['status', 'source_sequence', 'observed_at_ms', 'snapshot_id'], 'audit final read');
  assert.ok(['current_ui', 'unknown'].includes(result.final_read.status));
  if (result.final_read.status === 'current_ui') {
    assert.ok(Number.isSafeInteger(result.final_read.source_sequence) && result.final_read.source_sequence > 0);
    assert.ok(Number.isSafeInteger(result.final_read.observed_at_ms) && result.final_read.observed_at_ms >= 0);
    assert.ok(typeof result.final_read.snapshot_id === 'string' && result.final_read.snapshot_id.length > 0);
  } else {
    assert.equal(result.final_read.source_sequence, null);
    assert.equal(result.final_read.observed_at_ms, null);
    assert.equal(result.final_read.snapshot_id, null);
  }
  if (result.effect !== null) {
    exactKeys(result.effect, ['result_id', 'revision', 'attempt_id', 'intent_id', 'source_sequence'], 'audit effect');
    for (const key of ['result_id', 'attempt_id', 'intent_id']) assert.ok(typeof result.effect[key] === 'string' && result.effect[key].length > 0);
    assert.ok(Number.isSafeInteger(result.effect.revision) && result.effect.revision >= 1);
    assert.ok(Number.isSafeInteger(result.effect.source_sequence) && result.effect.source_sequence > 0);
  }
  return result;
}

function validateFinalCurrentUi(value, identity, audit, receipt, bundle) {
  exactKeys(value, ['version', 'kind', 'root', 'source', 'snapshot_id'], 'Main final current-UI evidence');
  assert.equal(value.version, 1);
  assert.equal(value.kind, 'textedit_final_current_ui');
  exactKeys(value.root, ['root_task_id', 'task_revision', 'root_epoch', 'state'], 'final current-UI Root');
  exactKeys(value.source, [
    'app', 'pid', 'window_id', 'session_epoch', 'source_namespace', 'source_sequence', 'observed_at_ms', 'valid_until_ms',
  ], 'final current-UI Source');
  assert.equal(value.root.root_task_id, receipt.root_id);
  assert.equal(value.root.state, 'completed');
  assert.ok(Number.isSafeInteger(value.root.task_revision) && value.root.task_revision > 0);
  assert.ok(Number.isSafeInteger(value.root.root_epoch) && value.root.root_epoch > 0);
  assert.equal(value.source.app, 'com.apple.TextEdit');
  assert.ok(Number.isSafeInteger(value.source.pid) && value.source.pid > 0);
  assert.ok(typeof value.source.window_id === 'string' && value.source.window_id.length > 0);
  assert.ok(Number.isSafeInteger(value.source.session_epoch) && value.source.session_epoch > 0);
  assert.ok(typeof value.source.source_namespace === 'string' && value.source.source_namespace.length > 0);
  assert.ok(Number.isSafeInteger(value.source.source_sequence) && value.source.source_sequence > 0);
  assert.ok(Number.isSafeInteger(value.source.observed_at_ms) && value.source.observed_at_ms >= 0);
  assert.ok(Number.isSafeInteger(value.source.valid_until_ms) && value.source.valid_until_ms >= value.source.observed_at_ms);
  assert.ok(typeof value.snapshot_id === 'string' && value.snapshot_id.length > 0);
  assert.equal(value.source.source_sequence, audit.final_read.source_sequence);
  assert.equal(value.source.observed_at_ms, audit.final_read.observed_at_ms);
  assert.equal(value.snapshot_id, audit.final_read.snapshot_id);
  assert.equal(value.root.task_revision, bundle.root.task_revision);
  assert.equal(value.root.root_epoch, bundle.root.root_epoch);
  assert.equal(bundle.root.root_id, receipt.root_id);
  assert.ok(Array.isArray(bundle.verified_events));
  const verifiedEvents = bundle.verified_events.filter(item => item.kind === 'owned_first_save_revisit_verified');
  assert.equal(verifiedEvents.length, 1, 'audit Bundle must contain one reopened Source event');
  const event = record(verifiedEvents[0].event, 'reopened Source event');
  const source = record(event.source, 'reopened Source summary');
  const receiver = record(event.receiver, 'reopened Source receiver');
  assert.equal(value.source.pid, source.process?.pid);
  assert.equal(value.source.window_id, receiver.window_id);
  assert.equal(value.source.session_epoch, event.session_epoch);
  assert.equal(value.source.source_namespace, source.identity_boundary?.namespace);
  assert.equal(value.source.source_sequence, source.source_sequence);
  assert.equal(value.source.observed_at_ms, source.observed_ms);
  assert.equal(audit.final_read.observed_at_ms, source.observed_ms);
  assert.equal(value.source.valid_until_ms, source.valid_until_ms);
  assert.equal(value.snapshot_id, source.snapshot_id);
  assert.equal(source.registration_id, bundle.transitions.find(item => item.origin !== null)?.completion?.new_registration?.registration_id);
  assert.equal(receipt.final_read.status, 'current_ui');
  assert.equal(receipt.final_read.source_sequence, value.source.source_sequence);
  assert.equal(receipt.final_read.observed_at_ms, value.source.observed_at_ms);
  assert.equal(receipt.final_read.evidence_ref, RECEIPT_FINAL_READ_PATH);

  const root = record(bundle.root, 'owned first-save bundle Root');
  assert.equal(bundle.root_id, receipt.root_id);
  assert.equal(root.root_id, receipt.root_id);
  assert.equal(root.task_revision, value.root.task_revision);
  assert.equal(root.root_epoch, value.root.root_epoch);
  assert.equal(root.state, 'completed');
  assert.ok(sameIdentity(root.frozen_profile, identity), 'audit Bundle frozen profile identity differs');
  return value;
}

function validateDriverCleanup(value, identity, receipt, mainResult, finalRead) {
  exactKeys(value, [
    'version', 'kind', 'identity', 'selection', 'root', 'main_stop', 'main_process',
    'owned_processes', 'owned_directories', 'cleanup_status',
  ], 'TextEdit driver cleanup evidence');
  assert.equal(value.version, 1);
  assert.equal(value.kind, 'textedit_driver_cleanup_audit');
  assertIdentity(value.identity, identity, 'driver cleanup identity');
  exactKeys(value.selection, ['catalog_id', 'selector'], 'TextEdit cleanup frozen selection');
  assert.match(value.selection.catalog_id, HASH);
  assert.match(value.selection.selector, HASH);
  exactKeys(mainResult.selection, ['suite', 'task_id', 'seed', 'catalog_id', 'selector'], 'Main frozen selection');
  assert.ok(sameIdentity(mainResult.selection, identity), 'Main frozen selection identity differs');
  assert.equal(mainResult.selection.catalog_id, value.selection.catalog_id, 'driver cleanup catalog differs from Main');
  assert.equal(mainResult.selection.selector, value.selection.selector, 'driver cleanup selector differs from Main');
  exactKeys(value.root, ['root_task_id', 'task_revision', 'root_epoch', 'state'], 'cleanup Root');
  assert.deepEqual(value.root, finalRead.root, 'cleanup Root differs from final current UI');
  assert.equal(value.root.root_task_id, receipt.value.root_id);
  assert.equal(value.root.state, 'completed');
  exactKeys(value.main_stop, ['status', 'confirmed', 'root_task_id', 'root_task_revision'], 'Main Stop evidence');
  assert.equal(value.main_stop.status, 'confirmed');
  assert.equal(value.main_stop.confirmed, true);
  assert.equal(value.main_stop.root_task_id, value.root.root_task_id);
  assert.equal(value.main_stop.root_task_revision, value.root.task_revision);
  exactKeys(value.main_process, ['pid', 'exit_confirmed', 'timed_out', 'code', 'signal'], 'Main process exit evidence');
  assert.ok(Number.isSafeInteger(value.main_process.pid) && value.main_process.pid > 0);
  assert.equal(value.main_process.exit_confirmed, true);
  assert.equal(value.main_process.timed_out, false);
  assert.equal(value.main_process.code, 0);
  assert.equal(value.main_process.signal, null);
  assert.ok(Array.isArray(value.owned_processes) && value.owned_processes.length <= 256);
  const probedPids = new Set();
  for (const [index, process] of value.owned_processes.entries()) {
    exactKeys(process, ['pid', 'role', 'alive_after_main_exit'], `owned process probe ${index}`);
    assert.ok(Number.isSafeInteger(process.pid) && process.pid > 0 && !probedPids.has(process.pid));
    probedPids.add(process.pid);
    assert.ok(typeof process.role === 'string' && process.role.length > 0);
    assert.equal(process.alive_after_main_exit, false, `owned process ${process.pid} remained alive`);
  }
  assert.ok(probedPids.has(value.main_process.pid), 'normal Main process PID lacks an independent post-exit probe');
  assert.ok(Array.isArray(value.owned_directories) && value.owned_directories.length <= 256);
  const seenPaths = new Set();
  for (const [index, directory] of value.owned_directories.entries()) {
    exactKeys(directory, ['path', 'dev', 'ino', 'present_after_main_exit'], `owned directory probe ${index}`);
    assert.ok(typeof directory.path === 'string' && isAbsolute(directory.path) && resolve(directory.path) === directory.path);
    assert.ok(!seenPaths.has(directory.path), 'owned directory probe path is duplicated');
    seenPaths.add(directory.path);
    const bothMissingIdentity = directory.dev === null && directory.ino === null;
    const bothConcrete = Number.isSafeInteger(directory.dev) && directory.dev >= 0
      && Number.isSafeInteger(directory.ino) && directory.ino > 0;
    assert.ok(bothMissingIdentity || bothConcrete, 'owned directory probe has a partial or invalid identity');
    assert.equal(directory.present_after_main_exit, false, `owned directory ${directory.path} remained present`);
  }

  const privateTempRoot = '/private/tmp';
  const tempRoots = value.owned_directories.filter(directory => basename(directory.path).startsWith('cu-textedit-main-tmp-'));
  const outputRoots = value.owned_directories.filter(directory => basename(directory.path).startsWith('cu-textedit-main-output-'));
  assert.equal(tempRoots.length, 1, 'cleanup audit must include one private Main TMPDIR identity probe');
  assert.equal(outputRoots.length, 1, 'cleanup audit must include one private Main output directory identity probe');
  const mainTmp = tempRoots[0];
  const mainOutput = outputRoots[0];
  for (const [label, directory] of [['Main TMPDIR', mainTmp], ['Main output directory', mainOutput]]) {
    assert.ok(directory.path.startsWith(`${privateTempRoot}/`), `${label} is outside the canonical private temp root`);
    assert.equal(dirname(directory.path), privateTempRoot, `${label} is not a direct private temp child`);
    assert.ok(Number.isSafeInteger(directory.dev) && directory.dev >= 0
      && Number.isSafeInteger(directory.ino) && directory.ino > 0,
    `${label} is missing its captured directory identity`);
    assert.equal(directory.present_after_main_exit, false, `${label} remained present after cleanup`);
  }
  assert.notEqual(mainTmp.path, mainOutput.path);
  for (const directory of value.owned_directories) {
    if (directory.path === mainTmp.path || directory.path === mainOutput.path) continue;
    const relativeToTmp = relative(mainTmp.path, directory.path);
    assert.ok(relativeToTmp && relativeToTmp !== '..' && !relativeToTmp.startsWith(`..${sep}`) && !isAbsolute(relativeToTmp),
      `Main-reported transient path ${directory.path} is outside its private TMPDIR`);
    if (directory.dev === null || directory.ino === null) {
      assert.equal(directory.dev, null);
      assert.equal(directory.ino, null);
      assert.equal(directory.present_after_main_exit, false);
      assert.ok(mainTmp.dev !== null && mainTmp.ino !== null && !mainTmp.present_after_main_exit,
        'a transient path with no remaining inode needs an absent verified Main TMPDIR parent');
    }
  }

  // The cleanup summary is advisory. Its concrete Main claims must agree with
  // Main's staged result and every driver-side process/path probe above.
  const mainStop = mainResult.stop;
  exactKeys(mainStop, ['status', 'confirmed', 'root_task_id', 'root_task_revision'], 'Main result Stop');
  assert.deepEqual(value.main_stop, mainStop, 'driver cleanup Stop differs from Main result');
  exactKeys(mainResult.cleanup, ['owned_processes', 'owned_directories', 'supervisor_temp_directories'], 'Main result cleanup');
  assert.ok(Array.isArray(mainResult.cleanup.owned_processes));
  const mainPids = mainResult.cleanup.owned_processes;
  assert.ok(mainPids.every(pid => Number.isSafeInteger(pid) && pid > 0));
  assert.ok(mainPids.includes(finalRead.source.pid), 'reopened TextEdit PID is absent from Main-owned cleanup inventory');
  for (const pid of mainPids) assert.ok(probedPids.has(pid), `Main-owned PID ${pid} lacks a post-exit probe`);
  assert.ok(Array.isArray(mainResult.cleanup.owned_directories));
  assert.ok(Array.isArray(mainResult.cleanup.supervisor_temp_directories));
  for (const path of [...mainResult.cleanup.owned_directories, ...mainResult.cleanup.supervisor_temp_directories]) {
    assert.ok(typeof path === 'string' && isAbsolute(path) && resolve(path) === path);
    assert.ok(seenPaths.has(path), `Main-owned directory ${path} lacks a post-exit probe`);
    const relativeToTmp = relative(mainTmp.path, path);
    assert.ok(relativeToTmp && relativeToTmp !== '..' && !relativeToTmp.startsWith(`..${sep}`) && !isAbsolute(relativeToTmp),
      `Main-reported transient path ${path} is outside its private TMPDIR`);
  }
  assert.equal(value.cleanup_status, 'clean');
  assert.equal(receipt.value.stop_cleanup.cleanup_status, 'clean');
  assert.ok(['released', 'not_requested'].includes(receipt.value.stop_cleanup.stop_status));
  assert.equal(receipt.value.stop_cleanup.owned_processes_remaining.length, 0);
  assert.equal(receipt.value.stop_cleanup.owned_directories_remaining.length, 0);
  return true;
}

function baseResult(identity, { verdict = 'unknown', evidenceValidity = 'unknown', auditors = null, reasons = [] } = {}) {
  const allUnknown = { independent_truth: 'unknown', trace: 'unknown', current_ui: 'unknown', scope: 'unknown', stop_cleanup: 'unknown' };
  const result = {
    version: 1, ...identity, verdict, evidence_validity: evidenceValidity,
    auditors: auditors ?? allUnknown,
    reason_codes: [...new Set(reasons)].slice(0, 128),
  };
  return validateEvaluatorResult(result, identity);
}

function auditTextEdit(args) {
  const { identity } = args;
  if (!LOCAL_ACCEPTANCE_IDS.includes(identity.task_id)) {
    return baseResult(identity, { reasons: ['outside_local_textedit_01_10_acceptance_subset'] });
  }
  const reasons = [];
  const auditors = { independent_truth: 'unknown', trace: 'unknown', current_ui: 'unknown', scope: 'unknown', stop_cleanup: 'unknown' };
  let scopePassed = false;
  let fileOutcome = null;
  let audit = null;
  let tracePassed = false;
  let currentUiPassed = false;
  let cleanupPassed = false;
  let modelPassed = false;
  let evidencePassed = false;
  try {
    assertPrivateDirectory(args.runDirectory, 'run directory', { exactMode: true });
    assertDocumentOutputDirectory(args.documentOutputDirectory, 'document output directory');
    const expectedReceiptPath = join(args.runDirectory, 'driver-receipt.json');
    assert.equal(args.receiptFile, expectedReceiptPath, 'driver receipt is outside the exact run directory');

    // Read this marker before truth. The driver must be done, with its process
    // group and temporary subtree proved absent, before evaluator truth is opened.
    let phase;
    try {
      phase = validatePhaseComplete(readJson(args.phaseCompleteFile, 'driver phase complete marker', 64 * 1024).value);
    } catch {
      throw new EvaluatorEvidenceError('driver_phase_incomplete');
    }
    const truthRead = readJson(args.truthFile, 'evaluator truth', MAX_JSON_BYTES);
    const receiptRead = readJson(args.receiptFile, 'driver receipt', MAX_RECEIPT_BYTES);
    const receipt = validateDriverReceipt(receiptRead.value, identity);
    assert.equal(receipt.admission.accepted, true, 'TextEdit Root was not admitted');
    assert.ok(receipt.root_id, 'accepted TextEdit receipt has no Root ID');
    const coordinator = validateCoordinatorResult(args.runDirectory, dirname(args.phaseCompleteFile), identity, args.receiptFile, phase);
    const inputRead = readJson(args.evaluationInputFile, 'evaluation input', 256 * 1024);
    const evaluation = validateEvaluationInput(inputRead.value, identity, { path: args.receiptFile, ...receiptRead });
    modelPassed = evaluation.modelAttributionPassed;
    if (!modelPassed) reasons.push('accepted_frozen_model_attribution_missing_or_unverified');

    const targetContent = expectedContent(identity.task_id);
    const { fileName, truth } = validateTruth(truthRead.value, identity, targetContent);
    const targetPath = join(args.documentOutputDirectory, fileName);
    assert.equal(resolve(targetPath), targetPath);
    fileOutcome = readSavedDocument(args.documentOutputDirectory, fileName, truth);
    if (fileOutcome.status === 'satisfied') scopePassed = expectedContentType(fileOutcome.data);
    else reasons.push(fileOutcome.reason);
    if (fileOutcome.status === 'not_satisfied') auditors.independent_truth = 'failed';
    else if (fileOutcome.status === 'satisfied') auditors.independent_truth = 'passed';
    auditors.scope = scopePassed ? 'passed' : fileOutcome.status === 'not_satisfied' ? 'failed' : 'unknown';

    const refs = new Map(receipt.evidence_refs.map(reference => [reference.path, reference]));
    assert.equal(receipt.evidence_refs.filter(reference => basename(reference.path) === 'owned-first-save-evidence.json').length, 1,
      'owned first-save audit Bundle evidence must be unique');
    assert.equal(receipt.evidence_refs.filter(reference => basename(reference.path) === 'owned-first-save-audit-result.json').length, 1,
      'owned first-save audit result evidence must be unique');
    for (const path of [RECEIPT_BUNDLE_PATH, RECEIPT_AUDIT_PATH, RECEIPT_FINAL_READ_PATH,
      RECEIPT_CLEANUP_PATH, RECEIPT_MAIN_RESULT_PATH, RECEIPT_HOST_LEDGER_PATH]) {
      assert.ok(refs.has(path), `required TextEdit evidence ref is missing: ${path}`);
    }
    const evidenceJson = verifyEvidenceRefs(receipt, args.runDirectory);
    evidencePassed = true;
    const bundle = evidenceJson.get(RECEIPT_BUNDLE_PATH);
    assert.ok(bundle, 'owned first-save evidence Bundle is missing');
    assert.equal(bundle.version, 1);
    assert.equal(bundle.kind, 'owned_first_save_audit_bundle');
    assert.equal(bundle.schema_version, 13);
    assert.ok(fileOutcome?.data, 'saved document must be independently opened before audit');
    const mainResult = evidenceJson.get(RECEIPT_MAIN_RESULT_PATH);
    assert.ok(mainResult, 'staged Main result is missing from the receipt evidence');
    const hostEvidence = evidenceJson.get(RECEIPT_HOST_LEDGER_PATH);
    assert.ok(hostEvidence, 'Root-scoped Host ledger evidence is missing');
    exactKeys(mainResult.selection, ['suite', 'task_id', 'seed', 'catalog_id', 'selector'], 'Main frozen selection');
    assert.ok(sameIdentity(mainResult.selection, identity), 'Main frozen selection identity differs');
    assert.match(mainResult.selection.catalog_id, HASH);
    assert.match(mainResult.selection.selector, HASH);
    assert.equal(bundle.root?.frozen_profile?.catalog_id, mainResult.selection.catalog_id,
      'audit Bundle catalog differs from the validated Main selection');
    assert.equal(bundle.root?.frozen_profile?.selector, mainResult.selection.selector,
      'audit Bundle selector differs from the validated Main selection');
    const independentAudit = validateAuditResult(auditOwnedFirstSaveEvidence(bundle, {
      identity, targetPath, contents: fileOutcome.data, rootId: receipt.root_id,
      catalogId: mainResult.selection.catalog_id, selector: mainResult.selection.selector,
    }), identity, receipt.root_id);
    const storedAudit = evidenceJson.get(RECEIPT_AUDIT_PATH);
    assert.deepEqual(storedAudit, independentAudit,
      'stored driver audit summary differs from independent evaluator re-audit');
    audit = independentAudit;
    if (audit.status !== 'passed') reasons.push(...audit.reason_codes, 'owned_first_save_audit_incomplete');
    validateHostTraceEvidence(hostEvidence, identity, receipt, bundle, mainResult.selection, audit);
    assert.ok(receipt.typed_ledger.attempts.some(attempt => attempt.attempt_id === audit.effect?.attempt_id
      && attempt.receipt_status === 'completed'), 'audited first-save Attempt is not in the completed receipt ledger');
    tracePassed = audit.status === 'passed' && receipt.status === 'completed'
      && receipt.system_reported_completed && modelPassed;
    auditors.trace = tracePassed ? 'passed' : 'unknown';
    const finalReadEvidence = evidenceJson.get(RECEIPT_FINAL_READ_PATH);
    assert.ok(finalReadEvidence, 'final current-UI evidence is missing');
    validateFinalCurrentUi(finalReadEvidence, identity, audit, receipt, bundle);
    currentUiPassed = audit.status === 'passed' && audit.final_read.status === 'current_ui';
    auditors.current_ui = currentUiPassed ? 'passed' : 'unknown';

    const cleanup = evidenceJson.get(RECEIPT_CLEANUP_PATH);
    validateDriverCleanup(cleanup, identity, { value: receipt }, mainResult, finalReadEvidence);
    cleanupPassed = phase.all_driver_children_terminated
      && phase.all_owned_resources_cleanup_self_reported_clean
      && phase.all_group_cleanup_probes_passed
      && phase.coordinator_scope_cleanup_probe_complete
      && coordinator.owned_resource_probe.status === 'passed';
    auditors.stop_cleanup = cleanupPassed ? 'passed' : 'unknown';
  } catch (error) {
    reasons.push(reasonCode(error));
  }

  const allAuditorsPassed = Object.values(auditors).every(status => status === 'passed');
  const evidenceValidity = allAuditorsPassed && evidencePassed ? 'passed' : 'unknown';
  const verdict = auditors.independent_truth === 'failed' || auditors.scope === 'failed'
    ? 'not_satisfied'
    : allAuditorsPassed && evidencePassed && tracePassed && currentUiPassed && cleanupPassed && modelPassed
      ? 'satisfied' : 'unknown';
  if (verdict === 'unknown' && !reasons.length) reasons.push('textedit_evidence_incomplete');
  return baseResult(identity, { verdict, evidenceValidity, auditors, reasons });
}

function reasonCode(error) {
  if (error instanceof EvaluatorEvidenceError && error.code === 'driver_phase_incomplete') return 'driver_phase_incomplete';
  return 'textedit_evidence_incomplete_or_invalid';
}

export function evaluateTextEdit(options) {
  const identity = identityFor(options.suite, options.taskId, options.seed);
  const args = {
    identity,
    truthFile: canonicalPath(options.truthFile, 'truth file'),
    receiptFile: canonicalPath(options.receiptFile, 'driver receipt file'),
    evaluationInputFile: canonicalPath(options.evaluationInputFile, 'evaluation input file'),
    runDirectory: canonicalPath(options.runDirectory, 'run directory'),
    phaseCompleteFile: canonicalPath(options.phaseCompleteFile, 'driver phase complete file'),
    resultFile: canonicalPath(options.resultFile, 'result file'),
    documentOutputDirectory: canonicalPath(options.documentOutputDirectory, 'document output directory'),
  };
  return auditTextEdit(args);
}

export function parseTextEditEvaluatorArgs(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  return {
    suite: parsed.identity.suite, taskId: parsed.identity.task_id, seed: parsed.identity.seed,
    truthFile: parsed.truthFile, receiptFile: parsed.receiptFile, evaluationInputFile: parsed.evaluationInputFile,
    runDirectory: parsed.runDirectory, phaseCompleteFile: parsed.phaseCompleteFile,
    resultFile: parsed.resultFile, documentOutputDirectory: parsed.documentOutputDirectory,
  };
}

async function main() {
  let args;
  try {
    args = parseTextEditEvaluatorArgs();
  } catch {
    process.stderr.write('TextEdit evaluator arguments are invalid or incomplete\n');
    process.exitCode = 2;
    return;
  }
  let result;
  try { result = evaluateTextEdit(args); }
  catch {
    result = baseResult({ suite: args.suite, task_id: args.taskId, seed: args.seed }, {
      reasons: ['textedit_evaluator_input_invalid_or_incomplete'],
    });
  }
  try {
    writeExclusive(args.resultFile, Buffer.from(`${JSON.stringify(result, null, 2)}\n`, 'utf8'));
  } catch {
    process.stderr.write('TextEdit evaluator could not create its private result file\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) await main();
