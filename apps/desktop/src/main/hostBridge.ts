import type { TaskJournal } from './taskJournal.js';
import type { ProviderSettingsSnapshot, ConfigureProviderRequest, TaskModelSelection } from '@computer-use/desktop-api';
import type { ProviderSettings } from './providerSettings.js';
import type { OperatorCommand, RunMode, UiProjection, ObservationImage, NativeAuthorization, ModelAuthorizationStatus, ModelAuthorizationRequest, OpenAiLoginRequest, ModelPurpose, OwnedDocumentStatus, ScopedTaskRequest } from '@computer-use/desktop-api';

import type { StopBridge } from './stopBridge.js';

type CreateFrozenTaskCommand = Extract<OperatorCommand, { command: 'create_frozen_task' }>;
type CreateFrozenRowTaskCommand = Extract<OperatorCommand, { command: 'create_frozen_row_task' }>;
type CreateFrozenRowEditTaskCommand = Extract<OperatorCommand, { command: 'create_frozen_row_edit_task' }>;
type CreateFrozenModalTaskCommand = Extract<OperatorCommand, { command: 'create_frozen_modal_task' }>;
type CreateFrozenOwnedDocumentTaskCommand = Extract<OperatorCommand, { command: 'create_frozen_owned_document_task' }>;

/** What the bridge needs of the link to cu-host. */
export interface HostLink {
  operator(command: OperatorCommand): void | Promise<void | UiProjection>;
  readonly projection: UiProjection | null;
  image?(frameId: string): ObservationImage | null;
}

export interface NativeControl {
  readonly authorization: NativeAuthorization;
  authorizeNativeWindow(snapshotId: string): Promise<void>;
  refreshNativeObservation(): Promise<void>;
  revokeNativeWindow(): Promise<void>;
  /** Installs the frozen LIST-04 Source-only popup ceiling before Host admission. */
  prepareFrozenRowEditTask?(command: CreateFrozenRowEditTaskCommand): Promise<void>;
  /** Installs the frozen LIST-01 Source-only navigation census before Host admission. */
  prepareFrozenRowRevisitTask?(command: CreateFrozenRowTaskCommand): Promise<void>;
  /** Installs the fixed-parent MODAL Source scope before its explicit Host admission. */
  prepareFrozenModalObservation?(command: CreateFrozenModalTaskCommand): Promise<void>;
  /** Main-only path to admit one prepared MODAL command; generic operator stays closed. */
  submitFrozenModalTask?(command: CreateFrozenModalTaskCommand): Promise<UiProjection>;
  /** Prepares one frozen TextEdit untitled owner, then admits its typed first-save Root. */
  prepareFrozenOwnedDocumentTask?(command: CreateFrozenOwnedDocumentTaskCommand): Promise<void>;
  submitFrozenOwnedDocumentTask?(command: CreateFrozenOwnedDocumentTaskCommand): Promise<UiProjection>;
  /** Optional so existing observe-only controls and test doubles remain valid. */
  readonly ownedDocumentStatus?: OwnedDocumentStatus;
  createOwnedDocument?(): Promise<void>;
  authorizeOwnedDocumentEdit?(): Promise<void>;
  authorizeOwnedDocumentSave?(): Promise<void>;
  revisitOwnedDocument?(): Promise<void>;
}
export interface ModelControl {
  /** Main-only vault source identity; never renderer supplied. */
  readonly providerConnectionId?: string | null;
  readonly authorization: ModelAuthorizationStatus;
  authorize(request: ModelAuthorizationRequest): Promise<void>;
  authorizeOpenAiLogin(request: OpenAiLoginRequest): Promise<void>;
  authorizeSaved(id: string, purposes: ModelPurpose[]): Promise<void>;
  revoke(): Promise<void>;
  forgetSaved(id: string): Promise<void>;
}

/**
 * The operator's commands, as calls. It builds them; it does not decide
 * anything about the task, and the stop button goes through the stop bridge so
 * that it reaches the device first.
 */
export class HostBridge {
  private frozenRowSubmission = false;
  private frozenModalSubmission = false;
  private frozenOwnedDocumentSubmission = false;

