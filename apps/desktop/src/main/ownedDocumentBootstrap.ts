import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type {
  KernelProcessIdentity,
  OwnedFirstSaveDocumentFormatEvidence as ApiOwnedFirstSaveDocumentFormatEvidence,
  OwnedFirstSaveExecutionRequest,
  OwnedFirstSaveOneShotGrant as ApiOwnedFirstSaveOneShotGrant,
  OwnedFirstSaveReadIdentity as ApiOwnedFirstSaveReadIdentity,
  OwnedFirstSaveSavedDocumentProof as ApiOwnedFirstSaveSavedDocumentProof,
  OwnedFirstSaveScope as ApiOwnedFirstSaveScope,
  OwnedFirstSaveSourceProof as ApiOwnedFirstSaveSourceProof,
  OwnedFirstSaveStage as ApiOwnedFirstSaveStage,
} from '@computer-use/desktop-api';

const MAX_BOOTSTRAP_JSON_BYTES = 8192;
const OWNED_DOCUMENT_LEAF = /^(?:document\.txt|cu-mvp-textedit-(?:0[1-9]|1[0-9]|20)\.txt)$/;
const BOOTSTRAP_KEYS = [
  'version', 'registration_id', 'pid', 'start_seconds', 'start_micros', 'executable_path', 'bundle_id',
  'document_path', 'document_sha256', 'document_dev', 'document_ino', 'directory_dev', 'directory_ino',
  'issued_unix_ms',
].sort();
const UNTITLED_BOOTSTRAP_KEYS = [
  'kind', 'version', 'registration_id', 'task_id', 'pid', 'start_seconds', 'start_micros',
  'executable_path', 'bundle_id', 'output_directory', 'document_name', 'directory_dev', 'directory_ino',
  'target_file_absent', 'issued_unix_ms',
].sort();

export interface OwnedDocumentSourceBootstrap {
  version: 1;
  registration_id: string;
  pid: number;
  start_seconds: number;
  start_micros: number;
  executable_path: string;
  bundle_id: string;
  document_path: string;
  document_sha256: string;
  document_dev: number;
  document_ino: number;
  directory_dev: number;
  directory_ino: number;
  issued_unix_ms: number;
}

/** A pre-save process/path authority. It intentionally contains no file hash or inode. */
export interface OwnedDocumentUntitledSourceBootstrap {
  kind: 'untitled_textedit_v1';
  version: 1;
  registration_id: string;
  task_id: string;
  pid: number;
  start_seconds: number;
  start_micros: number;
  executable_path: string;
  bundle_id: string;
  output_directory: string;
  document_name: string;
  directory_dev: number;
  directory_ino: number;
  target_file_absent: true;
  issued_unix_ms: number;
}

export interface OwnedFirstSaveBootstrap {
  registration: OwnedDocumentUntitledSourceBootstrap;
  requested_contents: string;
}

export type OwnedFirstSaveStage = ApiOwnedFirstSaveStage;

export const OWNED_FIRST_SAVE_STAGES: readonly OwnedFirstSaveStage[] = Object.freeze([
  'edit_receiver', 'open_save_panel', 'set_directory', 'set_filename', 'commit_save',
]);

export type OwnedFirstSaveProcessIdentity = KernelProcessIdentity;
export type OwnedFirstSaveScope = ApiOwnedFirstSaveScope;
export type OwnedFirstSaveReadIdentity = ApiOwnedFirstSaveReadIdentity;
export type OwnedFirstSaveDocumentFormatEvidence = ApiOwnedFirstSaveDocumentFormatEvidence;
export type OwnedFirstSaveSourceProof = ApiOwnedFirstSaveSourceProof;
export type OwnedFirstSaveOneShotGrant = ApiOwnedFirstSaveOneShotGrant;

/** Private Main-to-Device authorization. It is never projected to Source or a model. */
export interface OwnedFirstSaveDeviceAuthorization {
  grant: OwnedFirstSaveOneShotGrant;
  target_path: string;
  registration: OwnedUntitledDocumentDeviceRegistration;
  requested_contents?: string;
}

/** Private Device payload. This exact launch registration is revalidated by Native. */
export interface OwnedUntitledDocumentDeviceRegistration extends OwnedDocumentUntitledSourceBootstrap {}

export interface OwnedFirstSaveCompletedReceipt {
  scope: OwnedFirstSaveScope;
  stage: OwnedFirstSaveStage;
  grant_id: string;
  intent_id: string;
  predecessor_receipt_id: string | null;
  status: 'completed' | 'accepted' | 'running' | 'cancelled' | 'rejected' | 'partial' | 'unknown';
  release_status: 'not_needed' | 'held' | 'released' | 'failed' | 'unknown';
  target_ref: string;
  action_sha256: string;
  submitted_count: number;
  submitted_at_ms: number;
  input_end_ms: number;
  command_end_ms: number;
  receipt_at_ms: number;
}

export interface OwnedFirstSaveReceiptChain {
  scope: OwnedFirstSaveScope;
  receipts: readonly OwnedFirstSaveCompletedReceipt[];
}

export type OwnedFirstSaveSavedDocumentProof = ApiOwnedFirstSaveSavedDocumentProof;

export interface OwnedFirstSavePromotionChallenge {
  scope: OwnedFirstSaveScope;
  challenge_id: string;
  receipt_chain_sha256: string;
  receipt_chain: OwnedFirstSaveReceiptChain;
  saved_document_proof: OwnedFirstSaveSavedDocumentProof;
  issued_ms: number;
  expires_ms: number;
}

export interface OwnedFirstSaveStartContext {
  root_task_id: string;
  task_revision: number;
  root_epoch: number;
  attempt_id: string;
  session_epoch: number;
}

const FIRST_SAVE_PATH_DOMAIN = 'computer-use-owned-first-save-target-v1\n';
const FIRST_SAVE_DIRECTORY_DOMAIN = 'computer-use-owned-first-save-directory-v1\n';
const FIRST_SAVE_RECEIPT_CHAIN_DOMAIN = 'computer-use-owned-first-save-receipt-chain-v1\n';
const FIRST_SAVE_TARGET_REFS: Readonly<Record<OwnedFirstSaveStage, string>> = Object.freeze({
  edit_receiver: 'owned-first-save:text-receiver',
  open_save_panel: 'owned-first-save:save-as-menu-item',
  set_directory: 'owned-first-save:save-panel:directory',
  set_filename: 'owned-first-save:save-panel:filename',
  commit_save: 'owned-first-save:save-panel:save',
});
const FIRST_SAVE_STAGE_FACTS: Readonly<Record<OwnedFirstSaveStage, string>> = Object.freeze({
  edit_receiver: 'untitled_receiver',
  open_save_panel: 'edited_receiver',
  set_directory: 'save_panel',
  set_filename: 'directory_selected',
  commit_save: 'target_selected',
});
const FIRST_SAVE_TARGET_ROLES: Readonly<Record<OwnedFirstSaveStage, string>> = Object.freeze({
  edit_receiver: 'text_receiver',
  open_save_panel: 'save_as_menu_item',
  set_directory: 'save_panel_directory_field',
  set_filename: 'save_panel_filename_field',
  commit_save: 'save_panel_save_button',
});

export function ownedFirstSaveTargetPathCommitment(path: string): string {
  validateCanonicalFirstSavePath(path);
  return sha256(`${FIRST_SAVE_PATH_DOMAIN}${path}`);
}

export function ownedFirstSaveDirectoryCommitment(path: string): string {
  validateCanonicalFirstSavePath(path);
  return sha256(`${FIRST_SAVE_DIRECTORY_DOMAIN}${path}`);
}

export function ownedFirstSaveContentCommitment(contents: string): { sha256: string; byteLength: number } {
  if (typeof contents !== 'string' || contents.includes('\0')
    || [...contents].some((character) => {
      const code = character.codePointAt(0)!;
      return code >= 0xd800 && code <= 0xdfff
        || code < 32 && code !== 9 && code !== 10 && code !== 13 || code >= 127 && code <= 159;
    })) throw new Error('first-save requested content is not bounded plain text');
  const bytes = Buffer.from(contents, 'utf8');
  if (bytes.length === 0 || bytes.length > 2048) {
    bytes.fill(0);
    throw new Error('first-save requested content is not bounded plain text');
  }
  try { return { sha256: sha256(bytes), byteLength: bytes.length }; }
  finally { bytes.fill(0); }
}

