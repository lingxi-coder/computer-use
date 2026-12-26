import {
  closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, normalize, parse, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { HostLedgerEvidenceError, withHostLedgerReadSnapshot } from './host-ledger-evidence.mjs';

const HOST_SCHEMA_VERSION = 13;
const MAX_ROOT_JSON_BYTES = 64 * 1024;
const MAX_TRANSITION_JSON_BYTES = 64 * 1024;
const MAX_EFFECT_JSON_BYTES = 16 * 1024;
const MAX_EVENT_JSON_BYTES = 8 * 1024;
const MAX_PROFILE_JSON_BYTES = 8 * 1024;
const MAX_SCOPE_JSON_BYTES = 16 * 1024;
const MAX_FIRST_SAVE_ATTEMPTS = 8;
const MAX_TRANSITIONS = 8;
const MAX_EFFECT_RESULTS = 64;
const MAX_VERIFIED_EVENTS = 8;
const MAX_BUNDLE_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_CONTENT_BYTES = 2_048;
const PATH_COMMITMENT_DOMAIN = 'computer-use-owned-first-save-target-v1\n';
const DIRECTORY_COMMITMENT_DOMAIN = 'computer-use-owned-first-save-directory-v1\n';
const ACTION_COMMITMENT_DOMAIN = 'computer-use-owned-first-save-action-v1\n';
const FIRST_SAVE_STAGES = [
  ['edit_receiver', 'owned-first-save:text-receiver'],
  ['open_save_panel', 'owned-first-save:save-as-menu-item'],
  ['set_directory', 'owned-first-save:save-panel:directory'],
  ['set_filename', 'owned-first-save:save-panel:filename'],
  ['commit_save', 'owned-first-save:save-panel:save'],
];
const FIRST_SAVE_OPERATIONS = ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'];

export class OwnedFirstSaveAuditError extends HostLedgerEvidenceError {
  constructor(code, message) {
    super(code, message);
    this.name = 'OwnedFirstSaveAuditError';
  }
}

function fail(code, message) {
  throw new OwnedFirstSaveAuditError(code, message);
}

function asSafeInteger(value, label) {
  const number = typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) fail('INVALID_DATABASE_VALUE', `${label} is not a safe integer`);
  return number;
}

function boundedColumn(column, alias, maximumBytes) {
  return `CASE WHEN ${column} IS NULL OR length(CAST(${column} AS BLOB)) <= ${maximumBytes} `
    + `THEN ${column} ELSE NULL END AS ${alias}, length(CAST(${column} AS BLOB)) AS ${alias}__bytes`;
}

function readBoundedText(row, name, maximumBytes, nullable = false) {
  const bytesValue = row[`${name}__bytes`];
  const value = row[name];
  if (bytesValue === null) {
    if (!nullable || value !== null) fail('INVALID_DATABASE_VALUE', `${name} is unexpectedly null`);
    return { value: null, valid: true, oversized: false };
  }
  const bytes = asSafeInteger(bytesValue, `${name} byte length`);
  if (bytes > maximumBytes) return { value: null, valid: false, oversized: true };
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') !== bytes) {
    return { value: null, valid: false, oversized: false };
  }
  return { value, valid: true, oversized: false };
}