  constructor(
    private readonly host: HostLink,
    private readonly stop: StopBridge,
    private readonly native?: NativeControl,
    private readonly currentPresentation: () => 'console' | 'indicator' = () => 'console',
    private readonly models?: ModelControl,
    private readonly selectBrowserPageProfile?: (kind?: 'text') => Promise<void>,
    private readonly providers?: ProviderSettings,
    private readonly taskJournal?: TaskJournal,
  ) {}

  /** Starts only Main's fixed local browser fixture; renderer input never names a profile or path. */
  selectFixtureBrowserProfile(): Promise<void> {
    if (!this.selectBrowserPageProfile) throw new Error('The fixture browser profile is unavailable.');
    const model = this.models?.authorization;
    if (!model || model.phase !== 'not_configured' || model.authorized_purposes.length !== 0) {
      throw new Error('Revoke the model connection before selecting the fixture browser profile.');
    }
    return this.selectBrowserPageProfile();
  }

  selectFixtureBrowserTextProfile(): Promise<void> {
    if (!this.selectBrowserPageProfile) throw new Error('The fixture browser profile is unavailable.');
    const model = this.models?.authorization;
    if (!model || model.phase !== 'not_configured' || model.authorized_purposes.length !== 0) {
      throw new Error('Revoke the model connection before selecting the fixture browser profile.');
    }
    return this.selectBrowserPageProfile('text');
  }

  requireTaskModel(): void {
    if (!this.providers) throw new Error('Provider settings are unavailable.');
    const settings = this.providers.snapshot;
    if (settings.connections.length === 0) {
      const demo = this.models?.authorization;
      if (settings.busy || settings.reason || demo?.phase !== 'not_configured' || demo.route !== null
        || demo.credential_kind !== null || !demo.planning_available) {
        throw new Error('Choose a connected provider and task model before starting a task.');
      }
      return;
    }
    const selection = settings.selected;
    const connection = selection && settings.connections.find((item) => item.id === selection.connection_id && item.available);
    const provider = connection && settings.providers.find((item) => item.id === connection.provider_id);
    const actual = this.models?.authorization;
    const expected = provider && selection ? { ...provider.route, model: selection.model } : null;
    if (settings.busy || !connection || this.models?.providerConnectionId !== connection.id || !expected || actual?.phase !== 'authorized' || !actual.route
      || !actual.planning_available || !actual.authorized_purposes.includes('s2_planning')
      || !connection.purposes.includes('s2_planning') || !connection.models.some((model) => model.id === selection?.model && model.selectable)
      || actual.storage !== connection.storage
      || actual.credential_kind !== (provider?.auth === 'openai_oauth' ? 'openai_oauth' : 'api_key')
      || actual.route.model !== expected.model || actual.route.protocol !== expected.protocol
      || actual.route.base_url !== expected.base_url || actual.route.preset_id !== expected.preset_id
      || actual.route.max_output_tokens !== expected.max_output_tokens
      || JSON.stringify(actual.route.provider_id) !== JSON.stringify(expected.provider_id)) {
      throw new Error('Choose a connected provider and task model before starting a task.');
    }
  }
  createTask(text: string): void | Promise<void | UiProjection> {
    this.requireTaskModel();
    return this.submitTask(text, () => this.host.operator({ command: 'create_task', text }));
  }

  createScopedTask(request: ScopedTaskRequest): void | Promise<void | UiProjection> {
    this.requireTaskModel();
    return this.submitTask(request.objective, () => this.host.operator({ command: 'create_scoped_task', objective: request.objective, allowed_scope: request.allowed_scope }));
  }

  /** Main-owned workflow admission; retains the exact correlated Host acknowledgement after journaling. */
  async createScopedTaskAdmission(request: ScopedTaskRequest): Promise<UiProjection> {
    this.requireTaskModel();
    let admitted: UiProjection | undefined;
    await this.submitTask(request.objective, async () => {
      const result = await this.host.operator({ command: 'create_scoped_task', objective: request.objective, allowed_scope: request.allowed_scope });
      if (!result?.root) throw new Error('Host task admission was not confirmed.');
      admitted = result;
      return result;
    });
    if (!admitted) throw new Error('Host task admission was not confirmed.');
    return admitted;
  }

  createFrozenTask(command: CreateFrozenTaskCommand): void | Promise<void | UiProjection> {
    this.requireTaskModel();
    return this.submitTask(command.objective, () => this.host.operator(command));
  }