export function validateOwnedFirstSaveScope(value: unknown): asserts value is OwnedFirstSaveScope {
  if (!exactKeys(value, [
    'root_task_id', 'task_revision', 'root_epoch', 'attempt_id', 'session_epoch', 'task_id',
    'untitled_registration_id', 'owner_process', 'owner_window_id', 'target_path_sha256',
    'target_directory_sha256', 'requested_content_sha256', 'requested_content_byte_count',
  ]) || !isValidId(value['root_task_id']) || !positiveSafeInteger(value['task_revision'])
    || !positiveSafeInteger(value['root_epoch']) || !isValidId(value['attempt_id'])
    || !positiveSafeInteger(value['session_epoch'])
    || typeof value['task_id'] !== 'string' || !/^TEXTEDIT-(0[1-9]|10)$/.test(value['task_id'])
    || !canonicalUuid(value['untitled_registration_id']) || !validateFirstSaveProcess(value['owner_process'])
    || !isValidId(value['owner_window_id']) || !isSha256(value['target_path_sha256'])
    || !isSha256(value['target_directory_sha256']) || !isSha256(value['requested_content_sha256'])
    || !positiveSafeInteger(value['requested_content_byte_count']) || (value['requested_content_byte_count'] as number) > 2048) {
    throw new Error('owned first-save scope is invalid');
  }
}

export function ownedFirstSaveScopesEqual(a: OwnedFirstSaveScope, b: OwnedFirstSaveScope): boolean {
  return a.root_task_id === b.root_task_id && a.task_revision === b.task_revision
    && a.root_epoch === b.root_epoch && a.attempt_id === b.attempt_id
    && a.session_epoch === b.session_epoch && a.task_id === b.task_id
    && a.untitled_registration_id === b.untitled_registration_id
    && ownedFirstSaveProcessesEqual(a.owner_process, b.owner_process)
    && a.owner_window_id === b.owner_window_id && a.target_path_sha256 === b.target_path_sha256
    && a.target_directory_sha256 === b.target_directory_sha256
    && a.requested_content_sha256 === b.requested_content_sha256
    && a.requested_content_byte_count === b.requested_content_byte_count;
}

export function validateOwnedFirstSaveSourceProof(
  value: unknown,
  scope: OwnedFirstSaveScope,
  stage: OwnedFirstSaveStage,
  nowMs: number,
): asserts value is OwnedFirstSaveSourceProof {
  validateOwnedFirstSaveScope(scope);
  if (!exactKeys(value, ['scope', 'stage', 'read', 'target_ref', 'document_format', 'action_target', 'fact'])
    || !isPlainRecord(value) || !OWNED_FIRST_SAVE_STAGES.includes(value['stage'] as OwnedFirstSaveStage)
    || value['stage'] !== stage || !validateOwnedFirstSaveScopeRecord(value['scope'])
    || !ownedFirstSaveScopesEqual(value['scope'] as OwnedFirstSaveScope, scope)
    || value['target_ref'] !== FIRST_SAVE_TARGET_REFS[stage]
    || !validateFirstSaveRead(value['read'], scope, nowMs)
    || !validatePlainTextEvidence(value['document_format'])
    || !validateFirstSaveFact(value['fact'], stage, scope, value['read'] as OwnedFirstSaveReadIdentity, nowMs)) {
    throw new Error('owned first-save Source proof is invalid or stale');
  }
  const proof = value as unknown as OwnedFirstSaveSourceProof;
  const fact = proof.fact as unknown as Record<string, unknown>;
  const panel = isPlainRecord(fact['panel']) ? fact['panel'] : null;
  const expectedWindow = stage === 'edit_receiver' || stage === 'open_save_panel'
    ? scope.owner_window_id : panel?.['panel_window_id'];
  if (!validateActionTarget(proof.action_target, stage, typeof expectedWindow === 'string' ? expectedWindow : null)) {
    throw new Error('owned first-save action target is not linked to its exact window');
  }
  if (stage === 'edit_receiver') {
    const receiver = fact['receiver'] as Record<string, unknown>;
    const ancestry = receiver['ancestry'] as Array<Record<string, unknown>>;
    const target = proof.action_target as unknown as Record<string, unknown>;
    if (target['object_ref'] !== receiver['actual_object_ref']
      || target['parent_object_ref'] !== ancestry[0]?.['object_ref']
      || JSON.stringify(target['frame']) !== JSON.stringify(receiver['receiver_frame'])) {
      throw new Error('owned first-save receiver action target differs from its Source proof');
    }
  }
  if (nowMs < ownedFirstSaveProofLatestObservedMs(proof)) {
    throw new Error('owned first-save Source proof contains a future nested observation');
  }
}

function ownedFirstSaveProofLatestObservedMs(proof: OwnedFirstSaveSourceProof): number {
  const fact = proof.fact as unknown as Record<string, unknown>;
  if (fact['kind'] !== 'untitled_receiver' && fact['kind'] !== 'edited_receiver') return proof.read.observed_ms;
  const receiver = fact['receiver'] as Record<string, unknown>;
  const ax = receiver['ax_document'] as Record<string, unknown>;
  const before = ax['before'] as Record<string, unknown>, after = ax['after'] as Record<string, unknown>;
  const markedBefore = receiver['marked_range_before'] as Record<string, unknown>;
  const markedAfter = receiver['marked_range_after'] as Record<string, unknown>;
  const values = [before['observed_ms'], after['observed_ms'], markedBefore['observed_ms'], markedAfter['observed_ms']];
  if (fact['kind'] === 'edited_receiver') values.push((fact['value_readback'] as Record<string, unknown>)['observed_ms']);
  return Math.max(proof.read.observed_ms, ...(values as number[]));
}

/** Validates an Engine-issued one-shot grant before Main assembles its private Device payload. */
export function validateOwnedFirstSaveOneShotGrant(
  value: unknown,
  expectedScope: OwnedFirstSaveScope,
  expectedStage: OwnedFirstSaveStage,
  nowMs: number,
): asserts value is OwnedFirstSaveOneShotGrant {
  validateOwnedFirstSaveScope(expectedScope);
  if (!exactKeys(value, ['scope', 'stage', 'grant_id', 'intent_id', 'source_proof', 'issued_ms', 'expires_ms'])
    || !isPlainRecord(value) || !validateOwnedFirstSaveScopeRecord(value['scope'])
    || !ownedFirstSaveScopesEqual(value['scope'] as OwnedFirstSaveScope, expectedScope)
    || value['stage'] !== expectedStage || !OWNED_FIRST_SAVE_STAGES.includes(value['stage'] as OwnedFirstSaveStage)
    || !isValidId(value['grant_id']) || !isValidId(value['intent_id'])
    || !safeInteger(value['issued_ms']) || !safeInteger(value['expires_ms'])
    || (value['expires_ms'] as number) <= (value['issued_ms'] as number)
    || (value['expires_ms'] as number) - (value['issued_ms'] as number) > 1_500) {
    throw new Error('owned first-save Engine grant is invalid');
  }
  const proof = value['source_proof'] as OwnedFirstSaveSourceProof;
  validateOwnedFirstSaveSourceProof(proof, expectedScope, expectedStage, nowMs);
  if ((value['issued_ms'] as number) < ownedFirstSaveProofLatestObservedMs(proof)
    || (value['expires_ms'] as number) > proof.read.valid_until_ms
    || nowMs < (value['issued_ms'] as number) || nowMs >= (value['expires_ms'] as number)) {
    throw new Error('owned first-save Engine grant is expired or outside its proof window');
  }
}

/** Main independently checks the Engine request before acknowledging its one-shot authorization. */
export function validateOwnedFirstSaveExecutionRequest(
  value: unknown,
  expectedGrant: OwnedFirstSaveOneShotGrant,
  authorization: OwnedFirstSaveDeviceAuthorization,
  nowMs: number,
): asserts value is OwnedFirstSaveExecutionRequest {
  if (!isPlainRecord(value) || !exactKeys(value, ['grant', 'intent', 'acked_stop_seq'])
    || !nonnegativeSafeInteger(value['acked_stop_seq'])
    || !isPlainRecord(value['grant'])
    || canonicalJson(value['grant']) !== canonicalJson(expectedGrant)) {
    throw new Error('owned first-save execution request differs from its adopted Engine grant');
  }
  validateOwnedFirstSaveActionIntent(value['intent'], expectedGrant, authorization, nowMs);
}

