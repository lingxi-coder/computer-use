const REQUIRED_PURPOSES = Object.freeze(['s2_planning', 's1_teacher']);
const OPENAI_PROVIDER_ID = 'openai-chatgpt';
const OPENAI_TASK_MODEL = 'gpt-6-luna';
const OPENAI_ROUTE = Object.freeze({
  preset_id: OPENAI_PROVIDER_ID,
  protocol: 'open_ai_responses',
  base_url: 'https://chatgpt.com/backend-api/codex',
  max_output_tokens: 2048,
});

function hasExactPurposes(purposes) {
  return Array.isArray(purposes)
    && purposes.length === REQUIRED_PURPOSES.length
    && new Set(purposes).size === REQUIRED_PURPOSES.length
    && REQUIRED_PURPOSES.every(purpose => purposes.includes(purpose));
}

function isOpenAiProvider(provider) {
  const route = provider?.route;
  const providerIdentity = route?.provider_id;
  return provider?.id === OPENAI_PROVIDER_ID
    && provider.auth === 'openai_oauth'
    && route?.preset_id === OPENAI_ROUTE.preset_id
    && route.protocol === OPENAI_ROUTE.protocol
    && route.base_url === OPENAI_ROUTE.base_url
    && route.max_output_tokens === OPENAI_ROUTE.max_output_tokens
    && providerIdentity !== null && typeof providerIdentity === 'object'
    && Object.keys(providerIdentity).length === 1
    && providerIdentity.open_ai_compatible?.name === OPENAI_PROVIDER_ID;
}

function hasSelectableModel(models) {
  return Array.isArray(models)
    && models.some(model => model?.id === OPENAI_TASK_MODEL && model.selectable === true);
}

/**
 * Locate exactly one pre-existing OpenAI OAuth Keychain connection without
 * copying any connection metadata beyond its opaque ID for the selection call.
 */
export function savedOpenAiConnection(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.providers) || !Array.isArray(snapshot.connections)) {
    return { ok: false, blocked: 'provider_settings_unavailable' };
  }
  const providers = snapshot.providers.filter(provider => provider?.id === OPENAI_PROVIDER_ID);
  if (providers.length !== 1 || !isOpenAiProvider(providers[0])) {
    return { ok: false, blocked: 'openai_oauth_provider_unavailable' };
  }
  const provider = providers[0];
  if (!hasSelectableModel(provider.models)) {
    return { ok: false, blocked: 'gpt_6_luna_not_selectable' };
  }
  const connections = snapshot.connections.filter(connection => connection?.provider_id === OPENAI_PROVIDER_ID
    && connection.storage === 'keychain');
  if (connections.length === 0) {
    return { ok: false, blocked: 'no_saved_openai_keychain_connection' };
  }
  if (connections.length !== 1) {
    return { ok: false, blocked: 'multiple_saved_openai_keychain_connections' };
  }
  const connection = connections[0];
  if (typeof connection.id !== 'string' || connection.id.length === 0 || connection.id.length > 128
      || !hasSelectableModel(connection.models)) {
    return { ok: false, blocked: 'saved_openai_keychain_connection_incomplete' };
  }
  return { ok: true, connectionId: connection.id };
}

/** The ordinary Main route can reuse a saved session only; no key or login route is supplied. */
export function savedOpenAiConfigureRequest() {
  return {
    provider_id: OPENAI_PROVIDER_ID,
    storage: 'keychain',
    purposes: [...REQUIRED_PURPOSES],
    saved_session_only: true,
  };
}

export function savedOpenAiConnectionReady(snapshot, connectionId) {
  const located = savedOpenAiConnection(snapshot);
  if (!located.ok || located.connectionId !== connectionId) return false;
  if (snapshot.busy === true) return false;
  const connection = snapshot.connections.find(item => item.id === connectionId);
  return connection?.available === true && hasExactPurposes(connection.purposes);
}

export function savedOpenAiSelectionReady(snapshot, connectionId) {
  return savedOpenAiConnectionReady(snapshot, connectionId)
    && snapshot.selected?.connection_id === connectionId
    && snapshot.selected.model === OPENAI_TASK_MODEL;
}

export function productOpenAiAuthorizationReady(status) {
  const route = status?.route;
  const providerIdentity = route?.provider_id;
  return status?.phase === 'authorized'
    && status.planning_available === true
    && status.credential_kind === 'openai_oauth'
    && status.storage === 'keychain'
    && hasExactPurposes(status.authorized_purposes)
    && route?.preset_id === OPENAI_ROUTE.preset_id
    && route.protocol === OPENAI_ROUTE.protocol
    && route.base_url === OPENAI_ROUTE.base_url
    && route.max_output_tokens === OPENAI_ROUTE.max_output_tokens
    && route.model === OPENAI_TASK_MODEL
    && providerIdentity !== null && typeof providerIdentity === 'object'
    && Object.keys(providerIdentity).length === 1
    && providerIdentity.open_ai_compatible?.name === OPENAI_PROVIDER_ID;
}

export function nativeConsentDriverArgs(action, auditKind) {
  if (action !== 'allow' && action !== 'cancel') throw new Error('Unsupported native consent action.');
  const helperKind = auditKind === 'fixture_window' ? 'window' : null;
  if (!helperKind) throw new Error('Unsupported native consent dialog kind.');
  return [action, helperKind];
}

export function summarizeProductModelAuthorization(status) {
  return {
    phase: typeof status?.phase === 'string' ? status.phase : 'unknown',
    planning_available: status?.planning_available === true,
    authorized_purposes: Array.isArray(status?.authorized_purposes)
      ? status.authorized_purposes.filter(purpose => typeof purpose === 'string') : [],
    credential_kind: status?.credential_kind === 'openai_oauth' || status?.credential_kind === 'api_key'
      ? status.credential_kind : null,
    storage: typeof status?.storage === 'string' ? status.storage : null,
    model: typeof status?.route?.model === 'string' ? status.route.model : null,
  };
}