  async createFrozenRowTask(command: CreateFrozenRowTaskCommand): Promise<void | UiProjection> {
    this.requireTaskModel();
    if (command.profile.task_id !== 'LIST-01') {
      return this.submitTask(command.objective, () => this.host.operator(command));
    }
    if (!this.native?.prepareFrozenRowRevisitTask) {
      throw new Error('The LIST-01 native Source scope is unavailable.');
    }
    if (this.frozenRowSubmission) {
      throw new Error('A LIST task admission is already in progress.');
    }
    this.frozenRowSubmission = true;
    try {
      await this.native.prepareFrozenRowRevisitTask(command);
      this.requireTaskModel();
      let authorization = this.native.authorization;
      const candidate = authorization.candidate;
      const alreadyGranted = authorization.phase === 'authorized'
        && authorization.authorized_domain === 'foreground_native'
        && authorization.authorized !== null && candidate !== null
        && authorization.authorized.app === candidate.app
        && authorization.authorized.pid === candidate.pid
        && authorization.authorized.window_id === candidate.window_id;
      if (!alreadyGranted) {
        if (authorization.phase !== 'observing' || !authorization.can_authorize || !candidate) {
          throw new Error('A fresh Interaction Fixture window observation is required before starting LIST-01.');
        }
        await this.native.authorizeNativeWindow(candidate.snapshot_id);
        authorization = this.native.authorization;
      }
      const currentCandidate = authorization.candidate;
      if (authorization.phase !== 'authorized' || authorization.authorized_domain !== 'foreground_native'
        || !authorization.authorized || !currentCandidate
        || authorization.authorized.app !== currentCandidate.app
        || authorization.authorized.pid !== currentCandidate.pid
        || authorization.authorized.window_id !== currentCandidate.window_id) {
        throw new Error('The Interaction Fixture window was not authorized; the LIST-01 task was not created.');
      }
      this.requireTaskModel();
      return await this.submitTask(command.objective, () => this.host.operator(command));
    } finally {
      this.frozenRowSubmission = false;
    }
  }

  async createFrozenRowEditTask(command: CreateFrozenRowEditTaskCommand): Promise<void | UiProjection> {
    this.requireTaskModel();
    if (!this.native?.prepareFrozenRowEditTask) {
      throw new Error('The LIST-04 native Source scope is unavailable.');
    }
    if (this.frozenRowSubmission) {
      throw new Error('A LIST-04 task admission is already in progress.');
    }
    this.frozenRowSubmission = true;
    try {
      await this.native.prepareFrozenRowEditTask(command);
      this.requireTaskModel();
      const candidate = this.native.authorization.candidate;
      if (this.native.authorization.phase !== 'observing' || !this.native.authorization.can_authorize || !candidate) {
        throw new Error('A fresh Interaction Fixture window observation is required before starting LIST-04.');
      }
      await this.native.authorizeNativeWindow(candidate.snapshot_id);
      const authorized = this.native.authorization;
      if (authorized.phase !== 'authorized' || authorized.authorized_domain !== 'foreground_native' || !authorized.authorized
        || authorized.authorized.app !== candidate.app || authorized.authorized.pid !== candidate.pid
        || authorized.authorized.window_id !== candidate.window_id) {
        throw new Error('The Interaction Fixture window was not authorized; the LIST-04 task was not created.');
      }
      // Provider selection or authorization may change while Source restarts.
      this.requireTaskModel();
      return await this.submitTask(command.objective, () => this.host.operator(command));
    } finally {
      this.frozenRowSubmission = false;
    }
  }

