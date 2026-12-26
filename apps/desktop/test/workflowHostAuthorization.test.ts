import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserPageProfile, NativeAuthorization, ScopedTaskRequest, UiProjection } from '@computer-use/desktop-api';
import { requireScopedWorkflowEnvironment } from '../src/main/workflows/hostAuthorization.js';

const authorization: NativeAuthorization = { phase: 'not_native', candidate: null, candidate_domain: null,
  authorized: null, authorized_domain: null, can_authorize: false, can_refresh_observation: false, reason: null };
const projection: UiProjection = { revision: 1, mode: 'execute', root: null, pending_confirmation: null,
  timeline: [], observation: null, cleanup: 'not_needed', stop_status: 'not_stopped', capabilities: {
    backend: 'headless_browser', execution_domain: 'headless_browser', input: 'available', human_input: 'unavailable',
    hit_test: 'unavailable', policy: 'atomic_only', max_uninterruptible_ms: 100,
    domains: [{ domain: 'foreground_native', state: 'unavailable', actions: [] },
      { domain: 'background_ax', state: 'unavailable', actions: [] },
      { domain: 'headless_browser', state: 'available', actions: ['headless_browser_action'] },
      { domain: 'app_integration', state: 'unavailable', actions: [] },
      { domain: 'simulated', state: 'unavailable', actions: [] }],
    identity: { session_epoch: 1, surface: { id: 'browser', epoch: 1 }, clock_domain: 'browser/1', dependencies: {} },
  } };
const profile: BrowserPageProfile = { kind: 'fixture_text_input' };
const request: ScopedTaskRequest = { objective: 'Set browser fixture text entry to: task output',
  allowed_scope: { application: 'Browser fixture', targets: [{ control: 'Text entry' }], no_unrelated_controls: true } };

test('fixed browser workflow uses its current closed profile without requesting native focus', () => {
  assert.doesNotThrow(() => requireScopedWorkflowEnvironment(projection, authorization, profile, request));
  assert.throws(() => requireScopedWorkflowEnvironment(projection, authorization, null, request), /Authorize/);
});

test('browser workflow rejects another profile, application, context, or unavailable input domain', () => {
  const invoke = (view = projection, selected: BrowserPageProfile = profile, scoped = request) =>
    requireScopedWorkflowEnvironment(view, authorization, selected, scoped);
  assert.throws(() => invoke(projection, { kind: 'fixture_background_option' }), /scope/);
  for (const target of [{ control: 'Other' }, { control: 'Text entry', form: 'Account' },
    { control: 'Text entry', group: 'Other' }, { control: 'Text entry', disambiguator: 'Other' }]) {
    assert.throws(() => invoke(projection, profile, { ...request, allowed_scope: { ...request.allowed_scope, targets: [target] } }), /scope/);
  }
  assert.throws(() => invoke(projection, profile, { ...request,
    allowed_scope: { ...request.allowed_scope, application: 'Safari' } }), /scope/);
  assert.throws(() => invoke({ ...projection, mode: 'observe' }), /Execute/);
  assert.throws(() => invoke({ ...projection, capabilities: { ...projection.capabilities!, input: 'unavailable' } }), /scope/);
  const domains = structuredClone(projection.capabilities!.domains);
  domains[2] = { domain: 'headless_browser', state: 'unavailable', actions: [] };
  assert.throws(() => invoke({ ...projection, capabilities: { ...projection.capabilities!, domains } }), /scope/);
});