function validateOwnedFirstSaveActionIntent(
  intentValue: unknown,
  grant: OwnedFirstSaveOneShotGrant,
  authorization: OwnedFirstSaveDeviceAuthorization,
  nowMs: number,
): { intent: Record<string, unknown>; primitive: Record<string, unknown>; intentEndMs: number } {
  validateOwnedFirstSaveDeviceAuthorization(authorization, grant.scope, authorization.target_path,
    grant.stage === 'edit_receiver' ? authorization.requested_contents ?? '' : '', nowMs);
  if (!isPlainRecord(intentValue)) throw new Error('first-save Device intent is malformed');
  const intent = intentValue;
  const intentKeys = [
    'intent_id', 'attempt_id', 'task_id', 'task_revision', 'root_epoch', 'session_epoch', 'execution_domain',
    'permit', 'surface', 'target_ref', 'binding_fingerprint', 'binding_proof', 'coordinate_space',
    'dependencies', 'evidence_id', 'latest_start_ms', 'duration_ms', 'steps',
  ];
  const validIntentKeys = exactKeys(intent, Object.hasOwn(intent, 'owned_document_proof')
    ? [...intentKeys, 'owned_document_proof'] : intentKeys);
  if (!validIntentKeys || (Object.hasOwn(intent, 'owned_document_proof') && intent['owned_document_proof'] !== null)
    || !isPlainRecord(intent['permit']) || !exactKeys(intent['permit'], ['id', 'generation'])
    || !isValidId(intent['permit']['id']) || !nonnegativeSafeInteger(intent['permit']['generation'])
    || !isPlainRecord(intent['surface']) || !exactKeys(intent['surface'], ['id', 'epoch'])
    || !isValidId(intent['surface']['id']) || !nonnegativeSafeInteger(intent['surface']['epoch'])
    || !isPlainRecord(intent['dependencies'])
    || Object.entries(intent['dependencies']).some(([key, revision]) => key.length === 0 || !nonnegativeSafeInteger(revision))
    || !positiveSafeInteger(intent['latest_start_ms']) || !positiveSafeInteger(intent['duration_ms'])) {
    throw new Error('first-save Device intent shape is invalid');
  }
  const intentEndMs = (intent['latest_start_ms'] as number) + (intent['duration_ms'] as number);
  const sourceProof = grant.source_proof;
  if (!Number.isSafeInteger(intentEndMs) || intentEndMs > grant.expires_ms
    || intentEndMs > sourceProof.read.valid_until_ms
    || canonicalJson(authorization.grant) !== canonicalJson(grant)
    || intent['intent_id'] !== grant.intent_id || intent['attempt_id'] !== grant.scope.attempt_id
    || intent['task_id'] !== grant.scope.root_task_id || intent['task_revision'] !== grant.scope.task_revision
    || intent['root_epoch'] !== grant.scope.root_epoch || intent['session_epoch'] !== grant.scope.session_epoch
    || intent['target_ref'] !== grant.source_proof.target_ref
    || intent['execution_domain'] !== 'foreground_native'
    || intent['evidence_id'] !== grant.source_proof.read.snapshot_id
    || (intent['latest_start_ms'] as number) < grant.issued_ms
    || intent['binding_proof'] !== null || intent['owned_document_proof'] != null
    || intent['binding_fingerprint'] !== null
    || intent['coordinate_space'] !== 'display_points' || !Array.isArray(intent['steps']) || intent['steps'].length !== 1
    || !safeInteger(nowMs) || nowMs < grant.issued_ms || nowMs >= grant.expires_ms || nowMs > intentEndMs) {
    throw new Error('first-save Device intent differs from its one-shot Source grant');
  }
  const step = intent['steps'][0];
  if (!isPlainRecord(step) || step['offset_ms'] !== 0 || !isPlainRecord(step['primitive'])) {
    throw new Error('first-save Device intent is not one immediate native action');
  }
  const expectedValue = grant.stage === 'edit_receiver' ? authorization.requested_contents
    : grant.stage === 'set_directory' ? dirnameForCanonicalPath(authorization.target_path)
      : grant.stage === 'set_filename' ? basename(authorization.target_path) : undefined;
  const primitive = expectedValue === undefined
    ? { type: 'ax_action', payload: { action: { kind: 'press' } } }
    : { type: 'ax_action', payload: { action: { kind: 'set_value', value: expectedValue } } };
  if (canonicalJson(step['primitive']) !== canonicalJson(primitive)) {
    throw new Error('first-save Device primitive differs from the exact stage authorization');
  }
  return { intent, primitive, intentEndMs };
}

/** Derives a redacted completion only from the exact Device intent and receipt. */
export function ownedFirstSaveCompletedReceiptFromDevice(
  grant: OwnedFirstSaveOneShotGrant,
  authorization: OwnedFirstSaveDeviceAuthorization,
  intentValue: unknown,
  receiptValue: unknown,
  predecessorReceiptId: string | null,
  nowMs: number,
): OwnedFirstSaveCompletedReceipt {
  if (!isPlainRecord(receiptValue)) throw new Error('first-save Device receipt is malformed');
  const { intent, primitive, intentEndMs } = validateOwnedFirstSaveActionIntent(intentValue, grant, authorization, nowMs);
  const receipt = receiptValue;
  if (!exactKeys(receipt, [
    'intent_id', 'attempt_id', 'session_epoch', 'status', 'reason_code', 'reason', 'submitted',
    'release_status', 'command_end_ms', 'input_end_ms', 'at_ms',
  ]) || receipt['intent_id'] !== grant.intent_id || receipt['attempt_id'] !== grant.scope.attempt_id
    || receipt['session_epoch'] !== grant.scope.session_epoch || receipt['status'] !== 'completed'
    || receipt['reason_code'] !== null
    || (receipt['reason'] !== null && receipt['reason'] !== 'atomic input returned; effect not verified')
    || !['not_needed', 'released'].includes(String(receipt['release_status']))
    || !Array.isArray(receipt['submitted']) || receipt['submitted'].length !== 1) {
    throw new Error('first-save Device receipt is not a known single-action completion');
  }
  const submitted = receipt['submitted'][0];
  if (!exactKeys(submitted, ['kind', 'at_ms', 'primitive', 'cleanup']) || submitted['kind'] !== 'native'
    || submitted['cleanup'] !== false || canonicalJson(submitted['primitive']) !== canonicalJson(primitive)
    || !positiveSafeInteger(submitted['at_ms']) || !safeInteger(receipt['input_end_ms'])
    || !safeInteger(receipt['command_end_ms']) || !positiveSafeInteger(receipt['at_ms'])
    || (receipt['input_end_ms'] as number) < (submitted['at_ms'] as number)
    || (receipt['command_end_ms'] as number) < (receipt['input_end_ms'] as number)
    || (submitted['at_ms'] as number) > (intent['latest_start_ms'] as number)
    || (receipt['command_end_ms'] as number) > intentEndMs
    || !safeInteger(receipt['at_ms']) || (receipt['at_ms'] as number) < (receipt['input_end_ms'] as number)
    || (submitted['at_ms'] as number) < grant.issued_ms || (receipt['at_ms'] as number) >= grant.expires_ms
    || nowMs < (receipt['at_ms'] as number)) {
    throw new Error('first-save Device receipt timestamps or submitted action are invalid');
  }
  if (predecessorReceiptId !== null && !isValidId(predecessorReceiptId)) {
    throw new Error('first-save predecessor receipt identity is invalid');
  }
  const receiptSummary: OwnedFirstSaveCompletedReceipt = {
    scope: grant.scope, stage: grant.stage, grant_id: grant.grant_id, intent_id: grant.intent_id,
    predecessor_receipt_id: predecessorReceiptId, status: 'completed',
    release_status: receipt['release_status'] as 'not_needed' | 'released',
    target_ref: grant.source_proof.target_ref, action_sha256: sha256(`computer-use-owned-first-save-action-v1\n${JSON.stringify(primitive)}`),
    submitted_count: 1, submitted_at_ms: submitted['at_ms'] as number,
    input_end_ms: receipt['input_end_ms'] as number, command_end_ms: receipt['command_end_ms'] as number,
    receipt_at_ms: receipt['at_ms'] as number,
  };
  if (!validateCompletedReceiptSummary(receiptSummary)) throw new Error('first-save completion summary failed its contract');
  return Object.freeze(receiptSummary);
}

