import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import type { AllowedModalScope, NativeAuthorization, NativeWindowTarget, OperatorCommand, DecisionProposal, StopAck, StopScope, StopDisposition, StopSource, OwnedDocumentStatus, UiProjection,
  RowTableScope, ScopedWindowTarget, BackgroundWindowTarget, AllowedOwnedDocumentScope,
  OwnedFirstSaveScope, OwnedFirstSaveOneShotGrant,
  FrozenTaskProfile } from '@computer-use/desktop-api';

import { assertOwnedUntitledDocumentReadOnlyConfiguration, Supervisor, type SupervisorOptions, type SupervisorEvents } from './supervisor.js';
import { modalScopeForFrozenTask, rowPopupScopeForFrozenTask, rowRevisitScopeForFrozenTask, validateNativeTableScope } from './nativeSource.js';
import { authorizeOwnedDocumentSave, authorizeOwnedDocumentValueInput } from './ownedDocumentInput.js';
import { activateOwnedDocumentForObservation, encodeOwnedDocumentSourceBootstrap,
  type FrozenTextEditTaskId, type OwnedDocumentLaunchRunner, type OwnedDocumentRegistration,
  type OwnedUntitledDocumentRegistration, OwnedFirstSaveAuthorization,
  type OwnedFirstSavePromotionResult } from './ownedDocumentLaunch.js';
import { type OwnedFirstSaveHostMessage, type OwnedFirstSaveMainReply } from './ownedFirstSaveControl.js';
import { OWNED_FIRST_SAVE_STAGES, type OwnedFirstSaveCompletedReceipt, type OwnedFirstSavePromotionChallenge,
  type OwnedFirstSaveReceiptChain, validateOwnedFirstSaveReceiptChain } from './ownedDocumentBootstrap.js';
import { OWNED_FIRST_SAVE_HANDOFF_BUDGET_MS, ownedFirstSaveHandoffDeadline } from './ownedFirstSaveHandoffBudget.js';
import { type OwnedFirstSaveRootRevisitResult, type OwnedRevisitChallenge, validateOwnedRevisitChallenge } from './ownedRevisitTypes.js';

type Pipeline = { readonly hostDatabasePath?: string; readonly stopAtDeviceAndWait?: Supervisor['stopAtDeviceAndWait'] }
  & Pick<Supervisor, 'projection' | 'clockOriginUnixMs' | 'image' | 'operator' | 'stopAtDevice' | 'sendDecisionProposal' | 'shutdown'> & {
  revisitOwnedRoot?: () => Promise<OwnedDocumentRegistration>;
  submitFrozenOwnedDocumentTask?: (command: CreateFrozenOwnedDocumentTaskCommand) => Promise<UiProjection>;
  handoffOwnedFirstSave?: (registration: OwnedDocumentRegistration, deviceToken: string, sourceToken: string,
    signal: AbortSignal, deadlineAtMs: number,
    root: Pick<OwnedFirstSaveScope, 'root_task_id' | 'task_revision' | 'root_epoch'>) => Promise<void>;
  revisitFirstSaveOwnedRoot?: (challenge: OwnedRevisitChallenge, signal: AbortSignal,
    root: Pick<OwnedFirstSaveScope, 'root_task_id' | 'task_revision' | 'root_epoch'>,
    oldSourceNamespace: string) => Promise<OwnedFirstSaveRootRevisitResult>;
  on<K extends keyof SupervisorEvents>(event: K, listener: (...args: SupervisorEvents[K]) => void): unknown;
  off<K extends keyof SupervisorEvents>(event: K, listener: (...args: SupervisorEvents[K]) => void): unknown;
};
type CreateFrozenRowEditTaskCommand = Extract<OperatorCommand, { command: 'create_frozen_row_edit_task' }>;
type CreateFrozenRowTaskCommand = Extract<OperatorCommand, { command: 'create_frozen_row_task' }>;
type CreateFrozenModalTaskCommand = Extract<OperatorCommand, { command: 'create_frozen_modal_task' }>;
type CreateFrozenOwnedDocumentTaskCommand = Extract<OperatorCommand, { command: 'create_frozen_owned_document_task' }>;
export interface OwnedDocumentSessionServices {
  createRunner: () => OwnedDocumentLaunchRunner;
  createFrozenUntitledRunner?: (taskId: FrozenTextEditTaskId) => OwnedDocumentLaunchRunner;
  confirmEdit: (signal: AbortSignal) => Promise<boolean>;
  confirmSave: (signal: AbortSignal) => Promise<boolean>;
  canPlan: () => boolean;
}

type OwnedRootAnchor = { root_task_id: string; task_revision: number; root_epoch: number; saved_at_ms: number };
type RootIdentity = Omit<OwnedRootAnchor, 'saved_at_ms'>;
type FirstSaveRootRevisitAnchor = {
  readonly scope: OwnedFirstSaveScope;
  readonly finalReceipt: OwnedFirstSaveCompletedReceipt;
  readonly receiptChain: OwnedFirstSaveReceiptChain;
  /** Source namespace and clock from the original untitled first-save proof. */
  readonly firstSaveSourceNamespace: string;
  readonly firstSaveClockDomain: string;
  readonly registration: OwnedDocumentRegistration;
  readonly registrationInfo: OwnedFirstSavePromotionResult['completion']['registration'];
  /** Clock domain for the promoted, file-backed observer at handoffSessionEpoch. */
  readonly handoffClockDomain: string;
  readonly handoffSessionEpoch: number;
};
type PendingFirstSaveRootRevisitAnchor = Omit<FirstSaveRootRevisitAnchor, 'handoffClockDomain' | 'handoffSessionEpoch'>;

const SOURCE_NAMESPACE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function nativeMacosWallClockDomain(sessionEpoch: number): string | null {
  return Number.isSafeInteger(sessionEpoch) && sessionEpoch > 0 ? `macos/${sessionEpoch}/wall` : null;
}

function isCanonicalSourceNamespace(value: unknown): value is string {
  return typeof value === 'string' && SOURCE_NAMESPACE_PATTERN.test(value);
}
type FrozenModalActivationAnchor = {
  root_task_id: string;
  task_revision: number;
  root_epoch: number;
  catalog_id: string;
  selector: string;
  task_id: string;
  seed: number;
  scope: AllowedModalScope;
  app: string;
  pid: number;
  window_id: string;
};
type ScopedConsentAnchor = {
  app: string;
  pid: number;
  windowId: string;
  framePoints: readonly [number, number, number, number];
  sourceWindowFrame: readonly [number, number, number, number];
  windowTitle: string;
  sourceSessionId: string;
  sessionEpoch: number;
  processStartSeconds: number;
  processStartMicros: number;
  tableScope: RowTableScope;
  rootIdentityHash: string;
  sourceSequence: number;
  sourceObservedMs: number;
};
type BackgroundConsentAnchor = {
  app: string;
  pid: number;
  windowId: string;
  framePoints: readonly [number, number, number, number];
  sourceWindowFrame: readonly [number, number, number, number];
  windowTitle: string | null;
  sourceSessionId: string;
  sessionEpoch: number;
  processStartSeconds: number;
  processStartMicros: number;
  targetContextHash: string;
  sourceSequence: number;
  sourceObservedMs: number;
};
type AuthorizationDomain = NonNullable<NativeAuthorization['candidate_domain']>;
type ConfirmNativeWindow = (target: NativeWindowTarget, domain: AuthorizationDomain) => Promise<boolean>;
type NativeCandidate = { target: NativeWindowTarget; scopedAnchor: ScopedConsentAnchor | null;
  backgroundAnchor: BackgroundConsentAnchor | null; domain: AuthorizationDomain };
type Events = SupervisorEvents & {
  nativeAuthorization: [NativeAuthorization];
  ownedDocumentStatus: [OwnedDocumentStatus];
  sessionChanged: [];
  controlStop: [];
};
const TERMINAL = new Set(['completed', 'failed', 'unverified', 'expired', 'cancelled']);
const REGISTERED = new Set(['com.lingxi.computer-user.guard-fixture', 'com.lingxi.computer-user.mvp-fixture', 'com.apple.TextEdit']);
const OWNED_SAVE_NOTE = 'the owned Save input completed; independent saved-file and root revisit evidence is still required';
const OWNED_DOCUMENT_BUNDLE = 'com.apple.TextEdit';
const POST_CONSENT_SOURCE_TIMEOUT_MS = 5_000;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!record(value)) throw new Error('invalid first-save JSON record');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function firstSaveScopeMatches(left: AllowedOwnedDocumentScope, right: AllowedOwnedDocumentScope): boolean {
  try { return canonicalJson(left) === canonicalJson(right); } catch { return false; }
}

function roundLikeRust(value: number): number {
  return value < 0 ? Math.ceil(value - 0.5) : Math.floor(value + 0.5);
}

function sameTableScope(left: RowTableScope, right: RowTableScope): boolean {
  return left.scroll_path.length === right.scroll_path.length
    && left.scroll_path.every((container, index) => container.role === right.scroll_path[index]?.role
      && container.label === right.scroll_path[index]?.label)
    && left.column_headers.length === right.column_headers.length
    && left.column_headers.every((header, index) => header === right.column_headers[index]);
}

/** Main owns consent and session replacement. A replacement always starts observing with fresh pipes. */
export class NativeSession extends EventEmitter<Events> {
  private pipeline: Pipeline | null = null;
  private detach: (() => void) | null = null;
  private phase: NativeAuthorization['phase'];
  private authorized: NativeWindowTarget | null = null;
  private authorizedDomain: NativeAuthorization['authorized_domain'] = null;
  private reason: string | null = null;
  private generation = 0;
  private closing = false;
  private change: Promise<void> | null = null;
  private ownedLifecycleTask: Promise<void> | null = null;
  private shutdownTask: Promise<void> | null = null;
  private configurationLocks = new Set<symbol>();
  private cleanupUnconfirmed = false;
  private ownedPhase: OwnedDocumentStatus['phase'];
  private ownedReason: string | null = null;
  private ownedRegistration: OwnedDocumentRegistration | null;
  private ownedRunner: OwnedDocumentLaunchRunner | null = null;
  private ownedEditApproved = false;
  private ownedSaveAuthorized = false;
  private ownedSaveAuthorizedAtMs = 0;
  private ownedSaveAnchor: OwnedRootAnchor | null = null;
  private ownedRevisitAnchor: OwnedRootAnchor | null = null;
  private ownedPromptRoot: RootIdentity | null = null;
  private ownedPromptActive = false;
  private ownedObservedRoot: RootIdentity | null = null;
  private ownedSaveNoteHighWaterAtMs = 0;
  private editPromptAbort: AbortController | null = null;
  private savePromptAbort: AbortController | null = null;
  private ownedActivationGeneration = 0;
  private ownedActivationPending = false;
  private modalActivationAnchor: FrozenModalActivationAnchor | null = null;
  private modalAdmissionGeneration = 0;
  private firstSaveRunner: OwnedDocumentLaunchRunner | null = null;
  private firstSaveUntitledRegistration: OwnedUntitledDocumentRegistration | null = null;
  private firstSaveProfile: FrozenTaskProfile | null = null;
  private firstSaveScope: AllowedOwnedDocumentScope | null = null;
  private firstSaveRequestedContents: string | null = null;
  private firstSaveFlow: OwnedFirstSaveAuthorization | null = null;
  private firstSaveClockDomain: string | null = null;
  private firstSaveAdmittedRoot: RootIdentity | null = null;
  private firstSavePromotion: (OwnedFirstSavePromotionResult & { deviceToken: string; sourceToken: string }) | null = null;
  private firstSavePendingRootRevisitAnchor: PendingFirstSaveRootRevisitAnchor | null = null;
  private firstSaveRootRevisitAnchor: FirstSaveRootRevisitAnchor | null = null;
  private firstSaveRootRevisitController: AbortController | null = null;
  private firstSaveRootRevisitGeneration = 0;
  private firstSaveHandoffReadOnly = false;
  private firstSaveHandoffController: AbortController | null = null;
  private firstSaveHandoffGeneration = 0;

  private constructor(
    private options: SupervisorOptions,
    private readonly confirm: ConfirmNativeWindow,
    private readonly start: (options: SupervisorOptions) => Promise<Pipeline>,
    private readonly now: () => number,
    private readonly ownedServices?: OwnedDocumentSessionServices,
  ) {
    super();
    this.phase = options.nativeSource ? 'observing' : 'not_native';
    this.ownedRegistration = options.ownedDocument ?? null;
    this.ownedPhase = this.ownedRegistration ? 'observing' : 'not_created';
    if (options.ownedUntitledDocument !== undefined) {
      this.ownedReason = 'Untitled TextEdit observation is read-only; owned-document actions are closed.';
    } else if (!ownedServices && !this.ownedRegistration) {
      this.ownedReason = 'Temporary TextEdit documents are unavailable in this session.';
    }
  }

  static async start(
    options: SupervisorOptions,
    confirm: ConfirmNativeWindow,
    start: (options: SupervisorOptions) => Promise<Pipeline> = (options) => Supervisor.start(options),
    now: () => number = Date.now,
    ownedServices?: OwnedDocumentSessionServices,
  ): Promise<NativeSession> {
    assertOwnedUntitledDocumentReadOnlyConfiguration(options);
    if (options.nativeSource?.authorizedWindowId !== undefined
      && options.nativeSource.sourceReadWindowId !== undefined
      && options.nativeSource.authorizedWindowId !== options.nativeSource.sourceReadWindowId) {
      throw new Error('Source read and authorized windows must match');
    }
    const configuredModal = options.nativeSource?.modalScope !== undefined
      || options.nativeSource?.modalParentWindowId !== undefined;
    if (configuredModal) {
      const native = options.nativeSource!;
      const fixedParent = native.sourceReadWindowId ?? native.authorizedWindowId;
      if (native.modalScope === undefined || native.modalParentWindowId === undefined
        || fixedParent === undefined || fixedParent !== native.modalParentWindowId
        || options.ownedDocument !== undefined || native.referencePlanner === true) {
        throw new Error('MODAL observation requires its configured parent to match a trusted fixed Source or authorized window.');
      }
    }
    // Even trusted startup options cannot persist consent across product launches.
    const initialNativeSource = options.nativeSource ? { ...options.nativeSource, authorizedWindowId: undefined,
      authorizedProcessIdentity: undefined } : undefined;
    if (initialNativeSource) delete initialNativeSource.authorizedBackgroundWindowId;
    if (initialNativeSource?.modalScope !== undefined) {
      // Retain the already-fixed parent as a read-only constraint after
      // stripping any prior input authorization from this new session.
      initialNativeSource.sourceReadWindowId = initialNativeSource.modalParentWindowId;
    }
    const initial = { ...options, modelAuthorization: undefined, ownedDocumentValueAuthorization: undefined,
      ownedDocumentSaveAuthorization: undefined,
      ownedDocumentReferencePlanner: undefined, ownedDocumentRootRevisit: undefined, mode: 'observe' as const,
      ...(initialNativeSource ? { nativeSource: initialNativeSource } : {}),
    };
    const session = new NativeSession(initial, confirm, start, now, ownedServices);
    session.connect(await start(initial));
    return session;
  }

  get projection() {
    const value = this.pipeline?.projection ?? null;
    return value && this.cleanupUnconfirmed ? { ...value, cleanup: 'unknown' as const } : value;
  }
  image(frameId: string) { return this.pipeline?.image(frameId) ?? null; }

  get ownedDocumentStatus(): OwnedDocumentStatus {
    const root = this.projection?.root;
    const activeRoot = !!root && !TERMINAL.has(root.state);
    const untitledObserver = this.options.ownedUntitledDocument !== undefined;
    const browserProfileActive = this.options.browserPageProfile !== undefined;
    const ownedBusy = ['creating', 'authorizing_edit', 'authorizing_save', 'revisiting'].includes(this.ownedPhase);
    const blocked = this.closing || this.configurationLocks.size > 0 || !this.pipeline || this.cleanupIsUnconfirmed()
      || ownedBusy || browserProfileActive || untitledObserver;
    const canCreate = !!this.ownedServices && !blocked && !activeRoot
      && (this.ownedPhase === 'not_created' || this.ownedPhase === 'completed');
    const canAuthorizeEdit = !!this.ownedServices && !!this.ownedRegistration && !blocked && !activeRoot
      && !this.ownedEditApproved && this.ownedPhase === 'observing';
    const canAuthorizeSave = !!this.ownedServices && !!this.ownedRegistration && this.ownedEditApproved
      && !this.ownedSaveAuthorized && !blocked && !activeRoot && this.ownedPhase === 'edit_authorized'
      && this.ownedServices.canPlan();
    const anchor = this.ownedSaveAnchor;
    const canRevisit = !!this.ownedRegistration && this.ownedSaveAuthorized && !blocked
      && !!anchor && !!root && this.sameRoot(root, anchor) && !TERMINAL.has(root.state)
      && typeof this.pipeline?.revisitOwnedRoot === 'function' && this.ownedPhase === 'save_authorized';
    const reason = this.ownedReason
      ?? (this.cleanupIsUnconfirmed() ? 'Input cleanup is unconfirmed; owned-document actions remain closed.'
        : untitledObserver ? 'Untitled TextEdit observation is read-only; owned-document actions are closed.'
        : browserProfileActive ? 'The fixture browser profile is active; owned-document actions are closed.'
        : this.ownedPhase === 'unavailable' ? 'The owned-document session is unavailable.'
          : !this.ownedServices && !this.ownedRegistration ? 'Temporary TextEdit documents are unavailable in this session.'
            : this.ownedRegistration && !this.ownedServices ? 'Owned-document lifecycle services are unavailable.'
              : this.ownedServices !== undefined && !this.ownedServices.canPlan() && this.ownedEditApproved
                ? 'Authorize an S2 planning model before saving or starting an owned-document task.'
                : activeRoot && !canRevisit ? 'Finish or stop the current task before changing owned-document permissions.' : null);
    return {
      phase: this.ownedPhase,
      can_create: canCreate,
      can_authorize_edit: canAuthorizeEdit,
      can_authorize_save: canAuthorizeSave,
      can_revisit: canRevisit,
      reason,
    };
  }