  async createFrozenModalTask(command: CreateFrozenModalTaskCommand): Promise<void | UiProjection> {
    this.requireTaskModel();
    const native = this.native;
    if (!native?.prepareFrozenModalObservation || !native.submitFrozenModalTask) {
      throw new Error('The MODAL native Source scope is unavailable.');
    }
    if (this.frozenModalSubmission) throw new Error('A MODAL task admission is already in progress.');
    this.frozenModalSubmission = true;
    try {
      await native.prepareFrozenModalObservation(command);
      this.requireTaskModel();
      let authorization = native.authorization;
      const candidate = authorization.candidate;
      const alreadyGranted = authorization.phase === 'authorized'
        && authorization.authorized_domain === 'foreground_native'
        && authorization.authorized !== null && candidate !== null
        && authorization.authorized.app === candidate.app
        && authorization.authorized.pid === candidate.pid
        && authorization.authorized.window_id === candidate.window_id;
      if (!alreadyGranted) {
        if (authorization.phase !== 'observing' || !authorization.can_authorize || !candidate) {
          throw new Error('A fresh Interaction Fixture parent-window observation is required before starting MODAL.');
        }
        await native.authorizeNativeWindow(candidate.snapshot_id);
        authorization = native.authorization;
      }
      const currentCandidate = authorization.candidate;
      if (authorization.phase !== 'authorized' || authorization.authorized_domain !== 'foreground_native'
        || !authorization.authorized || !currentCandidate
        || authorization.authorized.app !== currentCandidate.app
        || authorization.authorized.pid !== currentCandidate.pid
        || authorization.authorized.window_id !== currentCandidate.window_id) {
        throw new Error('The Interaction Fixture parent window was not authorized; the MODAL task was not created.');
      }
      // Model identity is rechecked after Source replacement and native consent.
      this.requireTaskModel();
      return await this.submitTask(command.objective, () => native.submitFrozenModalTask!(command));
    } finally {
      this.frozenModalSubmission = false;
    }
  }

  async createFrozenOwnedDocumentTask(command: CreateFrozenOwnedDocumentTaskCommand): Promise<void | UiProjection> {
    this.requireTaskModel();
    const native = this.native;
    if (!native?.prepareFrozenOwnedDocumentTask || !native.submitFrozenOwnedDocumentTask) {
      throw new Error('The frozen TextEdit first-save session is unavailable.');
    }
    if (this.frozenOwnedDocumentSubmission) throw new Error('A TextEdit first-save task admission is already in progress.');
    this.frozenOwnedDocumentSubmission = true;
    try {
      await native.prepareFrozenOwnedDocumentTask(command);
      this.requireTaskModel();
      return await this.submitTask(command.objective, () => native.submitFrozenOwnedDocumentTask!(command));
    } finally {
      this.frozenOwnedDocumentSubmission = false;
    }
  }

  private submitTask(objective: string, dispatch: () => void | Promise<void | UiProjection>): void | Promise<void | UiProjection> {
    return this.taskJournal ? this.taskJournal.submit(objective, this.host.projection, this.providers?.snapshot, dispatch) : dispatch();
  }

  confirm(confirmationId: string, approved: boolean): void {
    this.host.operator({ command: 'confirm_goal', confirmation_id: confirmationId, approved });
  }

  pause(rootTaskId: string): void {
    this.host.operator({ command: 'pause_task', root_task_id: rootTaskId });
  }

  resume(rootTaskId: string): void {
    this.host.operator({ command: 'resume_task', root_task_id: rootTaskId });
  }

  setMode(mode: RunMode): void | Promise<void | UiProjection> {
    return this.host.operator({ command: 'set_mode', mode });
  }

  pressStop(): void {
    this.stop.press('operator_button');
  }

  image(frameId: string): ObservationImage | null { return this.host.image?.(frameId) ?? null; }

  snapshot(): UiProjection | null {
    return this.host.projection;
  }

  nativeAuthorization(): NativeAuthorization {
    return this.native?.authorization ?? { phase: 'not_native', candidate: null, authorized: null, can_authorize: false,
      candidate_domain: null, authorized_domain: null, can_refresh_observation: false, reason: null };
  }