export function validateOwnedFirstSaveDeviceAuthorization(
  value: unknown,
  scope: OwnedFirstSaveScope,
  expectedPath: string,
  expectedContents: string,
  nowMs: number,
): asserts value is OwnedFirstSaveDeviceAuthorization {
  const record = value as Record<string, unknown>;
  if (!exactKeys(value, ['grant', 'registration', 'target_path', ...(isPlainRecord(value) && Object.hasOwn(value, 'requested_contents') ? ['requested_contents'] : [])])
    || !isPlainRecord(value) || !isPlainRecord(record['grant'])) throw new Error('owned first-save Device authorization is invalid');
  const grant = record['grant'] as Record<string, unknown>;
  if (!exactKeys(grant, ['scope', 'stage', 'grant_id', 'intent_id', 'source_proof', 'issued_ms', 'expires_ms'])
    || !validateOwnedFirstSaveScopeRecord(grant['scope'])
    || !ownedFirstSaveScopesEqual(grant['scope'] as OwnedFirstSaveScope, scope)
    || !OWNED_FIRST_SAVE_STAGES.includes(grant['stage'] as OwnedFirstSaveStage)
    || !isValidId(grant['grant_id']) || !isValidId(grant['intent_id'])
    || !safeInteger(grant['issued_ms']) || !safeInteger(grant['expires_ms'])
    || grant['expires_ms'] <= grant['issued_ms'] || grant['expires_ms'] - grant['issued_ms'] > 1500
    || nowMs < (grant['issued_ms'] as number) || nowMs >= (grant['expires_ms'] as number)) {
    throw new Error('owned first-save grant is invalid or expired');
  }
  const proof = grant['source_proof'] as OwnedFirstSaveSourceProof;
  validateOwnedFirstSaveSourceProof(proof, scope, grant['stage'] as OwnedFirstSaveStage, nowMs);
  validateUntitledDeviceRegistration(record['registration'], scope);
  if (record['target_path'] !== expectedPath || ownedFirstSaveTargetPathCommitment(expectedPath) !== scope.target_path_sha256
    || ownedFirstSaveDirectoryCommitment(dirnameForCanonicalPath(expectedPath)) !== scope.target_directory_sha256) {
    throw new Error('owned first-save Device target differs from Main scope');
  }
  if (grant['stage'] === 'edit_receiver') {
    if (record['requested_contents'] !== expectedContents
      || ownedFirstSaveContentCommitment(expectedContents).sha256 !== scope.requested_content_sha256
      || ownedFirstSaveContentCommitment(expectedContents).byteLength !== scope.requested_content_byte_count) {
      throw new Error('owned first-save Device contents differ from Main scope');
    }
  } else if (Object.hasOwn(record, 'requested_contents')) {
    throw new Error('owned first-save stage unexpectedly carries document contents');
  }
}

export function ownedFirstSaveReceiptChainSha256(chain: OwnedFirstSaveReceiptChain): string {
  validateOwnedFirstSaveReceiptChain(chain);
  return sha256(`${FIRST_SAVE_RECEIPT_CHAIN_DOMAIN}${JSON.stringify(serializeFirstSaveReceiptChain(chain))}`);
}

export function validateOwnedFirstSaveReceiptChain(value: unknown): asserts value is OwnedFirstSaveReceiptChain {
  if (!exactKeys(value, ['scope', 'receipts']) || !isPlainRecord(value)
    || !validateOwnedFirstSaveScopeRecord(value['scope']) || !Array.isArray(value['receipts'])
    || value['receipts'].length !== OWNED_FIRST_SAVE_STAGES.length) {
    throw new Error('owned first-save receipt chain is incomplete or malformed');
  }
  const scope = value['scope'] as OwnedFirstSaveScope;
  let priorIntent: string | null = null;
  let priorReceiptAt = 0;
  const grantIds = new Set<string>(), intentIds = new Set<string>();
  value['receipts'].forEach((raw, index) => {
    if (!validateCompletedReceiptSummary(raw)) throw new Error('owned first-save chain has an invalid receipt summary');
    const receipt = raw as OwnedFirstSaveCompletedReceipt;
    if (!ownedFirstSaveScopesEqual(receipt.scope, scope)
      || receipt.stage !== OWNED_FIRST_SAVE_STAGES[index]
      || receipt.target_ref !== FIRST_SAVE_TARGET_REFS[receipt.stage]
      || receipt.predecessor_receipt_id !== priorIntent
      || (index > 0 && receipt.submitted_at_ms <= priorReceiptAt)
      || grantIds.has(receipt.grant_id) || intentIds.has(receipt.intent_id)) {
      throw new Error('owned first-save receipt chain is reordered or crosses its attempt');
    }
    priorIntent = receipt.intent_id;
    priorReceiptAt = receipt.receipt_at_ms;
    grantIds.add(receipt.grant_id);
    intentIds.add(receipt.intent_id);
  });
}

export function validateOwnedFirstSavePromotionChallenge(
  value: unknown,
  expectedScope: OwnedFirstSaveScope,
  acceptedReceipts: readonly OwnedFirstSaveCompletedReceipt[],
  expectedSourceSessionId: string,
  expectedClockDomain: string,
  expectedIdentityBoundary: { namespace: string; generation: number },
  previousSourceSequence: number,
  previousObservedMs: number,
  expectedReceiverObjectRef: string,
  nowMs: number,
): asserts value is OwnedFirstSavePromotionChallenge {
  if (acceptedReceipts.length !== OWNED_FIRST_SAVE_STAGES.length) {
    throw new Error('owned first-save promotion requires all five accepted Device receipts');
  }
  if (!exactKeys(value, [
    'scope', 'challenge_id', 'receipt_chain_sha256', 'receipt_chain', 'saved_document_proof', 'issued_ms', 'expires_ms',
  ]) || !isPlainRecord(value) || !validateOwnedFirstSaveScopeRecord(value['scope'])
    || !ownedFirstSaveScopesEqual(value['scope'] as OwnedFirstSaveScope, expectedScope)
    || !isValidId(value['challenge_id']) || !isSha256(value['receipt_chain_sha256'])
    || !safeInteger(value['issued_ms']) || !safeInteger(value['expires_ms'])
    || value['expires_ms'] <= value['issued_ms'] || value['expires_ms'] - value['issued_ms'] > 5000
    || nowMs < (value['issued_ms'] as number) || nowMs >= (value['expires_ms'] as number)) {
    throw new Error('owned first-save promotion challenge is invalid or expired');
  }
  const chain = value['receipt_chain'] as unknown;
  validateOwnedFirstSaveReceiptChain(chain);
  const chainValue = chain as OwnedFirstSaveReceiptChain;
  if (!ownedFirstSaveScopesEqual(chainValue.scope, expectedScope)
    || chainValue.receipts.length !== acceptedReceipts.length
    || chainValue.receipts.some((receipt, index) => !completedReceiptSummariesEqual(receipt, acceptedReceipts[index]!))
    || ownedFirstSaveReceiptChainSha256(chainValue) !== value['receipt_chain_sha256']) {
    throw new Error('owned first-save promotion challenge does not contain the accepted receipt chain');
  }
  const proof = value['saved_document_proof'];
  validateOwnedFirstSaveSavedDocumentProof(proof, expectedScope, expectedSourceSessionId,
    expectedClockDomain, expectedIdentityBoundary, previousSourceSequence, previousObservedMs, expectedReceiverObjectRef, nowMs);
  if ((value['issued_ms'] as number) < (proof as OwnedFirstSaveSavedDocumentProof).observed_ms
    || (proof as OwnedFirstSaveSavedDocumentProof).observed_ms <= acceptedReceipts.at(-1)!.receipt_at_ms) {
    throw new Error('owned first-save promotion challenge predates its saved-document proof');
  }
}

