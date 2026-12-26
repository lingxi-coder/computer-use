import assert from 'node:assert/strict';
import test from 'node:test';
import {
  nativeConsentDriverArgs,
  productOpenAiAuthorizationReady,
  savedOpenAiConfigureRequest,
  savedOpenAiConnection,
  savedOpenAiConnectionReady,
  savedOpenAiSelectionReady,
  summarizeProductModelAuthorization,
} from './model-authorization-policy.mjs';

const provider = (overrides = {}) => ({
  id: 'openai-chatgpt',
  auth: 'openai_oauth',
  route: {
    preset_id: 'openai-chatgpt',
    provider_id: { open_ai_compatible: { name: 'openai-chatgpt' } },
    protocol: 'open_ai_responses',
    base_url: 'https://chatgpt.com/backend-api/codex',
    max_output_tokens: 2048,
  },
  models: [{ id: 'gpt-6-luna', label: 'GPT-6 Luna', selectable: true }],
  ...overrides,
});

const connection = (overrides = {}) => ({
  id: 'opaque-connection-id',
  provider_id: 'openai-chatgpt',
  storage: 'keychain',
  purposes: [],
  available: false,
  models: [{ id: 'gpt-6-luna', label: 'GPT-6 Luna', selectable: true }],
  ...overrides,
});

const settings = (connectionRows = [connection()], providerRows = [provider()]) => ({
  providers: providerRows,
  connections: connectionRows,
  selected: null,
  keychain_available: true,
  busy: false,
  can_configure: true,
  reason: null,
});

const authorization = (overrides = {}) => ({
  phase: 'authorized',
  route: {
    preset_id: 'openai-chatgpt',
    provider_id: { open_ai_compatible: { name: 'openai-chatgpt' } },
    protocol: 'open_ai_responses',
    base_url: 'https://chatgpt.com/backend-api/codex',
    model: 'gpt-6-luna',
    max_output_tokens: 2048,
  },
  credential_kind: 'openai_oauth',
  storage: 'keychain',
  authorized_purposes: ['s2_planning', 's1_teacher'],
  planning_available: true,
  ...overrides,
});

test('requires one pre-existing OpenAI OAuth Keychain connection and a trusted provider route', () => {
  assert.deepEqual(savedOpenAiConnection(settings()), { ok: true, connectionId: 'opaque-connection-id' });
  assert.equal(savedOpenAiConnection(settings([], [provider()])).blocked, 'no_saved_openai_keychain_connection');
  assert.equal(savedOpenAiConnection(settings([connection(), connection({ id: 'another-id' })])).blocked,
    'multiple_saved_openai_keychain_connections');
  assert.equal(savedOpenAiConnection(settings([connection({ storage: 'memory' })])).blocked,
    'no_saved_openai_keychain_connection');
  assert.equal(savedOpenAiConnection(settings([connection()], [provider({ auth: 'api_key' })])).blocked,
    'openai_oauth_provider_unavailable');
  assert.equal(savedOpenAiConnection(settings([connection()], [provider({
    route: { ...provider().route, base_url: 'https://unexpected.example' },
  })])).blocked, 'openai_oauth_provider_unavailable');
  assert.equal(savedOpenAiConnection(settings([connection()], [provider({
    route: { ...provider().route, provider_id: { open_ai_compatible: { name: 'other-provider' } } },
  })])).blocked, 'openai_oauth_provider_unavailable');
});

test('requires gpt-6-luna to be selectable in both provider and saved connection catalogs', () => {
  assert.equal(savedOpenAiConnection(settings([connection()], [provider({ models: [] })])).blocked,
    'gpt_6_luna_not_selectable');
  assert.equal(savedOpenAiConnection(settings([connection({ models: [] })])).blocked,
    'saved_openai_keychain_connection_incomplete');
  assert.equal(savedOpenAiConnection(settings([connection({ models: [
    { id: 'gpt-6-luna', label: 'GPT-6 Luna', selectable: false },
  ] })])).blocked, 'saved_openai_keychain_connection_incomplete');
});

test('configures only the existing saved OpenAI session with exactly S2 and S1', () => {
  const request = savedOpenAiConfigureRequest();
  assert.deepEqual(request, {
    provider_id: 'openai-chatgpt',
    storage: 'keychain',
    purposes: ['s2_planning', 's1_teacher'],
    saved_session_only: true,
  });
  assert.equal(Object.hasOwn(request, 'api_key'), false);
  assert.equal(Object.hasOwn(request, 'reauthenticate'), false);
});

test('requires exact connection purposes, availability, explicit model selection, and OAuth route authorization', () => {
  const connectionId = 'opaque-connection-id';
  const readySettings = settings([connection({
    available: true,
    purposes: ['s2_planning', 's1_teacher'],
  })]);
  assert.equal(savedOpenAiConnectionReady(readySettings, connectionId), true);
  assert.equal(savedOpenAiConnectionReady(settings([connection({
    available: true,
    purposes: ['s2_planning', 's1_teacher', 'computer_proposals'],
  })]), connectionId), false);
  assert.equal(savedOpenAiConnectionReady(settings([connection({
    available: false,
    purposes: ['s2_planning', 's1_teacher'],
  })]), connectionId), false);
  assert.equal(savedOpenAiConnectionReady({ ...readySettings, busy: true }, connectionId), false);
  assert.equal(savedOpenAiConnectionReady(readySettings, 'different-connection'), false);

  assert.equal(savedOpenAiSelectionReady({
    ...readySettings,
    selected: { connection_id: connectionId, model: 'gpt-6-luna' },
  }, connectionId), true);
  assert.equal(savedOpenAiSelectionReady({
    ...readySettings,
    selected: { connection_id: connectionId, model: 'different-model' },
  }, connectionId), false);

  assert.equal(productOpenAiAuthorizationReady(authorization()), true);
  assert.equal(productOpenAiAuthorizationReady(authorization({ storage: 'memory' })), false);
  assert.equal(productOpenAiAuthorizationReady(authorization({ credential_kind: 'api_key' })), false);
  assert.equal(productOpenAiAuthorizationReady(authorization({ authorized_purposes: ['s2_planning'] })), false);
  assert.equal(productOpenAiAuthorizationReady(authorization({ authorized_purposes: [
    's2_planning', 's1_teacher', 'computer_proposals',
  ] })), false);
  assert.equal(productOpenAiAuthorizationReady(authorization({ route: {
    ...authorization().route,
    model: 'different-model',
  } })), false);
});

test('selection guards cannot emit credential material or free-form provider errors', () => {
  const secret = 'credential-value-must-not-escape';
  const summary = summarizeProductModelAuthorization({
    ...authorization(),
    api_key: secret,
    reason: secret,
    saved: [{ id: secret, route: authorization().route }],
    route: { ...authorization().route, account_id: secret },
  });
  assert.deepEqual(summary, {
    phase: 'authorized',
    planning_available: true,
    authorized_purposes: ['s2_planning', 's1_teacher'],
    credential_kind: 'openai_oauth',
    storage: 'keychain',
    model: 'gpt-6-luna',
  });
  assert.equal(JSON.stringify(summary).includes(secret), false);
});

test('only fixture-window native consent is eligible for harness automation', () => {
  assert.deepEqual(nativeConsentDriverArgs('allow', 'fixture_window'), ['allow', 'window']);
  assert.throws(() => nativeConsentDriverArgs('allow', 'model'), /dialog kind/);
  assert.throws(() => nativeConsentDriverArgs('allow', 's2_planning_and_s1_teacher'), /dialog kind/);
  assert.throws(() => nativeConsentDriverArgs('execute', 'fixture_window'), /action/);
});