  private candidateEvidence(): NativeCandidate | null {
    const pipeline = this.pipeline;
    const observation = pipeline?.projection?.observation;
    const target = observation?.observed_target;
    const native = this.options.nativeSource;
    if (!pipeline || !native) return null;
    // Background TargetContext is an independent logical target, not a claim
    // about system focus. It can only enter through its dedicated projection
    // candidate; never fall back to foreground observed_target metadata.
    if (native.backgroundWindowId !== undefined) {
      return this.backgroundCandidate(pipeline, observation?.background_window_target ?? null);
    }
    if (native.tableScope !== undefined) return this.scopedCandidate(pipeline, observation?.scoped_window_target ?? null);
    if (!target || !REGISTERED.has(target.app) || target.app !== native.bundleId
      || (native.pid !== undefined && target.pid !== native.pid)
      || (native.sourceReadWindowId !== undefined && target.window_id !== native.sourceReadWindowId)
      || (native.modalParentWindowId !== undefined && target.window_id !== native.modalParentWindowId)
      || target.session_epoch !== pipeline.projection?.capabilities?.identity.session_epoch
      || !/^window-[1-9]\d*$/.test(target.window_id) || Number(target.window_id.slice(7)) > 0xffff_ffff
      || target.pid <= 0 || target.pid > 0x7fff_ffff
      || target.observed_ms > this.now() - pipeline.clockOriginUnixMs
      || target.valid_until_ms <= this.now() - pipeline.clockOriginUnixMs) return null;
    return { target: { snapshot_id: target.snapshot_id, app: target.app, pid: target.pid, window_id: target.window_id,
      window_title: target.window_title ?? null, contains_private_fields: target.contains_private_fields, frame_points: target.frame_points ?? null,
      expires_unix_ms: pipeline.clockOriginUnixMs + target.valid_until_ms }, scopedAnchor: null, backgroundAnchor: null,
      domain: 'foreground_native' };
  }

  private backgroundCandidate(pipeline: Pipeline, background: BackgroundWindowTarget | null): NativeCandidate | null {
    const native = this.options.nativeSource;
    if (!native || !background || typeof background !== 'object') return null;
    try {
      const { source, frame_points: framePoints } = background;
      if (!source || typeof source !== 'object' || !source.window || typeof source.window !== 'object') return null;
      const window = source.window;
      const frame = window.origin_window_frame;
      const process = window.process;
      const title = background.window_title ?? null;
      const now = this.now() - pipeline.clockOriginUnixMs;
      const validFrame = !!framePoints && framePoints.length === 4
        && framePoints.every((value) => Number.isSafeInteger(value))
        && !!frame && Number.isFinite(frame.x) && Number.isFinite(frame.y)
        && Number.isFinite(frame.width) && Number.isFinite(frame.height)
        && [frame.x, frame.y, frame.width, frame.height].every((value) => Math.abs(value) <= 100_000)
        && frame.width > 0 && frame.height > 0
        && framePoints[0] === roundLikeRust(frame.x) && framePoints[1] === roundLikeRust(frame.y)
        && framePoints[2] === roundLikeRust(frame.width) && framePoints[3] === roundLikeRust(frame.height)
        && framePoints[2] > 0 && framePoints[3] > 0;
      if (typeof background.snapshot_id !== 'string' || !background.snapshot_id.trim()
        || Buffer.byteLength(background.snapshot_id, 'utf8') > 256 || /[\u0000-\u001f\u007f-\u009f]/u.test(background.snapshot_id)
        || !REGISTERED.has(background.app) || background.app !== native.bundleId
        || pipeline.projection?.observation?.target_app !== background.app
        || native.pid === undefined || background.pid !== native.pid || process?.pid !== background.pid
        || background.window_id !== native.backgroundWindowId || window.origin_window_id !== background.window_id
        || !/^window-[1-9]\d*$/.test(background.window_id) || Number(background.window_id.slice(7)) > 0xffff_ffff
        || background.pid <= 0 || background.pid > 0x7fff_ffff
        || !Number.isSafeInteger(background.session_epoch) || background.session_epoch <= 0
        || background.session_epoch !== pipeline.projection?.capabilities?.identity.session_epoch
        || window.session_epoch !== background.session_epoch
        || !Number.isSafeInteger(background.structure_sequence) || background.structure_sequence <= 0
        || window.verified_source_sequence !== background.structure_sequence
        || !Number.isSafeInteger(background.observed_ms) || background.observed_ms < 0
        || window.verified_observed_ms !== background.observed_ms || background.observed_ms > now
        || !Number.isSafeInteger(background.valid_until_ms) || background.valid_until_ms <= now
        || background.valid_until_ms <= background.observed_ms
        || background.valid_until_ms - background.observed_ms > 2_000
        || typeof window.source_session_id !== 'string' || !window.source_session_id.trim()
        || Buffer.byteLength(window.source_session_id, 'utf8') > 256
        || /[\u0000-\u001f\u007f-\u009f]/u.test(window.source_session_id)
        || !Number.isSafeInteger(process?.start_seconds) || process.start_seconds <= 0
        || !Number.isSafeInteger(process?.start_micros) || process.start_micros < 0 || process.start_micros > 999_999
        || source.hidden?.state !== 'known' || source.hidden.value !== false
        || source.minimized?.state !== 'known' || source.minimized.value !== false
        || (title !== null && (typeof title !== 'string' || !title.trim() || Buffer.byteLength(title, 'utf8') > 4_096
          || /[\u0000-\u001f\u007f-\u009f]/u.test(title)) )
        || !/^tc1:[0-9a-f]{64}$/.test(source.target_context_hash)
        || !validFrame) return null;

      const anchor: BackgroundConsentAnchor = {
        app: background.app,
        pid: background.pid,
        windowId: background.window_id,
        framePoints: framePoints!,
        sourceWindowFrame: [frame.x, frame.y, frame.width, frame.height],
        windowTitle: title,
        sourceSessionId: window.source_session_id,
        sessionEpoch: window.session_epoch,
        processStartSeconds: process.start_seconds,
        processStartMicros: process.start_micros,
        targetContextHash: source.target_context_hash,
        sourceSequence: window.verified_source_sequence,
        sourceObservedMs: window.verified_observed_ms,
      };
      return { target: {
        snapshot_id: background.snapshot_id,
        app: background.app,
        pid: background.pid,
        window_id: background.window_id,
        window_title: title,
        frame_points: framePoints,
        contains_private_fields: false,
        expires_unix_ms: pipeline.clockOriginUnixMs + background.valid_until_ms,
      }, scopedAnchor: null, backgroundAnchor: anchor, domain: 'background_ax' };
    } catch {
      return null;
    }
  }

  private scopedCandidate(pipeline: Pipeline, scoped: ScopedWindowTarget | null): NativeCandidate | null {
    const native = this.options.nativeSource;
    if (!native || !scoped || !native.pid || !native.sourceReadWindowId || !native.tableScope) return null;
    const { target, source, table_scope: tableScope, root_identity_hash: rootIdentityHash } = scoped;
    if (!target || typeof target !== 'object' || !source || typeof source !== 'object'
      || !source.process || typeof source.process !== 'object'
      || !source.origin_window_frame || typeof source.origin_window_frame !== 'object') return null;
    const now = this.now() - pipeline.clockOriginUnixMs;
    let checkedScope: RowTableScope;
    let configuredScope: RowTableScope;
    try {
      checkedScope = validateNativeTableScope(tableScope);
      configuredScope = validateNativeTableScope(native.tableScope);
    }
    catch { return null; }
    const scopeMatches = sameTableScope(checkedScope, configuredScope);
    const windowFrame = source.origin_window_frame;
    const framePoints = target.frame_points;
    const validFrame = !!framePoints && framePoints.length === 4
      && framePoints.every((value) => Number.isSafeInteger(value))
      && Number.isFinite(windowFrame.x) && Number.isFinite(windowFrame.y)
      && Number.isFinite(windowFrame.width) && Number.isFinite(windowFrame.height)
      && windowFrame.width > 0 && windowFrame.height > 0
      && framePoints[0] === roundLikeRust(windowFrame.x) && framePoints[1] === roundLikeRust(windowFrame.y)
      && framePoints[2] > 0 && framePoints[3] > 0
      && framePoints[2] === roundLikeRust(windowFrame.width) && framePoints[3] === roundLikeRust(windowFrame.height);
    const title = target.window_title;
    if (typeof target.snapshot_id !== 'string' || !target.snapshot_id || target.snapshot_id.length > 256
      || !REGISTERED.has(target.app) || target.app !== native.bundleId || target.pid !== native.pid
      || source.process.pid !== target.pid || source.origin_window_id !== native.sourceReadWindowId
      || target.window_id !== native.sourceReadWindowId
      || !/^window-[1-9]\d*$/.test(target.window_id) || Number(target.window_id.slice(7)) > 0xffff_ffff
      || target.pid <= 0 || target.pid > 0x7fff_ffff
      || !Number.isSafeInteger(target.session_epoch) || target.session_epoch <= 0
      || target.session_epoch !== pipeline.projection?.capabilities?.identity.session_epoch
      || source.session_epoch !== target.session_epoch
      || source.verified_source_sequence !== target.structure_sequence
      || source.verified_observed_ms !== target.observed_ms
      || !Number.isSafeInteger(target.structure_sequence) || target.structure_sequence <= 0
      || !Number.isSafeInteger(target.observed_ms) || target.observed_ms < 0 || target.observed_ms > now
      || !Number.isSafeInteger(target.valid_until_ms) || target.valid_until_ms <= now
      || target.valid_until_ms <= target.observed_ms || target.valid_until_ms - target.observed_ms > 2_000
      || target.valid_until_ms - target.observed_ms <= 0
      || !Number.isSafeInteger(source.verified_source_sequence) || source.verified_source_sequence <= 0
      || !Number.isSafeInteger(source.verified_observed_ms) || source.verified_observed_ms < 0
      || typeof source.source_session_id !== 'string' || !source.source_session_id.trim()
      || Buffer.byteLength(source.source_session_id, 'utf8') > 256
      || /[\u0000-\u001f\u007f-\u009f]/u.test(source.source_session_id)
      || !Number.isSafeInteger(source.process.start_seconds) || source.process.start_seconds <= 0
      || !Number.isSafeInteger(source.process.start_micros) || source.process.start_micros < 0 || source.process.start_micros > 999_999
      || !validFrame || typeof title !== 'string' || !title.trim() || target.contains_private_fields
      || !scopeMatches || typeof rootIdentityHash !== 'string' || !/^[0-9a-f]{64}$/.test(rootIdentityHash)) return null;

    const anchor: ScopedConsentAnchor = {
      app: target.app,
      pid: target.pid,
      windowId: target.window_id,
      framePoints: framePoints!,
      sourceWindowFrame: [windowFrame.x, windowFrame.y, windowFrame.width, windowFrame.height],
      windowTitle: title,
      sourceSessionId: source.source_session_id,
      sessionEpoch: source.session_epoch,
      processStartSeconds: source.process.start_seconds,
      processStartMicros: source.process.start_micros,
      tableScope: checkedScope,
      rootIdentityHash,
      sourceSequence: source.verified_source_sequence,
      sourceObservedMs: source.verified_observed_ms,
    };
    return { target: { snapshot_id: target.snapshot_id, app: target.app, pid: target.pid, window_id: target.window_id,
      window_title: title, contains_private_fields: false, frame_points: framePoints,
      expires_unix_ms: pipeline.clockOriginUnixMs + target.valid_until_ms }, scopedAnchor: anchor, backgroundAnchor: null,
      domain: 'foreground_native' };
  }

  private sameScopedConsentAnchor(anchor: ScopedConsentAnchor, current: NativeCandidate | null): boolean {
    const next = current?.scopedAnchor;
    return !!next && next.app === anchor.app && next.pid === anchor.pid && next.windowId === anchor.windowId
      && next.windowTitle === anchor.windowTitle && next.framePoints.every((value, index) => value === anchor.framePoints[index])
      && next.sourceWindowFrame.every((value, index) => value === anchor.sourceWindowFrame[index])
      && next.sourceSessionId === anchor.sourceSessionId && next.sessionEpoch === anchor.sessionEpoch
      && next.processStartSeconds === anchor.processStartSeconds && next.processStartMicros === anchor.processStartMicros
      && sameTableScope(next.tableScope, anchor.tableScope)
      && next.rootIdentityHash === anchor.rootIdentityHash
      && next.sourceSequence >= anchor.sourceSequence && next.sourceObservedMs >= anchor.sourceObservedMs;
  }

  private sameBackgroundConsentAnchor(anchor: BackgroundConsentAnchor, current: NativeCandidate | null): boolean {
    const next = current?.backgroundAnchor;
    return !!next && next.app === anchor.app && next.pid === anchor.pid && next.windowId === anchor.windowId
      && next.windowTitle === anchor.windowTitle && next.framePoints.every((value, index) => value === anchor.framePoints[index])
      && next.sourceWindowFrame.every((value, index) => value === anchor.sourceWindowFrame[index])
      && next.sourceSessionId === anchor.sourceSessionId && next.sessionEpoch === anchor.sessionEpoch
      && next.processStartSeconds === anchor.processStartSeconds && next.processStartMicros === anchor.processStartMicros
      && next.targetContextHash === anchor.targetContextHash
      && next.sourceSequence >= anchor.sourceSequence && next.sourceObservedMs >= anchor.sourceObservedMs;
  }

  private sameConsentCandidate(anchor: NativeCandidate, current: NativeCandidate | null): boolean {
    if (!current || current.domain !== anchor.domain) return false;
    if (anchor.backgroundAnchor) return this.sameBackgroundConsentAnchor(anchor.backgroundAnchor, current);
    if (anchor.scopedAnchor) return this.sameScopedConsentAnchor(anchor.scopedAnchor, current);
    const expected = anchor.target;
    const next = current?.target;
    return !!next && next.app === expected.app && next.pid === expected.pid && next.window_id === expected.window_id;
  }

  /** Wait only for a new Source proof after consent when the cached scoped
   * candidate disappeared while the confirmation dialog owned focus. */
  private waitForFreshScopedConsentCandidate(
    anchor: NativeCandidate,
    pipeline: Pipeline,
    generation: number,
    confirmationBoundaryMs: number,
  ): Promise<NativeCandidate> {
    const scopeAnchor = anchor.scopedAnchor;
    if (!scopeAnchor) return Promise.reject(new Error('The observed window changed during confirmation. Authorize the current window again.'));
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const detach = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        pipeline.off('projection', onProjection);
        pipeline.off('exit', onExit);
        this.off('nativeAuthorization', onAuthorization);
        this.off('sessionChanged', onSessionChanged);
        this.off('controlStop', onControlStop);
      };
      const finish = (error: Error | null, candidate?: NativeCandidate, reason?: string): void => {
        if (settled) return;
        settled = true;
        detach();
        if (error) {
          if (!this.closing && generation === this.generation && this.phase === 'authorizing') {
            this.reason = reason ?? error.message;
            this.publish();
          }
          rejectPromise(error);
          return;
        }
        this.reason = null;
        this.publish();
        resolvePromise(candidate!);
      };
      const ensureAdmissionOpen = (): boolean => {
        if (this.closing || generation !== this.generation || this.pipeline !== pipeline
            || this.phase !== 'authorizing' || this.change !== null) {
          finish(new Error('Window authorization cancelled.'));
          return false;
        }
        if (this.configurationLocks.size > 0) {
          finish(new Error('The session became busy during confirmation. Window permission remains closed.'));
          return false;
        }
        if (this.cleanupIsUnconfirmed()) {
          finish(new Error('Input cleanup is unconfirmed.'));
          return false;
        }
        const root = this.projection?.root;
        if (root && !TERMINAL.has(root.state)) {
          finish(new Error('The session became busy during confirmation. Window permission remains closed.'));
          return false;
        }
        return true;
      };
      const check = (): void => {
        if (settled || !ensureAdmissionOpen()) return;
        const current = this.candidateEvidence();
        if (!current) {
          const scopedObservation = pipeline.projection?.observation?.scoped_window_target;
          if (scopedObservation !== undefined && scopedObservation !== null) {
            finish(new Error('The observed window changed during confirmation. Authorize the current window again.'));
          }
          return;
        }
        if (!this.sameConsentCandidate(anchor, current)) {
          finish(new Error('The observed window changed during confirmation. Authorize the current window again.'));
          return;
        }
        const next = current.scopedAnchor;
        if (!next || next.sourceSequence <= scopeAnchor.sourceSequence
            || next.sourceObservedMs <= scopeAnchor.sourceObservedMs
            || next.sourceObservedMs <= confirmationBoundaryMs) return;
        finish(null, current);
      };
      const onProjection = (): void => check();
      const onAuthorization = (): void => check();
      const onSessionChanged = (): void => check();
      const onControlStop = (): void => finish(new Error('Window authorization cancelled.'));
      const onExit = (): void => finish(new Error('A native process exited during confirmation. Window permission remains closed.'));