export function validateOwnedFirstSaveSavedDocumentProof(
  value: unknown,
  scope: OwnedFirstSaveScope,
  sourceSessionId: string,
  clockDomain: string,
  identityBoundary: { namespace: string; generation: number },
  previousSourceSequence: number,
  previousObservedMs: number,
  receiverObjectRef: string,
  nowMs: number,
): asserts value is OwnedFirstSaveSavedDocumentProof {
  const keys = [
    'scope', 'source_session_id', 'session_epoch', 'snapshot_id', 'clock_domain', 'identity_boundary',
    'source_sequence', 'observed_ms', 'valid_until_ms', 'owner_process', 'owner_window_id', 'document_format',
    'no_active_save_panel', 'receiver_object_ref', 'ax_document_path_sha256_before',
    'ax_document_path_sha256_after', 'ax_document_read_before_ms', 'ax_document_read_after_ms', 'value_sha256',
    'value_byte_count', 'value_observed_ms', 'application_focused_object_ref', 'system_focused_object_ref',
    'scope_complete', 'observer_state', 'secure',
  ];
  if (!exactKeys(value, keys) || !isPlainRecord(value) || !validateOwnedFirstSaveScopeRecord(value['scope'])
    || !ownedFirstSaveScopesEqual(value['scope'] as OwnedFirstSaveScope, scope)
    || !isValidId(value['source_session_id']) || value['source_session_id'] !== sourceSessionId
    || value['session_epoch'] !== scope.session_epoch || value['clock_domain'] !== clockDomain
    || !validateIdentityBoundary(value['identity_boundary'])
    || !sameIdentityBoundary(value['identity_boundary'] as { namespace: string; generation: number }, identityBoundary)
    || !isValidId(value['snapshot_id']) || !positiveSafeInteger(value['source_sequence'])
    || (value['source_sequence'] as number) <= previousSourceSequence
    || !safeInteger(value['observed_ms']) || (value['observed_ms'] as number) <= previousObservedMs
    || !safeInteger(value['valid_until_ms']) || nowMs < (value['observed_ms'] as number)
    || nowMs >= (value['valid_until_ms'] as number) || (value['valid_until_ms'] as number) <= (value['observed_ms'] as number)
    || !validateFirstSaveProcess(value['owner_process'])
    || !ownedFirstSaveProcessesEqual(value['owner_process'] as OwnedFirstSaveProcessIdentity, scope.owner_process)
    || value['owner_window_id'] !== scope.owner_window_id || !validatePlainTextEvidence(value['document_format'])
    || value['no_active_save_panel'] !== true || value['receiver_object_ref'] !== receiverObjectRef
    || value['ax_document_path_sha256_before'] !== scope.target_path_sha256
    || value['ax_document_path_sha256_after'] !== scope.target_path_sha256
    || !safeInteger(value['ax_document_read_before_ms']) || !safeInteger(value['ax_document_read_after_ms'])
    || (value['ax_document_read_before_ms'] as number) < (value['observed_ms'] as number)
    || (value['ax_document_read_after_ms'] as number) < (value['ax_document_read_before_ms'] as number)
    || (value['ax_document_read_after_ms'] as number) >= (value['valid_until_ms'] as number)
    || value['value_sha256'] !== scope.requested_content_sha256
    || value['value_byte_count'] !== scope.requested_content_byte_count
    || !safeInteger(value['value_observed_ms']) || (value['value_observed_ms'] as number) < (value['observed_ms'] as number)
    || (value['value_observed_ms'] as number) < (value['ax_document_read_before_ms'] as number)
    || (value['value_observed_ms'] as number) > (value['ax_document_read_after_ms'] as number)
    || (value['value_observed_ms'] as number) >= (value['valid_until_ms'] as number)
    || value['application_focused_object_ref'] !== receiverObjectRef
    || value['system_focused_object_ref'] !== receiverObjectRef
    || value['scope_complete'] !== true || value['observer_state'] !== 'continuous' || value['secure'] !== false) {
    throw new Error('owned first-save saved-document proof is invalid or stale');
  }
}

/** @internal Main-process framing only; callers must derive records from an opaque active registration. */
export function encodeOwnedDocumentSourceBootstrapRecord(record: OwnedDocumentSourceBootstrap): Buffer {
  const value = record as unknown as Record<string, unknown>;
  if (Object.keys(value).sort().join(',') !== BOOTSTRAP_KEYS.join(',')
    || value.version !== 1
    || typeof value.registration_id !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.registration_id)
    || !positiveSafeInteger(value.pid) || !positiveSafeInteger(value.start_seconds)
    || !Number.isSafeInteger(value.start_micros) || (value.start_micros as number) < 0 || (value.start_micros as number) >= 1_000_000
    || typeof value.executable_path !== 'string' || !isAbsolute(value.executable_path)
    || value.bundle_id !== 'com.apple.TextEdit'
    || typeof value.document_path !== 'string' || !isAbsolute(value.document_path)
    || !OWNED_DOCUMENT_LEAF.test(value.document_path.slice(value.document_path.lastIndexOf('/') + 1))
    || typeof value.document_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.document_sha256)
    || !nonnegativeSafeInteger(value.document_dev) || !positiveSafeInteger(value.document_ino)
    || !nonnegativeSafeInteger(value.directory_dev) || !positiveSafeInteger(value.directory_ino)
    || !positiveSafeInteger(value.issued_unix_ms)) {
    throw new Error('owned document source bootstrap facts are invalid');
  }

  const payload = Buffer.from(JSON.stringify(record), 'utf8');
  if (payload.byteLength === 0 || payload.byteLength > MAX_BOOTSTRAP_JSON_BYTES) {
    throw new Error('owned document source bootstrap exceeds its bound');
  }
  const framed = Buffer.allocUnsafe(4 + payload.byteLength);
  framed.writeUInt32BE(payload.byteLength, 0);
  payload.copy(framed, 4);
  return framed;
}

/** @internal Main-process framing only; pending first-save records carry path scope, never fabricated file facts. */
export function encodeOwnedDocumentUntitledBootstrapRecord(record: OwnedDocumentUntitledSourceBootstrap): Buffer {
  const value = record as unknown as Record<string, unknown>;
  const expectedName = typeof value.task_id === 'string' && /^TEXTEDIT-(0[1-9]|10)$/.test(value.task_id)
    ? `cu-mvp-${value.task_id.toLowerCase()}.txt` : null;
  if (Object.keys(value).sort().join(',') !== UNTITLED_BOOTSTRAP_KEYS.join(',')
    || value.kind !== 'untitled_textedit_v1' || value.version !== 1
    || typeof value.registration_id !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.registration_id)
    || !expectedName || value.document_name !== expectedName
    || !positiveSafeInteger(value.pid) || !positiveSafeInteger(value.start_seconds)
    || !Number.isSafeInteger(value.start_micros) || (value.start_micros as number) < 0 || (value.start_micros as number) >= 1_000_000
    || value.executable_path !== '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit'
    || value.bundle_id !== 'com.apple.TextEdit'
    || typeof value.output_directory !== 'string' || !isAbsolute(value.output_directory)
    || resolve(value.output_directory) !== value.output_directory
    || value.output_directory.split(/[\\/]/).includes('..')
    || basename(join(value.output_directory, expectedName)) !== expectedName
    || join(value.output_directory, expectedName) !== resolve(value.output_directory, expectedName)
    || !nonnegativeSafeInteger(value.directory_dev) || !positiveSafeInteger(value.directory_ino)
    || value.target_file_absent !== true || !positiveSafeInteger(value.issued_unix_ms)) {
    throw new Error('owned untitled source bootstrap facts are invalid');
  }
  const payload = Buffer.from(JSON.stringify(record), 'utf8');
  if (payload.byteLength === 0 || payload.byteLength > MAX_BOOTSTRAP_JSON_BYTES) {
    throw new Error('owned untitled source bootstrap exceeds its bound');
  }
  const framed = Buffer.allocUnsafe(4 + payload.byteLength);
  framed.writeUInt32BE(payload.byteLength, 0);
  payload.copy(framed, 4);
  return framed;
}

