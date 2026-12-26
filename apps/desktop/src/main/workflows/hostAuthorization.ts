import type { BrowserPageProfile, NativeAuthorization, ScopedTaskRequest, UiProjection } from '@computer-use/desktop-api';

/** A closed Main-owned fixture profile grants no access to a user's browser or native windows. */
export function requireScopedWorkflowEnvironment(
  projection: UiProjection | null,
  authorization: NativeAuthorization,
  browserProfile: BrowserPageProfile | null,
  request: ScopedTaskRequest,
): void {
  if (projection?.mode !== 'execute') throw new Error('Select Execute before running this workflow.');
  if (browserProfile !== null) {
    const capabilities = projection.capabilities;
    const target = request.allowed_scope.targets[0];
    const label = browserProfile.kind === 'fixture_text_input' ? 'Text entry' : 'Background option';
    if (capabilities?.backend !== 'headless_browser' || capabilities.execution_domain !== 'headless_browser'
      || capabilities.input !== 'available'
      || !capabilities.domains.some(domain => domain.domain === 'headless_browser' && domain.state === 'available'
        && domain.actions.some(action => action === 'headless_browser_action'))
      || !['Browser fixture', 'browser.fixture'].includes(request.allowed_scope.application)
      || request.allowed_scope.targets.length !== 1 || !target || target.control !== label
      || target.group != null || target.form != null || target.disambiguator != null
      || request.allowed_scope.no_unrelated_controls !== true) {
      throw new Error('The workflow scope does not match the current fixed browser profile.');
    }
    return;
  }
  if (authorization.phase !== 'authorized' || !authorization.authorized
    || !['foreground_native', 'background_ax'].includes(authorization.authorized_domain ?? '')) {
    throw new Error('Authorize the current native window before running this workflow.');
  }
}