      pipeline.on('projection', onProjection);
      pipeline.on('exit', onExit);
      this.on('nativeAuthorization', onAuthorization);
      this.on('sessionChanged', onSessionChanged);
      this.on('controlStop', onControlStop);
      timer = setTimeout(() => finish(
        new Error('Return to the selected window so its identity can be checked again, then authorize again.'),
        undefined,
        'Return to the selected window so its identity can be checked again.',
      ), POST_CONSENT_SOURCE_TIMEOUT_MS);
      check();
    });
  }

  get authorization(): NativeAuthorization {
    const candidateEvidence = this.candidateEvidence();
    const candidate = candidateEvidence?.target ?? null;
    const untitledObserver = this.options.ownedUntitledDocument !== undefined;
    const active = this.projection?.root && !TERMINAL.has(this.projection.root.state);
    const uncertainCleanup = this.cleanupIsUnconfirmed();
    return { phase: this.phase, candidate, authorized: this.authorized,
      candidate_domain: candidateEvidence?.domain ?? null,
      authorized_domain: this.authorized ? this.authorizedDomain : null,
      can_authorize: !untitledObserver && this.phase === 'observing' && candidate !== null
        && !active && !uncertainCleanup && !this.closing && this.configurationLocks.size === 0,
      can_refresh_observation: this.canRefreshObservation(),
      reason: this.reason ?? (untitledObserver ? 'Untitled TextEdit observation is read-only; native authorization is unavailable.'
        : uncertainCleanup ? 'Input cleanup is unconfirmed. Window permission remains closed.'
        : active && !this.authorized ? 'Finish or stop the current task before authorizing a window.' : null) };
  }

  private canRefreshObservation(): boolean {
    const native = this.options.nativeSource;
    if (!native || (this.phase !== 'observing' && this.phase !== 'unavailable')
      || (this.phase === 'observing' && !this.pipeline) || this.closing || this.change !== null
      || this.configurationLocks.size > 0 || this.cleanupIsUnconfirmed() || this.ownedRegistration
      || this.ownedLifecycleTask !== null || this.ownedActivationPending
      || ['creating', 'authorizing_edit', 'authorizing_save', 'revisiting'].includes(this.ownedPhase)) return false;
    const root = this.projection?.root;
    if (root && !TERMINAL.has(root.state)) return false;
    const backgroundRead = native.backgroundWindowId !== undefined;
    const scopedTableRead = native.sourceReadWindowId !== undefined && native.tableScope !== undefined;
    const modalRead = native.modalScope !== undefined && native.modalParentWindowId !== undefined
      && native.sourceReadWindowId === native.modalParentWindowId;
    const windowId = backgroundRead ? native.backgroundWindowId : native.sourceReadWindowId;
    if (native.pid === undefined || !Number.isSafeInteger(native.pid) || native.pid <= 0 || native.pid > 0x7fff_ffff
      || !windowId || !/^window-[1-9]\d*$/.test(windowId) || Number(windowId.slice(7)) > 0xffff_ffff
      || (!backgroundRead && !scopedTableRead && !modalRead) || !REGISTERED.has(native.bundleId)) return false;
    if (native.sourceReadWindowId !== undefined && native.tableScope !== undefined) {
      try { validateNativeTableScope(native.tableScope); }
      catch { return false; }
    }
    if (this.phase === 'observing' && this.candidateEvidence() !== null) {
      // A fresh AX census can survive a failed or expired capture. Permit an
      // explicit read-only replacement only when the current frame and its
      // screenshot health prove that no usable current capture is available.
      // This does not reuse consent or grant input authority.
      if ((!scopedTableRead && !modalRead) || this.hasUsableCurrentScreenshotCapture()) return false;
    }
    return true;
  }

  private hasUsableCurrentScreenshotCapture(): boolean {
    const projection = this.projection;
    const frame = projection?.observation?.frame;
    const health = projection?.observation?.sources.find((source) => source.source === 'screenshot');
    const provenance = health?.provenance;
    const sessionEpoch = projection?.capabilities?.identity?.session_epoch;
    return frame?.healthy === true && health?.state === 'available'
      && provenance !== undefined && provenance !== null
      && provenance.stream_id === frame.stream_id
      && Number.isSafeInteger(sessionEpoch) && provenance.session_epoch === sessionEpoch;
  }

  private publish(): void {
    this.emit('nativeAuthorization', this.authorization);
    this.emit('ownedDocumentStatus', this.ownedDocumentStatus);
  }

  private publishOwned(): void { this.emit('ownedDocumentStatus', this.ownedDocumentStatus); }

  private trustedOwnedPid(registration: OwnedDocumentRegistration): number {
    const prefix = encodeOwnedDocumentSourceBootstrap(registration);
    try {
      if (prefix.length < 5 || prefix.readUInt32BE(0) !== prefix.length - 4 || prefix.length > 8196) {
        throw new Error('invalid owned document registration');
      }
      const claims = JSON.parse(prefix.subarray(4).toString('utf8')) as Record<string, unknown>;
      if (claims['version'] !== 1 || claims['bundle_id'] !== OWNED_DOCUMENT_BUNDLE
        || !Number.isSafeInteger(claims['pid']) || (claims['pid'] as number) <= 0 || (claims['pid'] as number) > 0x7fff_ffff) {
        throw new Error('invalid owned document registration');
      }
      return claims['pid'] as number;
    } finally { prefix.fill(0); }
  }

  private assertOwnedIdle(): void {
    if (this.options.ownedUntitledDocument !== undefined || !this.ownedServices || this.closing || this.configurationLocks.size > 0 || !this.pipeline
      || this.cleanupIsUnconfirmed() || (this.projection?.root && !TERMINAL.has(this.projection.root.state))) {
      throw new Error('Owned-document actions are unavailable while the session is busy or cleanup is uncertain.');
    }
  }

  private waitForOwnedLifecycleTask(): Promise<void> {
    const task = this.ownedLifecycleTask;
    return task?.catch(() => undefined) ?? Promise.resolve();
  }

  private async closeForOwnedTransition(generation: number): Promise<void> {
    const old = this.pipeline;
    this.detach?.(); this.detach = null;
    old?.stopAtDevice({ scope: 'all' }, 'cancel', 'operator_button', 'the owned-document input scope is changing');
    await old?.shutdown();
    const cleanup = old?.projection?.cleanup;
    if (cleanup === 'held' || cleanup === 'unknown' || cleanup === 'failed') this.cleanupUnconfirmed = true;
    if (this.cleanupIsUnconfirmed()) throw new Error('Owned-document cleanup is unconfirmed.');
    if (generation !== this.generation || this.closing) throw new Error('Owned-document action was cancelled.');
    this.pipeline = null;
    this.emit('imageAvailability', { frame_id: null, expires_unix_ms: null });
  }

  private safeOptions(options: SupervisorOptions): SupervisorOptions {
    const nativeSource = options.nativeSource ? { ...options.nativeSource, authorizedWindowId: undefined,
      authorizedProcessIdentity: undefined } : undefined;
    if (nativeSource) delete nativeSource.authorizedBackgroundWindowId;
    return { ...options, ownedDocumentValueAuthorization: undefined, ownedDocumentSaveAuthorization: undefined,
      ownedDocumentReferencePlanner: undefined, ownedDocumentRootRevisit: undefined, mode: 'observe',
      ...(nativeSource ? { nativeSource } : {}) };
  }

  /** Replaces the current observing session with Main's single fixed browser profile. */
  async startBrowserProfile(options: Pick<SupervisorOptions, 'browserPageProfile' | 'browserSource'>): Promise<void> {
    if (this.closing) throw new Error('The product is closing.');
    if ((options.browserPageProfile?.kind !== 'fixture_background_option' && options.browserPageProfile?.kind !== 'fixture_text_input')
      || Object.keys(options.browserPageProfile).sort().join(',') !== 'kind' || !options.browserSource
      || Object.keys(options).sort().join(',') !== 'browserPageProfile,browserSource'
      || Object.keys(options.browserSource).sort().join(',') !== 'chromeExecutable,fixturePath') {
      throw new Error('The fixed fixture browser profile configuration is invalid.');
    }
    if (this.options.browserPageProfile?.kind === options.browserPageProfile.kind) return;
    if (this.options.nativeSource || this.options.ownedUntitledDocument !== undefined
      || this.ownedRegistration || this.ownedPhase !== 'not_created') {
      throw new Error('The fixture browser profile cannot be mixed with native or owned-document sessions.');
    }
    if (this.configurationLocks.size > 0 || this.ownedLifecycleTask || this.ownedActivationPending
      || this.cleanupIsUnconfirmed()) {
      throw new Error('The fixture browser profile cannot start while session configuration or cleanup is pending.');
    }

    const generation = ++this.generation;
    this.ownedActivationGeneration += 1;
    this.ownedActivationPending = false;
    this.cancelPendingConsent();
    this.cancelPromptControllers();
    const next = this.safeOptions({
      ...this.options,
      mode: 'observe',
      nativeSource: undefined,
      ownedDocument: undefined,
      ownedDocumentValueAuthorization: undefined,
      ownedDocumentSaveAuthorization: undefined,
      ownedDocumentReferencePlanner: undefined,
      ownedDocumentRootRevisit: undefined,
      modelAuthorization: undefined,
      browserPageProfile: { kind: options.browserPageProfile.kind },
      browserSource: {
        chromeExecutable: options.browserSource.chromeExecutable,
        fixturePath: options.browserSource.fixturePath,
      },
    });
    this.phase = 'switching';
    this.authorized = null;
    this.authorizedDomain = null;
    this.reason = 'Starting the fixed fixture browser profile…';
    this.publish();
    // Stop the existing Root through its normal operator path before shutting
    // down that process tree and installing the new observing session.
    await this.pipeline?.operator({ command: 'stop_task', root_task_id: null });
    await this.change?.catch(() => undefined);
    await this.waitForOwnedLifecycleTask();
    if (this.closing || generation !== this.generation) throw new Error('Browser profile selection was cancelled.');
    await this.replace(generation, next, null);
  }

  createOwnedDocument(): Promise<void> {
    this.assertOwnedIdle();
    if (!this.ownedServices || !['not_created', 'completed'].includes(this.ownedPhase)) {
      return Promise.reject(new Error('A temporary TextEdit document cannot be created now.'));
    }
    const operation = this.createOwnedDocumentTransaction();
    this.ownedLifecycleTask = operation;
    void operation.finally(() => { if (this.ownedLifecycleTask === operation) this.ownedLifecycleTask = null; }).catch(() => undefined);
    return operation;
  }

  private async createOwnedDocumentTransaction(): Promise<void> {
    const services = this.ownedServices;
    if (!services) throw new Error('Temporary TextEdit documents are unavailable.');
    const generation = ++this.generation;
    this.cancelPromptControllers();
    this.ownedPhase = 'creating'; this.ownedReason = null; this.publishOwned();
    let runner: OwnedDocumentLaunchRunner | null = null;
    try {
      await this.closeForOwnedTransition(generation);
      if (this.ownedRunner) {
        const stopped = await this.ownedRunner.stopAll();
        if (stopped.some((result) => result !== 'stopped')) {
          this.cleanupUnconfirmed = true;
          throw new Error('Owned-document cleanup is unconfirmed.');
        }
        this.ownedRunner = null; this.ownedRegistration = null;
      }
      runner = services.createRunner();
      this.ownedRunner = runner;
      const registration = await runner.launch('');
      const pid = this.trustedOwnedPid(registration);
      if (generation !== this.generation || this.closing) throw new Error('Owned-document action was cancelled.');
      const currentNative = this.options.nativeSource;
      const nativeSource = {
        helperPath: currentNative?.helperPath ?? resolve(dirname(this.options.binaries.source), 'cu-macos-source'),
        ...(currentNative?.guardHelperPath ? { guardHelperPath: currentNative.guardHelperPath } : {}),
        bundleId: OWNED_DOCUMENT_BUNDLE, pid,
      };
      const next = this.safeOptions({ ...this.options, mode: 'observe', nativeSource,
        ownedDocument: registration, ownedDocumentValueAuthorization: undefined,
        ownedDocumentSaveAuthorization: undefined, ownedDocumentReferencePlanner: undefined,
        ownedDocumentRootRevisit: undefined });
      this.ownedRegistration = registration;
      this.ownedEditApproved = false; this.ownedSaveAuthorized = false; this.ownedSaveAuthorizedAtMs = 0;
      this.ownedSaveAnchor = null; this.ownedRevisitAnchor = null;
      this.ownedObservedRoot = null; this.ownedSaveNoteHighWaterAtMs = 0;
      await this.replace(generation, next, null);
      if (generation !== this.generation || this.closing) throw new Error('Owned-document action was cancelled.');
      this.ownedPhase = 'observing'; this.ownedReason = null; this.publish();
    } catch {
      this.ownedPhase = 'unavailable';
      this.ownedReason = this.cleanupIsUnconfirmed()
        ? 'Owned-document cleanup is unconfirmed; actions remain closed.'
        : 'The temporary TextEdit document could not be started safely.';
      if (runner) {
        const stopped = await runner.stopAll().catch(() => ['unknown'] as const);
        if (stopped.some((result) => result !== 'stopped')) {
          this.cleanupUnconfirmed = true;
          this.ownedRunner = runner;
        } else if (this.ownedRunner === runner) {
          this.ownedRunner = null; this.ownedRegistration = null;
        }
      }
      this.publish();
      throw new Error('The temporary TextEdit document could not be started safely.');
    }
  }

  async authorizeOwnedDocumentEdit(): Promise<void> {
    this.assertOwnedIdle();
    const services = this.ownedServices;
    if (!this.ownedRegistration || !services || this.ownedPhase !== 'observing') {
      throw new Error('Owned-document editing cannot be authorized now.');
    }
    const registration = this.ownedRegistration;
    const generation = ++this.generation;
    const controller = new AbortController(); this.editPromptAbort = controller;
    this.ownedPromptRoot = this.currentPromptRoot(); this.ownedPromptActive = true;
    this.ownedPhase = 'authorizing_edit'; this.ownedReason = null; this.publishOwned();
    try {
      const approved = await services.confirmEdit(controller.signal);
      if (!approved) return;
      this.assertOwnedGeneration(generation, controller);
      const pid = this.trustedOwnedPid(this.ownedRegistration);
      const next = { ...this.options, mode: 'observe' as const, nativeSource: { ...this.options.nativeSource!, pid,
        bundleId: OWNED_DOCUMENT_BUNDLE, authorizedWindowId: undefined, authorizedProcessIdentity: undefined, referencePlanner: undefined },
        ownedDocument: this.ownedRegistration,
        ownedDocumentValueAuthorization: authorizeOwnedDocumentValueInput(this.ownedRegistration),
        ownedDocumentSaveAuthorization: undefined, ownedDocumentReferencePlanner: undefined, ownedDocumentRootRevisit: undefined };
      await this.replace(generation, next, null);
      this.assertOwnedGeneration(generation, controller);
      if (this.ownedRegistration !== registration) throw new Error('Owned-document authorization changed.');
      this.trustedOwnedPid(registration);
      this.ownedEditApproved = true; this.ownedSaveAuthorized = false; this.ownedSaveAuthorizedAtMs = 0;
      this.ownedSaveAnchor = null; this.ownedPhase = 'edit_authorized'; this.ownedReason = null;
    } catch {
      if (generation === this.generation) {
        this.ownedPhase = this.ownedRegistration ? 'observing' : 'unavailable';
        this.ownedReason = 'Owned-document editing could not be authorized safely.';
      }
      throw new Error('Owned-document editing could not be authorized safely.');
    } finally {
      if (this.editPromptAbort === controller) this.editPromptAbort = null;
      this.ownedPromptRoot = null; this.ownedPromptActive = false;
      if (generation === this.generation && this.ownedPhase === 'authorizing_edit') this.ownedPhase = 'observing';
      this.publish();
    }
  }

  async authorizeOwnedDocumentSave(): Promise<void> {
    this.assertOwnedIdle();
    const services = this.ownedServices;
    if (!this.ownedRegistration || !services || !this.ownedEditApproved
      || this.ownedPhase !== 'edit_authorized' || !services.canPlan()) {
      throw new Error('Owned-document Save requires approved editing and an authorized S2 planning model.');
    }
    const registration = this.ownedRegistration;
    const generation = ++this.generation;
    const controller = new AbortController(); this.savePromptAbort = controller;
    this.ownedPromptRoot = this.currentPromptRoot(); this.ownedPromptActive = true;
    this.ownedPhase = 'authorizing_save'; this.ownedReason = null; this.publishOwned();
    try {
      const approved = await services.confirmSave(controller.signal);
      if (!approved) return;
      this.assertOwnedGeneration(generation, controller);
      if (!services.canPlan() || !this.ownedRegistration || !this.ownedEditApproved) {
        throw new Error('Owned-document Save authorization changed.');
      }
      const pid = this.trustedOwnedPid(this.ownedRegistration);
      const next = { ...this.options, mode: 'observe' as const,
        nativeSource: { ...this.options.nativeSource!, pid, bundleId: OWNED_DOCUMENT_BUNDLE,
          authorizedWindowId: undefined, authorizedProcessIdentity: undefined, referencePlanner: undefined },
        ownedDocument: this.ownedRegistration,
        ownedDocumentValueAuthorization: authorizeOwnedDocumentValueInput(this.ownedRegistration),
        ownedDocumentSaveAuthorization: authorizeOwnedDocumentSave(this.ownedRegistration),
        ownedDocumentReferencePlanner: undefined, ownedDocumentRootRevisit: true };
      await this.replace(generation, next, null);
      this.assertOwnedGeneration(generation, controller);
      if (!services.canPlan() || this.ownedRegistration !== registration || !this.ownedEditApproved) {
        throw new Error('Owned-document authorization changed.');
      }
      this.trustedOwnedPid(registration);
      this.ownedEditApproved = true; this.ownedSaveAuthorized = true;
      this.ownedSaveAuthorizedAtMs = this.pipeline ? this.now() - this.pipeline.clockOriginUnixMs : 0;
      this.ownedSaveNoteHighWaterAtMs = Math.max(this.ownedSaveNoteHighWaterAtMs,
        this.ownedSaveAuthorizedAtMs, this.noteHighWater(this.pipeline?.projection ?? null));
      this.ownedSaveAnchor = null; this.ownedPhase = 'save_authorized'; this.ownedReason = null;
    } catch {
      if (generation === this.generation) {
        this.ownedPhase = this.ownedEditApproved ? 'edit_authorized' : 'unavailable';
        this.ownedReason = 'Owned-document Save could not be authorized safely.';
      }
      throw new Error('Owned-document Save could not be authorized safely.');
    } finally {
      if (this.savePromptAbort === controller) this.savePromptAbort = null;
      this.ownedPromptRoot = null; this.ownedPromptActive = false;
      if (generation === this.generation && this.ownedPhase === 'authorizing_save') this.ownedPhase = 'edit_authorized';
      this.publish();
    }
  }

  revisitOwnedDocument(): Promise<void> {
    if (this.options.ownedUntitledDocument !== undefined) {
      return Promise.reject(new Error('Untitled TextEdit observation does not support owned-document input or revisit.'));
    }
    if (this.ownedLifecycleTask) return Promise.reject(new Error('An owned-document operation is already running.'));
    const operation = this.revisitOwnedDocumentTransaction();
    this.ownedLifecycleTask = operation;
    void operation.finally(() => { if (this.ownedLifecycleTask === operation) this.ownedLifecycleTask = null; }).catch(() => undefined);
    return operation;
  }

  private async revisitOwnedDocumentTransaction(): Promise<void> {
    const status = this.ownedDocumentStatus;
    const pipeline = this.pipeline;
    const root = this.projection?.root;
    const anchor = this.ownedSaveAnchor;
    if (!status.can_revisit || !pipeline?.revisitOwnedRoot || !root || !anchor) {
      throw new Error('The owned document is not ready to revisit.');
    }
    const generation = ++this.generation;
    this.ownedPhase = 'revisiting'; this.ownedReason = null;
    this.ownedRevisitAnchor = { ...anchor };
    this.publishOwned();
    try {
      const registration = await pipeline.revisitOwnedRoot();
      if (generation !== this.generation || this.closing) throw new Error('Owned-document revisit was cancelled.');
      const pid = this.trustedOwnedPid(registration);
      this.ownedRegistration = registration;
      this.options = this.safeOptions({ ...this.options, ownedDocument: registration,
        nativeSource: { ...this.options.nativeSource!, pid, bundleId: OWNED_DOCUMENT_BUNDLE,
          authorizedWindowId: undefined, authorizedProcessIdentity: undefined, referencePlanner: undefined },
        ownedDocumentRootRevisit: undefined });
      this.ownedEditApproved = false; this.ownedSaveAuthorized = false; this.ownedSaveAuthorizedAtMs = 0;
      this.ownedSaveAnchor = null;
      if (this.ownedPhase === 'revisiting') this.ownedPhase = 'observing';
      this.ownedReason = null;
      this.publish();
    } catch {
      if (generation === this.generation) {
        this.ownedPhase = 'unavailable'; this.ownedReason = 'The owned document could not be verified after reopening.';
        this.ownedEditApproved = false; this.ownedSaveAuthorized = false; this.ownedSaveAnchor = null;
      }
      this.publish();
      throw new Error('The owned document could not be verified after reopening.');
    }
  }

  private assertOwnedGeneration(generation: number, controller: AbortController): void {
    if (this.closing || controller.signal.aborted || generation !== this.generation
      || this.configurationLocks.size > 0 || this.cleanupIsUnconfirmed()
      || (this.projection?.root && !TERMINAL.has(this.projection.root.state))) {
      throw new Error('Owned-document authorization was cancelled.');
    }
  }

  private currentPromptRoot(): Omit<OwnedRootAnchor, 'saved_at_ms'> | null {
    const root = this.projection?.root;
    return root ? { root_task_id: root.root_task_id, task_revision: root.task_revision, root_epoch: root.root_epoch } : null;
  }

  private cancelPromptControllers(): void {
    this.editPromptAbort?.abort(); this.editPromptAbort = null;
    this.savePromptAbort?.abort(); this.savePromptAbort = null;
  }

  private sameRoot(root: NonNullable<UiProjection['root']>, anchor: OwnedRootAnchor): boolean {
    return root.root_task_id === anchor.root_task_id && root.task_revision === anchor.task_revision
      && root.root_epoch === anchor.root_epoch;
  }

  private observeOwnedProjection(projection: UiProjection): void {
    const root = projection.root ?? null;
    const modalAnchor = this.modalActivationAnchor;
    if (modalAnchor && (!root || root.root_task_id !== modalAnchor.root_task_id
      || root.task_revision !== modalAnchor.task_revision || root.root_epoch !== modalAnchor.root_epoch || TERMINAL.has(root.state)
      || projection.stop_status !== 'not_stopped')) this.invalidateModalActivation();
    const rootIdentity: RootIdentity | null = root
      ? { root_task_id: root.root_task_id, task_revision: root.task_revision, root_epoch: root.root_epoch } : null;
    const revisitAnchor = this.firstSaveRootRevisitAnchor ?? this.firstSavePendingRootRevisitAnchor;
    if (revisitAnchor && (!rootIdentity || !this.sameRootIdentity(rootIdentity, revisitAnchor.scope)
      || !!root && TERMINAL.has(root.state))) {
      this.cancelFirstSaveRootRevisit();
      this.firstSavePendingRootRevisitAnchor = null;
      this.firstSaveRootRevisitAnchor = null;
    }
    if (!this.sameRootIdentity(rootIdentity, this.ownedObservedRoot)) {
      this.ownedSaveAnchor = null;
      this.ownedObservedRoot = rootIdentity;
      this.ownedSaveNoteHighWaterAtMs = Math.max(this.ownedSaveNoteHighWaterAtMs, this.noteHighWater(projection));
    }
    if (this.ownedPromptActive) {
      const samePromptRoot = this.sameRootIdentity(rootIdentity, this.ownedPromptRoot);
      if (!samePromptRoot) this.cancelPendingConsent();
    }
    if (projection.stop_status !== 'not_stopped' || (root && TERMINAL.has(root.state))) {
      this.ownedSaveAnchor = null;
      this.ownedSaveNoteHighWaterAtMs = Math.max(this.ownedSaveNoteHighWaterAtMs, this.noteHighWater(projection));
    }
    if (this.ownedSaveAnchor && (!root || !this.sameRoot(root, this.ownedSaveAnchor))) this.ownedSaveAnchor = null;

    if (root && !TERMINAL.has(root.state) && projection.stop_status === 'not_stopped' && this.ownedSaveAuthorized) {
      const savedAt = this.noteHighWater(projection);
      if (savedAt > Math.max(this.ownedSaveNoteHighWaterAtMs, this.ownedSaveAuthorizedAtMs)) {
        this.ownedSaveNoteHighWaterAtMs = savedAt;
        this.ownedSaveAnchor = {
          root_task_id: root.root_task_id,
          task_revision: root.task_revision,
          root_epoch: root.root_epoch,
          saved_at_ms: savedAt,
        };
      }
    }

    if (this.ownedRevisitAnchor && root && this.sameRoot(root, this.ownedRevisitAnchor)) {
      if (root.state === 'completed') {
        this.ownedPhase = 'completed';
        this.ownedReason = null;
        this.ownedEditApproved = false;
        this.ownedSaveAuthorized = false;
        this.ownedSaveAnchor = null;
        this.ownedRevisitAnchor = null;
      } else if (TERMINAL.has(root.state)) {
        this.ownedPhase = 'unavailable';
        this.ownedReason = 'The owned document could not be verified for this task.';
        this.ownedEditApproved = false;
        this.ownedSaveAuthorized = false;
        this.ownedSaveAnchor = null;
        this.ownedRevisitAnchor = null;
      }
    } else if (this.ownedRevisitAnchor && (!root || !this.sameRoot(root, this.ownedRevisitAnchor))) {
      this.ownedRevisitAnchor = null;
      this.ownedSaveAnchor = null;
      this.ownedPhase = 'unavailable';
      this.ownedReason = 'The task changed during owned-document verification.';
      this.ownedEditApproved = false;
      this.ownedSaveAuthorized = false;
    }
  }

  private sameRootIdentity(left: RootIdentity | null, right: RootIdentity | null): boolean {
    return left === null ? right === null : right !== null && left.root_task_id === right.root_task_id
      && left.task_revision === right.task_revision && left.root_epoch === right.root_epoch;
  }

  private noteHighWater(projection: UiProjection | null | undefined): number {
    return (projection?.timeline ?? []).filter((entry) => entry.text === OWNED_SAVE_NOTE)
      .reduce((latest, entry) => Math.max(latest, entry.at_ms), 0);
  }

  private connect(pipeline: Pipeline): void {
    this.pipeline = pipeline;
    const image: (...args: SupervisorEvents['imageAvailability']) => void = (...args) => this.emit('imageAvailability', ...args);
    const device: (...args: SupervisorEvents['deviceEvent']) => void = (...args) => this.emit('deviceEvent', ...args);
    const request: (...args: SupervisorEvents['decisionRequest']) => void = (...args) => this.emit('decisionRequest', ...args);
    const cancel: (...args: SupervisorEvents['decisionCancel']) => void = (...args) => this.emit('decisionCancel', ...args);
    const log: (...args: SupervisorEvents['log']) => void = (...args) => this.emit('log', ...args);
    const exit: (...args: SupervisorEvents['exit']) => void = (...args) => {
      this.invalidateModalActivation();
      this.cancelFirstSaveHandoff();
      this.cancelFirstSaveRootRevisit();
      this.firstSaveFlow?.terminate();
      this.firstSaveFlow = null;
      this.firstSaveClockDomain = null;
      this.firstSaveAdmittedRoot = null;
      this.firstSavePromotion = null;
      this.firstSavePendingRootRevisitAnchor = null;
      this.firstSaveRootRevisitAnchor = null;
      this.generation += 1;
      this.emit('sessionChanged');
      this.authorized = null; this.authorizedDomain = null;
      this.phase = 'unavailable'; this.reason = 'A native process exited. Restart observation before granting input again.';
      this.ownedSaveAnchor = null;
      this.ownedRevisitAnchor = null;
      this.ownedEditApproved = false;
      this.ownedSaveAuthorized = false;
      this.ownedPhase = this.ownedRegistration ? 'unavailable' : 'not_created';
      this.ownedReason = this.ownedRegistration
        ? 'A native process exited. Restart the owned-document session before continuing.' : null;
      this.pipeline?.stopAtDevice({ scope: 'all' }, 'cancel', 'operator_button', 'a session process exited');
      this.publish();
      this.publishOwned();
      this.emit('controlStop');
      this.emit('exit', ...args);
    };
    const ownedProjection = (value: SupervisorEvents['projection'][0]): void => {
      this.observeOwnedProjection(value);
      this.emit('projection', this.projection ?? value); this.publish();
    };
    const ownedStop: (...args: SupervisorEvents['stopAck']) => void = (...args) => {
      this.invalidateModalActivation();
      this.firstSaveFlow?.terminate();
      this.firstSaveFlow = null;
      this.firstSaveClockDomain = null;
      this.firstSaveAdmittedRoot = null;
      this.firstSavePromotion = null;
      this.ownedSaveAnchor = null;
      this.emit('stopAck', ...args); this.publishOwned();
    };
    const firstSaveClosed: (...args: SupervisorEvents['ownedFirstSaveControlClosed']) => void = () => {
      this.cancelFirstSaveHandoff();
      this.cancelFirstSaveRootRevisit();
      this.firstSaveFlow?.terminate();
      this.firstSaveFlow = null;
      this.firstSaveClockDomain = null;
      this.firstSavePromotion = null;
      this.firstSaveAdmittedRoot = null;
      this.firstSavePendingRootRevisitAnchor = null;
      this.firstSaveRootRevisitAnchor = null;
    };
    const firstSaveStop = (): void => {
      this.cancelFirstSaveHandoff();
      this.cancelFirstSaveRootRevisit();
    };
    pipeline.on('projection', ownedProjection); pipeline.on('imageAvailability', image); pipeline.on('stopAck', ownedStop);
    pipeline.on('deviceEvent', device); pipeline.on('decisionRequest', request); pipeline.on('decisionCancel', cancel);
    pipeline.on('log', log); pipeline.on('exit', exit); pipeline.on('ownedFirstSaveControlClosed', firstSaveClosed);
    this.on('controlStop', firstSaveStop);
    this.detach = () => {
      pipeline.off('projection', ownedProjection); pipeline.off('imageAvailability', image); pipeline.off('stopAck', ownedStop);
      pipeline.off('deviceEvent', device); pipeline.off('decisionRequest', request); pipeline.off('decisionCancel', cancel);
      pipeline.off('log', log); pipeline.off('exit', exit); pipeline.off('ownedFirstSaveControlClosed', firstSaveClosed);
      this.off('controlStop', firstSaveStop);
    };
    if (pipeline.projection) ownedProjection(pipeline.projection);
    else this.publishOwned();
  }

  operator(command: OperatorCommand): void | Promise<void | UiProjection> {
    if (this.firstSaveHandoffReadOnly) {
      const allowed = command.command === 'stop_task' || command.command === 'confirm_goal'
        || command.command === 'pause_task' || command.command === 'resume_task'
        || command.command === 'set_mode' && command.mode === 'observe';
      if (!allowed) throw new Error('Promoted TextEdit observation remains read-only until its separate task bridge is admitted.');
    } else if (this.firstSaveUntitledRegistration !== null) {
      const allowed = command.command === 'stop_task'
        || command.command === 'confirm_goal' || command.command === 'pause_task' || command.command === 'resume_task'
        || command.command === 'set_mode' && (command.mode === 'observe'
          || command.mode === 'execute' && this.firstSaveAdmittedRootIsCurrent());
      if (!allowed) throw new Error('TextEdit first-save admits only its frozen Root confirmation, execution mode, and Stop controls.');
      if (command.command === 'stop_task') {
        this.firstSaveFlow?.terminate();
        this.firstSaveFlow = null;
        this.firstSaveClockDomain = null;
        this.firstSavePromotion = null;
        this.firstSaveAdmittedRoot = null;
      }
    } else if (this.options.ownedUntitledDocument !== undefined
      && command.command !== 'stop_task'
      && !(command.command === 'set_mode' && command.mode === 'observe')) {
      throw new Error('Untitled TextEdit observation is read-only; only Stop and Observe are available.');
    }
    if (command.command === 'stop_task') {
      this.invalidateModalActivation();
      this.cancelFirstSaveRootRevisit();
      this.firstSavePendingRootRevisitAnchor = null;
      this.firstSaveRootRevisitAnchor = null;
      this.ownedActivationGeneration += 1;
      this.ownedSaveAnchor = null;
      this.emit('controlStop');
      this.cancelPendingConsent();
      if (this.ownedPhase === 'creating' || this.ownedPhase === 'revisiting') {
        this.generation += 1; this.ownedPhase = 'unavailable';
        this.ownedReason = 'The owned-document operation was stopped before verification completed.';
      }
    } else if (this.options.nativeSource?.modalScope !== undefined && command.command.startsWith('create_')) {
      throw new Error('MODAL Source observation only admits its prepared frozen MODAL task through Main.');
    } else if (this.options.nativeSource?.modalScope !== undefined
      && command.command === 'set_mode' && command.mode === 'execute' && !this.canExecuteFrozenModalRoot()) {
      throw new Error('MODAL execution requires the exact authorized parent and its admitted frozen root.');
    } else if (this.closing || this.configurationLocks.size > 0 || this.phase === 'authorizing' || this.phase === 'switching' || this.phase === 'unavailable' || !this.pipeline
      || ['creating', 'authorizing_edit', 'authorizing_save', 'revisiting'].includes(this.ownedPhase)) {
      throw new Error('The session is changing or unavailable. Wait for observation before starting a task.');
    } else if (command.command === 'set_mode' && command.mode === 'execute' && this.cleanupIsUnconfirmed()) {
      throw new Error('Input cleanup is unconfirmed. Execution remains closed.');
    } else if (this.ownedRegistration && command.command === 'create_task'
      && (!this.ownedEditApproved || !this.ownedSaveAuthorized || !this.ownedServices?.canPlan()
        || this.ownedPhase !== 'save_authorized')) {
      throw new Error('Owned-document tasks require approved editing, Save, and an authorized S2 planning model.');
    } else if (this.ownedRegistration && command.command === 'set_mode' && command.mode === 'execute') {
      if (!this.ownedEditApproved || !this.ownedSaveAuthorized || !this.ownedServices?.canPlan()) {
        throw new Error('Owned-document execution requires approved editing, Save, and an authorized S2 planning model.');
      }
      return this.activateOwnedBeforeExecute(command);
    } else if (command.command === 'set_mode' && command.mode === 'execute' && this.options.nativeSource && !this.authorized
      && !(this.firstSaveUntitledRegistration && this.firstSaveAdmittedRootIsCurrent())) {
      throw new Error('Authorize the observed window before enabling native execution.');
    }
    if (this.options.nativeSource?.modalScope !== undefined && command.command === 'set_mode' && command.mode === 'observe') {
      this.invalidateModalActivation();
    }
    return this.pipeline?.operator(command);
  }

  private waitForRowEditSourceCandidate(pipeline: Pipeline, generation: number, taskId = 'LIST-04'): Promise<void> {
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const detach = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        pipeline.off('projection', onProjection);
        pipeline.off('exit', onExit);
        this.off('nativeAuthorization', onAuthorization);
        this.off('sessionChanged', onSessionChanged);
        this.off('controlStop', onControlStop);
      };
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        detach();
        if (error) {
          if (!this.closing && generation === this.generation && this.phase === 'observing') {
            this.reason = error.message;
            this.publish();
          }
          rejectPromise(error);
        } else {
          resolvePromise();
        }
      };
      const check = (): void => {
        if (settled) return;
        if (this.closing || generation !== this.generation || this.pipeline !== pipeline || this.phase !== 'observing'
          || this.change !== null) {
          finish(new Error(`The ${taskId} Source observation changed before window consent.`));
          return;
        }
        if (this.configurationLocks.size > 0 || this.cleanupIsUnconfirmed()
          || (this.projection?.root && !TERMINAL.has(this.projection.root.state))) {
          finish(new Error(`The ${taskId} Source observation became busy or cleanup is uncertain.`));
          return;
        }
        const status = this.authorization;
        const candidate = this.candidateEvidence();
        if (status.can_authorize && candidate?.domain === 'foreground_native'
          && status.candidate?.snapshot_id === candidate.target.snapshot_id) finish();
      };
      const onProjection = (): void => check();
      const onAuthorization = (): void => check();
      const onSessionChanged = (): void => check();
      const onControlStop = (): void => finish(new Error(`The ${taskId} Source observation was cancelled.`));
      const onExit = (): void => finish(new Error(`A Source process exited before ${taskId} window consent.`));

      pipeline.on('projection', onProjection);
      pipeline.on('exit', onExit);
      this.on('nativeAuthorization', onAuthorization);
      this.on('sessionChanged', onSessionChanged);
      this.on('controlStop', onControlStop);
      timer = setTimeout(() => finish(new Error(`A fresh Interaction Fixture window observation is required before starting ${taskId}.`)),
        POST_CONSENT_SOURCE_TIMEOUT_MS);
      check();
    });
  }

  /** A narrowed Source read may reuse an explicit grant only after the new
   * lease independently reports the same registered process birth and window. */
  private waitForRetainedRowRevisitCandidate(
    pipeline: Pipeline,
    generation: number,
    target: NativeWindowTarget,
    anchor: ScopedConsentAnchor,
  ): Promise<void> {
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const detach = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        pipeline.off('projection', onProjection);
        pipeline.off('exit', onExit);
        this.off('nativeAuthorization', onAuthorization);
        this.off('sessionChanged', onSessionChanged);
        this.off('controlStop', onControlStop);
      };
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        detach();
        if (error) {
          if (!this.closing && generation === this.generation && this.phase === 'authorized') {
            this.reason = error.message;
            this.publish();
          }
          rejectPromise(error);
        } else resolvePromise();
      };
      const check = (): void => {
        if (settled) return;
        if (this.closing || generation !== this.generation || this.pipeline !== pipeline
          || this.phase !== 'authorized' || this.change !== null) {
          finish(new Error('The LIST-01 Source read changed while retaining the same window grant.'));
          return;
        }
        if (this.configurationLocks.size > 0 || this.cleanupIsUnconfirmed()
          || (this.projection?.root && !TERMINAL.has(this.projection.root.state))) {
          finish(new Error('LIST-01 Source became busy or cleanup is uncertain.'));
          return;
        }
        const candidate = this.candidateEvidence();
        const current = candidate?.scopedAnchor;
        const sourceAdvanced = current !== null && current !== undefined
          && candidate?.target.snapshot_id !== target.snapshot_id
          && (current.sourceSessionId !== anchor.sourceSessionId
            || (current.sourceSequence > anchor.sourceSequence
              && current.sourceObservedMs > anchor.sourceObservedMs));
        if (candidate?.domain === 'foreground_native'
          && sourceAdvanced
          && candidate.target.app === target.app
          && candidate.target.pid === target.pid
          && candidate.target.window_id === target.window_id
          && current?.app === anchor.app
          && current.pid === anchor.pid
          && current.windowId === anchor.windowId
          && current.windowTitle === anchor.windowTitle
          && current.processStartSeconds === anchor.processStartSeconds
          && current.processStartMicros === anchor.processStartMicros
          && current.framePoints.every((value, index) => value === anchor.framePoints[index])
          && current.sourceWindowFrame.every((value, index) => value === anchor.sourceWindowFrame[index])
          && sameTableScope(current.tableScope, anchor.tableScope)) finish();
      };
      const onProjection = (): void => check();
      const onAuthorization = (): void => check();
      const onSessionChanged = (): void => check();
      const onControlStop = (): void => finish(new Error('The LIST-01 Source observation was cancelled.'));
      const onExit = (): void => finish(new Error('A Source process exited before LIST-01 was revalidated.'));
      pipeline.on('projection', onProjection);
      pipeline.on('exit', onExit);
      this.on('nativeAuthorization', onAuthorization);
      this.on('sessionChanged', onSessionChanged);
      this.on('controlStop', onControlStop);
      timer = setTimeout(() => finish(new Error('The same Interaction Fixture process and window could not be revalidated for LIST-01.')),
        POST_CONSENT_SOURCE_TIMEOUT_MS);
      check();
    });
  }

  /** Installs the exact Source-only LIST-04 popup ceiling before Host admission.
   * A changed ceiling starts a fresh observe-only lease and deliberately drops
   * any previous window permission; the caller must still pass the frozen task
   * and window-consent gates independently. */
  async prepareFrozenRowRevisitTask(command: CreateFrozenRowTaskCommand): Promise<void> {
    if (command.profile.suite !== 'fixture' || command.profile.task_id !== 'LIST-01') {
      throw new Error('LIST-01 Source preparation requires its exact resolved frozen profile.');
    }
    const rowRevisitScope = rowRevisitScopeForFrozenTask(command.profile, command.allowed_row_scope);
    const native = this.options.nativeSource;
    if (!native || native.bundleId !== 'com.lingxi.computer-user.mvp-fixture'
      || native.pid === undefined || native.sourceReadWindowId === undefined || native.tableScope === undefined
      || !sameTableScope(native.tableScope, rowRevisitScope.target.table_scope)) {
      throw new Error('LIST-01 requires the fixed Interaction Fixture Source window and exact row table scope.');
    }
    const root = this.projection?.root;
    if (this.closing || !this.pipeline || this.change !== null || this.configurationLocks.size > 0
      || this.phase === 'authorizing' || this.phase === 'switching' || this.phase === 'unavailable'
      || this.ownedRegistration !== null || this.ownedLifecycleTask !== null || this.ownedActivationPending
      || this.cleanupIsUnconfirmed() || (root && !TERMINAL.has(root.state))) {
      throw new Error('LIST-01 Source scope cannot change while the session is busy or cleanup is uncertain.');
    }
    const currentCandidate = this.candidateEvidence();
    const currentAnchor = currentCandidate?.scopedAnchor;
    const processIdentity = native.authorizedProcessIdentity;
    if (native.rowRevisitScope && JSON.stringify(native.rowRevisitScope) === JSON.stringify(rowRevisitScope)
      && this.phase === 'authorized' && this.authorized !== null
      && this.authorized.app === native.bundleId
      && this.authorized.pid === native.pid && this.authorized.window_id === native.sourceReadWindowId
      && native.authorizedWindowId === native.sourceReadWindowId
      && processIdentity !== undefined && processIdentity.pid === native.pid
      && currentCandidate?.target.window_id === native.sourceReadWindowId
      && currentAnchor !== null && currentAnchor !== undefined
      && currentAnchor.processStartSeconds === processIdentity.start_seconds
      && currentAnchor.processStartMicros === processIdentity.start_micros) {
      await this.waitForRetainedRowRevisitCandidate(
        this.pipeline, this.generation, currentCandidate.target, currentAnchor);
      return;
    }
    if (native.rowRevisitScope && JSON.stringify(native.rowRevisitScope) === JSON.stringify(rowRevisitScope)
      && this.authorized === null && this.phase === 'observing') {
      await this.waitForRowEditSourceCandidate(this.pipeline, this.generation, 'LIST-01');
      return;
    }

    const generation = ++this.generation;
    this.cancelPendingConsent();
    this.cancelPromptControllers();
    const existingAuthorization = this.authorized;
    const existingCandidate = currentCandidate;
    const existingAnchor = existingCandidate?.scopedAnchor;
    const retainExistingAuthorization = this.phase === 'authorized'
      && this.authorizedDomain === 'foreground_native'
      && existingAuthorization !== null
      && existingCandidate !== null
      && existingAnchor !== null
      && existingAnchor !== undefined
      && processIdentity !== undefined
      && existingAuthorization.app === native.bundleId
      && existingAuthorization.pid === native.pid
      && existingAuthorization.window_id === native.sourceReadWindowId
      && native.authorizedWindowId === native.sourceReadWindowId
      && processIdentity.pid === native.pid
      && existingCandidate.domain === 'foreground_native'
      && existingCandidate.target.app === existingAuthorization.app
      && existingCandidate.target.pid === existingAuthorization.pid
      && existingCandidate.target.window_id === existingAuthorization.window_id
      && existingAnchor.processStartSeconds === processIdentity.start_seconds
      && existingAnchor.processStartMicros === processIdentity.start_micros;
    const nextNativeSource = {
      ...native,
      rowPopupScope: undefined,
      rowRevisitScope,
      modalScope: undefined,
      modalParentWindowId: undefined,
      ...(retainExistingAuthorization ? {} : {
        authorizedWindowId: undefined,
        authorizedProcessIdentity: undefined,
        authorizedBackgroundWindowId: undefined,
      }),
    };
    const options = this.safeOptions({
      ...this.options,
      mode: 'observe',
      nativeSource: nextNativeSource,
    });
    await this.replace(generation, options,
      retainExistingAuthorization ? existingAuthorization : null,
      retainExistingAuthorization ? existingCandidate : null);
    if (this.closing || !this.pipeline || this.phase !== (retainExistingAuthorization ? 'authorized' : 'observing') || this.cleanupIsUnconfirmed()
      || (this.projection?.root && !TERMINAL.has(this.projection.root.state))) {
      throw new Error('LIST-01 Source scope was not safely installed; the frozen task was not submitted.');
    }
    if (retainExistingAuthorization && existingAuthorization && existingAnchor) {
      await this.waitForRetainedRowRevisitCandidate(this.pipeline, generation,
        existingAuthorization, existingAnchor);
      return;
    }
    await this.waitForRowEditSourceCandidate(this.pipeline, generation, 'LIST-01');
  }

  /** Installs the exact Source-only LIST-04 popup ceiling before Host admission.
   * A changed ceiling starts a fresh observe-only lease and deliberately drops
   * any previous window permission; the caller must still pass the frozen task
   * and window-consent gates independently. */
  async prepareFrozenRowEditTask(command: CreateFrozenRowEditTaskCommand): Promise<void> {
    const rowPopupScope = rowPopupScopeForFrozenTask(command.profile, command.allowed_row_edit_scope);
    const native = this.options.nativeSource;
    if (!native || native.bundleId !== 'com.lingxi.computer-user.mvp-fixture'
      || native.pid === undefined || native.sourceReadWindowId === undefined || native.tableScope === undefined
      || !sameTableScope(native.tableScope, rowPopupScope.target.table_scope)) {
      throw new Error('LIST-04 requires the fixed Interaction Fixture Source window and exact row table scope.');
    }
    const root = this.projection?.root;
    if (this.closing || !this.pipeline || this.change !== null || this.configurationLocks.size > 0
      || this.phase === 'authorizing' || this.phase === 'switching' || this.phase === 'unavailable'
      || this.ownedRegistration !== null || this.ownedLifecycleTask !== null || this.ownedActivationPending
      || this.cleanupIsUnconfirmed() || (root && !TERMINAL.has(root.state))) {
      throw new Error('LIST-04 Source scope cannot change while the session is busy or cleanup is uncertain.');
    }
    if (native.rowPopupScope && JSON.stringify(native.rowPopupScope) === JSON.stringify(rowPopupScope)
      && this.authorized === null && this.phase === 'observing') {
      await this.waitForRowEditSourceCandidate(this.pipeline, this.generation);
      return;
    }

    const generation = ++this.generation;
    this.cancelPendingConsent();
    this.cancelPromptControllers();
    const options = this.safeOptions({
      ...this.options,
      mode: 'observe',
      nativeSource: { ...native, rowPopupScope },
    });
    await this.replace(generation, options, null);
    if (this.closing || !this.pipeline || this.phase !== 'observing' || this.cleanupIsUnconfirmed()
      || (this.projection?.root && !TERMINAL.has(this.projection.root.state))) {
      throw new Error('LIST-04 Source scope was not safely installed; the frozen task was not submitted.');
    }
    await this.waitForRowEditSourceCandidate(this.pipeline, generation);
  }

  /** Installs only the fixed read-only Source profile for a frozen MODAL goal.
   * It deliberately does not submit the command to Host or authorize Device input. */
  async prepareFrozenModalObservation(command: CreateFrozenModalTaskCommand): Promise<void> {
    const modalScope = modalScopeForFrozenTask(command.profile, command.allowed_modal_scope);
    const native = this.options.nativeSource;
    const priorAuthorization = this.phase === 'authorized' && this.authorizedDomain === 'foreground_native'
      ? this.authorized : null;
    const priorMatchesApp = !!native && priorAuthorization?.app === native.bundleId;
    const fixedParent = native?.sourceReadWindowId
      ?? (priorMatchesApp ? priorAuthorization?.window_id : undefined)
      ?? native?.authorizedWindowId;
    const fixedPid = native?.pid ?? (priorMatchesApp ? priorAuthorization?.pid : undefined);
    if (!native || native.bundleId !== 'com.lingxi.computer-user.mvp-fixture'
      || fixedPid === undefined || fixedParent === undefined
      || (native.modalParentWindowId !== undefined && native.modalParentWindowId !== fixedParent)
      || (native.authorizedWindowId !== undefined && native.authorizedWindowId !== fixedParent)
      || (priorAuthorization !== null && (!priorMatchesApp || priorAuthorization.window_id !== fixedParent
        || priorAuthorization.pid !== fixedPid))
      || native.referencePlanner === true
      || native.backgroundWindowId !== undefined || native.authorizedBackgroundWindowId !== undefined
      || this.ownedRegistration !== null || this.options.ownedDocument !== undefined) {
      throw new Error('MODAL observation requires the fixed foreground Interaction Fixture parent window.');
    }
    const root = this.projection?.root;
    if (this.closing || !this.pipeline || this.change !== null || this.configurationLocks.size > 0
      || this.phase === 'authorizing' || this.phase === 'switching' || this.phase === 'unavailable'
      || this.ownedLifecycleTask !== null || this.ownedActivationPending || this.cleanupIsUnconfirmed()
      || (root && !TERMINAL.has(root.state))) {
      throw new Error('MODAL Source scope cannot change while the session is busy or cleanup is uncertain.');
    }
    const alreadyPrepared = native.modalScope && JSON.stringify(native.modalScope) === JSON.stringify(modalScope)
      && native.modalParentWindowId === fixedParent && native.sourceReadWindowId === fixedParent
      && native.pid === fixedPid && native.tableScope === undefined && native.rowPopupScope === undefined
      && native.rowRevisitScope === undefined && this.authorized === null && this.phase === 'observing';
    if (alreadyPrepared) {
      if (this.authorization.can_authorize && this.authorization.candidate) return;
      if (!this.pipeline) throw new Error('MODAL Source scope was not safely installed; no task was submitted.');
      await this.waitForRowEditSourceCandidate(this.pipeline, this.generation, 'MODAL');
      return;
    }

    const generation = ++this.generation;
    this.cancelPendingConsent();
    this.cancelPromptControllers();
    const options = this.safeOptions({
      ...this.options,
      mode: 'observe',
      nativeSource: {
        ...native,
        pid: fixedPid,
        sourceReadWindowId: fixedParent,
        tableScope: undefined,
        rowPopupScope: undefined,
        rowRevisitScope: undefined,
        modalScope,
        modalParentWindowId: fixedParent,
      },
    });
    await this.replace(generation, options, null);
    if (this.closing || !this.pipeline || this.phase !== 'observing' || this.cleanupIsUnconfirmed()
      || (this.projection?.root && !TERMINAL.has(this.projection.root.state))) {
      throw new Error('MODAL Source scope was not safely installed; no task was submitted.');
    }
    await this.waitForRowEditSourceCandidate(this.pipeline, generation, 'MODAL');
  }

  /** Admits only the exact catalog-derived MODAL task after Main prepared Source and got parent consent. */
  async submitFrozenModalTask(command: CreateFrozenModalTaskCommand): Promise<UiProjection> {
    const pipeline = this.pipeline;
    const native = this.options.nativeSource;
    const modalScope = modalScopeForFrozenTask(command.profile, command.allowed_modal_scope);
    const parentWindowId = native?.modalParentWindowId;
    const beforeRootId = pipeline?.projection?.root?.root_task_id ?? null;
    if (this.closing || !pipeline || !native || native.bundleId !== 'com.lingxi.computer-user.mvp-fixture'
      || this.phase !== 'authorized' || this.authorizedDomain !== 'foreground_native'
      || this.change !== null || this.configurationLocks.size > 0 || this.cleanupIsUnconfirmed()
      || (pipeline.projection?.root && !TERMINAL.has(pipeline.projection.root.state))
      || native.modalScope === undefined || JSON.stringify(native.modalScope) !== JSON.stringify(modalScope)
      || native.sourceReadWindowId === undefined || native.sourceReadWindowId !== parentWindowId
      || native.rowRevisitScope !== undefined || native.tableScope !== undefined || native.rowPopupScope !== undefined
      || parentWindowId === undefined
      || !this.authorized || this.authorized.app !== native.bundleId || this.authorized.pid !== native.pid
      || this.authorized.window_id !== parentWindowId) {
      throw new Error('The exact frozen MODAL Source and authorized parent are required before Host admission.');
    }
    const generation = this.generation;
    const admissionGeneration = this.modalAdmissionGeneration;
    const admitted = await pipeline.operator(command);
    const root = admitted?.root;
    const liveRoot = pipeline.projection?.root;
    if (!admitted || !root || !liveRoot || root.root_task_id === beforeRootId
      || liveRoot.root_task_id !== root.root_task_id || liveRoot.task_revision !== root.task_revision
      || liveRoot.root_epoch !== root.root_epoch || this.closing || this.pipeline !== pipeline
      || generation !== this.generation || admissionGeneration !== this.modalAdmissionGeneration
      || this.phase !== 'authorized' || this.authorizedDomain !== 'foreground_native'
      || this.authorized?.app !== native.bundleId || this.authorized.pid !== native.pid
      || this.authorized.window_id !== parentWindowId
      || this.options.nativeSource?.modalParentWindowId !== parentWindowId
      || JSON.stringify(this.options.nativeSource?.modalScope) !== JSON.stringify(modalScope)) {
      throw new Error('Host did not confirm the exact frozen MODAL task admission.');
    }
    this.modalActivationAnchor = {
      root_task_id: root.root_task_id,
      task_revision: root.task_revision,
      root_epoch: root.root_epoch,
      catalog_id: command.profile.catalog_id,
      selector: command.profile.selector,
      task_id: command.profile.task_id,
      seed: command.profile.seed,
      scope: modalScope,
      app: native.bundleId,
      pid: native.pid,
      window_id: parentWindowId,
    };
    return admitted;
  }

  async prepareFrozenOwnedDocumentTask(command: CreateFrozenOwnedDocumentTaskCommand): Promise<void> {
    const services = this.ownedServices;
    const profile = command.profile;
    if (!services?.createFrozenUntitledRunner || profile.suite !== 'textedit' || profile.seed !== 1
      || !/^TEXTEDIT-(0[1-9]|10)$/.test(profile.task_id)
      || !command.allowed_owned_document_scope.no_other_files
      || command.allowed_owned_document_scope.initial_state !== 'absent_untitled_first_save'
      || this.firstSaveRunner || this.firstSaveUntitledRegistration || this.ownedRegistration) {
      throw new Error('The exact frozen TEXTEDIT-01..10 first-save owner is unavailable.');
    }
    const root = this.projection?.root;
    if (this.closing || !this.pipeline || this.change !== null || this.configurationLocks.size > 0
      || this.phase === 'authorizing' || this.phase === 'switching' || this.phase === 'unavailable'
      || this.cleanupIsUnconfirmed() || (root && !TERMINAL.has(root.state))) {
      throw new Error('TextEdit first-save cannot start while the current session is busy or cleanup is uncertain.');
    }
    if (this.ownedLifecycleTask) throw new Error('Another owned-document lifecycle operation is already active.');
    const operation = this.prepareFrozenOwnedDocumentTaskInner(command, services);
    this.ownedLifecycleTask = operation;
    try { await operation; }
    finally { if (this.ownedLifecycleTask === operation) this.ownedLifecycleTask = null; }
  }

  private async prepareFrozenOwnedDocumentTaskInner(
    command: CreateFrozenOwnedDocumentTaskCommand,
    services: OwnedDocumentSessionServices,
  ): Promise<void> {
    const taskId = command.profile.task_id as FrozenTextEditTaskId;
    const generation = ++this.generation;
    this.cancelPendingConsent();
    this.cancelPromptControllers();
    this.reason = 'Preparing the frozen TextEdit first-save task…';
    this.phase = 'switching';
    this.publish();
    let runner: OwnedDocumentLaunchRunner | null = null;
    try {
      runner = services.createFrozenUntitledRunner!(taskId);
      const registration = await runner.launchFrozenUntitled!();
      const scope = registration.allowedFirstSaveScope();
      const requestedContents = registration.requestedContents();
      if (!firstSaveScopeMatches(scope, command.allowed_owned_document_scope)
        || requestedContents === null || requestedContents.length === 0
        || Buffer.byteLength(requestedContents, 'utf8') > 2048
        || !await registration.activateForObservation()) {
        throw new Error('The TextEdit launch does not match its frozen first-save scope.');
      }
      if (generation !== this.generation || this.closing) throw new Error('TextEdit first-save preparation was cancelled.');
      this.firstSaveRunner = runner;
      this.ownedRunner = runner;
      this.firstSaveUntitledRegistration = registration;
      this.firstSaveProfile = structuredClone(command.profile);
      this.firstSaveScope = scope;
      this.firstSaveRequestedContents = requestedContents;
      this.firstSaveFlow = null;
      this.firstSaveClockDomain = null;
      this.firstSaveAdmittedRoot = null;
      this.firstSavePromotion = null;
      const nativeSource = {
        helperPath: this.options.nativeSource?.helperPath ?? resolve(dirname(this.options.binaries.source), 'cu-macos-source'),
        ...(this.options.nativeSource?.guardHelperPath ? { guardHelperPath: this.options.nativeSource.guardHelperPath } : {}),
        bundleId: 'com.apple.TextEdit', pid: registration.processId(),
      };
      const options = this.safeOptions({
        ...this.options,
        mode: 'observe',
        nativeSource,
        ownedDocument: undefined,
        ownedDocumentValueAuthorization: undefined,
        ownedDocumentSaveAuthorization: undefined,
        ownedDocumentReferencePlanner: undefined,
        ownedDocumentRootRevisit: undefined,
        ownedUntitledDocument: registration,
        ownedFirstSaveBootstrap: { registration, requestedContents },
        ownedFirstSaveControlHandler: message => this.handleOwnedFirstSaveControl(message),
      });
      await this.replace(generation, options, null);
      const phaseAfterReplace = this.phase as NativeAuthorization['phase'];
      if (generation !== this.generation || this.closing || !this.pipeline || phaseAfterReplace !== 'observing'
        || this.cleanupIsUnconfirmed() || (this.projection?.root && !TERMINAL.has(this.projection.root.state))) {
        throw new Error('TextEdit first-save observation was not safely installed.');
      }
      const { ownedFirstSaveBootstrap: _privateBootstrap, ...retainedOptions } = this.options;
      this.options = retainedOptions;
      this.reason = null;
      this.publish();
    } catch {
      this.firstSaveFlow?.terminate();
      this.firstSaveFlow = null;
      this.firstSaveUntitledRegistration = null;
      this.firstSaveProfile = null;
      this.firstSaveScope = null;
      this.firstSaveRequestedContents = null;
      if (runner) {
        const stopped = await runner.stopAll().catch(() => ['unknown'] as const);
        if (stopped.some(result => result !== 'stopped')) {
          this.cleanupUnconfirmed = true;
          this.firstSaveRunner = runner;
        } else if (this.firstSaveRunner === runner) this.firstSaveRunner = null;
        if (stopped.every(result => result === 'stopped') && this.ownedRunner === runner) this.ownedRunner = null;
      }
      this.phase = 'unavailable';
      this.reason = 'TextEdit first-save observation could not be prepared safely.';
      this.publish();
      throw new Error('TextEdit first-save observation could not be prepared safely.');
    }
  }

  async submitFrozenOwnedDocumentTask(command: CreateFrozenOwnedDocumentTaskCommand): Promise<UiProjection> {
    const pipeline = this.pipeline;
    const root = this.projection?.root;
    if (!pipeline?.submitFrozenOwnedDocumentTask || !this.firstSaveUntitledRegistration
      || !this.firstSaveScope || !this.firstSaveProfile || !this.firstSaveRequestedContents
      || !firstSaveScopeMatches(this.firstSaveScope, command.allowed_owned_document_scope)
      || command.profile.catalog_id !== this.firstSaveProfile.catalog_id
      || command.profile.selector !== this.firstSaveProfile.selector
      || command.profile.task_id !== this.firstSaveProfile.task_id || command.profile.seed !== 1
      || this.phase !== 'observing' || this.closing || this.cleanupIsUnconfirmed()
      || (root && !TERMINAL.has(root.state)) || this.firstSaveAdmittedRoot) {
      throw new Error('The prepared TextEdit first-save owner does not match this frozen task.');
    }
    const generation = this.generation;
    const admitted = await pipeline.submitFrozenOwnedDocumentTask(command);
    const admittedRoot = admitted.root;
    const current = this.pipeline?.projection?.root;
    if (!admittedRoot || !current || current.root_task_id !== admittedRoot.root_task_id
      || current.task_revision !== admittedRoot.task_revision || current.root_epoch !== admittedRoot.root_epoch
      || this.pipeline !== pipeline || generation !== this.generation || this.closing
      || this.firstSaveUntitledRegistration === null || this.options.ownedUntitledDocument !== this.firstSaveUntitledRegistration) {
      throw new Error('Host did not confirm the exact frozen TextEdit first-save Root.');
    }
    this.firstSaveAdmittedRoot = {
      root_task_id: admittedRoot.root_task_id,
      task_revision: admittedRoot.task_revision,
      root_epoch: admittedRoot.root_epoch,
    };
    return admitted;
  }

  private firstSaveRootIsCurrent(scope: OwnedFirstSaveScope): boolean {
    const projection = this.pipeline?.projection ?? this.projection;
    const root = projection?.root;
    const anchor = this.firstSaveAdmittedRoot;
    return this.phase === 'observing' && !this.closing && this.change === null
      && this.configurationLocks.size === 0 && !this.cleanupIsUnconfirmed()
      && projection?.stop_status === 'not_stopped'
      && !!root && !!anchor && ['running', 'waiting_evidence'].includes(root.state)
      && root.root_task_id === anchor.root_task_id && root.task_revision === anchor.task_revision
      && root.root_epoch === anchor.root_epoch && scope.root_task_id === anchor.root_task_id
      && scope.task_revision === anchor.task_revision && scope.root_epoch === anchor.root_epoch
      && projection?.capabilities?.identity.session_epoch === scope.session_epoch;
  }

  private firstSaveRootIdentityMatches(scope: OwnedFirstSaveScope): boolean {
    const anchor = this.firstSaveAdmittedRoot;
    return !!anchor && scope.root_task_id === anchor.root_task_id
      && scope.task_revision === anchor.task_revision && scope.root_epoch === anchor.root_epoch;
  }

  /** The Host publishes its public Root projection separately from the private fd3 grant. */
  private waitForFirstSaveRoot(scope: OwnedFirstSaveScope): Promise<boolean> {
    const pipeline = this.pipeline;
    const anchor = this.firstSaveAdmittedRoot;
    const generation = this.generation;
    if (!pipeline || !anchor || !this.firstSaveRootIdentityMatches(scope)) return Promise.resolve(false);

    const evaluate = (): boolean | null => {
      if (this.pipeline !== pipeline || this.closing || this.generation !== generation
        || this.phase !== 'observing' || this.change !== null || this.configurationLocks.size > 0
        || this.cleanupIsUnconfirmed() || this.firstSaveAdmittedRoot !== anchor) return false;
      const projection = pipeline.projection;
      const root = projection?.root;
      if (root && (root.root_task_id !== anchor.root_task_id || root.task_revision !== anchor.task_revision
        || root.root_epoch !== anchor.root_epoch || TERMINAL.has(root.state))) return false;
      const sessionEpoch = projection?.capabilities?.identity.session_epoch;
      if (sessionEpoch !== undefined && sessionEpoch !== scope.session_epoch) return false;
      return this.firstSaveRootIsCurrent(scope) ? true : null;
    };

    const immediate = evaluate();
    if (immediate !== null) return Promise.resolve(immediate);
    return new Promise<boolean>(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (accepted: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        pipeline.off('projection', onProjection);
        pipeline.off('stopAck', onStop);
        this.off('controlStop', onStop);
        resolve(accepted);
      };
      const onProjection = (): void => {
        const result = evaluate();
        if (result !== null) finish(result);
      };
      const onStop = (): void => finish(false);
      pipeline.on('projection', onProjection);
      pipeline.on('stopAck', onStop);
      this.on('controlStop', onStop);
      timer = setTimeout(() => finish(false), 500);
      timer.unref?.();
      onProjection();
    });
  }

  private firstSaveAdmittedRootIsCurrent(): boolean {
    const projection = this.pipeline?.projection;
    const root = projection?.root;
    const anchor = this.firstSaveAdmittedRoot;
    return this.phase === 'observing' && !this.closing && this.change === null
      && this.configurationLocks.size === 0 && !this.cleanupIsUnconfirmed()
      && projection?.stop_status === 'not_stopped'
      && !!root && !!anchor && !TERMINAL.has(root.state)
      && root.root_task_id === anchor.root_task_id && root.task_revision === anchor.task_revision
      && root.root_epoch === anchor.root_epoch;
  }

  private async handleOwnedFirstSaveControl(message: OwnedFirstSaveHostMessage): Promise<OwnedFirstSaveMainReply | null> {
    const requestId = message.request_id;
    if (message.type === 'first_save_abort') {
      this.cancelFirstSaveHandoff();
      this.cancelFirstSaveRootRevisit();
      this.firstSaveFlow?.terminate();
      this.firstSaveFlow = null;
      this.firstSaveClockDomain = null;
      this.firstSaveAdmittedRoot = null;
      this.firstSavePendingRootRevisitAnchor = null;
      this.firstSaveRootRevisitAnchor = null;
      return null;
    }
    if (message.type === 'first_save_authorize') {
      try {
        const request = message.request;
        if (!record(request) || !record(request['grant']) || !record(request['grant']['scope'])
          || !record(request['grant']['source_proof']) || !record(request['grant']['source_proof']['read'])) {
          throw new Error('first-save Engine request is malformed');
        }
        const grant = request['grant'] as unknown as OwnedFirstSaveOneShotGrant;
        const scope = grant.scope;
        const registration = this.firstSaveUntitledRegistration;
        const profile = this.firstSaveProfile;
        const expectedScope = this.firstSaveScope;
        const requestedContents = this.firstSaveRequestedContents;
        if (!registration || !profile || !expectedScope || requestedContents === null
          || !firstSaveScopeMatches(registration.allowedFirstSaveScope(), expectedScope)
          || scope.task_id !== profile.task_id || scope.untitled_registration_id === ''
          || scope.owner_process.pid !== registration.processId()) {
          throw new Error('first-save Engine request is outside the admitted frozen TextEdit Root');
        }
        if (!await this.waitForFirstSaveRoot(scope)) {
          throw new Error('first-save Engine request is outside the current frozen TextEdit Root');
        }
        const readClockDomain = grant.source_proof.read.clock_domain;
        if (typeof readClockDomain !== 'string' || readClockDomain.length === 0 || readClockDomain.length > 128) {
          throw new Error('first-save Source clock domain is invalid');
        }
        const nowMs = this.firstSaveNowMs();
        if (!this.firstSaveFlow) {
          if (grant.stage !== OWNED_FIRST_SAVE_STAGES[0]) throw new Error('first-save must start at the receiver stage');
          this.firstSaveFlow = registration.beginFirstSave({
            root_task_id: scope.root_task_id,
            task_revision: scope.task_revision,
            root_epoch: scope.root_epoch,
            attempt_id: scope.attempt_id,
            session_epoch: scope.session_epoch,
          }, grant, nowMs, readClockDomain);
          this.firstSaveClockDomain = readClockDomain;
        } else {
          if (readClockDomain !== this.firstSaveClockDomain) throw new Error('first-save clock domain changed');
          this.firstSaveFlow.adoptNextGrant(grant, nowMs, readClockDomain);
        }
        this.firstSaveFlow.authorizeExecutionRequest(request, nowMs, readClockDomain);
        return { type: 'first_save_authorized', version: 1, request_id: requestId, accepted: true };
      } catch {
        this.firstSaveFlow?.terminate();
        this.firstSaveFlow = null;
        this.firstSaveClockDomain = null;
        this.firstSaveAdmittedRoot = null;
        if (!this.firstSaveFlow && this.firstSaveUntitledRegistration && !this.firstSavePromotion) {
          await this.firstSaveUntitledRegistration.stop().catch(() => 'unknown');
        }
        return { type: 'first_save_authorized', version: 1, request_id: requestId, accepted: false };
      }
    }
    if (message.type === 'first_save_receipt') {
      try {
        const flow = this.firstSaveFlow;
        const clockDomain = this.firstSaveClockDomain;
        if (!flow || !clockDomain || !this.firstSaveRootIsCurrent(flow.currentGrant().scope)) {
          throw new Error('first-save receipt has no current authorized Root');
        }
        flow.acceptCompleted(message.intent_id, message.receipt, this.firstSaveNowMs(), clockDomain);
        return { type: 'first_save_receipt_accepted', version: 1, request_id: requestId, accepted: true };
      } catch {
        this.firstSaveFlow?.terminate();
        this.firstSaveFlow = null;
        this.firstSaveClockDomain = null;
        this.firstSaveAdmittedRoot = null;
        return { type: 'first_save_receipt_accepted', version: 1, request_id: requestId, accepted: false };
      }
    }
    if (message.type === 'first_save_promote') {
      try {
        const flow = this.firstSaveFlow;
        const clockDomain = this.firstSaveClockDomain;
        if (!flow || !clockDomain || !this.firstSaveRootIsCurrent(flow.receiptChain().scope)) {
          throw new Error('first-save promotion has no current Root');
        }
        const receiptChain = flow.receiptChain();
        const finalReceipt = receiptChain.receipts.at(-1);
        if (!finalReceipt || finalReceipt.stage !== 'commit_save'
          || finalReceipt.scope.attempt_id !== receiptChain.scope.attempt_id) {
          throw new Error('first-save promotion has no exact completed Save receipt');
        }
        const promotionChallenge = message.challenge as OwnedFirstSavePromotionChallenge;
        const result = flow.promote(promotionChallenge, this.firstSaveNowMs(), clockDomain, this.now());
        if (result.completion.scope.root_task_id !== receiptChain.scope.root_task_id
          || result.completion.scope.task_revision !== receiptChain.scope.task_revision
          || result.completion.scope.root_epoch !== receiptChain.scope.root_epoch
          || result.completion.scope.attempt_id !== receiptChain.scope.attempt_id
          || !isCanonicalSourceNamespace(promotionChallenge.saved_document_proof.identity_boundary.namespace)
          || clockDomain !== nativeMacosWallClockDomain(receiptChain.scope.session_epoch)) {
          throw new Error('first-save promotion changed its frozen Root or Attempt');
        }
        this.firstSavePendingRootRevisitAnchor = {
          scope: structuredClone(receiptChain.scope),
          finalReceipt: structuredClone(finalReceipt),
          receiptChain: structuredClone(receiptChain),
          firstSaveSourceNamespace: promotionChallenge.saved_document_proof.identity_boundary.namespace,
          firstSaveClockDomain: clockDomain,
          registration: result.registration,
          registrationInfo: structuredClone(result.completion.registration),
        };
        const deviceToken = randomBytes(32).toString('hex');
        let sourceToken = randomBytes(32).toString('hex');
        while (sourceToken === deviceToken) sourceToken = randomBytes(32).toString('hex');
        this.firstSavePromotion = { ...result, deviceToken, sourceToken };
        this.firstSaveFlow = null;
        this.firstSaveClockDomain = null;
        return {
          type: 'first_save_promoted', version: 1, request_id: requestId,
          completion: result.completion, new_device_token: deviceToken, new_source_token: sourceToken,
        };
      } catch {
        this.firstSaveFlow?.terminate();
        this.firstSaveFlow = null;
        this.firstSaveClockDomain = null;
        this.firstSavePendingRootRevisitAnchor = null;
        this.firstSaveAdmittedRoot = null;
        return { type: 'first_save_rejected', version: 1, request_id: requestId, reason_code: 'promotion_rejected' };
      }
    }
    if (message.type === 'first_save_watch_handoff') {
      const existingHandoff = this.firstSaveHandoffController;
      try {
        const promotion = this.firstSavePromotion;
        const pipeline = this.pipeline;
        if (existingHandoff || !promotion || !pipeline?.handoffOwnedFirstSave || this.closing
          || !this.firstSaveRootIsCurrent(promotion.completion.scope)) {
          throw new Error('first-save watch handoff has no current promotion');
        }
        const scope = promotion.completion.scope;
        const root = { root_task_id: scope.root_task_id, task_revision: scope.task_revision, root_epoch: scope.root_epoch };
        const pipelineAtStart = pipeline;
        const generationAtStart = this.generation;
        const handoffGeneration = ++this.firstSaveHandoffGeneration;
        const controller = new AbortController();
        this.firstSaveHandoffController = controller;
        const deadlineAtMs = ownedFirstSaveHandoffDeadline(performance.now());
        const timeout = setTimeout(() => controller.abort(), OWNED_FIRST_SAVE_HANDOFF_BUDGET_MS);
        timeout.unref?.();
        try {
          await pipeline.handoffOwnedFirstSave(promotion.registration, promotion.deviceToken, promotion.sourceToken,
            controller.signal, deadlineAtMs, root);
          if (!this.firstSaveHandoffIsCurrent(pipelineAtStart, generationAtStart, handoffGeneration, controller, root)) {
            throw new Error('first-save handoff was cancelled or its frozen Root changed');
          }
        } finally {
          clearTimeout(timeout);
          if (this.firstSaveHandoffController === controller) this.firstSaveHandoffController = null;
        }
        this.ownedRegistration = promotion.registration;
        this.ownedRunner = this.firstSaveRunner;
        this.firstSaveUntitledRegistration = null;
        this.firstSavePromotion = null;
        const pendingRevisitAnchor = this.firstSavePendingRootRevisitAnchor;
        const handoffSessionEpoch = pendingRevisitAnchor ? pendingRevisitAnchor.scope.session_epoch + 1 : null;
        const firstSaveClockDomain = pendingRevisitAnchor?.firstSaveClockDomain;
        if (!pendingRevisitAnchor || handoffSessionEpoch === null || !Number.isSafeInteger(handoffSessionEpoch)
          || handoffSessionEpoch <= pendingRevisitAnchor.scope.session_epoch
          || !isCanonicalSourceNamespace(pendingRevisitAnchor.firstSaveSourceNamespace)
          || firstSaveClockDomain !== nativeMacosWallClockDomain(pendingRevisitAnchor.scope.session_epoch)) {
          throw new Error('first-save promotion lost the Root revisit anchor');
        }
        const handoffClockDomain = nativeMacosWallClockDomain(handoffSessionEpoch);
        if (!handoffClockDomain) throw new Error('first-save promoted Source clock is invalid');
        this.firstSaveRootRevisitAnchor = { ...pendingRevisitAnchor, handoffSessionEpoch, handoffClockDomain };
        this.firstSavePendingRootRevisitAnchor = null;
        this.firstSaveHandoffReadOnly = true;
        this.firstSaveAdmittedRoot = null;
        const { ownedUntitledDocument: _untitled, ownedFirstSaveBootstrap: _bootstrap,
          ownedFirstSaveControlHandler: _handler, ...fileBackedOptions } = this.options;
        this.options = { ...fileBackedOptions, ownedDocument: promotion.registration };
        return { type: 'first_save_watch_ready', version: 1, request_id: requestId, accepted: true };
      } catch {
        this.cancelFirstSaveHandoff();
        this.firstSavePendingRootRevisitAnchor = null;
        this.firstSaveRootRevisitAnchor = null;
        this.firstSaveFlow?.terminate();
        this.firstSaveFlow = null;
        this.firstSaveClockDomain = null;
        this.firstSavePromotion = null;
        this.firstSaveAdmittedRoot = null;
        return { type: 'first_save_watch_ready', version: 1, request_id: requestId, accepted: false };
      }
    }
    if (message.type === 'first_save_revisit') {
      let controller: AbortController | null = null;
      try {
        const anchor = this.firstSaveRootRevisitAnchor;
        const pipeline = this.pipeline;
        if (!anchor || !pipeline?.revisitFirstSaveOwnedRoot || !this.firstSaveHandoffReadOnly
          || this.ownedRegistration !== anchor.registration || this.options.ownedDocument !== anchor.registration
          || this.firstSaveRootRevisitController || this.closing || this.change !== null
          || this.configurationLocks.size > 0 || this.cleanupIsUnconfirmed()) {
          throw new Error('first-save Root revisit is unavailable');
        }
        const root = await this.waitForFirstSaveRootRevisitProjection(message.challenge, anchor, pipeline);
        if (!root) throw new Error('the exact first-save Root is not active for revisit');
        const challenge = validateOwnedRevisitChallenge(message.challenge, anchor.registrationInfo,
          root, anchor.handoffSessionEpoch, this.firstSaveNowMs());
        const promotedSourceNamespace = this.validateFirstSaveRootRevisitAnchor(challenge, anchor);

        // The Engine challenge is one-shot. Consume its Main anchor before any
        // close/reopen await so a timeout or late response cannot be replayed.
        this.firstSaveRootRevisitAnchor = null;
        const generation = ++this.firstSaveRootRevisitGeneration;
        const pipelineAtStart = pipeline;
        const nativeGeneration = this.generation;
        const rootIdentity = {
          root_task_id: challenge.root_task_id,
          task_revision: challenge.task_revision,
          root_epoch: challenge.root_epoch,
        };
        controller = new AbortController();
        this.firstSaveRootRevisitController = controller;
        const operation = pipeline.revisitFirstSaveOwnedRoot(
          challenge, controller.signal, rootIdentity, promotedSourceNamespace,
        );
        const result = await operation;
        if (!this.firstSaveRootRevisitIsCurrent(pipelineAtStart, nativeGeneration, generation,
          controller, rootIdentity, anchor.handoffSessionEpoch)) {
          await result.registration.stop().catch(() => 'unknown');
          throw new Error('first-save Root revisit was cancelled or its Root changed');
        }
        this.ownedRegistration = result.registration;
        this.ownedRunner = this.firstSaveRunner;
        this.options = this.safeOptions({
          ...this.options,
          mode: 'observe',
          nativeSource: {
            ...this.options.nativeSource!,
            bundleId: OWNED_DOCUMENT_BUNDLE,
            pid: result.completion.new_registration.pid,
            authorizedWindowId: undefined,
            authorizedProcessIdentity: undefined,
            sourceReadWindowId: undefined,
            modalParentWindowId: undefined,
            modalScope: undefined,
            rowRevisitScope: undefined,
            rowPopupScope: undefined,
            tableScope: undefined,
            backgroundWindowId: undefined,
            referencePlanner: undefined,
          },
          ownedDocument: result.registration,
          ownedUntitledDocument: undefined,
          ownedFirstSaveBootstrap: undefined,
          ownedFirstSaveControlHandler: this.options.ownedFirstSaveControlHandler,
          ownedDocumentValueAuthorization: undefined,
          ownedDocumentSaveAuthorization: undefined,
          ownedDocumentReferencePlanner: undefined,
          ownedDocumentRootRevisit: undefined,
        });
        this.firstSavePendingRootRevisitAnchor = null;
        this.firstSaveScope = null;
        this.firstSaveRequestedContents = null;
        return {
          type: 'first_save_revisited', version: 1, request_id: requestId,
          completion: result.completion, new_device_token: result.deviceToken, new_source_token: result.sourceToken,
        };
      } catch {
        this.firstSaveRootRevisitAnchor = null;
        this.firstSavePendingRootRevisitAnchor = null;
        controller?.abort();
        return { type: 'first_save_rejected', version: 1, request_id: requestId, reason_code: 'revisit_rejected' };
      } finally {
        if (controller && this.firstSaveRootRevisitController === controller) {
          this.firstSaveRootRevisitController = null;
        }
      }
    }
    return null;
  }

  private firstSaveNowMs(): number {
    const pipeline = this.pipeline;
    if (!pipeline || !Number.isSafeInteger(pipeline.clockOriginUnixMs)) throw new Error('first-save clock is unavailable');
    const nowMs = this.now() - pipeline.clockOriginUnixMs;
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('first-save clock is invalid');
    return nowMs;
  }

  private async waitForFirstSaveRootRevisitProjection(
    value: unknown,
    anchor: FirstSaveRootRevisitAnchor,
    pipeline: Pipeline,
  ): Promise<NonNullable<UiProjection['root']> | null> {
    if (!record(value) || !Number.isSafeInteger(value['deadline_ms'])) return null;
    const deadlineMs = value['deadline_ms'] as number;
    const generation = this.generation;
    const evaluate = (): NonNullable<UiProjection['root']> | null | false => {
      if (this.pipeline !== pipeline || this.generation !== generation || this.closing
        || this.phase !== 'observing' || this.change !== null || this.configurationLocks.size > 0
        || this.cleanupIsUnconfirmed() || !this.firstSaveHandoffReadOnly
        || this.firstSaveRootRevisitAnchor !== anchor || this.firstSaveNowMs() >= deadlineMs) return false;
      const projection = pipeline.projection;
      if (!projection) return null;
      const epoch = projection.capabilities?.identity.session_epoch;
      if (epoch === undefined || epoch < anchor.handoffSessionEpoch) return null;
      if (epoch !== anchor.handoffSessionEpoch || projection.stop_status !== 'not_stopped') return false;
      if (projection.capabilities?.identity.clock_domain !== anchor.handoffClockDomain) return false;
      const root = projection.root;
      if (root && (root.root_task_id !== anchor.scope.root_task_id
        || root.task_revision !== anchor.scope.task_revision || root.root_epoch !== anchor.scope.root_epoch
        || TERMINAL.has(root.state))) return false;
      return root && ['running', 'waiting_evidence'].includes(root.state) ? root : null;
    };
    const immediate = evaluate();
    if (immediate !== null) return immediate || null;
    return new Promise(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (root: NonNullable<UiProjection['root']> | null): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        pipeline.off('projection', onProjection);
        pipeline.off('stopAck', onStop);
        this.off('controlStop', onStop);
        resolve(root);
      };
      const onProjection = (): void => {
        const result = evaluate();
        if (result !== null) finish(result || null);
      };
      const onStop = (): void => finish(null);
      pipeline.on('projection', onProjection);
      pipeline.on('stopAck', onStop);
      this.on('controlStop', onStop);
      const timeoutMs = Math.min(500, Math.max(1, deadlineMs - this.firstSaveNowMs()));
      timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
      onProjection();
    });
  }

  private validateFirstSaveRootRevisitAnchor(
    challenge: OwnedRevisitChallenge,
    anchor: FirstSaveRootRevisitAnchor,
  ): string {
    const receipt = anchor.finalReceipt;
    const scope = anchor.scope;
    validateOwnedFirstSaveReceiptChain(anchor.receiptChain);
    const chainFinalReceipt = anchor.receiptChain.receipts.at(-1);
    const expectedClockDomain = nativeMacosWallClockDomain(anchor.handoffSessionEpoch);
    if (challenge.root_task_id !== scope.root_task_id || challenge.task_revision !== scope.task_revision
      || challenge.root_epoch !== scope.root_epoch || challenge.old_registration_id !== anchor.registrationInfo.registration_id
      || challenge.save_attempt_id !== scope.attempt_id || challenge.save_intent_id !== receipt.intent_id
      || challenge.save_span.from_ms !== receipt.submitted_at_ms || challenge.save_span.to_ms !== receipt.input_end_ms
      || challenge.expected_sha256 !== scope.requested_content_sha256
      || challenge.expected_byte_length !== scope.requested_content_byte_count
      || !isCanonicalSourceNamespace(challenge.old_source_namespace)
      || challenge.old_source_namespace === anchor.firstSaveSourceNamespace
      || challenge.old_device_session_epoch !== anchor.handoffSessionEpoch
      || anchor.handoffSessionEpoch !== scope.session_epoch + 1
      || anchor.firstSaveClockDomain !== nativeMacosWallClockDomain(scope.session_epoch)
      || anchor.handoffClockDomain !== expectedClockDomain
      || challenge.clock_domain !== expectedClockDomain
      || receipt.stage !== 'commit_save' || !chainFinalReceipt
      || JSON.stringify(chainFinalReceipt) !== JSON.stringify(receipt)) {
      throw new Error('first-save Root revisit challenge differs from the accepted saved-file attempt');
    }
    return challenge.old_source_namespace;
  }

  private firstSaveRootRevisitIsCurrent(
    pipeline: Pipeline,
    generation: number,
    handoffGeneration: number,
    controller: AbortController,
    rootIdentity: Pick<OwnedFirstSaveScope, 'root_task_id' | 'task_revision' | 'root_epoch'>,
    sessionEpoch: number,
  ): boolean {
    const projection = pipeline.projection;
    const root = projection?.root;
    return this.pipeline === pipeline && this.generation === generation && !this.closing
      && this.phase === 'observing' && this.change === null && this.configurationLocks.size === 0
      && !this.cleanupIsUnconfirmed() && !controller.signal.aborted && this.firstSaveHandoffReadOnly
      && this.firstSaveRootRevisitController === controller
      && this.firstSaveRootRevisitGeneration === handoffGeneration
      && projection?.stop_status === 'not_stopped'
      && projection.capabilities?.identity.session_epoch === sessionEpoch
      && projection.capabilities?.identity.clock_domain === nativeMacosWallClockDomain(sessionEpoch)
      && !!root && !TERMINAL.has(root.state)
      && root.root_task_id === rootIdentity.root_task_id
      && root.task_revision === rootIdentity.task_revision && root.root_epoch === rootIdentity.root_epoch;
  }

  private cancelFirstSaveRootRevisit(): void {
    this.firstSaveRootRevisitGeneration += 1;
    const controller = this.firstSaveRootRevisitController;
    this.firstSaveRootRevisitController = null;
    controller?.abort();
  }

  private cancelFirstSaveHandoff(): void {
    this.firstSaveHandoffGeneration += 1;
    const controller = this.firstSaveHandoffController;
    this.firstSaveHandoffController = null;
    controller?.abort();
  }

  private firstSaveHandoffIsCurrent(
    pipeline: Pipeline,
    generation: number,
    handoffGeneration: number,
    controller: AbortController,
    rootIdentity: Pick<OwnedFirstSaveScope, 'root_task_id' | 'task_revision' | 'root_epoch'>,
  ): boolean {
    const root = pipeline.projection?.root;
    return this.pipeline === pipeline && this.generation === generation && !this.closing
      && this.phase === 'observing' && this.change === null && this.configurationLocks.size === 0
      && !this.cleanupIsUnconfirmed() && !controller.signal.aborted
      && this.firstSaveHandoffController === controller && this.firstSaveHandoffGeneration === handoffGeneration
      && !!root && !TERMINAL.has(root.state) && root.root_task_id === rootIdentity.root_task_id
      && root.task_revision === rootIdentity.task_revision && root.root_epoch === rootIdentity.root_epoch;
  }

  private canExecuteFrozenModalRoot(): boolean {
    const anchor = this.modalActivationAnchor;
    const native = this.options.nativeSource;
    const root = this.projection?.root;
    return !!anchor && !!native && !!root && this.phase === 'authorized' && this.authorizedDomain === 'foreground_native'
      && !this.closing && this.change === null && this.configurationLocks.size === 0 && !this.cleanupIsUnconfirmed()
      && this.projection?.stop_status === 'not_stopped' && !TERMINAL.has(root.state)
      && root.root_task_id === anchor.root_task_id && root.task_revision === anchor.task_revision
      && root.root_epoch === anchor.root_epoch
      && native.bundleId === anchor.app && native.pid === anchor.pid
      && native.modalParentWindowId === anchor.window_id && native.sourceReadWindowId === anchor.window_id
      && native.rowRevisitScope === undefined && native.tableScope === undefined && native.rowPopupScope === undefined
      && JSON.stringify(native.modalScope) === JSON.stringify(anchor.scope)
      && this.authorized?.app === anchor.app && this.authorized.pid === anchor.pid
      && this.authorized.window_id === anchor.window_id;
  }

  private invalidateModalActivation(): void {
    this.modalAdmissionGeneration += 1;
    this.modalActivationAnchor = null;
  }

  stopAtDevice(scope: StopScope, disposition: StopDisposition, source: StopSource, reason?: string): void {
    this.invalidateModalActivation();
    this.ownedActivationGeneration += 1;
    this.ownedActivationPending = false;
    this.emit('controlStop');
    this.cancelPendingConsent();
    this.ownedSaveAnchor = null;
    if (this.ownedPhase === 'creating' || this.ownedPhase === 'revisiting') {
      this.generation += 1; this.ownedPhase = 'unavailable';
      this.ownedReason = 'The owned-document operation was stopped before verification completed.';
    }
    this.pipeline?.stopAtDevice(scope, disposition, source, reason);
    if (this.phase === 'switching' && !this.closing && this.configurationLocks.size === 0) void this.revokeNativeWindow().catch((error: unknown) => this.emit('log', String(error)));
  }

  /** Main-only execution identity and ledger; never exposed through preload or renderer IPC. */
  get executionSessionIdentity(): object | null { return this.pipeline; }
  get hostDatabasePath(): string | null { return this.pipeline?.hostDatabasePath ?? null; }
  get workflowBrowserProfile(): NonNullable<SupervisorOptions['browserPageProfile']> | null {
    return this.options.browserPageProfile ? { ...this.options.browserPageProfile } : null;
  }

  /** Root-specific cleanup barrier for Main-owned workflow adapters. It never resumes a task. */
  stopTaskAndWait(rootId: string, timeoutMs = 5_000): Promise<boolean> {
    const pipeline = this.pipeline;
    const initial = pipeline?.projection;
    if (!pipeline || !initial?.root || initial.root.root_task_id !== rootId) return Promise.resolve(false);
    if (TERMINAL.has(initial.root.state) && (initial.cleanup === 'released' || initial.cleanup === 'not_needed')) return Promise.resolve(true);
    return new Promise(resolve => {
      let deviceReleased = false;
      let terminal = TERMINAL.has(initial.root!.state);
      let terminalCleanupConfirmed = initial.cleanup === 'released' || initial.cleanup === 'not_needed';
      let projectionRevision = initial.revision;
      let settled = false;
      const finish = (confirmed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pipeline.off('projection', projection);
        pipeline.off('exit', exited);
        this.off('sessionChanged', changed);
        if (!confirmed) this.cleanupUnconfirmed = true;
        resolve(confirmed);
      };
      const changed = () => finish(false);
      const exited = () => finish(false);
      const maybeFinish = () => {
        if (deviceReleased && terminal && terminalCleanupConfirmed) finish(true);
      };
      const projection = (value: UiProjection) => {
        if (this.pipeline !== pipeline) { finish(false); return; }
        if (!Number.isSafeInteger(value.revision) || value.revision <= projectionRevision) return;
        projectionRevision = value.revision;
        if (value.root?.root_task_id !== rootId) { finish(false); return; }
        terminal = TERMINAL.has(value.root.state);
        terminalCleanupConfirmed = value.cleanup === 'released' || value.cleanup === 'not_needed';
        maybeFinish();
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      pipeline.on('projection', projection);
      pipeline.on('exit', exited);
      this.on('sessionChanged', changed);
      try {
        if (!pipeline.stopAtDeviceAndWait) {
          // Older/test pipeline ports can still receive the direct Stop, but cannot confirm this barrier.
          pipeline.stopAtDevice({ scope: 'root', root_id: rootId }, 'cancel', 'supervisor', 'workflow adapter closing');
          pipeline.operator({ command: 'stop_task', root_task_id: rootId });
          finish(false);
          return;
        }
        const stop = pipeline.stopAtDeviceAndWait({ scope: 'root', root_id: rootId }, 'cancel', 'supervisor',
          'workflow adapter closing', Math.min(timeoutMs, 5_000));
        void stop.then((ack: StopAck) => {
          if (this.pipeline !== pipeline || ack.scope.scope !== 'root' || ack.scope.root_id !== rootId
            || ack.source !== 'supervisor' || ack.disposition !== 'cancel'
            || (ack.cleanup !== 'released' && ack.cleanup !== 'not_needed')) {
            finish(false);
            return;
          }
          deviceReleased = true;
          maybeFinish();
        }, () => finish(false));
        const stopping = pipeline.operator({ command: 'stop_task', root_task_id: rootId });
        if (stopping && typeof (stopping as Promise<void | UiProjection>).then === 'function') {
          void (stopping as Promise<void | UiProjection>).catch(() => finish(false));
        }
      } catch { finish(false); }
    });
  }

  private cancelPendingConsent(): void {
    const pendingWindow = this.phase === 'authorizing';
    const pendingEdit = this.ownedPhase === 'authorizing_edit';
    const pendingSave = this.ownedPhase === 'authorizing_save';
    if (!pendingWindow && !pendingEdit && !pendingSave) return;
    this.generation += 1; this.cancelPromptControllers(); this.ownedPromptActive = false; this.ownedPromptRoot = null;
    if (pendingWindow) { this.phase = 'observing'; this.reason = 'Window authorization cancelled.'; }
    if (pendingEdit) { this.ownedPhase = 'observing'; this.ownedReason = 'Owned-document editing was cancelled.'; }
    if (pendingSave) { this.ownedPhase = 'edit_authorized'; this.ownedReason = 'Owned-document Save authorization was cancelled.'; }
    this.publish();
  }

  private async activateOwnedBeforeExecute(command: OperatorCommand): Promise<void> {
    if (this.ownedActivationPending || !this.ownedRegistration || !this.pipeline) {
      throw new Error('Owned-document activation is already changing or unavailable.');
    }
    const pipeline = this.pipeline;
    const registration = this.ownedRegistration;
    const root = pipeline.projection?.root ?? null;
    const generation = ++this.ownedActivationGeneration;
    this.ownedActivationPending = true;
    try {
      if (!await activateOwnedDocumentForObservation(registration)) throw new Error('activation refused');
      const currentRoot = pipeline.projection?.root ?? null;
      const rootUnchanged = root === null ? currentRoot === null : !!currentRoot
        && currentRoot.root_task_id === root.root_task_id && currentRoot.task_revision === root.task_revision
        && currentRoot.root_epoch === root.root_epoch && currentRoot.state === root.state;
      if (this.closing || generation !== this.ownedActivationGeneration || this.pipeline !== pipeline
        || this.ownedRegistration !== registration || !rootUnchanged || !this.ownedEditApproved
        || !this.ownedSaveAuthorized || !this.ownedServices?.canPlan() || this.cleanupIsUnconfirmed()) {
        throw new Error('authorization changed');
      }
      pipeline.operator(command);
    } catch {
      throw new Error('TextEdit could not be safely activated; execution was not enabled.');
    } finally {
      if (generation === this.ownedActivationGeneration) this.ownedActivationPending = false;
    }
  }

  sendDecisionProposal(proposal: DecisionProposal): void {
    if (this.options.ownedUntitledDocument !== undefined) {
      throw new Error('Untitled TextEdit observation does not admit task proposals.');
    }
    if (!this.closing && (this.phase === 'authorized' || this.phase === 'observing' || this.phase === 'not_native')) this.pipeline?.sendDecisionProposal(proposal);
  }

  async authorizeNativeWindow(snapshotId: string): Promise<void> {
    if (this.options.ownedUntitledDocument !== undefined) {
      throw new Error('Untitled TextEdit observation cannot authorize a native window.');
    }
    if (this.ownedRegistration) throw new Error('Owned TextEdit uses its separate private-document permission.');
    const status = this.authorization;
    const initialCandidate = this.candidateEvidence();
    const target = initialCandidate?.target;
    const pipeline = this.pipeline;
    if (!status.can_authorize || !initialCandidate || !target || !pipeline || target.snapshot_id !== snapshotId) throw new Error('The observed window is stale, unavailable, or busy. Select the current window again.');
    const generation = ++this.generation;
    this.phase = 'authorizing'; this.reason = null; this.publish();
    try {
      const approved = await this.confirm(target, initialCandidate.domain);
      if (this.closing || generation !== this.generation || this.pipeline !== pipeline || this.phase !== 'authorizing') {
        throw new Error('Window authorization cancelled.');
      }
      if (!approved) return;
      let currentCandidate = this.candidateEvidence();
      if (!currentCandidate && initialCandidate.scopedAnchor) {
        const scopedObservation = pipeline.projection?.observation?.scoped_window_target;
        if (scopedObservation !== undefined && scopedObservation !== null) {
          throw new Error('The observed window changed during confirmation. Authorize the current window again.');
        }
        // The confirmation UI may take focus and temporarily clear a scoped
        // candidate. Require a newer read from this same Source session before
        // using its original consent; never carry its cached proof forward.
        const confirmationBoundaryMs = this.now() - pipeline.clockOriginUnixMs;
        if (!Number.isSafeInteger(confirmationBoundaryMs) || confirmationBoundaryMs < 0) {
          throw new Error('The Source clock is unavailable. Authorize the current window again.');
        }
        this.reason = 'Return to the selected window so its identity can be checked again.';
        this.publish();
        currentCandidate = await this.waitForFreshScopedConsentCandidate(
          initialCandidate, pipeline, generation, confirmationBoundaryMs,
        );
      } else if (!this.sameConsentCandidate(initialCandidate, currentCandidate)) {
        throw new Error('The observed window changed during confirmation. Authorize the current window again.');
      }
      if (!currentCandidate) {
        throw new Error('The observed window changed during confirmation. Authorize the current window again.');
      }
      const current = currentCandidate.target;
      if (this.closing || generation !== this.generation) throw new Error('Window authorization cancelled.');
      if (this.cleanupIsUnconfirmed()) throw new Error('Input cleanup is unconfirmed.');
      if (this.configurationLocks.size > 0 || (this.projection?.root && !TERMINAL.has(this.projection.root.state))) {
        throw new Error('The session became busy during confirmation. Window permission remains closed.');
      }
      const sourceReadWindowId = this.options.nativeSource?.sourceReadWindowId;
      if (sourceReadWindowId !== undefined && current.window_id !== sourceReadWindowId) {
        throw new Error('The authorized window does not match the fixed Source read window.');
      }
      const modalParentWindowId = this.options.nativeSource?.modalParentWindowId;
      if (modalParentWindowId !== undefined && current.window_id !== modalParentWindowId) {
        throw new Error('The authorized window does not match the fixed MODAL parent window.');
      }
      const nativeSource = { ...this.options.nativeSource!, pid: target.pid };
      delete nativeSource.authorizedProcessIdentity;
      delete nativeSource.authorizedBackgroundWindowId;
      if (currentCandidate.domain === 'background_ax') {
        const backgroundAnchor = currentCandidate.backgroundAnchor;
        if (!backgroundAnchor || nativeSource.backgroundWindowId !== target.window_id) {
          throw new Error('The BackgroundAx target no longer matches its fixed Source policy.');
        }
        nativeSource.authorizedWindowId = undefined;
        nativeSource.authorizedBackgroundWindowId = target.window_id;
        nativeSource.authorizedProcessIdentity = {
          pid: backgroundAnchor.pid,
          start_seconds: backgroundAnchor.processStartSeconds,
          start_micros: backgroundAnchor.processStartMicros,
        };
      } else {
        nativeSource.authorizedWindowId = this.options.ownedDocument ? undefined : target.window_id;
        const scopedAnchor = currentCandidate.scopedAnchor;
        if (nativeSource.authorizedWindowId !== undefined && scopedAnchor) {
          nativeSource.authorizedProcessIdentity = {
            pid: scopedAnchor.pid,
            start_seconds: scopedAnchor.processStartSeconds,
            start_micros: scopedAnchor.processStartMicros,
          };
        }
      }
      await this.replace(generation, { ...this.options, mode: 'observe', nativeSource, ...(this.options.ownedDocument ? {
        ownedDocumentValueAuthorization: authorizeOwnedDocumentValueInput(this.options.ownedDocument),
      } : {}) }, target, currentCandidate);
    } finally {
      if (generation === this.generation && this.phase === 'authorizing') { this.phase = 'observing'; this.publish(); }
    }
  }

  /** Restart only a fixed scoped or background read-only Source lease. This path never
   * carries a prior Device window or kernel birth-stamp grant into the new lease. */
  async refreshNativeObservation(): Promise<void> {
    if (!this.canRefreshObservation()) {
      throw new Error('Native observation cannot be refreshed while the session is busy, active, or cleanup is uncertain.');
    }
    const generation = ++this.generation;
    const options = this.safeOptions({ ...this.options, mode: 'observe' });
    this.phase = 'switching'; this.authorized = null; this.authorizedDomain = null;
    this.reason = 'Refreshing read-only observation…'; this.publish();
    await this.replace(generation, options, null, null, true);
  }

  async revokeNativeWindow(): Promise<void> {
    if (!this.options.nativeSource || this.closing) return;
    this.emit('controlStop');
    this.ownedActivationGeneration += 1;
    this.ownedActivationPending = false;
    this.cancelPendingConsent();
    if (this.ownedPhase === 'creating' || this.ownedPhase === 'revisiting') {
      this.generation += 1;
      this.ownedPhase = 'unavailable'; this.ownedReason = 'The owned-document operation was cancelled.';
    }
    const generation = ++this.generation;
    this.phase = 'switching'; this.reason = 'Closing the input session…'; this.publish();
    this.pipeline?.stopAtDevice({ scope: 'all' }, 'cancel', 'operator_button', 'window authorization revoked');
    this.pipeline?.operator({ command: 'stop_task', root_task_id: null });
    await this.change?.catch(() => undefined);
    await this.ownedLifecycleTask?.catch(() => undefined);
    if (this.closing || generation !== this.generation) return;
    if (this.ownedRegistration) {
      this.ownedEditApproved = false; this.ownedSaveAuthorized = false; this.ownedSaveAuthorizedAtMs = 0;
      this.ownedSaveAnchor = null; this.ownedRevisitAnchor = null;
      this.ownedPhase = 'observing'; this.ownedReason = null;
      await this.replace(generation, this.safeOptions({ ...this.options, ownedDocumentValueAuthorization: undefined,
        ownedDocumentSaveAuthorization: undefined, ownedDocumentReferencePlanner: undefined,
        ownedDocumentRootRevisit: undefined, mode: 'observe' }), null);
      this.publishOwned();
    } else await this.replace(generation, this.safeOptions(this.options), null);
  }

  private async replace(generation: number, options: SupervisorOptions, target: NativeWindowTarget | null,
    consentCandidate: NativeCandidate | null = null, observationRefresh = false): Promise<void> {
    this.cancelFirstSaveHandoff();
    this.cancelFirstSaveRootRevisit();
    this.firstSavePendingRootRevisitAnchor = null;
    this.firstSaveRootRevisitAnchor = null;
    this.invalidateModalActivation();
    this.phase = 'switching'; this.authorized = null; this.authorizedDomain = null; this.publish();
    this.emit('sessionChanged');
    const old = this.pipeline;
    this.detach?.(); this.detach = null;
    const change = (async () => {
      if (!observationRefresh) old?.stopAtDevice({ scope: 'all' }, 'cancel', 'operator_button', 'replacing the input session');
      await old?.shutdown();
      // New pipes do not prove that an old held input was released. Preserve
      // uncertainty across model/window revocation instead of laundering it
      // through the replacement's fresh "not_needed" projection.
      const cleanup = old?.projection?.cleanup;
      if (cleanup === 'held' || cleanup === 'unknown' || cleanup === 'failed') this.cleanupUnconfirmed = true;
      if (this.closing || generation !== this.generation) return;
      if (observationRefresh && !this.canRefreshObservationDuringReplacement()) {
        throw new Error('Native observation became busy or cleanup became uncertain before refresh.');
      }
      if (target && this.cleanupIsUnconfirmed()) {
        throw new Error('Input cleanup is unconfirmed. The authorized window session was not started.');
      }
      if (target && this.projection?.root && !TERMINAL.has(this.projection.root.state)) {
        throw new Error('The task became busy before the authorized window session could start.');
      }
      if (target && consentCandidate && !this.sameConsentCandidate(consentCandidate, this.candidateEvidence())) {
        throw new Error('The observed window changed or expired before the authorized session could start.');
      }
      this.pipeline = null;
      this.emit('imageAvailability', { frame_id: null, expires_unix_ms: null });
      if (this.closing || generation !== this.generation) return;
      const next = await this.start(options);
      if (this.closing || generation !== this.generation) { await next.shutdown(); return; }
      if (observationRefresh && (next.projection?.root && !TERMINAL.has(next.projection.root.state)
        || next.projection?.cleanup === 'held' || next.projection?.cleanup === 'unknown' || next.projection?.cleanup === 'failed')) {
        await next.shutdown();
        if (next.projection?.cleanup === 'held' || next.projection?.cleanup === 'unknown' || next.projection?.cleanup === 'failed') {
          this.cleanupUnconfirmed = true;
        }
        throw new Error('The refreshed observation started with an active task or uncertain cleanup.');
      }
      this.authorized = target;
      this.authorizedDomain = target ? (options.nativeSource?.authorizedBackgroundWindowId ? 'background_ax' : 'foreground_native') : null;
      this.phase = target ? 'authorized' : options.nativeSource ? 'observing' : 'not_native'; this.reason = null;
      this.options = this.safeOptions(options);
      this.connect(next); this.publish();
    })();
    this.change = change;
    try { await change; }
    catch (error) {
      if (generation === this.generation) { this.phase = 'unavailable'; this.reason = 'The session could not restart. Native input remains closed.'; this.publish(); }
      throw error;
    } finally { if (this.change === change) this.change = null; }
  }

  /** The refresh's own change promise is active here, so check every other
   * admission gate without treating that self-owned transition as a conflict. */
  private canRefreshObservationDuringReplacement(): boolean {
    const root = this.projection?.root;
    return !!this.options.nativeSource && !this.closing && this.configurationLocks.size === 0
      && !this.cleanupIsUnconfirmed() && !this.ownedRegistration && !this.ownedLifecycleTask
      && !this.ownedActivationPending
      && !['creating', 'authorizing_edit', 'authorizing_save', 'revisiting'].includes(this.ownedPhase)
      && !(root && !TERMINAL.has(root.state));
  }

  shutdown(): Promise<void> {
    this.shutdownTask ??= (async () => {
      this.cancelFirstSaveHandoff();
      this.cancelFirstSaveRootRevisit();
      this.firstSavePendingRootRevisitAnchor = null;
      this.firstSaveRootRevisitAnchor = null;
      this.invalidateModalActivation();
      this.closing = true; this.generation += 1; this.emit('sessionChanged');
      this.ownedActivationGeneration += 1; this.cancelPromptControllers();
      this.ownedPromptActive = false; this.ownedPromptRoot = null;
      this.ownedSaveAnchor = null; this.ownedRevisitAnchor = null;
      this.emit('controlStop');
      this.detach?.(); this.detach = null;
      this.pipeline?.stopAtDevice({ scope: 'all' }, 'cancel', 'operator_button', 'the product is quitting');
      this.pipeline?.operator({ command: 'stop_task', root_task_id: null });
      await this.change?.catch(() => undefined);
      await this.ownedLifecycleTask?.catch(() => undefined);
      await this.pipeline?.shutdown(); this.pipeline = null;
      if (this.ownedRunner) {
        const stopped = await this.ownedRunner.stopAll().catch(() => ['unknown'] as const);
        if (stopped.some((result) => result !== 'stopped')) {
          this.cleanupUnconfirmed = true; this.ownedPhase = 'unavailable';
          this.ownedReason = 'Owned-document cleanup is unconfirmed after shutdown.';
        } else {
          this.ownedRunner = null; this.ownedRegistration = null;
          this.ownedEditApproved = false; this.ownedSaveAuthorized = false;
        }
      }
      this.publishOwned();
    })();
    return this.shutdownTask;
  }

  get canConfigureModel(): boolean {
    return !this.closing && this.configurationLocks.size === 0 && this.pipeline !== null
      && this.options.browserPageProfile === undefined
      && !this.ownedActivationPending
      && this.phase !== 'authorizing' && this.phase !== 'switching' && this.phase !== 'unavailable'
      && !['creating', 'authorizing_edit', 'authorizing_save', 'revisiting'].includes(this.ownedPhase)
      && !(this.projection?.root && !TERMINAL.has(this.projection.root.state))
      && !this.cleanupIsUnconfirmed();
  }

  private cleanupIsUnconfirmed(): boolean {
    const cleanup = this.projection?.cleanup;
    return this.cleanupUnconfirmed || cleanup === 'held' || cleanup === 'unknown' || cleanup === 'failed';
  }

  lockConfiguration(force = false): () => void {
    if (this.closing || (!force && !this.canConfigureModel)) throw new Error('Finish or stop the current task before changing the model connection.');
    const token = Symbol('model configuration'); this.configurationLocks.add(token); this.publish();
    return () => { this.configurationLocks.delete(token); this.publish(); };
  }

  /** Model changes close the old provider and input pipes; window permission
   * must be granted again against the new observation session. */
  async restartForModelChange(): Promise<void> {
    if (this.closing) throw new Error('The product is closing.');
    const generation = ++this.generation;
    this.ownedActivationGeneration += 1; this.cancelPendingConsent(); this.cancelPromptControllers();
    this.ownedActivationPending = false;
    this.ownedEditApproved = false; this.ownedSaveAuthorized = false; this.ownedSaveAuthorizedAtMs = 0;
    this.ownedSaveAnchor = null; this.ownedRevisitAnchor = null;
    if (this.ownedRegistration) { this.ownedPhase = 'observing'; this.ownedReason = null; }
    this.options = this.safeOptions(this.options);
    this.phase = 'switching'; this.reason = 'Changing the model connection…'; this.publish();
    this.pipeline?.stopAtDevice({ scope: 'all' }, 'cancel', 'operator_button', 'model connection changed');
    this.pipeline?.operator({ command: 'stop_task', root_task_id: null });
    await this.change?.catch(() => undefined);
    await this.ownedLifecycleTask?.catch(() => undefined);
    if (this.closing || generation !== this.generation) throw new Error('Model connection change cancelled.');
    await this.replace(generation, this.safeOptions(this.options), null);
  }
}