/** Private Device startup record; caller must wipe the returned frame after writing it. */
export function encodeOwnedFirstSaveBootstrapRecord(
  registration: OwnedDocumentUntitledSourceBootstrap,
  requestedContents: string,
): Buffer {
  const registrationFrame = encodeOwnedDocumentUntitledBootstrapRecord(registration);
  let payload: Buffer | null = null;
  try {
    const checkedRegistration = JSON.parse(registrationFrame.subarray(4).toString('utf8')) as OwnedDocumentUntitledSourceBootstrap;
    const commitment = ownedFirstSaveContentCommitment(requestedContents);
    if (commitment.byteLength > 2048) throw new Error('owned first-save contents exceed their bound');
    payload = Buffer.from(JSON.stringify({ registration: checkedRegistration, requested_contents: requestedContents }), 'utf8');
    if (payload.length === 0 || payload.length > MAX_BOOTSTRAP_JSON_BYTES) {
      throw new Error('owned first-save bootstrap exceeds its bound');
    }
    const frame = Buffer.allocUnsafe(4 + payload.length);
    frame.writeUInt32BE(payload.length, 0);
    payload.copy(frame, 4);
    return frame;
  } finally {
    registrationFrame.fill(0);
    payload?.fill(0);
  }
}

function positiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function nonnegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function safeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!isPlainRecord(value)) throw new Error('first-save JSON value is not a plain record');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isPlainRecord(value) && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
}

