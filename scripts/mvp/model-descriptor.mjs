import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const MAX_REMOTE_MODEL_DESCRIPTOR_BYTES = 16 * 1024;

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const PLACEHOLDER_REVISION = /^(?:unknown|unpinned|unreported|not reported|latest|current|n\/?a)$/i;
const REQUEST_ID_REVISION = /^(?:resp_|chatcmpl-|request[-_])/i;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function exactKeys(value, keys, label) {
  assert.ok(isRecord(value), `${label} must be an object`);
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), `${label} has an unexpected shape`);
}

function safeText(value, label, maximumBytes = 256) {
  assert.equal(typeof value, 'string', `${label} must be text`);
  assert.ok(value.trim() === value && value.length > 0 && Buffer.byteLength(value, 'utf8') <= maximumBytes
    && !CONTROL_CHARS.test(value), `${label} is invalid`);
  return value;
}

/** Accepts the sealed local v1 descriptor and the bounded OpenAI remote v2 descriptor. */
export function validateModelDescriptor(value) {
  assert.ok(isRecord(value), 'model descriptor is required');
  const keys = Object.keys(value).sort();
  if (keys.join(',') === 'name,version') {
    safeText(value.name, 'local model name');
    safeText(value.version, 'local model version');
    return { name: value.name, version: value.version };
  }

  exactKeys(value, ['descriptor_version', 'kind', 'provider_profile', 'model_id', 'provider_revision'], 'remote model descriptor');
  assert.equal(value.descriptor_version, 2, 'remote model descriptor version must be 2');
  assert.equal(value.kind, 'remote', 'version 2 model descriptor must identify a remote model');
  assert.equal(value.provider_profile, 'openai-chatgpt', 'remote model provider profile must be OpenAI ChatGPT');
  safeText(value.model_id, 'remote model ID');
  if (value.provider_revision !== null) {
    safeText(value.provider_revision, 'remote provider revision', 512);
    assert.ok(!PLACEHOLDER_REVISION.test(value.provider_revision), 'remote provider revision must be actually reported or null');
    assert.ok(!REQUEST_ID_REVISION.test(value.provider_revision), 'remote provider revision cannot be a request ID');
  }
  return {
    descriptor_version: 2,
    kind: 'remote',
    provider_profile: 'openai-chatgpt',
    model_id: value.model_id,
    provider_revision: value.provider_revision,
  };
}

/** null means local v1 has no remote revision claim; remote v2 is explicitly known or unpinned. */
export function modelRevisionUnpinned(value) {
  const model = validateModelDescriptor(value);
  return model.descriptor_version === 2 ? model.provider_revision === null : null;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  const serialized = JSON.stringify(value);
  assert.notEqual(serialized, undefined, 'model descriptor contains unsupported JSON');
  return serialized;
}

export function canonicalModelDescriptorBytes(value) {
  return Buffer.from(`${canonical(validateModelDescriptor(value))}\n`, 'utf8');
}

export function canonicalModelDescriptorSha256(value) {
  return createHash('sha256').update(canonicalModelDescriptorBytes(value)).digest('hex');
}

export function validateRemoteModelDescriptorAsset(modelValue, asset, bytes) {
  const model = validateModelDescriptor(modelValue);
  if (model.descriptor_version !== 2) return;
  assert.ok(asset && typeof asset === 'object' && !Array.isArray(asset), 'remote model descriptor asset is required');
  assert.ok(Number.isSafeInteger(asset.max_bytes) && asset.max_bytes > 0
    && asset.max_bytes <= MAX_REMOTE_MODEL_DESCRIPTOR_BYTES, 'remote model descriptor asset exceeds its bound');
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= asset.max_bytes,
    'remote model descriptor asset bytes are invalid');
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    assert.fail('remote model descriptor asset is not canonical UTF-8 JSON');
  }
  assert.deepEqual(parsed, model, 'remote model descriptor asset differs from the environment descriptor');
  assert.ok(canonicalModelDescriptorBytes(model).equals(bytes), 'remote model descriptor asset must use exact canonical JSON');
}