  presentation(): 'console' | 'indicator' { return this.currentPresentation(); }
  authorizeNativeWindow(snapshotId: string): Promise<void> {
    if (!this.native) throw new Error('Native observation is not configured.');
    return this.native.authorizeNativeWindow(snapshotId);
  }
  refreshNativeObservation(): Promise<void> {
    if (!this.native) throw new Error('Native observation is not configured.');
    if (!this.native.authorization.can_refresh_observation) throw new Error('Native observation cannot be refreshed now.');
    return this.native.refreshNativeObservation();
  }
  revokeNativeWindow(): Promise<void> {
    if (!this.native) throw new Error('Native observation is not configured.');
    return this.native.revokeNativeWindow();
  }
  providerSettings(): ProviderSettingsSnapshot {
    return this.providers?.snapshot ?? { providers: [], connections: [], selected: null, keychain_available: false, busy: false, can_configure: false, reason: 'Provider settings are unavailable.' };
  }
  configureProvider(request: ConfigureProviderRequest): Promise<void> {
    if (!this.providers) throw new Error('Provider settings are unavailable.');
    return this.providers.configure(request);
  }
  refreshProviderModels(id: string): Promise<void> {
    if (!this.providers) throw new Error('Provider settings are unavailable.');
    return this.providers.refresh(id);
  }
  removeProvider(id: string): Promise<void> {
    if (!this.providers) throw new Error('Provider settings are unavailable.');
    return this.providers.remove(id);
  }
  selectTaskModel(selection: TaskModelSelection): Promise<void> {
    if (!this.providers) throw new Error('Provider settings are unavailable.');
    return this.providers.select(selection);
  }
  modelAuthorization(): ModelAuthorizationStatus {
    return this.models?.authorization ?? { phase: 'not_configured', route: null, credential_kind: null, storage: null, authorized_purposes: [], can_authorize: false, can_save: false, planning_available: false, saved: [], reason: null };
  }
  authorizeModel(request: ModelAuthorizationRequest): Promise<void> {
    if (!this.models) throw new Error('Model configuration is unavailable.');
    return this.models.authorize(request);
  }
  authorizeOpenAiLogin(request: OpenAiLoginRequest): Promise<void> {
    if (!this.providers) throw new Error('Provider settings are unavailable.');
    const provider = this.providers.snapshot.providers.find((item) => item.auth === 'openai_oauth');
    if (!provider || !provider.models.some((item) => item.id === request.model && item.selectable)) {
      throw new Error('The requested OpenAI account model is unavailable.');
    }
    return this.providers.configure({
      provider_id: provider.id,
      storage: 'keychain',
      purposes: [...request.purposes],
      reauthenticate: true,
    });
  }
  authorizeSavedModel(id: string, purposes: ModelPurpose[]): Promise<void> {
    if (!this.models) throw new Error('Model configuration is unavailable.'); return this.models.authorizeSaved(id, purposes);
  }
  revokeModel(): Promise<void> {
    if (!this.models) throw new Error('Model configuration is unavailable.'); return this.models.revoke();
  }
  forgetSavedModel(id: string): Promise<void> {
    if (!this.models) throw new Error('Model configuration is unavailable.'); return this.models.forgetSaved(id);
  }

  ownedDocumentStatus(): OwnedDocumentStatus {
    return this.native?.ownedDocumentStatus ?? {
      phase: 'not_created', can_create: false, can_authorize_edit: false,
      can_authorize_save: false, can_revisit: false,
      reason: 'Temporary TextEdit documents are unavailable in this session.',
    };
  }

  createOwnedDocument(): Promise<void> {
    if (!this.native?.createOwnedDocument) throw new Error('Temporary TextEdit documents are unavailable.');
    if (!this.ownedDocumentStatus().can_create) throw new Error('A temporary TextEdit document cannot be created now.');
    return this.native.createOwnedDocument();
  }

  authorizeOwnedDocumentEdit(): Promise<void> {
    if (!this.native?.authorizeOwnedDocumentEdit) throw new Error('Temporary TextEdit editing is unavailable.');
    if (!this.ownedDocumentStatus().can_authorize_edit) throw new Error('Temporary TextEdit editing cannot be authorized now.');
    return this.native.authorizeOwnedDocumentEdit();
  }

  authorizeOwnedDocumentSave(): Promise<void> {
    if (!this.native?.authorizeOwnedDocumentSave) throw new Error('Temporary TextEdit Save is unavailable.');
    if (!this.ownedDocumentStatus().can_authorize_save) throw new Error('Temporary TextEdit Save cannot be authorized now.');
    return this.native.authorizeOwnedDocumentSave();
  }

  revisitOwnedDocument(): Promise<void> {
    if (!this.native?.revisitOwnedDocument) throw new Error('Temporary TextEdit verification is unavailable.');
    if (!this.ownedDocumentStatus().can_revisit) throw new Error('The temporary TextEdit document cannot be reopened now.');
    return this.native.revisitOwnedDocument();
  }
}