function keysWithOptional(value: unknown, required: readonly string[], optional: readonly string[]): value is Record<string, unknown> {
  return isPlainRecord(value) && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

function isValidId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= 256
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

function canonicalUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function validateFirstSaveProcess(value: unknown): value is OwnedFirstSaveProcessIdentity {
  return exactKeys(value, ['pid', 'start_seconds', 'start_micros'])
    && positiveSafeInteger(value['pid']) && (value['pid'] as number) <= 2_147_483_647
    && positiveSafeInteger(value['start_seconds']) && nonnegativeSafeInteger(value['start_micros'])
    && (value['start_micros'] as number) < 1_000_000;
}

function ownedFirstSaveProcessesEqual(a: OwnedFirstSaveProcessIdentity, b: OwnedFirstSaveProcessIdentity): boolean {
  return a.pid === b.pid && a.start_seconds === b.start_seconds && a.start_micros === b.start_micros;
}

function validateOwnedFirstSaveScopeRecord(value: unknown): value is OwnedFirstSaveScope {
  try { validateOwnedFirstSaveScope(value); return true; } catch { return false; }
}

function validateCanonicalFirstSavePath(path: string): void {
  if (typeof path !== 'string' || !path.startsWith('/') || Buffer.byteLength(path, 'utf8') > 4096
    || resolve(path) !== path || path.split('/').includes('..') || /[\u0000-\u001f\u007f-\u009f]/u.test(path)) {
    throw new Error('first-save path is not canonical');
  }
}

function dirnameForCanonicalPath(path: string): string {
  validateCanonicalFirstSavePath(path);
  const parent = dirname(path);
  validateCanonicalFirstSavePath(parent);
  return parent;
}

function validateIdentityBoundary(value: unknown): value is { namespace: string; generation: number } {
  return exactKeys(value, ['namespace', 'generation']) && canonicalUuid(value['namespace'])
    && positiveSafeInteger(value['generation']);
}

function sameIdentityBoundary(a: { namespace: string; generation: number }, b: { namespace: string; generation: number }): boolean {
  return a.namespace === b.namespace && a.generation === b.generation;
}

function validateFirstSaveRead(value: unknown, scope: OwnedFirstSaveScope, nowMs: number): value is OwnedFirstSaveReadIdentity {
  return exactKeys(value, [
    'source_session_id', 'session_epoch', 'snapshot_id', 'clock_domain', 'identity_boundary',
    'source_sequence', 'observed_ms', 'valid_until_ms',
  ]) && isValidId(value['source_session_id']) && value['session_epoch'] === scope.session_epoch
    && isValidId(value['snapshot_id']) && isValidId(value['clock_domain'])
    && Buffer.byteLength(value['clock_domain'] as string, 'utf8') <= 128
    && validateIdentityBoundary(value['identity_boundary']) && positiveSafeInteger(value['source_sequence'])
    && positiveSafeInteger(value['observed_ms']) && safeInteger(nowMs)
    && positiveSafeInteger(value['valid_until_ms']) && (value['valid_until_ms'] as number) > (value['observed_ms'] as number)
    && nowMs >= (value['observed_ms'] as number) && nowMs < (value['valid_until_ms'] as number);
}

function validatePlainTextEvidence(value: unknown): value is OwnedFirstSaveDocumentFormatEvidence {
  return exactKeys(value, [
    'document_format', 'format_menu_census_complete', 'enabled_make_rich_text_item_count', 'make_plain_text_item_count',
  ]) && value['document_format'] === 'plain_text' && value['format_menu_census_complete'] === true
    && value['enabled_make_rich_text_item_count'] === 1 && value['make_plain_text_item_count'] === 0;
}

function validateFrame(value: unknown): boolean {
  return exactKeys(value, ['x', 'y', 'width', 'height'])
    && ['x', 'y', 'width', 'height'].every((key) => typeof value[key] === 'number' && Number.isFinite(value[key]))
    && (value['width'] as number) > 0 && (value['height'] as number) > 0
    && Math.abs(value['x'] as number) <= 1_000_000 && Math.abs(value['y'] as number) <= 1_000_000
    && (value['width'] as number) <= 1_000_000 && (value['height'] as number) <= 1_000_000;
}

function validateActionTarget(value: unknown, stage: OwnedFirstSaveStage, expectedWindow: string | null): boolean {
  const keys = [
    'object_ref', 'parent_object_ref', 'containing_window_id', 'parent_role', 'role', 'identifier', 'label',
    'frame', 'parent_children', 'target_child_index', 'parent_census_complete', 'enabled', 'secure',
    'value_settable', 'press_action',
  ];
  if (!keysWithOptional(value, keys.filter((key) => key !== 'identifier' && key !== 'label'), ['identifier', 'label'])
    || !isValidId(value['object_ref']) || !isValidId(value['parent_object_ref'])
    || !isValidId(value['containing_window_id']) || !isValidId(value['parent_role'])
    || !['text_receiver', 'save_as_menu_item', 'save_panel_directory_field', 'save_panel_filename_field', 'save_panel_save_button'].includes(String(value['role']))
    || !(value['identifier'] == null || isValidId(value['identifier']))
    || !(value['label'] == null || isValidId(value['label'])) || !validateFrame(value['frame'])
    || !Array.isArray(value['parent_children']) || value['parent_children'].length < 1 || value['parent_children'].length > 128
    || !nonnegativeSafeInteger(value['target_child_index']) || (value['target_child_index'] as number) >= value['parent_children'].length
    || value['parent_census_complete'] !== true || value['enabled'] !== true || value['secure'] !== false
    || typeof value['value_settable'] !== 'boolean' || typeof value['press_action'] !== 'boolean') return false;
  const child = value['parent_children'][value['target_child_index'] as number];
  if (!keysWithOptional(child, ['object_ref', 'role', 'frame'], ['identifier', 'label'])
    || child['object_ref'] !== value['object_ref'] || !sameOptionalAttribute(child['identifier'], value['identifier'])
    || !sameOptionalAttribute(child['label'], value['label']) || !validateFrame(child['frame'])) return false;
  const expectedAxRole = expectedAxRoleForStage(stage);
  const matchingChildren = value['parent_children'].filter((candidate) => isPlainRecord(candidate)
    && candidate['role'] === expectedAxRole && sameOptionalAttribute(candidate['identifier'], value['identifier'])
    && sameOptionalAttribute(candidate['label'], value['label']) && JSON.stringify(candidate['frame']) === JSON.stringify(value['frame']));
  if (matchingChildren.length !== 1) return false;
  const role = FIRST_SAVE_TARGET_ROLES[stage];
  const isPress = stage === 'open_save_panel' || stage === 'commit_save';
  return value['role'] === role && value['containing_window_id'] === expectedWindow
    && child['role'] === expectedAxRole && value['value_settable'] === !isPress
    && value['press_action'] === isPress && (stage === 'edit_receiver' || value['identifier'] !== null || value['label'] !== null);
}

function sameOptionalAttribute(left: unknown, right: unknown): boolean {
  return left == null && right == null || left === right;
}

function expectedAxRoleForStage(stage: OwnedFirstSaveStage): string {
  return stage === 'edit_receiver' ? 'AXTextArea'
    : stage === 'open_save_panel' ? 'AXMenuItem'
      : stage === 'commit_save' ? 'AXButton' : 'AXTextField';
}

function validateUntitledReceiver(value: unknown, scope: OwnedFirstSaveScope, read: OwnedFirstSaveReadIdentity): boolean {
  const keys = [
    'registration_id', 'task_id', 'profile', 'provenance', 'process', 'window_id', 'window_object_ref',
    'window_frame', 'actual_object_ref', 'receiver_frame', 'application_focused_object_ref',
    'system_focused_object_ref', 'ancestry', 'owned_window_count', 'eligible_receiver_count', 'scope_complete',
    'profile_eligible', 'marked_range_stable_unmarked', 'observer_state', 'secure', 'ax_document', 'role',
    'subrole', 'enabled', 'focused', 'value_settable', 'marked_range_before', 'marked_range_after',
  ];
  if (!exactKeys(value, keys) || value['registration_id'] !== scope.untitled_registration_id
    || value['task_id'] !== scope.task_id || value['profile'] !== 'owned_untitled_text_edit_receiver_v1'
    || !validateFirstSaveProcess(value['process']) || !ownedFirstSaveProcessesEqual(value['process'] as OwnedFirstSaveProcessIdentity, scope.owner_process)
    || value['window_id'] !== scope.owner_window_id || !isValidId(value['window_object_ref'])
    || !isValidId(value['actual_object_ref']) || value['application_focused_object_ref'] !== value['actual_object_ref']
    || value['system_focused_object_ref'] !== value['actual_object_ref'] || !validateFrame(value['window_frame'])
    || !validateFrame(value['receiver_frame']) || !Array.isArray(value['ancestry']) || value['ancestry'].length < 1 || value['ancestry'].length > 8
    || value['owned_window_count'] !== 1 || value['eligible_receiver_count'] !== 1 || value['scope_complete'] !== true
    || value['profile_eligible'] !== true || value['marked_range_stable_unmarked'] !== true
    || value['observer_state'] !== 'continuous' || value['secure'] !== false
    || !validateFirstSaveProvenance(value['provenance'], read)) return false;
  const ancestry = value['ancestry'] as unknown[];
  if (ancestry.some((ancestor) => {
    if (!exactKeys(ancestor, ['object_ref', 'role'])) return true;
    return !isValidId(ancestor['object_ref']) || !isValidId(ancestor['role']) || ancestor['role'] === 'AXSecureTextField';
  }) || (ancestry[ancestry.length - 1] as Record<string, unknown>)['object_ref'] !== value['window_object_ref']) return false;
  const windowFrame = value['window_frame'] as Record<string, number>, receiverFrame = value['receiver_frame'] as Record<string, number>;
  const wx = windowFrame['x'] as number, wy = windowFrame['y'] as number;
  const ww = windowFrame['width'] as number, wh = windowFrame['height'] as number;
  const rx = receiverFrame['x'] as number, ry = receiverFrame['y'] as number;
  const rw = receiverFrame['width'] as number, rh = receiverFrame['height'] as number;
  if (rx < wx || ry < wy || rx + rw > wx + ww || ry + rh > wy + wh) return false;
  const absence = value['ax_document'];
  if (!exactKeys(absence, ['before', 'after']) || !validAbsenceRead(absence['before'], read) || !validAbsenceRead(absence['after'], read)) return false;
  for (const propertyName of ['role', 'subrole', 'enabled', 'focused', 'value_settable', 'marked_range_before', 'marked_range_after']) {
    if (!isPlainRecord(value[propertyName])) return false;
  }
  const role = value['role'] as Record<string, unknown>;
  const subrole = value['subrole'] as Record<string, unknown>;
  const enabled = value['enabled'] as Record<string, unknown>, focused = value['focused'] as Record<string, unknown>;
  const settable = value['value_settable'] as Record<string, unknown>;
  return exactKeys(role, ['status', 'value']) && role['status'] === 'value' && role['value'] === 'AXTextArea'
    && exactKeys(subrole, ['status', 'value']) && subrole['status'] === 'value' && typeof subrole['value'] === 'string'
    && exactKeys(enabled, ['status', 'value']) && enabled['status'] === 'value' && enabled['value'] === true
    && exactKeys(focused, ['status', 'value']) && focused['status'] === 'value' && focused['value'] === true
    && exactKeys(settable, ['status', 'value']) && settable['status'] === 'value' && settable['value'] === true
    && validateMarkedRangeRead(value['marked_range_before'], value['actual_object_ref'], read)
    && validateMarkedRangeRead(value['marked_range_after'], value['actual_object_ref'], read);
}

function validateMarkedRangeRead(value: unknown, receiverRef: unknown, read: OwnedFirstSaveReadIdentity): boolean {
  return exactKeys(value, ['receiver_object_ref', 'receiver_same_cf_as_actual_object_ref', 'observed_ms', 'observation'])
    && value['receiver_object_ref'] === receiverRef && value['receiver_same_cf_as_actual_object_ref'] === true
    && positiveSafeInteger(value['observed_ms']) && (value['observed_ms'] as number) >= read.observed_ms
    && (value['observed_ms'] as number) < read.valid_until_ms && exactKeys(value['observation'], ['status', 'value'])
    && value['observation']['status'] === 'value' && exactKeys(value['observation']['value'], ['location', 'length'])
    && nonnegativeSafeInteger(value['observation']['value']['location'])
    && value['observation']['value']['length'] === 0;
}

function validateFirstSaveProvenance(value: unknown, read: OwnedFirstSaveReadIdentity): boolean {
  return exactKeys(value, ['identity_boundary', 'snapshot_id', 'source_sequence', 'observed_ms', 'valid_until_ms', 'clock_domain'])
    && JSON.stringify(value['identity_boundary']) === JSON.stringify(read.identity_boundary)
    && value['snapshot_id'] === read.snapshot_id && value['source_sequence'] === read.source_sequence
    && value['observed_ms'] === read.observed_ms && value['valid_until_ms'] === read.valid_until_ms
    && value['clock_domain'] === read.clock_domain;
}

function validAbsenceRead(value: unknown, read: OwnedFirstSaveReadIdentity): boolean {
  if (!exactKeys(value, ['status', 'observed_ms', 'timely']) || value['timely'] !== true
    || !safeInteger(value['observed_ms']) || (value['observed_ms'] as number) < read.observed_ms
    || (value['observed_ms'] as number) >= read.valid_until_ms || !isPlainRecord(value['status'])) return false;
  const status = value['status'] as Record<string, unknown>;
  return exactKeys(status, ['status', 'code']) && safeInteger(status['code'])
    && (status['status'] === 'no_value' && status['code'] === -25212
      || status['status'] === 'unsupported' && status['code'] === -25205);
}

function validateValueReadback(value: unknown, scope: OwnedFirstSaveScope, receiver: Record<string, unknown>, nowMs: number): boolean {
  const provenance = receiver['provenance'] as Record<string, unknown>;
  return exactKeys(value, ['receiver_object_ref', 'receiver_same_cf_as_actual_object_ref', 'value_sha256', 'value_byte_count', 'observed_ms'])
    && value['receiver_object_ref'] === receiver['actual_object_ref'] && value['receiver_same_cf_as_actual_object_ref'] === true
    && value['value_sha256'] === scope.requested_content_sha256 && value['value_byte_count'] === scope.requested_content_byte_count
    && safeInteger(value['observed_ms']) && (value['observed_ms'] as number) >= (provenance['observed_ms'] as number)
    && (value['observed_ms'] as number) < (provenance['valid_until_ms'] as number)
    && nowMs >= (value['observed_ms'] as number);
}

function validatePanel(value: unknown, scope: OwnedFirstSaveScope): boolean {
  return exactKeys(value, [
    'owner_process', 'owner_window_id', 'panel_process', 'panel_window_id', 'panel_parent_window_id',
    'owner_sheet_window_ids', 'application_focused_window_id', 'system_focused_window_id', 'census_complete', 'plain_text',
  ]) && validateFirstSaveProcess(value['owner_process'])
    && ownedFirstSaveProcessesEqual(value['owner_process'] as OwnedFirstSaveProcessIdentity, scope.owner_process)
    && validateFirstSaveProcess(value['panel_process']) && value['owner_window_id'] === scope.owner_window_id
    && isValidId(value['panel_window_id']) && value['panel_window_id'] !== scope.owner_window_id
    && value['panel_parent_window_id'] === scope.owner_window_id
    && Array.isArray(value['owner_sheet_window_ids']) && value['owner_sheet_window_ids'].length === 1
    && value['owner_sheet_window_ids'][0] === value['panel_window_id']
    && value['application_focused_window_id'] === value['panel_window_id']
    && value['system_focused_window_id'] === value['panel_window_id']
    && value['census_complete'] === true && value['plain_text'] === true;
}

function validateFirstSaveFact(
  value: unknown, stage: OwnedFirstSaveStage, scope: OwnedFirstSaveScope,
  read: OwnedFirstSaveReadIdentity, nowMs: number,
): boolean {
  if (!isPlainRecord(value)) return false;
  const expectedKind = FIRST_SAVE_STAGE_FACTS[stage];
  if (value['kind'] !== expectedKind) return false;
  switch (stage) {
    case 'edit_receiver':
      return exactKeys(value, ['kind', 'receiver', 'plain_text']) && value['plain_text'] === true
        && validateUntitledReceiver(value['receiver'], scope, read);
    case 'open_save_panel': {
      if (!exactKeys(value, ['kind', 'receiver', 'value_readback', 'plain_text']) || value['plain_text'] !== true
        || !validateUntitledReceiver(value['receiver'], scope, read) || !isPlainRecord(value['receiver'])) return false;
      return validateValueReadback(value['value_readback'], scope, value['receiver'], nowMs);
    }
    case 'set_directory':
      return exactKeys(value, ['kind', 'panel']) && validatePanel(value['panel'], scope);
    case 'set_filename':
      return exactKeys(value, ['kind', 'panel', 'observed_directory_sha256', 'plain_text'])
        && value['plain_text'] === true && value['observed_directory_sha256'] === scope.target_directory_sha256
        && validatePanel(value['panel'], scope);
    case 'commit_save':
      return exactKeys(value, ['kind', 'panel', 'observed_target_path_sha256', 'plain_text'])
        && value['plain_text'] === true && value['observed_target_path_sha256'] === scope.target_path_sha256
        && validatePanel(value['panel'], scope);
  }
}

function validateCompletedReceiptSummary(value: unknown): value is OwnedFirstSaveCompletedReceipt {
  const keys = [
    'scope', 'stage', 'grant_id', 'intent_id', 'predecessor_receipt_id', 'status', 'release_status', 'target_ref',
    'action_sha256', 'submitted_count', 'submitted_at_ms', 'input_end_ms', 'command_end_ms', 'receipt_at_ms',
  ];
  return exactKeys(value, keys) && validateOwnedFirstSaveScopeRecord(value['scope'])
    && OWNED_FIRST_SAVE_STAGES.includes(value['stage'] as OwnedFirstSaveStage)
    && isValidId(value['grant_id']) && isValidId(value['intent_id'])
    && (value['predecessor_receipt_id'] === null || isValidId(value['predecessor_receipt_id']))
    && value['status'] === 'completed' && ['not_needed', 'released'].includes(String(value['release_status']))
    && value['target_ref'] === FIRST_SAVE_TARGET_REFS[value['stage'] as OwnedFirstSaveStage]
    && isSha256(value['action_sha256']) && value['submitted_count'] === 1
    && positiveSafeInteger(value['submitted_at_ms']) && safeInteger(value['input_end_ms'])
    && (value['input_end_ms'] as number) >= (value['submitted_at_ms'] as number)
    && safeInteger(value['command_end_ms']) && (value['command_end_ms'] as number) >= (value['input_end_ms'] as number)
    && safeInteger(value['receipt_at_ms']) && (value['receipt_at_ms'] as number) >= (value['input_end_ms'] as number);
}

function completedReceiptSummariesEqual(a: OwnedFirstSaveCompletedReceipt, b: OwnedFirstSaveCompletedReceipt): boolean {
  return JSON.stringify(serializeFirstSaveReceipt(a)) === JSON.stringify(serializeFirstSaveReceipt(b));
}

function serializeFirstSaveScope(scope: OwnedFirstSaveScope): Record<string, unknown> {
  return {
    root_task_id: scope.root_task_id, task_revision: scope.task_revision, root_epoch: scope.root_epoch,
    attempt_id: scope.attempt_id, session_epoch: scope.session_epoch, task_id: scope.task_id,
    untitled_registration_id: scope.untitled_registration_id,
    owner_process: { pid: scope.owner_process.pid, start_seconds: scope.owner_process.start_seconds, start_micros: scope.owner_process.start_micros },
    owner_window_id: scope.owner_window_id, target_path_sha256: scope.target_path_sha256,
    target_directory_sha256: scope.target_directory_sha256, requested_content_sha256: scope.requested_content_sha256,
    requested_content_byte_count: scope.requested_content_byte_count,
  };
}

function serializeFirstSaveReceipt(receipt: OwnedFirstSaveCompletedReceipt): Record<string, unknown> {
  return {
    scope: serializeFirstSaveScope(receipt.scope), stage: receipt.stage, grant_id: receipt.grant_id,
    intent_id: receipt.intent_id, predecessor_receipt_id: receipt.predecessor_receipt_id,
    status: receipt.status, release_status: receipt.release_status, target_ref: receipt.target_ref,
    action_sha256: receipt.action_sha256, submitted_count: receipt.submitted_count,
    submitted_at_ms: receipt.submitted_at_ms, input_end_ms: receipt.input_end_ms,
    command_end_ms: receipt.command_end_ms, receipt_at_ms: receipt.receipt_at_ms,
  };
}

function serializeFirstSaveReceiptChain(chain: OwnedFirstSaveReceiptChain): Record<string, unknown> {
  return { scope: serializeFirstSaveScope(chain.scope), receipts: chain.receipts.map(serializeFirstSaveReceipt) };
}

function validateUntitledDeviceRegistration(value: unknown, scope: OwnedFirstSaveScope): void {
  const keys = [
    'kind', 'version', 'registration_id', 'task_id', 'pid', 'start_seconds', 'start_micros', 'executable_path',
    'bundle_id', 'output_directory', 'document_name', 'directory_dev', 'directory_ino', 'target_file_absent', 'issued_unix_ms',
  ];
  if (!exactKeys(value, keys) || value['kind'] !== 'untitled_textedit_v1' || value['version'] !== 1
    || value['registration_id'] !== scope.untitled_registration_id || value['task_id'] !== scope.task_id
    || !positiveSafeInteger(value['pid']) || (value['pid'] as number) > 2_147_483_647
    || !positiveSafeInteger(value['start_seconds']) || !nonnegativeSafeInteger(value['start_micros'])
    || (value['start_micros'] as number) >= 1_000_000 || value['executable_path'] !== '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit'
    || value['bundle_id'] !== 'com.apple.TextEdit' || typeof value['output_directory'] !== 'string'
    || typeof value['document_name'] !== 'string' || !nonnegativeSafeInteger(value['directory_dev'])
    || !positiveSafeInteger(value['directory_ino']) || value['target_file_absent'] !== true
    || !positiveSafeInteger(value['issued_unix_ms'])) throw new Error('private untitled Device registration is invalid');
  const process = value as unknown as OwnedFirstSaveProcessIdentity;
  if (!ownedFirstSaveProcessesEqual(process, scope.owner_process)
    || value['document_name'] !== `cu-mvp-${scope.task_id.toLowerCase()}.txt`) {
    throw new Error('private untitled Device registration differs from first-save scope');
  }
  const directory = value['output_directory'] as string;
  const path = `${directory}/${String(value['document_name'])}`;
  validateCanonicalFirstSavePath(directory);
  validateCanonicalFirstSavePath(path);
  if (ownedFirstSaveDirectoryCommitment(directory) !== scope.target_directory_sha256
    || ownedFirstSaveTargetPathCommitment(path) !== scope.target_path_sha256) {
    throw new Error('private untitled Device registration path differs from first-save scope');
  }
}