function parseJsonText(text) {
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function exactObject(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function safeId(value, maximumBytes = 256) {
  return typeof value === 'string' && value.length > 0
    && Buffer.byteLength(value, 'utf8') <= maximumBytes
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

function safeOpaqueToken(value, maximumBytes = 256) {
  return safeId(value, maximumBytes) && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value);
}

function safeHash(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
}

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function safeClockDomain(value) {
  return typeof value === 'string' && (value === 'mach_absolute' || /^macos\/[1-9][0-9]*\/wall$/u.test(value));
}

function safeProcess(value) {
  return exactObject(value, ['pid', 'start_seconds', 'start_micros'])
    && Number.isSafeInteger(value.pid) && value.pid > 0
    && Number.isSafeInteger(value.start_seconds) && value.start_seconds > 0
    && Number.isSafeInteger(value.start_micros) && value.start_micros >= 0 && value.start_micros < 1_000_000;
}

function safeBoundary(value) {
  return exactObject(value, ['namespace', 'generation'])
    && typeof value.namespace === 'string'
    && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(value.namespace)
    && Number.isSafeInteger(value.generation) && value.generation > 0;
}

function projectScope(value) {
  const keys = [
    'root_task_id', 'task_revision', 'root_epoch', 'attempt_id', 'session_epoch', 'task_id',
    'untitled_registration_id', 'owner_process', 'owner_window_id', 'target_path_sha256',
    'target_directory_sha256', 'requested_content_sha256', 'requested_content_byte_count',
  ];
  if (!exactObject(value, keys)
    || !safeOpaqueToken(value.root_task_id) || !positiveSafeInteger(value.task_revision)
    || !positiveSafeInteger(value.root_epoch) || !safeOpaqueToken(value.attempt_id)
    || !positiveSafeInteger(value.session_epoch) || !/^TEXTEDIT-(0[1-9]|10)$/u.test(value.task_id)
    || !safeOpaqueToken(value.untitled_registration_id) || !safeProcess(value.owner_process)
    || !safeOpaqueToken(value.owner_window_id) || !safeHash(value.target_path_sha256)
    || !safeHash(value.target_directory_sha256) || !safeHash(value.requested_content_sha256)
    || !Number.isSafeInteger(value.requested_content_byte_count)
    || value.requested_content_byte_count < 1 || value.requested_content_byte_count > MAX_CONTENT_BYTES) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

function projectReadIdentity(value) {
  const keys = [
    'source_session_id', 'session_epoch', 'snapshot_id', 'clock_domain', 'identity_boundary',
    'source_sequence', 'observed_ms', 'valid_until_ms',
  ];
  if (!exactObject(value, keys) || !safeOpaqueToken(value.source_session_id)
    || !positiveSafeInteger(value.session_epoch) || !safeOpaqueToken(value.snapshot_id)
    || !safeClockDomain(value.clock_domain) || !safeBoundary(value.identity_boundary)
    || !positiveSafeInteger(value.source_sequence) || !positiveSafeInteger(value.observed_ms)
    || !positiveSafeInteger(value.valid_until_ms) || value.valid_until_ms <= value.observed_ms) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

function projectSourceRead(value) {
  if (!exactObject(value, ['stage', 'read', 'target_ref', 'proof_sha256', 'receiver'])) return null;
  const read = projectReadIdentity(value.read);
  if (!read) return null;
  let receiver = null;
  if (value.receiver !== null) {
    const receiverKeys = [
      'registration_id', 'process', 'window_id', 'object_ref', 'plain_text',
      'value_sha256', 'value_byte_count', 'value_observed_ms',
    ];
    if (!exactObject(value.receiver, receiverKeys)
      || !safeOpaqueToken(value.receiver.registration_id) || !safeProcess(value.receiver.process)
      || !safeOpaqueToken(value.receiver.window_id) || !safeOpaqueToken(value.receiver.object_ref)
      || typeof value.receiver.plain_text !== 'boolean'
      || (value.receiver.value_sha256 !== null && !safeHash(value.receiver.value_sha256))
      || (value.receiver.value_byte_count !== null && (!Number.isSafeInteger(value.receiver.value_byte_count)
        || value.receiver.value_byte_count < 1 || value.receiver.value_byte_count > MAX_CONTENT_BYTES))
      || (value.receiver.value_observed_ms !== null && !positiveSafeInteger(value.receiver.value_observed_ms))) return null;
    receiver = Object.fromEntries(receiverKeys.map(key => [key, value.receiver[key]]));
  }
  if (!FIRST_SAVE_STAGES.some(([stage]) => stage === value.stage)
    || value.target_ref !== expectedStageNames(value.stage) || !safeHash(value.proof_sha256)) return null;
  return {
    stage: value.stage,
    read,
    target_ref: value.target_ref,
    proof_sha256: value.proof_sha256,
    receiver,
  };
}

function projectReceipt(value) {
  const keys = [
    'scope', 'stage', 'grant_id', 'intent_id', 'predecessor_receipt_id', 'status', 'release_status',
    'target_ref', 'action_sha256', 'submitted_count', 'submitted_at_ms', 'input_end_ms',
    'command_end_ms', 'receipt_at_ms',
  ];
  if (!exactObject(value, keys) || !FIRST_SAVE_STAGES.some(([stage]) => stage === value.stage)
    || !safeOpaqueToken(value.grant_id) || !safeOpaqueToken(value.intent_id)
    || (value.predecessor_receipt_id !== null && !safeOpaqueToken(value.predecessor_receipt_id))
    || !['completed'].includes(value.status) || !['not_needed', 'released'].includes(value.release_status)
    || !safeOpaqueToken(value.target_ref) || !safeHash(value.action_sha256)
    || value.submitted_count !== 1
    || !['submitted_at_ms', 'input_end_ms', 'command_end_ms', 'receipt_at_ms'].every(key => positiveSafeInteger(value[key]))) return null;
  const scope = projectScope(value.scope);
  if (!scope) return null;
  return { ...Object.fromEntries(keys.map(key => [key, value[key]])), scope };
}

function projectReceiptChain(value) {
  if (!exactObject(value, ['scope', 'receipts']) || !Array.isArray(value.receipts)) return null;
  const scope = projectScope(value.scope);
  if (!scope) return null;
  const receipts = value.receipts.map(projectReceipt);
  if (receipts.some(receipt => receipt === null)) return null;
  return { scope, receipts };
}

function projectSavedDocument(value) {
  const keys = [
    'scope', 'source_session_id', 'session_epoch', 'snapshot_id', 'clock_domain', 'identity_boundary',
    'source_sequence', 'observed_ms', 'valid_until_ms', 'owner_process', 'owner_window_id',
    'document_format', 'no_active_save_panel', 'receiver_object_ref', 'ax_document_path_sha256_before',
    'ax_document_path_sha256_after', 'ax_document_read_before_ms', 'ax_document_read_after_ms',
    'value_sha256', 'value_byte_count', 'value_observed_ms', 'application_focused_object_ref',
    'system_focused_object_ref', 'scope_complete', 'observer_state', 'secure',
  ];
  if (!exactObject(value, keys)
    || !safeOpaqueToken(value.source_session_id) || !positiveSafeInteger(value.session_epoch)
    || !safeOpaqueToken(value.snapshot_id) || !safeClockDomain(value.clock_domain)
    || !safeBoundary(value.identity_boundary) || !positiveSafeInteger(value.source_sequence)
    || !positiveSafeInteger(value.observed_ms) || !positiveSafeInteger(value.valid_until_ms)
    || !safeProcess(value.owner_process) || !safeOpaqueToken(value.owner_window_id)
    || !exactObject(value.document_format, [
      'document_format', 'format_menu_census_complete', 'enabled_make_rich_text_item_count', 'make_plain_text_item_count',
    ]) || value.document_format.document_format !== 'plain_text'
    || value.document_format.format_menu_census_complete !== true
    || value.document_format.enabled_make_rich_text_item_count !== 1
    || value.document_format.make_plain_text_item_count !== 0
    || value.no_active_save_panel !== true || !safeOpaqueToken(value.receiver_object_ref)
    || !safeHash(value.ax_document_path_sha256_before) || !safeHash(value.ax_document_path_sha256_after)
    || !positiveSafeInteger(value.ax_document_read_before_ms) || !positiveSafeInteger(value.ax_document_read_after_ms)
    || !safeHash(value.value_sha256) || !Number.isSafeInteger(value.value_byte_count)
    || value.value_byte_count < 1 || value.value_byte_count > MAX_CONTENT_BYTES
    || !positiveSafeInteger(value.value_observed_ms)
    || !safeOpaqueToken(value.application_focused_object_ref) || !safeOpaqueToken(value.system_focused_object_ref)
    || typeof value.scope_complete !== 'boolean' || typeof value.secure !== 'boolean') return null;
  const scope = projectScope(value.scope);
  if (!scope
    || value.session_epoch !== scope.session_epoch
    || !sameJson(value.owner_process, scope.owner_process)
    || value.owner_window_id !== scope.owner_window_id
    || value.ax_document_path_sha256_before !== scope.target_path_sha256
    || value.ax_document_path_sha256_after !== scope.target_path_sha256
    || value.value_sha256 !== scope.requested_content_sha256
    || value.value_byte_count !== scope.requested_content_byte_count
    || value.valid_until_ms <= value.observed_ms
    || value.ax_document_read_before_ms < value.observed_ms
    || value.ax_document_read_after_ms < value.ax_document_read_before_ms
    || value.value_observed_ms < value.ax_document_read_before_ms
    || value.value_observed_ms > value.ax_document_read_after_ms
    || value.ax_document_read_after_ms >= value.valid_until_ms
    || value.value_observed_ms >= value.valid_until_ms
    || value.application_focused_object_ref !== value.receiver_object_ref
    || value.system_focused_object_ref !== value.receiver_object_ref
    || value.no_active_save_panel !== true || value.scope_complete !== true
    || value.observer_state !== 'continuous' || value.secure !== false) return null;
  return { ...Object.fromEntries(keys.map(key => [key, value[key]])), scope };
}

function projectPromotedSource(value) {
  const keys = [
    'registration_id', 'process', 'identity_boundary', 'snapshot_id', 'source_sequence',
    'observed_ms', 'valid_until_ms', 'clock_domain', 'value_sha256', 'value_byte_count',
  ];
  if (!exactObject(value, keys) || !safeOpaqueToken(value.registration_id) || !safeProcess(value.process)
    || !safeBoundary(value.identity_boundary) || !safeOpaqueToken(value.snapshot_id)
    || !positiveSafeInteger(value.source_sequence) || !positiveSafeInteger(value.observed_ms)
    || !positiveSafeInteger(value.valid_until_ms) || value.valid_until_ms <= value.observed_ms
    || !safeClockDomain(value.clock_domain) || !safeHash(value.value_sha256)
    || !Number.isSafeInteger(value.value_byte_count) || value.value_byte_count < 1
    || value.value_byte_count > MAX_CONTENT_BYTES) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

function projectOrigin(value) {
  if (!exactObject(value, ['witness', 'promoted_source', 'completed_ms'])) return null;
  const witness = value.witness;
  if (!exactObject(witness, ['scope', 'receipt_chain', 'source_reads', 'saved_document'])
    || !Array.isArray(witness.source_reads)) return null;
  const scope = projectScope(witness.scope);
  const receiptChain = projectReceiptChain(witness.receipt_chain);
  const sourceReads = witness.source_reads.map(projectSourceRead);
  const savedDocument = projectSavedDocument(witness.saved_document);
  const promotedSource = projectPromotedSource(value.promoted_source);
  if (!scope || !receiptChain || sourceReads.some(read => read === null) || !savedDocument || !promotedSource) return null;
  return {
    witness: { scope, receipt_chain: receiptChain, source_reads: sourceReads, saved_document: savedDocument },
    promoted_source: promotedSource,
    completed_ms: value.completed_ms,
  };
}

function projectChallenge(value) {
  const keys = [
    'version', 'transition_id', 'root_task_id', 'task_revision', 'root_epoch', 'old_registration_id',
    'save_attempt_id', 'save_intent_id', 'save_span', 'expected_sha256', 'expected_byte_length',
    'old_device_session_epoch', 'expected_device_session_epoch', 'old_source_namespace', 'clock_domain',
    'deadline_ms',
  ];
  if (!exactObject(value, keys) || !exactObject(value.save_span, ['from_ms', 'to_ms'])
    || value.version !== 1 || !safeOpaqueToken(value.transition_id) || !safeOpaqueToken(value.root_task_id)
    || !positiveSafeInteger(value.task_revision) || !positiveSafeInteger(value.root_epoch)
    || !safeOpaqueToken(value.old_registration_id) || !safeOpaqueToken(value.save_attempt_id)
    || !safeOpaqueToken(value.save_intent_id) || !positiveSafeInteger(value.save_span.from_ms)
    || !positiveSafeInteger(value.save_span.to_ms) || value.save_span.from_ms > value.save_span.to_ms
    || !safeHash(value.expected_sha256) || !Number.isSafeInteger(value.expected_byte_length)
    || value.expected_byte_length < 1 || value.expected_byte_length > MAX_CONTENT_BYTES
    || !positiveSafeInteger(value.old_device_session_epoch)
    || !positiveSafeInteger(value.expected_device_session_epoch)
    || !safeBoundary({ namespace: value.old_source_namespace, generation: 1 })
    || !safeClockDomain(value.clock_domain) || !positiveSafeInteger(value.deadline_ms)) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

function pathCommitment(path, domain = PATH_COMMITMENT_DOMAIN) {
  return createHash('sha256').update(domain, 'utf8').update(path, 'utf8').digest('hex');
}

function projectRegistration(value) {
  const keys = [
    'version', 'registration_id', 'pid', 'start_seconds', 'start_micros', 'executable_path',
    'bundle_id', 'document_path', 'document_sha256', 'document_dev', 'document_ino',
    'directory_dev', 'directory_ino', 'issued_unix_ms',
  ];
  if (!exactObject(value, keys) || value.version !== 1 || !safeOpaqueToken(value.registration_id)
    || !positiveSafeInteger(value.pid) || value.pid > 2_147_483_647
    || !positiveSafeInteger(value.start_seconds) || !Number.isSafeInteger(value.start_micros)
    || value.start_micros < 0 || value.start_micros >= 1_000_000
    || value.bundle_id !== 'com.apple.TextEdit' || !safeHash(value.document_sha256)
    || !['document_dev', 'document_ino', 'directory_dev', 'directory_ino', 'issued_unix_ms']
      .every(key => Number.isSafeInteger(value[key]) && value[key] >= 0)) return null;
  const { executable_path: _executablePath, document_path: documentPath, ...safe } = value;
  return {
    ...safe,
    document_path_sha256: typeof documentPath === 'string' ? pathCommitment(documentPath) : null,
  };
}

function projectFileVersion(value) {
  const keys = ['dev', 'ino', 'size', 'sha256', 'mtime_ns', 'ctime_ns'];
  if (!exactObject(value, keys) || !['dev', 'ino', 'size'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0)
    || !safeHash(value.sha256) || !/^(0|[1-9][0-9]{0,38})$/u.test(value.mtime_ns)
    || !/^(0|[1-9][0-9]{0,38})$/u.test(value.ctime_ns)) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

function projectCompletion(value) {
  const keys = [
    'version', 'transition_id', 'root_task_id', 'task_revision', 'root_epoch', 'new_registration',
    'file_lineage', 'new_device_session_epoch', 'reopen_boundary_ms', 'clock_domain',
  ];
  if (!exactObject(value, keys) || !exactObject(value.file_lineage, [
    'directory_dev', 'directory_ino', 'before_close', 'after_close', 'after_reopen',
  ])) return null;
  const registration = projectRegistration(value.new_registration);
  const lineage = value.file_lineage;
  const beforeClose = projectFileVersion(lineage.before_close);
  const afterClose = projectFileVersion(lineage.after_close);
  const afterReopen = projectFileVersion(lineage.after_reopen);
  if (!registration || !beforeClose || !afterClose || !afterReopen) return null;
  return {
    version: value.version,
    transition_id: value.transition_id,
    root_task_id: value.root_task_id,
    task_revision: value.task_revision,
    root_epoch: value.root_epoch,
    new_registration: registration,
    file_lineage: {
      directory_dev: lineage.directory_dev,
      directory_ino: lineage.directory_ino,
      before_close: beforeClose,
      after_close: afterClose,
      after_reopen: afterReopen,
    },
    new_device_session_epoch: value.new_device_session_epoch,
    reopen_boundary_ms: value.reopen_boundary_ms,
    clock_domain: value.clock_domain,
  };
}

function projectTransition(value) {
  const origin = value.origin_json === null ? null : projectOrigin(parseJsonText(value.origin_json));
  const challenge = value.challenge_json === null ? null : projectChallenge(parseJsonText(value.challenge_json));
  const completion = value.completion_json === null ? null : projectCompletion(parseJsonText(value.completion_json));
  const identityValid = safeOpaqueToken(value.transition_id) && safeOpaqueToken(value.root_id)
    && safeOpaqueToken(value.save_attempt_id);
  const projectionValid = value._json_valid !== false && identityValid && (value.origin_json === null || origin !== null)
    && challenge !== null && (value.completion_json === null || completion !== null);
  return {
    transition_id: identityValid ? value.transition_id : null,
    root_id: identityValid ? value.root_id : null,
    save_attempt_id: identityValid ? value.save_attempt_id : null,
    task_revision: asSafeInteger(value.task_revision, 'transition task revision'),
    root_epoch: asSafeInteger(value.root_epoch, 'transition root epoch'),
    state: value.state,
    created_ms: asSafeInteger(value.created_ms, 'transition created time'),
    deadline_ms: asSafeInteger(value.deadline_ms, 'transition deadline'),
    failure_present: value.failure_present === true,
    origin,
    challenge,
    completion,
    projection_valid: projectionValid && ['awaiting_peer', 'awaiting_new_manifest', 'awaiting_host_completion',
      'awaiting_source_proof', 'completed', 'cancelled', 'expired', 'invalidated_restart'].includes(value.state),
  };
}

function projectFrozenProfile(value) {
  const keys = [
    'catalog_id', 'selector', 'source_freeze_sha256', 'source_request_sha256', 'goals_sha256',
    'suite', 'task_id', 'seed',
  ];
  if (!exactObject(value, keys) || !safeOpaqueToken(value.catalog_id)
    || !safeOpaqueToken(value.selector) || !safeHash(value.source_freeze_sha256)
    || !safeHash(value.source_request_sha256) || !safeHash(value.goals_sha256)
    || value.suite !== 'textedit' || !/^TEXTEDIT-(0[1-9]|10)$/u.test(value.task_id)
    || value.seed !== 1) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

function ownedScopeProjection(value) {
  const keys = [
    'task_id', 'seed', 'application', 'output_directory', 'file_name', 'document_format',
    'initial_state', 'no_other_files', 'operations',
  ];
  if (!exactObject(value, keys) || !exactObject(value.application, ['name', 'bundle_id'])
    || typeof value.task_id !== 'string' || !/^TEXTEDIT-(0[1-9]|10)$/u.test(value.task_id)
    || value.seed !== 1 || value.application.name !== 'TextEdit'
    || value.application.bundle_id !== 'com.apple.TextEdit'
    || typeof value.output_directory !== 'string' || !value.output_directory.startsWith('/')
    || value.output_directory.length > 4096 || value.output_directory.endsWith('/')
    || value.output_directory.split('/').slice(1).some(part => !part || part === '.' || part === '..')
    || value.file_name !== `cu-mvp-textedit-${value.task_id?.slice(-2)}.txt`
    || value.document_format !== 'plain_text' || value.initial_state !== 'absent_untitled_first_save'
    || value.no_other_files !== true || !Array.isArray(value.operations)
    || !sameJson(value.operations, FIRST_SAVE_OPERATIONS)) return null;
  const targetPath = `${value.output_directory}/${value.file_name}`;
  return {
    task_id: value.task_id,
    seed: value.seed,
    application_bundle_id: value.application.bundle_id,
    output_directory_sha256: typeof value.output_directory === 'string'
      ? pathCommitment(value.output_directory, DIRECTORY_COMMITMENT_DOMAIN) : null,
    target_path_sha256: typeof value.output_directory === 'string' && typeof value.file_name === 'string'
      ? pathCommitment(targetPath) : null,
    document_format: value.document_format,
    initial_state: value.initial_state,
    no_other_files: value.no_other_files,
    operations: [...value.operations],
  };
}

function projectRequiredPredicate(value, target, app, desiredSha256, desiredByteCount) {
  if (!exactObject(value, ['op', 'of']) || value.op !== 'and' || !Array.isArray(value.of) || value.of.length !== 3) return null;
  const [context, readValue, revisited] = value.of;
  if (!exactObject(context, ['op', 'app']) || context.op !== 'context_matches'
    || !exactObject(readValue, ['op', 'target', 'expected', 'observed_after_action'])
    || readValue.op !== 'read_value_equals'
    || !exactObject(readValue.expected, ['type', 'value'])
    || readValue.expected.type !== 'text'
    || !exactObject(revisited, ['op', 'target']) || revisited.op !== 'revisited') return null;
  const expected = readValue.expected.value;
  const expectedBytes = typeof expected === 'string' ? Buffer.byteLength(expected, 'utf8') : -1;
  if (context.app !== 'com.apple.TextEdit' || !safeOpaqueToken(target)
    || readValue.target !== target || revisited.target !== target) return null;
  return {
    context_app: context.app,
    read_value_target: readValue.target,
    read_value_sha256: typeof expected === 'string' ? createHash('sha256').update(expected, 'utf8').digest('hex') : null,
    read_value_byte_count: expectedBytes,
    observed_after_action: readValue.observed_after_action,
    revisited_target: revisited.target,
    matches_goal: context.app === app && readValue.target === target && revisited.target === target
      && readValue.observed_after_action === true
      && typeof expected === 'string'
      && createHash('sha256').update(expected, 'utf8').digest('hex') === desiredSha256
      && expectedBytes === desiredByteCount,
  };
}

function projectGoal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const target = value.target?.semantic_target;
  const app = value.scope?.app;
  const desiredText = value.desired?.type === 'text' ? value.desired.value : null;
  const desiredBytes = typeof desiredText === 'string' ? Buffer.byteLength(desiredText, 'utf8') : -1;
  const desiredSha256 = typeof desiredText === 'string'
    ? createHash('sha256').update(desiredText, 'utf8').digest('hex') : null;
  const allowedScope = ownedScopeProjection(value.allowed_owned_document_scope);
  const required = projectRequiredPredicate(value.required, target, app, desiredSha256, desiredBytes);
  if (!safeOpaqueToken(target) || app !== 'com.apple.TextEdit' || desiredSha256 === null || !allowedScope
    || value.execution_domain !== 'foreground_native' || value.confirmation_scope !== 'ui_revisit'
    || value.max_effect_class !== 'reversible_edit') return null;
  return {
    root_task_id: value.root_task_id,
    task_revision: value.task_revision,
    execution_domain: value.execution_domain,
    scope_app: app,
    semantic_target: target,
    desired_sha256: desiredSha256,
    desired_byte_count: desiredBytes,
    confirmation_scope: value.confirmation_scope,
    max_effect_class: value.max_effect_class,
    required,
    allowed_owned_document_scope: allowedScope,
  };
}

function queryRoot(db, rootId) {
  const statement = db.prepare(`SELECT seq,
      ${boundedColumn('state', 'state', 64)}, ${boundedColumn('state_origin', 'state_origin', 64)},
      task_revision, root_epoch, ${boundedColumn('allowed_scope_app', 'allowed_scope_app', 256)},
      ${boundedColumn('goal_json', 'goal_json', MAX_ROOT_JSON_BYTES)},
      ${boundedColumn('allowed_owned_document_scope_json', 'owned_scope_json', MAX_SCOPE_JSON_BYTES)},
      ${boundedColumn('frozen_profile_json', 'frozen_profile_json', MAX_PROFILE_JSON_BYTES)}
    FROM root_tasks WHERE root_id = ?1 LIMIT 2`);
  statement.setReadBigInts(true);
  const rows = statement.all(rootId);
  if (rows.length !== 1) return { root: null, rows_read: rows.length };
  const row = rows[0];
  const goalText = readBoundedText(row, 'goal_json', MAX_ROOT_JSON_BYTES, true);
  const scopeText = readBoundedText(row, 'owned_scope_json', MAX_SCOPE_JSON_BYTES, true);
  const profileText = readBoundedText(row, 'frozen_profile_json', MAX_PROFILE_JSON_BYTES, true);
  const stateText = readBoundedText(row, 'state', 64);
  const stateOriginText = readBoundedText(row, 'state_origin', 64, true);
  const allowedAppText = readBoundedText(row, 'allowed_scope_app', 256, true);
  const allowedRootStates = new Set([
    'draft', 'compiling_goal', 'awaiting_confirmation', 'needs_input', 'ready', 'running',
    'waiting_evidence', 'waiting_plan', 'pausing', 'suspended', 'needs_revalidation',
    'cancelling', 'completed', 'failed', 'unverified', 'expired', 'cancelled',
  ]);
  const stateValid = stateText.valid && allowedRootStates.has(stateText.value)
    && stateOriginText.valid
    && (stateOriginText.value === null || allowedRootStates.has(stateOriginText.value))
    && allowedAppText.valid && allowedAppText.value === null;
  const root = {
    root_id: rootId,
    seq: asSafeInteger(row.seq, 'root sequence'),
    state: stateValid ? stateText.value : null,
    state_origin: stateValid ? stateOriginText.value : null,
    task_revision: asSafeInteger(row.task_revision, 'root task revision'),
    root_epoch: asSafeInteger(row.root_epoch, 'root epoch'),
    allowed_scope_app: stateValid ? allowedAppText.value : null,
    goal: goalText.valid ? projectGoal(parseJsonText(goalText.value)) : null,
    allowed_owned_document_scope: scopeText.valid
      ? ownedScopeProjection(parseJsonText(scopeText.value)) : null,
    frozen_profile: profileText.valid ? projectFrozenProfile(parseJsonText(profileText.value)) : null,
    projection_valid: goalText.valid && scopeText.valid && profileText.valid && stateValid,
  };
  return { root, rows_read: rows.length };
}

function queryFirstSaveAttempts(db, rootId) {
  const statement = db.prepare(`SELECT ${boundedColumn('attempt_id', 'attempt_id', 256)},
      ${boundedColumn('state', 'state', 64)}, ${boundedColumn('skill', 'skill', 128)},
      task_revision, root_epoch, plan_revision, deadline_ms, created_ms,
      ${boundedColumn('intent_id', 'intent_id', 256)}
    FROM attempts WHERE root_id = ?1 AND skill = 'ui.owned_first_save'
    ORDER BY created_ms, attempt_id LIMIT ?2`);
  statement.setReadBigInts(true);
  const rows = statement.all(rootId, MAX_FIRST_SAVE_ATTEMPTS + 1);
  const overflow = rows.length > MAX_FIRST_SAVE_ATTEMPTS;
  return {
    rows_read: rows.length,
    overflow,
    first_save_attempts: rows.slice(0, MAX_FIRST_SAVE_ATTEMPTS).map(row => {
      const attemptId = readBoundedText(row, 'attempt_id', 256).value;
      const state = readBoundedText(row, 'state', 64).value;
      const skill = readBoundedText(row, 'skill', 128).value;
      const intentId = readBoundedText(row, 'intent_id', 256, true).value;
      const valid = safeOpaqueToken(attemptId) && ['active', 'dispatched', 'settled', 'unknown', 'cancelled'].includes(state)
        && skill === 'ui.owned_first_save' && (intentId === null || safeOpaqueToken(intentId));
      return {
        attempt_id: valid ? attemptId : null,
        state: valid ? state : null,
        skill: valid ? skill : null,
        task_revision: asSafeInteger(row.task_revision, 'attempt task revision'),
        root_epoch: asSafeInteger(row.root_epoch, 'attempt root epoch'),
        plan_revision: asSafeInteger(row.plan_revision, 'attempt plan revision'),
        deadline_ms: asSafeInteger(row.deadline_ms, 'attempt deadline'),
        created_ms: asSafeInteger(row.created_ms, 'attempt created time'),
        intent_id: valid ? intentId : null,
        projection_valid: valid,
      };
    }),
  };
}

function queryTransitions(db, rootId) {
  const statement = db.prepare(`SELECT ${boundedColumn('transition_id', 'transition_id', 256)},
      ${boundedColumn('save_attempt_id', 'save_attempt_id', 256)}, task_revision, root_epoch,
      ${boundedColumn('state', 'state', 64)}, created_ms, deadline_ms,
      (failure IS NOT NULL) AS failure_present,
      ${boundedColumn('challenge_json', 'challenge_json', MAX_TRANSITION_JSON_BYTES)},
      ${boundedColumn('completion_json', 'completion_json', MAX_TRANSITION_JSON_BYTES)},
      ${boundedColumn('origin_json', 'origin_json', MAX_TRANSITION_JSON_BYTES)}
    FROM owned_revisit_transitions WHERE root_id = ?1
    ORDER BY created_ms, transition_id LIMIT ?2`);
  statement.setReadBigInts(true);
  const rows = statement.all(rootId, MAX_TRANSITIONS + 1);
  const overflow = rows.length > MAX_TRANSITIONS;
  const transitions = rows.slice(0, MAX_TRANSITIONS).map(row => {
    const failurePresentValid = row.failure_present === 0n || row.failure_present === 1n
      || row.failure_present === 0 || row.failure_present === 1;
    const failurePresent = row.failure_present === 1n || row.failure_present === 1;
    const challenge = readBoundedText(row, 'challenge_json', MAX_TRANSITION_JSON_BYTES, false);
    const completion = readBoundedText(row, 'completion_json', MAX_TRANSITION_JSON_BYTES, true);
    const origin = readBoundedText(row, 'origin_json', MAX_TRANSITION_JSON_BYTES, true);
    return projectTransition({
      ...row,
      root_id: rootId,
      transition_id: readBoundedText(row, 'transition_id', 256).value,
      save_attempt_id: readBoundedText(row, 'save_attempt_id', 256).value,
      state: readBoundedText(row, 'state', 64).value,
      failure_present: failurePresent,
      challenge_json: challenge.valid ? challenge.value : null,
      completion_json: completion.valid ? completion.value : null,
      origin_json: origin.valid ? origin.value : null,
      _json_valid: challenge.valid && completion.valid && origin.valid && failurePresentValid
        && readBoundedText(row, 'transition_id', 256).valid
        && readBoundedText(row, 'save_attempt_id', 256).valid
        && readBoundedText(row, 'state', 64).valid,
    });
  });
  transitions.forEach((transition, index) => {
    const row = rows[index];
    const valid = ['challenge_json', 'completion_json', 'origin_json']
      .every(name => readBoundedText(row, name, MAX_TRANSITION_JSON_BYTES, name !== 'challenge_json').valid);
    transition.projection_valid = transition.projection_valid && valid;
  });
  return { transitions, overflow, rows_read: rows.length };
}

function projectEffect(value, row) {
  const keys = [
    'result_id', 'revision', 'root_task_id', 'attempt_id', 'intent_id', 'predicate', 'target', 'status',
    'evidence_group', 'input_span', 'observed_ms', 'confirmation_scope', 'causality',
  ];
  if (!exactObject(value, keys) || !Array.isArray(value.evidence_group)
    || (value.input_span !== null && !exactObject(value.input_span, ['from_ms', 'to_ms']))) return null;
  const resultId = typeof value.result_id === 'string' ? value.result_id : null;
  const revision = Number.isSafeInteger(value.revision) ? value.revision : null;
  if (!safeOpaqueToken(resultId) || !safeOpaqueToken(value.root_task_id)
    || resultId !== row.result_id || revision !== asSafeInteger(row.revision, 'effect revision')
    || value.root_task_id !== row.root_id || (value.attempt_id !== null && !safeOpaqueToken(value.attempt_id))
    || (value.intent_id !== null && !safeOpaqueToken(value.intent_id))
    || typeof value.predicate !== 'string' || !/^[A-Za-z0-9._-]+@[1-9][0-9]*$/u.test(value.predicate)
    || (value.target !== null && !safeOpaqueToken(value.target))
    || !['satisfied', 'unsatisfied', 'unknown'].includes(value.status)
    || !['current_ui', 'ui_revisit', 'commit', 'modal_completion'].includes(value.confirmation_scope)
    || !['confirmed', 'unknown', 'not_applicable'].includes(value.causality)
    || !value.evidence_group.every(item => safeOpaqueToken(item))) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

function queryEffects(db, rootId) {
  const statement = db.prepare(`SELECT ${boundedColumn('result_id', 'result_id', 256)}, revision,
      ${boundedColumn('json', 'json', MAX_EFFECT_JSON_BYTES)}
    FROM effect_results WHERE root_id = ?1 ORDER BY revision, result_id LIMIT ?2`);
  statement.setReadBigInts(true);
  const rows = statement.all(rootId, MAX_EFFECT_RESULTS + 1);
  const overflow = rows.length > MAX_EFFECT_RESULTS;
  const effectResults = rows.slice(0, MAX_EFFECT_RESULTS).map(row => {
    const json = readBoundedText(row, 'json', MAX_EFFECT_JSON_BYTES, false);
    const projection = json.valid ? projectEffect(parseJsonText(json.value), { ...row, root_id: rootId }) : null;
    return { projection, valid: json.valid && projection !== null };
  });
  return { effect_results: effectResults, overflow, rows_read: rows.length };
}

function projectSourceSummary(value) {
  return projectPromotedSource(value);
}

function projectDocumentBindingRead(value) {
  const keys = ['status', 'api_code', 'cf_type_id', 'observed_ms', 'timely', 'registered_path_matches'];
  return exactObject(value, keys) ? Object.fromEntries(keys.map(key => [key, value[key]])) : null;
}

function projectDocumentBinding(value) {
  if (!exactObject(value, ['before', 'after'])) return null;
  const before = projectDocumentBindingRead(value.before);
  const after = projectDocumentBindingRead(value.after);
  return before && after ? { before, after } : null;
}

function projectValueReadback(value) {
  const keys = ['receiver_object_ref', 'receiver_same_cf_as_actual_object_ref', 'observed_ms', 'sha256', 'utf8_byte_count'];
  return exactObject(value, keys) ? Object.fromEntries(keys.map(key => [key, value[key]])) : null;
}

function projectVerifiedEvent(value) {
  const keys = [
    'version', 'root_task_id', 'task_revision', 'root_epoch', 'transition_id', 'save_attempt_id',
    'edit_intent_id', 'commit_intent_id', 'effect_result_id', 'effect_revision', 'session_epoch',
    'source', 'value_observed_ms', 'verified_ms', 'max_age_ms', 'reopen_boundary_ms', 'receiver',
  ];
  if (!exactObject(value, keys) || value.version !== 1
    || !safeOpaqueToken(value.root_task_id) || !positiveSafeInteger(value.task_revision)
    || !positiveSafeInteger(value.root_epoch) || !safeOpaqueToken(value.transition_id)
    || !safeOpaqueToken(value.save_attempt_id) || !safeOpaqueToken(value.edit_intent_id)
    || !safeOpaqueToken(value.commit_intent_id) || !safeOpaqueToken(value.effect_result_id)
    || !positiveSafeInteger(value.effect_revision) || !positiveSafeInteger(value.session_epoch)
    || !positiveSafeInteger(value.value_observed_ms) || !positiveSafeInteger(value.verified_ms)
    || !positiveSafeInteger(value.max_age_ms) || !positiveSafeInteger(value.reopen_boundary_ms)) return null;
  const source = projectSourceSummary(value.source);
  const receiverKeys = [
    'window_id', 'window_object_ref', 'actual_object_ref', 'profile', 'scope_complete',
    'profile_eligible', 'marked_range_stable_unmarked', 'observer_state', 'secure',
    'document_binding_verified', 'document_binding', 'value_readback',
  ];
  if (!source || !exactObject(value.receiver, receiverKeys)
    || !safeOpaqueToken(value.receiver.window_id) || !safeOpaqueToken(value.receiver.window_object_ref)
    || !safeOpaqueToken(value.receiver.actual_object_ref)
    || value.receiver.profile !== 'owned_plain_text_value_setter_v1'
    || typeof value.receiver.scope_complete !== 'boolean'
    || typeof value.receiver.profile_eligible !== 'boolean'
    || typeof value.receiver.marked_range_stable_unmarked !== 'boolean'
    || !['continuous', 'coverage_incomplete', 'changed_during_read', 'not_attempted'].includes(value.receiver.observer_state)
    || typeof value.receiver.secure !== 'boolean' || typeof value.receiver.document_binding_verified !== 'boolean') return null;
  const documentBinding = projectDocumentBinding(value.receiver.document_binding);
  const valueReadback = projectValueReadback(value.receiver.value_readback);
  if (!documentBinding || !valueReadback) return null;
  const receiver = {
    ...Object.fromEntries(receiverKeys.filter(key => !['document_binding', 'value_readback'].includes(key))
      .map(key => [key, value.receiver[key]])),
    document_binding: documentBinding,
    value_readback: valueReadback,
  };
  return {
    ...Object.fromEntries(keys.filter(key => key !== 'source' && key !== 'receiver')
      .map(key => [key, value[key]])),
    source,
    receiver,
  };
}

function queryVerifiedEvents(db, rootId) {
  const statement = db.prepare(`SELECT seq, at_ms,
      ${boundedColumn('detail', 'detail', MAX_EVENT_JSON_BYTES)}
    FROM event_log WHERE root_id = ?1 AND kind = 'owned_first_save_revisit_verified'
    ORDER BY seq LIMIT ?2`);
  statement.setReadBigInts(true);
  const rows = statement.all(rootId, MAX_VERIFIED_EVENTS + 1);
  const overflow = rows.length > MAX_VERIFIED_EVENTS;
  const verifiedEvents = rows.slice(0, MAX_VERIFIED_EVENTS).map(row => {
    const detail = readBoundedText(row, 'detail', MAX_EVENT_JSON_BYTES, false);
    const event = detail.valid ? projectVerifiedEvent(parseJsonText(detail.value)) : null;
    return {
      seq: asSafeInteger(row.seq, 'verified event sequence'),
      at_ms: asSafeInteger(row.at_ms, 'verified event time'),
      root_id: rootId,
      kind: 'owned_first_save_revisit_verified',
      event,
      projection_valid: detail.valid && event !== null,
    };
  });
  return { verified_events: verifiedEvents, overflow, rows_read: rows.length };
}

function validateAuditSchema(db) {
  const expected = {
    event_log: ['seq', 'at_ms', 'root_id', 'kind', 'detail'],
  };
  for (const [table, columns] of Object.entries(expected)) {
    const actual = db.prepare(`PRAGMA table_info('${table}')`).all().map(row => row.name);
    if (!columns.every(column => actual.includes(column))) fail('SCHEMA_MISMATCH', `Required Host table ${table} is incomplete`);
  }
}

/** Export one bounded, redacted bundle for independent first-save auditing. */
export function exportOwnedFirstSaveAuditEvidence({ dbPath, rootId } = {}) {
  if (!safeOpaqueToken(rootId)) fail('INVALID_ROOT_ID', 'A bounded Root id is required');
  const bundle = withHostLedgerReadSnapshot({ dbPath, read(db, schema) {
    if (schema.user_version !== HOST_SCHEMA_VERSION) fail('SCHEMA_VERSION', 'The Host database is not the current schema');
    validateAuditSchema(db);
    const rootResult = queryRoot(db, rootId);
    const attemptResult = queryFirstSaveAttempts(db, rootId);
    const transitionResult = queryTransitions(db, rootId);
    const effectResult = queryEffects(db, rootId);
    const eventResult = queryVerifiedEvents(db, rootId);
    return {
      version: 1,
      kind: 'owned_first_save_audit_bundle',
      schema_version: schema.user_version,
      root_id: rootId,
      root: rootResult.root,
      first_save_attempts: attemptResult.first_save_attempts,
      transitions: transitionResult.transitions,
      effect_results: effectResult.effect_results.map(row => row.projection),
      verified_events: eventResult.verified_events,
      limits: {
        max_bundle_bytes: MAX_BUNDLE_BYTES,
        max_transition_json_bytes: MAX_TRANSITION_JSON_BYTES,
        max_effect_json_bytes: MAX_EFFECT_JSON_BYTES,
        max_event_json_bytes: MAX_EVENT_JSON_BYTES,
        first_save_attempts_overflow: attemptResult.overflow,
        transitions_overflow: transitionResult.overflow,
        effect_results_overflow: effectResult.overflow,
        effect_rows_invalid: effectResult.effect_results.filter(row => !row.valid).length,
        verified_events_overflow: eventResult.overflow,
        rows_read: rootResult.rows_read + attemptResult.rows_read + transitionResult.rows_read
          + effectResult.rows_read + eventResult.rows_read,
      },
    };
  } });
  const bytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
  if (bytes > MAX_BUNDLE_BYTES) fail('BUNDLE_BYTE_LIMIT', 'Owned first-save evidence bundle exceeds its byte limit');
  bundle.limits.encoded_bytes = bytes;
  return bundle;
}

function canonicalObject(value) {
  if (Array.isArray(value)) return value.map(canonicalObject);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalObject(value[key])]));
  }
  return value;
}

function sameJson(left, right) {
  return JSON.stringify(canonicalObject(left)) === JSON.stringify(canonicalObject(right));
}

function addReason(reasons, code) {
  reasons.add(code);
}

function validTaskIdentity(identity) {
  return exactObject(identity, ['suite', 'task_id', 'seed'])
    && identity.suite === 'textedit'
    && typeof identity.task_id === 'string'
    && /^TEXTEDIT-(0[1-9]|10)$/u.test(identity.task_id)
    && identity.seed === 1;
}

function contentInfo(contents) {
  if (!(Buffer.isBuffer(contents) || contents instanceof Uint8Array)) return null;
  const bytes = Buffer.from(contents);
  if (bytes.length === 0 || bytes.length > MAX_CONTENT_BYTES || bytes.includes(0)) return null;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return null; }
  if ([...text].some(character => {
    const code = character.codePointAt(0);
    return code < 0x20 && ![0x09, 0x0a, 0x0d].includes(code) || code >= 0x7f && code <= 0x9f;
  })) return null;
  return { bytes, text, sha256: createHash('sha256').update(bytes).digest('hex'), byte_count: bytes.length };
}

function validCanonicalPath(targetPath) {
  return typeof targetPath === 'string' && isAbsolute(targetPath) && resolve(targetPath) === targetPath
    && normalize(targetPath) === targetPath && targetPath.length <= 4096
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(targetPath)
    && targetPath.split(sep).slice(1).every(part => part.length > 0 && part !== '.' && part !== '..');
}

function expectedStageNames(stage) {
  return FIRST_SAVE_STAGES.find(([name]) => name === stage)?.[1] ?? null;
}

function validateScopeAndGoal(bundle, { identity, targetPath, content, rootId, catalogId, selector }, reasons) {
  const root = bundle.root;
  if (!root || !root.projection_valid || !root.goal || !root.allowed_owned_document_scope || !root.frozen_profile) {
    addReason(reasons, 'frozen_root_projection_missing_or_invalid');
    return null;
  }
  if (!validTaskIdentity(identity)) addReason(reasons, 'task_identity_invalid');
  if (rootId !== undefined && rootId !== bundle.root_id) addReason(reasons, 'root_id_mismatch');
  if (root.root_id !== bundle.root_id || root.goal.root_task_id !== bundle.root_id
    || root.goal.task_revision !== root.task_revision) addReason(reasons, 'frozen_root_binding_mismatch');
  const profile = root.frozen_profile;
  if (validTaskIdentity(identity) && (profile.suite !== identity.suite
    || profile.task_id !== identity.task_id || profile.seed !== identity.seed)) {
    addReason(reasons, 'frozen_profile_identity_mismatch');
  }
  if (catalogId !== undefined && profile.catalog_id !== catalogId) addReason(reasons, 'catalog_id_mismatch');
  if (selector !== undefined && profile.selector !== selector) addReason(reasons, 'selector_mismatch');
  if (!validCanonicalPath(targetPath)) {
    addReason(reasons, 'target_path_invalid');
    return null;
  }
  if (!content) {
    addReason(reasons, 'requested_contents_invalid');
    return null;
  }
  const directory = dirname(targetPath);
  const pathHash = pathCommitment(targetPath);
  const directoryHash = pathCommitment(directory, DIRECTORY_COMMITMENT_DOMAIN);
  const fixedLeaf = validTaskIdentity(identity) ? `cu-mvp-textedit-${identity.task_id.slice(-2)}.txt` : null;
  const scope = root.goal.allowed_owned_document_scope;
  if (basename(targetPath) !== fixedLeaf || scope.task_id !== identity?.task_id
    || scope.seed !== identity?.seed || scope.application_bundle_id !== 'com.apple.TextEdit'
    || scope.document_format !== 'plain_text' || scope.initial_state !== 'absent_untitled_first_save'
    || scope.no_other_files !== true || !sameJson(scope.operations, FIRST_SAVE_OPERATIONS)
    || scope.target_path_sha256 !== pathHash || scope.output_directory_sha256 !== directoryHash) {
    addReason(reasons, 'frozen_owned_document_scope_mismatch');
  }
  if (!sameJson(root.allowed_owned_document_scope, scope)
    || root.allowed_scope_app !== null) addReason(reasons, 'admission_scope_mismatch');
  const goal = root.goal;
  if (goal.execution_domain !== 'foreground_native' || goal.scope_app !== 'com.apple.TextEdit'
    || goal.confirmation_scope !== 'ui_revisit' || goal.max_effect_class !== 'reversible_edit'
    || goal.desired_sha256 !== content.sha256 || goal.desired_byte_count !== content.byte_count
    || goal.required?.matches_goal !== true
    || goal.required?.read_value_sha256 !== content.sha256
    || goal.required?.read_value_byte_count !== content.byte_count) {
    addReason(reasons, 'frozen_goal_mismatch');
  }
  return { profile, scope, goal, pathHash, directoryHash, targetPath };
}

function actionCommitment(stage, targetPath, contentText) {
  const action = stage === 'edit_receiver'
    ? { kind: 'set_value', value: contentText }
    : stage === 'set_directory'
      ? { kind: 'set_value', value: dirname(targetPath) }
      : stage === 'set_filename'
        ? { kind: 'set_value', value: basename(targetPath) }
        : { kind: 'press' };
  const primitiveJson = JSON.stringify({ type: 'ax_action', payload: { action } });
  return createHash('sha256').update(ACTION_COMMITMENT_DOMAIN, 'utf8').update(primitiveJson, 'utf8').digest('hex');
}

function validateReceiptChain(origin, attempt, transition, challenge, content, scopeResult, root, reasons) {
  const witness = origin?.witness;
  const scope = witness?.scope;
  const chain = witness?.receipt_chain;
  if (!scope || !chain || !Array.isArray(chain.receipts) || chain.receipts.length !== FIRST_SAVE_STAGES.length
    || !Array.isArray(witness.source_reads) || witness.source_reads.length !== FIRST_SAVE_STAGES.length) {
    addReason(reasons, 'first_save_receipt_chain_missing_or_invalid');
    return null;
  }
  if (!sameJson(scope, chain.scope) || scope.root_task_id !== root.root_id
    || scope.task_revision !== root.task_revision || scope.root_epoch !== root.root_epoch
    || scope.attempt_id !== transition.save_attempt_id || scope.attempt_id !== attempt?.attempt_id
    || scope.task_id !== root.frozen_profile?.task_id || scope.requested_content_sha256 !== content?.sha256
    || scope.requested_content_byte_count !== content?.byte_count
    || scope.target_path_sha256 !== scopeResult?.pathHash
    || scope.target_directory_sha256 !== scopeResult?.directoryHash) {
    addReason(reasons, 'first_save_scope_mismatch');
  }
  const initialReceiver = witness.source_reads[0]?.receiver;
  const editedReceiver = witness.source_reads[1]?.receiver;
  if (!initialReceiver || !editedReceiver
    || [initialReceiver, editedReceiver].some(receiver =>
      receiver.registration_id !== scope.untitled_registration_id
      || !sameJson(receiver.process, scope.owner_process)
      || receiver.window_id !== scope.owner_window_id)
    || initialReceiver.object_ref !== editedReceiver.object_ref) {
    addReason(reasons, 'first_save_receiver_summary_invalid');
  }
  let priorIntent = null;
  let priorReceiptAt = null;
  const grants = new Set();
  const intents = new Set();
  for (let index = 0; index < FIRST_SAVE_STAGES.length; index += 1) {
    const [expectedStage, expectedTarget] = FIRST_SAVE_STAGES[index];
    const receipt = chain.receipts[index];
    const sourceRead = witness.source_reads[index];
    const sourceIdentity = sourceRead?.read;
    const statusValid = receipt?.status === 'completed'
      && ['not_needed', 'released'].includes(receipt.release_status)
      && receipt.submitted_count === 1 && safeHash(receipt.action_sha256)
      && receipt.submitted_at_ms <= receipt.input_end_ms
      && receipt.input_end_ms <= receipt.command_end_ms
      && receipt.receipt_at_ms >= receipt.input_end_ms;
    const expectedActionHash = content && scopeResult?.targetPath
      ? actionCommitment(expectedStage, scopeResult.targetPath, content.text) : null;
    if (!receipt || receipt.stage !== expectedStage || receipt.target_ref !== expectedTarget
      || !sameJson(receipt.scope, scope) || !safeId(receipt.intent_id)
      || !safeId(receipt.grant_id) || !statusValid
      || receipt.action_sha256 !== expectedActionHash
      || receipt.predecessor_receipt_id !== priorIntent
      || (priorReceiptAt !== null && receipt.submitted_at_ms <= priorReceiptAt)
      || grants.has(receipt.grant_id) || intents.has(receipt.intent_id)) {
      addReason(reasons, 'first_save_receipt_chain_invalid');
    }
    if (receipt) {
      grants.add(receipt.grant_id);
      intents.add(receipt.intent_id);
      priorIntent = receipt.intent_id;
      priorReceiptAt = receipt.receipt_at_ms;
    }
    const sourceBoundary = sourceIdentity?.identity_boundary;
    if (!sourceRead || sourceRead.stage !== expectedStage || sourceRead.target_ref !== expectedTarget
      || !safeHash(sourceRead.proof_sha256) || !safeBoundary(sourceBoundary)
      || sourceIdentity.session_epoch !== scope.session_epoch
      || !safeId(sourceIdentity.snapshot_id) || !safeId(sourceIdentity.source_session_id)
      || sourceIdentity.source_sequence <= 0 || sourceIdentity.observed_ms <= 0
      || sourceIdentity.valid_until_ms <= sourceIdentity.observed_ms
      || sourceIdentity.observed_ms > receipt.submitted_at_ms
      || (index > 0 && sourceIdentity.observed_ms <= chain.receipts[index - 1].input_end_ms)
      || (index > 0 && (sourceIdentity.source_sequence <= witness.source_reads[index - 1].read.source_sequence
        || !sameJson(sourceBoundary, witness.source_reads[0].read.identity_boundary)
        || sourceIdentity.source_session_id !== witness.source_reads[0].read.source_session_id
        || sourceIdentity.clock_domain !== witness.source_reads[0].read.clock_domain))) {
      addReason(reasons, 'first_save_source_read_chain_invalid');
    }
    if (sourceRead?.receiver) {
      const receiver = sourceRead.receiver;
      if (!safeId(receiver.registration_id) || !safeProcess(receiver.process)
        || !safeId(receiver.window_id) || !safeId(receiver.object_ref)
        || receiver.plain_text !== true) addReason(reasons, 'first_save_receiver_summary_invalid');
      if (index === 0 && (receiver.value_sha256 !== null || receiver.value_byte_count !== null
        || receiver.value_observed_ms !== null)) addReason(reasons, 'initial_receiver_summary_invalid');
      if (index === 1 && (receiver.value_sha256 !== content?.sha256
        || receiver.value_byte_count !== content?.byte_count
        || !Number.isSafeInteger(receiver.value_observed_ms)
        || receiver.value_observed_ms <= chain.receipts[0].input_end_ms
        || receiver.value_observed_ms > receipt.submitted_at_ms)) {
        addReason(reasons, 'edited_receiver_summary_invalid');
      }
      if (index > 1) addReason(reasons, 'unexpected_stage_receiver_summary');
    } else if (index < 2) {
      addReason(reasons, 'first_save_receiver_summary_missing');
    }
  }
  const first = chain.receipts[0];
  const commit = chain.receipts[4];
  if (attempt?.state !== 'settled' || attempt.skill !== 'ui.owned_first_save'
    || attempt.task_revision !== scope.task_revision || attempt.root_epoch !== scope.root_epoch
    || attempt.intent_id !== commit?.intent_id
    || challenge?.save_intent_id !== commit?.intent_id
    || challenge?.save_attempt_id !== scope.attempt_id
    || challenge?.save_span?.from_ms !== commit?.submitted_at_ms
    || challenge?.save_span?.to_ms !== commit?.input_end_ms
    || origin.completed_ms !== commit?.receipt_at_ms
    || challenge.expected_sha256 !== content?.sha256
    || challenge.expected_byte_length !== content?.byte_count) {
    addReason(reasons, 'commit_attempt_intent_mismatch');
  }
  const saved = witness.saved_document;
  if (!saved || !sameJson(saved.scope, scope)
    || saved.value_sha256 !== content?.sha256 || saved.value_byte_count !== content?.byte_count
    || saved.observed_ms <= commit?.receipt_at_ms
    || saved.source_sequence <= witness.source_reads[4].read.source_sequence
    || saved.source_session_id !== witness.source_reads[0].read.source_session_id
    || !sameJson(saved.identity_boundary, witness.source_reads[0].read.identity_boundary)
    || saved.clock_domain !== witness.source_reads[0].read.clock_domain) {
    addReason(reasons, 'saved_document_witness_invalid');
  }
  return { scope, chain, first, commit, saved };
}

function sameFileVersion(left, right) {
  return left && right && left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.sha256 === right.sha256 && left.mtime_ns === right.mtime_ns && left.ctime_ns === right.ctime_ns;
}

function validateTransitionAndReopenedSource(bundle, scopeResult, chainResult, attempt, reasons) {
  const firstSaveTransitions = bundle.transitions.filter(transition => transition.origin !== null);
  if (firstSaveTransitions.length !== 1) {
    addReason(reasons, firstSaveTransitions.length === 0 ? 'first_save_transition_missing' : 'first_save_transition_ambiguous');
    return { transition: null, event: null, sourceValid: false };
  }
  const transition = firstSaveTransitions[0];
  const { origin, challenge, completion } = transition;
  if (!transition.projection_valid || transition.state !== 'completed' || transition.failure_present !== false
    || !origin || !challenge || !completion) {
    addReason(reasons, 'first_save_transition_incomplete');
    return { transition, event: null, sourceValid: false };
  }
  const scope = chainResult?.scope;
  if (!scopeResult || transition.root_id !== bundle.root_id
    || transition.save_attempt_id !== scope?.attempt_id
    || transition.task_revision !== scope?.task_revision || transition.root_epoch !== scope?.root_epoch
    || challenge.transition_id !== transition.transition_id
    || challenge.root_task_id !== bundle.root_id || challenge.task_revision !== scope?.task_revision
    || challenge.root_epoch !== scope?.root_epoch || challenge.save_attempt_id !== scope?.attempt_id
    || challenge.expected_sha256 !== scope?.requested_content_sha256
    || challenge.expected_byte_length !== scope?.requested_content_byte_count
    || challenge.old_registration_id !== origin.promoted_source.registration_id
    || challenge.old_source_namespace !== origin.promoted_source.identity_boundary.namespace
    || origin.promoted_source.registration_id === scope.untitled_registration_id
    || !safeProcess(origin.promoted_source.process)
    || !sameJson(origin.promoted_source.process, scope.owner_process)
    || origin.promoted_source.value_sha256 !== scope.requested_content_sha256
    || origin.promoted_source.value_byte_count !== scope.requested_content_byte_count
    || challenge.old_device_session_epoch !== scope.session_epoch + 1
    || challenge.expected_device_session_epoch !== challenge.old_device_session_epoch + 1
    || challenge.clock_domain !== origin.promoted_source.clock_domain
    || origin.promoted_source.observed_ms <= origin.completed_ms
    || origin.completed_ms !== chainResult.commit?.receipt_at_ms) {
    addReason(reasons, 'revisit_challenge_origin_mismatch');
  }
  const registration = completion.new_registration;
  const fileLineage = completion.file_lineage;
  const before = fileLineage.before_close;
  const closed = fileLineage.after_close;
  const reopened = fileLineage.after_reopen;
  if (completion.transition_id !== transition.transition_id || completion.root_task_id !== bundle.root_id
    || completion.task_revision !== scope?.task_revision || completion.root_epoch !== scope?.root_epoch
    || completion.new_device_session_epoch !== challenge.expected_device_session_epoch
    || completion.reopen_boundary_ms <= origin.completed_ms
    || completion.reopen_boundary_ms > challenge.deadline_ms
    || completion.clock_domain !== challenge.clock_domain
    || registration.bundle_id !== 'com.apple.TextEdit'
    || registration.registration_id === challenge.old_registration_id
    || sameJson({ pid: registration.pid, start_seconds: registration.start_seconds, start_micros: registration.start_micros },
      origin.promoted_source.process)
    || registration.document_path_sha256 !== scopeResult?.pathHash
    || registration.document_sha256 !== scope?.requested_content_sha256
    || registration.document_dev !== reopened.dev || registration.document_ino !== reopened.ino
    || registration.directory_dev !== fileLineage.directory_dev || registration.directory_ino !== fileLineage.directory_ino
    || fileLineage.directory_dev !== registration.directory_dev || fileLineage.directory_ino !== registration.directory_ino
    || !sameFileVersion(before, closed) || !sameFileVersion(before, reopened)
    || reopened.size !== scope?.requested_content_byte_count
    || reopened.sha256 !== scope?.requested_content_sha256) {
    addReason(reasons, 'reopen_file_lineage_invalid');
  }
  const events = bundle.verified_events.filter(item => item.kind === 'owned_first_save_revisit_verified');
  if (events.length !== 1) {
    addReason(reasons, events.length === 0 ? 'missing_reopened_source_event' : 'reopened_source_event_ambiguous');
    return { transition, event: null, sourceValid: false };
  }
  const wrapper = events[0];
  const event = wrapper.event;
  if (!wrapper.projection_valid || !event) {
    addReason(reasons, 'reopened_source_event_invalid');
    return { transition, event: null, sourceValid: false };
  }
  const source = event.source;
  const receiver = event.receiver;
  const value = receiver.value_readback;
  const newProcess = {
    pid: registration.pid,
    start_seconds: registration.start_seconds,
    start_micros: registration.start_micros,
  };
  const documentBindingValid = ['before', 'after'].every(key => {
    const read = receiver.document_binding[key];
    return read.status === 'value' && read.api_code === 0
      && Number.isSafeInteger(read.cf_type_id) && read.cf_type_id > 0
      && Number.isSafeInteger(read.observed_ms) && read.observed_ms >= source.observed_ms
      && read.observed_ms < source.valid_until_ms && read.timely === true
      && read.registered_path_matches === true;
  }) && receiver.document_binding.after.observed_ms >= receiver.document_binding.before.observed_ms;
  const sourceValid = event.version === 1 && event.root_task_id === bundle.root_id
    && event.task_revision === scope?.task_revision && event.root_epoch === scope?.root_epoch
    && event.transition_id === transition.transition_id && event.save_attempt_id === scope?.attempt_id
    && event.edit_intent_id === chainResult.first?.intent_id
    && event.commit_intent_id === chainResult.commit?.intent_id
    && event.session_epoch === completion.new_device_session_epoch
    && event.effect_result_id !== undefined && event.effect_revision !== undefined
    && wrapper.at_ms === event.verified_ms
    && event.reopen_boundary_ms === completion.reopen_boundary_ms
    && event.verified_ms >= event.reopen_boundary_ms
    && event.verified_ms <= challenge.deadline_ms
    && Number.isSafeInteger(event.max_age_ms) && event.max_age_ms > 0
    && source.registration_id === registration.registration_id
    && sameJson(source.process, newProcess)
    && safeBoundary(source.identity_boundary)
    && source.identity_boundary.namespace !== challenge.old_source_namespace
    && source.source_sequence > 0
    && source.observed_ms > event.reopen_boundary_ms
    && source.valid_until_ms > source.observed_ms
    && event.verified_ms >= source.observed_ms
    && event.verified_ms - source.observed_ms < event.max_age_ms
    && source.clock_domain === `macos/${event.session_epoch}/wall`
    && source.value_sha256 === scope?.requested_content_sha256
    && source.value_byte_count === scope?.requested_content_byte_count
    && event.value_observed_ms > event.reopen_boundary_ms
    && event.value_observed_ms >= source.observed_ms
    && event.value_observed_ms < source.valid_until_ms
    && event.value_observed_ms <= event.verified_ms
    && value.receiver_object_ref === receiver.actual_object_ref
    && value.receiver_same_cf_as_actual_object_ref === true
    && value.sha256 === scope?.requested_content_sha256
    && value.utf8_byte_count === scope?.requested_content_byte_count
    && value.observed_ms === event.value_observed_ms
    && receiver.profile === 'owned_plain_text_value_setter_v1'
    && receiver.scope_complete === true && receiver.profile_eligible === true
    && receiver.marked_range_stable_unmarked === true && receiver.observer_state === 'continuous'
    && receiver.secure === false && receiver.document_binding_verified === true
    && documentBindingValid
    && safeId(receiver.window_id) && safeId(receiver.window_object_ref)
    && safeId(receiver.actual_object_ref) && receiver.window_object_ref !== receiver.actual_object_ref;
  if (!sourceValid) addReason(reasons, 'reopened_source_proof_invalid');
  return { transition, event, sourceValid };
}

function validateEffectAndCorrelation(bundle, chainResult, transitionResult, attempt, root, reasons) {
  const candidates = bundle.effect_results.filter(effect => effect?.predicate === 'goal.required@1');
  const latestRevision = candidates.reduce((max, effect) => Math.max(max, effect.revision ?? -1), -1);
  const latest = candidates.filter(effect => effect.revision === latestRevision);
  if (latest.length !== 1) {
    addReason(reasons, latest.length === 0 ? 'required_effect_missing' : 'required_effect_ambiguous');
    return null;
  }
  const effect = latest[0];
  const transition = transitionResult.transition;
  const event = transitionResult.event;
  const sourceIds = chainResult && event ? [
    chainResult.origin.witness.source_reads[0].read.snapshot_id,
    chainResult.origin.witness.source_reads[1].read.snapshot_id,
    chainResult.origin.witness.saved_document.snapshot_id,
    chainResult.origin.promoted_source.snapshot_id,
    event.source.snapshot_id,
    transition.transition_id,
  ] : [];
  const matches = effect.root_task_id === bundle.root_id
    && effect.result_id === event?.effect_result_id
    && effect.revision === event?.effect_revision
    && effect.attempt_id === chainResult?.scope.attempt_id
    && effect.intent_id === chainResult?.first?.intent_id
    && effect.status === 'satisfied'
    && effect.confirmation_scope === 'ui_revisit'
    && effect.causality === 'unknown'
    && effect.target === root.goal?.semantic_target
    && sameJson(effect.input_span, {
      from_ms: chainResult?.first?.submitted_at_ms,
      to_ms: chainResult?.first?.input_end_ms,
    })
    && effect.observed_ms === event?.value_observed_ms
    && sameJson(effect.evidence_group, sourceIds)
    && transition?.transition_id === event?.transition_id
    && attempt?.intent_id === chainResult?.commit?.intent_id;
  if (!matches) addReason(reasons, 'effect_attempt_receipt_correlation_mismatch');
  if (root.state !== 'completed') addReason(reasons, 'root_not_completed');
  if (attempt?.state !== 'settled') addReason(reasons, 'first_save_attempt_not_settled');
  return matches ? effect : null;
}

/** Purely audit a previously exported bundle against independently supplied file truth. */
export function auditOwnedFirstSaveEvidence(bundle, {
  identity, targetPath, contents, rootId, catalogId, selector,
} = {}) {
  const reasons = new Set();
  let finalRead = { status: 'unknown', source_sequence: null, observed_at_ms: null, snapshot_id: null };
  let effectResult = null;
  try {
    const encodedBytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
    if (encodedBytes > MAX_BUNDLE_BYTES) addReason(reasons, 'bundle_exceeds_size_limit');
    if (!bundle || bundle.version !== 1 || bundle.kind !== 'owned_first_save_audit_bundle'
      || bundle.schema_version !== HOST_SCHEMA_VERSION || !safeId(bundle.root_id)
      || !Array.isArray(bundle.transitions) || bundle.transitions.length > MAX_TRANSITIONS
      || !Array.isArray(bundle.first_save_attempts) || bundle.first_save_attempts.length > MAX_FIRST_SAVE_ATTEMPTS
      || !Array.isArray(bundle.effect_results) || bundle.effect_results.length > MAX_EFFECT_RESULTS
      || !Array.isArray(bundle.verified_events) || bundle.verified_events.length > MAX_VERIFIED_EVENTS) {
      addReason(reasons, 'bundle_shape_invalid');
    }
    if (bundle?.limits && Object.values(bundle.limits).some(value => value === true)) {
      addReason(reasons, 'bundle_limit_exceeded');
    }
    if (Number(bundle?.limits?.effect_rows_invalid ?? 0) > 0) addReason(reasons, 'effect_row_projection_invalid');
    const content = contentInfo(contents);
    const scopeResult = validateScopeAndGoal(bundle, {
      identity, targetPath, content, rootId, catalogId, selector,
    }, reasons);
    const preliminaryTransition = bundle?.transitions?.filter(transition => transition.origin !== null) ?? [];
    const preliminaryScope = preliminaryTransition.length === 1
      ? preliminaryTransition[0].origin?.witness?.scope : null;
    const attemptCandidates = bundle?.first_save_attempts?.filter(attempt => attempt.attempt_id === preliminaryScope?.attempt_id) ?? [];
    const attempt = attemptCandidates.length === 1 ? attemptCandidates[0] : null;
    if (attemptCandidates.length !== 1) addReason(reasons, attemptCandidates.length === 0
      ? 'first_save_attempt_missing' : 'first_save_attempt_ambiguous');
    const transitionCandidate = preliminaryTransition.length === 1 ? preliminaryTransition[0] : null;
    const origin = transitionCandidate?.origin;
    const challenge = transitionCandidate?.challenge;
    const chainResult = origin && challenge && transitionCandidate
      ? validateReceiptChain(origin, attempt, transitionCandidate, challenge, content, scopeResult, bundle.root ?? {}, reasons)
      : null;
    const transitionResult = validateTransitionAndReopenedSource(bundle, scopeResult, chainResult, attempt, reasons);
    if (transitionResult.sourceValid && transitionResult.event) {
      finalRead = {
        status: 'current_ui',
        source_sequence: transitionResult.event.source.source_sequence,
        observed_at_ms: transitionResult.event.source.observed_ms,
        snapshot_id: transitionResult.event.source.snapshot_id,
      };
    }
    effectResult = validateEffectAndCorrelation(
      bundle, chainResult ? { ...chainResult, origin } : null,
      transitionResult, attempt, bundle.root ?? {}, reasons,
    );
    if (bundle?.limits && Object.values(bundle.limits).some(value => value === true)) {
      addReason(reasons, 'bundle_limit_exceeded');
    }
  } catch {
    addReason(reasons, 'bundle_or_input_invalid');
  }
  const reasonCodes = [...reasons].sort();
  const passed = reasonCodes.length === 0 && finalRead.status === 'current_ui' && effectResult !== null;
  const auditResult = {
    version: 1,
    kind: 'owned_first_save_audit_result',
    identity: validTaskIdentity(identity)
      ? { suite: identity.suite, task_id: identity.task_id, seed: identity.seed }
      : { suite: null, task_id: null, seed: null },
    root_id: safeId(bundle?.root_id) ? bundle.root_id : null,
    status: passed ? 'passed' : 'partial_or_unknown',
    reason_codes: reasonCodes,
    final_read: finalRead,
    effect: effectResult ? {
      result_id: effectResult.result_id,
      revision: effectResult.revision,
      attempt_id: effectResult.attempt_id,
      intent_id: effectResult.intent_id,
      source_sequence: finalRead.source_sequence,
    } : null,
  };
  if (Buffer.byteLength(JSON.stringify(auditResult), 'utf8') > 16 * 1024) {
    return {
      version: 1,
      kind: 'owned_first_save_audit_result',
      identity: validTaskIdentity(identity) ? { suite: identity.suite, task_id: identity.task_id, seed: identity.seed } : { suite: null, task_id: null, seed: null },
      root_id: safeId(bundle?.root_id) ? bundle.root_id : null,
      status: 'partial_or_unknown',
      reason_codes: ['audit_result_exceeds_size_limit'],
      final_read: { status: 'unknown', source_sequence: null, observed_at_ms: null, snapshot_id: null },
      effect: null,
    };
  }
  return auditResult;
}

function validateOutput(outputPath) {
  if (typeof outputPath !== 'string' || !isAbsolute(outputPath) || resolve(outputPath) !== outputPath
    || normalize(outputPath) !== outputPath || outputPath === parse(outputPath).root) {
    fail('INVALID_OUTPUT_PATH', 'output must be an absolute normalized file path');
  }
  const parentPath = dirname(outputPath);
  const parsed = parse(parentPath);
  const parts = parentPath.slice(parsed.root.length).split(sep).filter(Boolean);
  let parent = parsed.root;
  let parentStat = null;
  for (const [index, part] of parts.entries()) {
    parent = resolve(parent, part);
    let stat;
    try { stat = lstatSync(parent, { bigint: true }); }
    catch { fail('INVALID_OUTPUT_PATH', 'output parent is unavailable'); }
    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) {
      fail('INVALID_OUTPUT_PATH', 'output parent contains an unsafe path component');
    }
    parentStat = stat;
  }
  if (!parentStat || !parentStat.isDirectory() || parentStat.uid !== BigInt(process.getuid())
    || (parentStat.mode & 0o077n) !== 0n || (parentStat.mode & 0o700n) !== 0o700n
    || realpathSync(parentPath) !== parentPath) {
    fail('INVALID_OUTPUT_PATH', 'output parent must be a private canonical current-user directory');
  }
  return { path: outputPath, parent: { dev: parentStat.dev, ino: parentStat.ino, uid: parentStat.uid, mode: parentStat.mode & 0o777n } };
}

function writeNewPrivateBundle(outputPath, bundle) {
  const validated = validateOutput(outputPath);
  const validatedPath = validated.path;
  const content = `${JSON.stringify(bundle)}\n`;
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_OUTPUT_BYTES) fail('BUNDLE_BYTE_LIMIT', 'Owned first-save evidence bundle exceeds its byte limit');
  let fd;
  let createdIdentity;
  try {
    fd = openSync(validatedPath, 'wx', 0o600);
    fchmodSync(fd, 0o600);
    const opened = fstatSync(fd, { bigint: true });
    createdIdentity = { dev: opened.dev, ino: opened.ino, uid: opened.uid, nlink: opened.nlink, mode: opened.mode & 0o777n };
    const onDisk = lstatSync(validatedPath, { bigint: true });
    if (!opened.isFile() || opened.uid !== BigInt(process.getuid()) || opened.nlink !== 1n
      || (opened.mode & 0o777n) !== 0o600n || onDisk.isSymbolicLink()
      || onDisk.dev !== opened.dev || onDisk.ino !== opened.ino || onDisk.uid !== opened.uid
      || onDisk.nlink !== 1n || (onDisk.mode & 0o777n) !== 0o600n) {
      fail('OUTPUT_WRITE_FAILED', 'New bundle file did not meet private file requirements');
    }
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    const stat = lstatSync(validatedPath, { bigint: true });
    const parent = lstatSync(dirname(validatedPath), { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== createdIdentity.nlink
      || stat.dev !== createdIdentity.dev || stat.ino !== createdIdentity.ino
      || stat.uid !== createdIdentity.uid || (stat.mode & 0o777n) !== createdIdentity.mode
      || parent.dev !== validated.parent.dev || parent.ino !== validated.parent.ino
      || parent.uid !== validated.parent.uid || (parent.mode & 0o777n) !== validated.parent.mode) {
      fail('OUTPUT_WRITE_FAILED', 'New bundle file did not meet private file requirements');
    }
    return { root_id: bundle.root_id, bytes };
  } catch (cause) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* Preserve the original failure. */ }
    }
    if (createdIdentity) {
      try {
        const current = lstatSync(validatedPath, { bigint: true });
        if (current.isFile() && !current.isSymbolicLink() && current.dev === createdIdentity.dev
          && current.ino === createdIdentity.ino && current.uid === createdIdentity.uid) unlinkSync(validatedPath);
      } catch { /* Preserve the original failure; never remove a replacement. */ }
    }
    if (cause?.code === 'EEXIST') fail('OUTPUT_EXISTS', 'output already exists');
    if (cause instanceof OwnedFirstSaveAuditError) throw cause;
    fail('OUTPUT_WRITE_FAILED', 'Owned first-save evidence could not be written safely');
  }
}

function parseCli(argv) {
  const options = {};
  const allowed = new Set(['--db', '--root', '--output']);
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!allowed.has(flag) || typeof value !== 'string' || value.length === 0 || Object.hasOwn(options, flag)) {
      fail('CLI_USAGE', 'Usage: node owned-first-save-audit.mjs --db /absolute/host.db --root ROOT --output /absolute/new-file.json');
    }
    options[flag] = value;
  }
  if (Object.keys(options).length !== allowed.size) {
    fail('CLI_USAGE', 'Usage: node owned-first-save-audit.mjs --db /absolute/host.db --root ROOT --output /absolute/new-file.json');
  }
  return { dbPath: options['--db'], rootId: options['--root'], outputPath: options['--output'] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseCli(process.argv.slice(2));
    const bundle = exportOwnedFirstSaveAuditEvidence(options);
    process.stdout.write(`${JSON.stringify(writeNewPrivateBundle(options.outputPath, bundle))}\n`);
  } catch (cause) {
    process.stderr.write(`${cause?.code ?? 'OWNED_FIRST_SAVE_AUDIT_EXPORT_FAILED'}: ${cause?.message ?? 'Evidence export failed'}\n`);
    process.exitCode = 1;
  }
}
