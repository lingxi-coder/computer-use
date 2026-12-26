import { TaskRepository } from './taskRepository.js';
import { WorkflowStore } from './workflows/store.js';
import { registerWorkflowDraftIpc } from './workflowDraftIpc.js';
import { registerWorkflowExecutionIpc } from './workflowExecutionIpc.js';
import { WorkflowService } from './workflows/service.js';
import { WorkflowRunStore } from './workflows/runStore.js';
import { CONTROL_WORKFLOW_CAPABILITIES } from './workflows/controlAdapter.js';
import { NATIVE_WORKFLOW_CAPABILITIES, createNativeWorkflowSession } from './workflows/hostAdapter.js';
import { readVerifiedHostRootResult } from './workflows/hostResult.js';
import { requireScopedWorkflowEnvironment } from './workflows/hostAuthorization.js';
import { ScheduleService } from './scheduling/service.js';
import { registerScheduleIpc, type ScheduleIpcRegistration } from './scheduling/scheduleIpc.js';
import { DurableTaskQueue } from './taskQueue.js';
import { ProductTaskQueue } from './productTaskQueue.js';
import { registerTaskQueueIpc } from './taskQueueIpc.js';
import { TaskJournal } from './taskJournal.js';
import { registerTaskHistoryIpc } from './taskHistoryIpc.js';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, screen, session, shell, Tray } from 'electron';
import type { UiProjection } from '@computer-use/desktop-api';

import { DecisionWorker } from '@computer-use/decision-worker';

import { configureBrandIdentity } from './brandIdentity.js';
import { Channels } from '../shared/channels.js';
import { resolveBinaries } from './binaries.js';
import { DecisionRelay } from './decisionRelay.js';
import { createSessionDecisionBackend } from './decisionBackend.js';
import { LocalDecisionProcess } from './localDecisionProcess.js';
import { TeacherShadowObserver } from './teacherShadowObserver.js';
import { HostBridge } from './hostBridge.js';
import { registerIpc, scopedTaskRequest, type IpcEventLike, type TrustedOrigins } from './ipc.js';
import { nativeSourceFromEnvironment } from './nativeSource.js';
import { NativeSession } from './nativeSession.js';
import { contentSecurityPolicyForUrl, developmentRendererUrl } from './rendererSecurity.js';
import { StopBridge } from './stopBridge.js';
import { attemptShutdownStep, hideWindowOnClose, ShutdownOutcome, stopInterruptDestroyAndCloseHistory } from './windowLifecycle.js';
import { executionPresentationTransition, indicatorBounds } from './executionPresentation.js';
import { ModelAccess } from './modelAccess.js';
import { ProviderSettings } from './providerSettings.js';
import { createProviderCatalog } from './providerCatalog.js';
import { createOpenAiLogin, createOpenAiOAuthRefresher } from './openAiLogin.js';
import { NativeKeychain, ProductModelKeyStore } from './modelKeyStore.js';
import { Supervisor } from './supervisor.js';
import { createOwnedDocumentLaunchRunner } from './ownedDocumentLaunch.js';
import { fixtureBackgroundOptionSupervisorOptions, fixtureTextInputSupervisorOptions } from './browserProfile.js';
import { browserDiagnostics } from './browserDiagnostics.js';
import { loadFrozenTaskCatalog } from './frozenTaskCatalog.js';

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
configureBrandIdentity(app);
const brandIconPath = join(app.getAppPath(), 'assets', 'brand', 'icon.png');
// A 16 by 16 red square: the stop control's mark in the tray, made here so no binary asset ships with it.
const TRAY_ICON = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR42mM4ISf3nxLMMGrAqAGjBgwXAwAG2gMfkOrhWAAAAABJRU5ErkJggg==';

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let showWindow: (() => void) | null = null;
let supervisor: NativeSession | null = null;
let models: ModelAccess | null = null;
let providers: ProviderSettings | null = null;
let stopBridge: StopBridge | null = null;
let taskRepository: TaskRepository | null = null;
let taskJournal: TaskJournal | null = null;
let retireTaskHistoryIpc: (() => void) | null = null;
let workflowStore: WorkflowStore | null = null;
let workflowService: WorkflowService | null = null;
let workflowRunStore: WorkflowRunStore | null = null;
let scheduleService: ScheduleService | null = null;
let scheduleIpc: ScheduleIpcRegistration | null = null;
let schedulesStoppedByOperator = false;
let scheduleStopGeneration = 0;
let systemSuspended = false;
let taskQueue: ProductTaskQueue | null = null;
let quitting = false;
let presentation: 'console' | 'indicator' = 'console';
let consoleBounds: Electron.Rectangle | null = null;

function presentExecution(projection: UiProjection): void {
  if (!window || window.isDestroyed()) return;
  const executing = supervisor?.authorization.phase === 'authorized' && supervisor.authorization.authorized !== null && projection.mode === 'execute'
    && projection.root != null && ['ready', 'running', 'waiting_evidence', 'waiting_plan', 'needs_revalidation'].includes(projection.root.state);
  const transition = executionPresentationTransition(executing, supervisor?.authorization.authorized_domain ?? null, presentation);
  if (transition === 'restore_console') {
    presentation = 'console'; window.setMinimumSize(780, 560); window.setAlwaysOnTop(false); window.setFocusable(true); window.setResizable(true);
    if (consoleBounds) window.setBounds(consoleBounds); window.webContents.send(Channels.presentationChanged, presentation);
    window.showInactive();
    return;
  }
  if (transition === 'keep_console') return;
  if (transition === 'enter_indicator') {
    consoleBounds = window.getBounds(); window.hide(); presentation = 'indicator';
    window.setMinimumSize(0, 0); window.setFocusable(false); window.setResizable(false); window.setAlwaysOnTop(true, 'floating');
    window.webContents.send(Channels.presentationChanged, presentation);
  }
  const target = projection.observation?.observed_target;
  const allowed = supervisor?.authorization.authorized;
  const points = target && target.pid === allowed?.pid && target.window_id === allowed.window_id ? target.frame_points : null;
  const bounds = indicatorBounds(points, screen.getAllDisplays().map((d) => d.workArea));
  if (bounds) { const current = window.getBounds(); if (Object.keys(bounds).some((k) => bounds[k as keyof typeof bounds] !== current[k as keyof typeof current])) window.setBounds(bounds); window.showInactive(); }
  else window.hide();
}

function createWindow(devUrl: string | undefined): BrowserWindow {
  const created = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 780,
    minHeight: 560,
    titleBarStyle: 'hiddenInset',
    show: false,
    title: 'LingXi Control',
    icon: brandIconPath,
    webPreferences: {
      preload: join(moduleDirectory, '../preload/index.cjs'),
      // The renderer is a web page: no Node, isolated from the preload, sandboxed.
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });
  hideWindowOnClose(created, () => quitting);
  created.once('closed', () => {
    if (window === created) window = null;
  });
  created.once('ready-to-show', () => created.show());
  // The window shows what main sends it and goes nowhere else.
  created.webContents.on('will-navigate', (event) => event.preventDefault());
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (devUrl) void created.loadURL(devUrl);
  else void created.loadFile(join(moduleDirectory, '../renderer/index.html'));
  return created;
}

function secureSession(devUrl: string | undefined): void {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [contentSecurityPolicyForUrl(details.url, devUrl)],
      },
    });
  });
}

function createTray(stop: StopBridge, showWindow: () => void): Tray {
  const tray = new Tray(nativeImage.createFromBuffer(Buffer.from(TRAY_ICON, 'base64')));
  tray.setToolTip('LingXi Control');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      // The same path as the button and the hotkey: the device first.
      { label: 'Stop', click: () => stop.press('tray') },
      { label: 'Show window', click: showWindow },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]),
  );
  return tray;
}

async function main(): Promise<void> {
  app.dock?.setIcon(brandIconPath);
  const devUrl = developmentRendererUrl(process.env['ELECTRON_RENDERER_URL'], app.isPackaged);
  const frozenTaskCatalog = loadFrozenTaskCatalog(process.env);
  secureSession(devUrl);
  const binaries = resolveBinaries(process.env, process.resourcesPath, app.isPackaged);
  const nativeSource = nativeSourceFromEnvironment(process.env, binaries);
  const openAiLogin = createOpenAiLogin({
    helperPath: join(dirname(binaries.host), 'cu-auth'),
    openExternal: (url) => shell.openExternal(url),
  });
  const refreshOpenAiOAuth = createOpenAiOAuthRefresher({ helperPath: join(dirname(binaries.host), 'cu-auth') });
  const keyStore = new ProductModelKeyStore(join(app.getPath('userData'), 'model-access'), new NativeKeychain(join(dirname(binaries.host), 'cu-macos-keychain')));
  // The trusted Connect action and its selected purpose checkboxes are the
  // user's authorization. Keep Stop cancellation, without asking twice.
  models = new ModelAccess(async (_route, _storage, _purposes, signal) => !signal.aborted, keyStore,
  !nativeSource || nativeSource.referencePlanner === true, openAiLogin);
  await models.initialize();
  supervisor = await NativeSession.start({
    binaries,
    durableDataDirectory: join(app.getPath('userData'), 'execution'),
    ...browserDiagnostics,
    confirmComputerSafety: async (request, signal) => {
      if (!window || window.isDestroyed() || signal.aborted) return false;
      const target = supervisor?.authorization.authorized;
      if (!target || models?.authorization.phase !== 'authorized'
        || !models.authorization.authorized_purposes.includes('computer_proposals')) return false;
      const checks = request.pending_safety_checks.map((check) => check.message ?? check.code ?? check.id);
      const actions = request.proposal?.actions.map((action, index) => `${index + 1}. ${JSON.stringify(action)}`).join('\n');
      const detail = `${target.window_title ?? 'Untitled window'}\n${target.app}\n\n${checks.join('\n\n')}${actions ? `\n\nProposed actions:\n${actions}` : '\n\nThe model requests a screenshot of this window.'}`;
      if (detail.length > 16_384) return false;
      const result = await dialog.showMessageBox(window, {
        type: 'question', title: 'Review the requested action',
        message: 'Allow this request in the selected window?', detail,
        buttons: ['Cancel', 'Allow this request'], defaultId: 0, cancelId: 0, noLink: true, signal,
      });
      return result.response === 1 && !signal.aborted;
    },
    teacherObservationFactory: (nowMs) => {
      const revision = 'e4e9ddf21a7b1903b7acffd8814ad4307bf63a67';
      const modelRoot = app.isPackaged ? join(process.resourcesPath, 'models', 'laya-multilingual', revision)
        : resolve(moduleDirectory, '../../../..', 'target/model-exports/laya-multilingual', revision);
      const local = LocalDecisionProcess.open({
        workerModulePath: join(moduleDirectory, 'localDecisionWorker.js'),
        bundleManifestPath: join(modelRoot, 'package-manifest.json'), numThreads: 2, nowMs,
      });
      return new TeacherShadowObserver(local, { nowMs });
    },
    ...(nativeSource ? { nativeSource } : {}),
    // The app starts observing. Execution is something the person turns on.
    mode: 'observe',
  }, async (target, domain) => {
    const backgroundAx = domain === 'background_ax';
    const options = {
      type: 'question' as const,
      title: backgroundAx ? 'Allow background AXPress?' : 'Allow this window?',
      message: backgroundAx
        ? 'Allow LingXi Control to press verified controls in this background window?'
        : 'Allow LingXi Control to read ordinary text and edit registered controls in this window?',
      detail: backgroundAx
        ? `${target.window_title ?? 'Untitled window'}\n${target.app}\nProcess ${target.pid} · ${target.window_id}\n\nThis permission is bound to this process identity and background window until you revoke it or quit. It allows verified AXPress actions. Tasks still require separate goal confirmation and Execute mode. Revoking permission closes this input session.`
        : `${target.window_title ?? 'Untitled window'}\n${target.app}\nProcess ${target.pid} · ${target.window_id}\n\nThis permission lasts until you revoke it or quit. Tasks still require goal confirmation and Execute mode. Revoking permission cancels the current input session.`,
      buttons: ['Cancel', backgroundAx ? 'Allow background AXPress' : 'Allow this window'], defaultId: 0, cancelId: 0, noLink: true,
    };
    const result = window && !window.isDestroyed() ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    return result.response === 1;
  }, (options) => Supervisor.start(models!.supervisorOptions(options)), Date.now, {
    createRunner: createOwnedDocumentLaunchRunner,
    createFrozenUntitledRunner: taskId => createOwnedDocumentLaunchRunner({
      frozenTaskId: taskId, frozenTaskCatalog,
    }),
    canPlan: () => models?.authorization.phase === 'authorized'
      && models.authorization.authorized_purposes.includes('s2_planning'),
    confirmEdit: async (signal) => {
      if (!window || window.isDestroyed()) return false;
      return (await dialog.showMessageBox(window, {
        type: 'question', title: 'Allow editing the temporary document?',
        message: 'Allow LingXi Control to edit its temporary TextEdit document?',
        detail: 'This permission applies only to the new TextEdit document created by LingXi Control. Task confirmation and Execute mode are still required. Saving has a separate permission. You can stop or revoke editing at any time.',
        buttons: ['Cancel', 'Allow editing'], defaultId: 0, cancelId: 0, noLink: true, signal,
      })).response === 1;
    },
    confirmSave: async (signal) => {
      if (!window || window.isDestroyed()) return false;
      return (await dialog.showMessageBox(window, {
        type: 'question', title: 'Allow saving the temporary document?',
        message: 'Allow LingXi Control to save and reopen its temporary TextEdit document?',
        detail: 'This permission applies only to the temporary document created by LingXi Control. After the task saves it, LingXi Control may close that TextEdit instance and reopen the same file to verify the result. Reopening returns to observation and does not retain editing or saving permission. The temporary document is removed when the session is cleaned up; export or permanent-file tasks are not enabled by this permission.',
        buttons: ['Cancel', 'Allow saving and reopening'], defaultId: 0, cancelId: 0, noLink: true, signal,
      })).response === 1;
    },
  });
  models.attach(supervisor);
  const providerCatalog = createProviderCatalog(join(dirname(binaries.host), 'cu-auth'));
  // Provider Settings is reached through the trusted Connect action too; the
  // selected purposes are the request, and only Stop interrupts configuration.
  providers = new ProviderSettings(models, keyStore, providerCatalog.load, providerCatalog.refresh,
    async (provider, signal) => {
      const model = provider.models.find((entry) => entry.selectable)?.id;
      if (!model) throw new Error('The provider has no supported task models.');
      return openAiLogin({ model }, signal);
    },
    async (_provider, _storage, _purposes, signal) => !signal.aborted, refreshOpenAiOAuth);
  await providers.initialize();
  supervisor.on('log', (line) => console.error(line));
  supervisor.on('exit', (role, code, signal) => console.error(`${role} exited (${code ?? signal})`));

  const makeDecisionWorker = () => new DecisionWorker(createSessionDecisionBackend(() =>
    supervisor ? { native: supervisor.authorization.phase, owned: supervisor.ownedDocumentStatus.phase } : null));
  const relay = new DecisionRelay(supervisor, makeDecisionWorker());
  relay.attach();
  supervisor.on('sessionChanged', () => {
    relay.replaceWorker(makeDecisionWorker());
    stopBridge?.resetSession();
  });

  stopBridge = new StopBridge(supervisor, {
    register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
    unregister: (accelerator) => globalShortcut.unregister(accelerator),
  });
  if (!stopBridge.start()) console.error('the global stop hotkey could not be registered; the button and the tray still work');
  if (supervisor.projection) stopBridge.observeProjection(supervisor.projection);

  window = createWindow(devUrl);
  showWindow = () => {
    if (quitting) return;
    if (!window || window.isDestroyed()) window = createWindow(devUrl);
    else if (presentation === 'indicator') window.showInactive();
    else window.show();
  };
  const trusted: TrustedOrigins = {
    files: [resolve(moduleDirectory, '../renderer/index.html')],
    ...(devUrl ? { devOrigin: devUrl } : {}),
  };
  taskRepository = new TaskRepository(join(app.getPath('userData'), 'tasks', 'catalog.db'));
  taskRepository.recoverInterrupted();
  const publishTaskHistory = () => {
    if (window && !window.isDestroyed() && taskRepository) window.webContents.send(Channels.taskHistoryChanged, { ...taskRepository.listSummaries(), activeTaskId: taskJournal?.activeTaskId ?? null });
  };
  workflowStore = new WorkflowStore(join(app.getPath('userData'), 'workflows', 'catalog.db'));
  workflowRunStore = new WorkflowRunStore(join(app.getPath('userData'), 'workflows', 'runs.db'));
  const publishWorkflowDrafts = () => {
    if (window && !window.isDestroyed() && workflowStore) window.webContents.send(Channels.workflowDraftsChanged, workflowStore.listDrafts());
  };
  const workflowCapabilities = Object.freeze({ ...CONTROL_WORKFLOW_CAPABILITIES, ...NATIVE_WORKFLOW_CAPABILITIES });
  let workflowBridge: HostBridge | null = null;
  registerWorkflowDraftIpc({
    handle: (channel, listener) => ipcMain.handle(channel, (event, ...args) =>
      listener({ senderFrame: event.senderFrame ? { url: event.senderFrame.url } : null }, ...args)),
    removeHandler: channel => ipcMain.removeHandler(channel),
  }, trusted, workflowStore, publishWorkflowDrafts, workflowCapabilities);
  workflowService = new WorkflowService(workflowStore, () => {
    const current = supervisor;
    if (quitting || !current) return null;
    const identity = current.executionSessionIdentity;
    const databasePath = current.hostDatabasePath;
    const granted = current.authorization.authorized;
    return {
      registry: workflowCapabilities,
      context: {
        environment: 'host-scoped-goal', capabilityVersion: 2,
        session: current.projection?.capabilities?.identity.session_epoch ?? null,
        model: providers?.snapshot.selected ? { ...providers.snapshot.selected } : null,
        browserProfile: current.workflowBrowserProfile ? { ...current.workflowBrowserProfile } : null,
        window: granted ? { app: granted.app, pid: granted.pid, id: granted.window_id,
          domain: current.authorization.authorized_domain } : null,
      },
      createAdapter: (mode, signal) => createNativeWorkflowSession(mode, {
        snapshot: () => current.projection,
        isCurrent: () => !quitting && supervisor === current && current.executionSessionIdentity === identity,
        subscribe: listener => {
          current.on('projection', listener);
          const invalidate = () => listener(current.projection ?? { revision: 0, mode: 'observe', root: null,
            pending_confirmation: null, capabilities: null, timeline: [], observation: null,
            cleanup: 'unknown', stop_status: 'stop_unconfirmed' });
          current.on('sessionChanged', invalidate);
          return () => { current.off('projection', listener); current.off('sessionChanged', invalidate); };
        },
        authorize: request => {
          scopedTaskRequest(request);
          if (quitting || systemSuspended || supervisor !== current || current.executionSessionIdentity !== identity
            || !databasePath || !workflowBridge || frozenTaskCatalog.status().state !== 'empty') {
            throw new Error('The workflow environment is not available.');
          }
          workflowBridge.requireTaskModel();
          requireScopedWorkflowEnvironment(current.projection, current.authorization, current.workflowBrowserProfile, request);
        },
        submit: request => {
          if (!workflowBridge) throw new Error('The task bridge is unavailable.');
          return workflowBridge.createScopedTaskAdmission(request);
        },
        readVerifiedRootResult: (root, request) => databasePath && current.executionSessionIdentity === identity
          ? readVerifiedHostRootResult(databasePath, root, request) : null,
        stopTaskAndWait: rootId => current.stopTaskAndWait(rootId),
        confirm: async (prompt, context, abort) => {
          if (abort.aborted || !window || window.isDestroyed()) return false;
          const detail = JSON.stringify(context, null, 2);
          if (Buffer.byteLength(detail) > 16_384) return false;
          const result = await dialog.showMessageBox(window, {
            type: 'question', title: 'Workflow confirmation', message: prompt,
            detail, buttons: ['Cancel', 'Continue'], defaultId: 0, cancelId: 0, noLink: true, signal: abort,
          });
          return result.response === 1 && !abort.aborted;
        },
      }, signal),
    };
  }, { runStore: workflowRunStore });
  registerWorkflowExecutionIpc({
    handle: (channel, listener) => ipcMain.handle(channel, (event, ...args) =>
      listener({ senderFrame: event.senderFrame ? { url: event.senderFrame.url } : null }, ...args)),
    removeHandler: channel => ipcMain.removeHandler(channel),
  }, trusted, workflowStore, workflowService, snapshot => {
    if (window && !window.isDestroyed()) window.webContents.send(Channels.workflowExecutionChanged, snapshot);
  });
  scheduleService = new ScheduleService({
    databasePath: join(app.getPath('userData'), 'workflows', 'schedules.db'),
    admission: {
      isWorkflowActive: id => workflowService?.isWorkflowActive(id) ?? false,
      reserveWorkflow: (occurrence, isCurrent) => workflowService
        ? workflowService.admitScheduled(occurrence.workflow_id, occurrence.workflow_version, undefined, isCurrent) : 'stale',
    },
    onError: () => console.error('A scheduled workflow could not be admitted. Review its trigger history.'),
    onTick: () => { void scheduleIpc?.publish(); },
  });
  await scheduleService.start();
  scheduleIpc = registerScheduleIpc({
    handle: (channel, listener) => ipcMain.handle(channel, (event, ...args) =>
      listener({ senderFrame: event.senderFrame ? { url: event.senderFrame.url } : null }, ...args)),
    removeHandler: channel => ipcMain.removeHandler(channel),
  }, trusted, scheduleService, workflowStore, workflowService, {
    isDispatchPaused: () => schedulesStoppedByOperator,
    onResumeDispatch: async () => {
      if (quitting || systemSuspended || !scheduleService) throw new Error('Schedules are unavailable while the computer is suspending.');
      const generation = scheduleStopGeneration;
      await scheduleService.resume();
      if (generation === scheduleStopGeneration) schedulesStoppedByOperator = false;
    },
    changed: snapshot => {
      if (window && !window.isDestroyed()) window.webContents.send(Channels.schedulesChanged, snapshot);
    },
  });
  workflowService.on('status', () => { void scheduleIpc?.publish(); });
  powerMonitor.on('suspend', () => {
    systemSuspended = true;
    try { taskQueue?.pause(); } catch { console.error('Task queue pause could not be persisted.'); }
    void scheduleService?.suspend().catch(() => console.error('Schedule suspension remains unconfirmed.'));
    void scheduleIpc?.publish();
    void workflowService?.stop().catch(() => console.error('Workflow cleanup remains unconfirmed.'));
    supervisor?.stopAtDevice({ scope: 'all' }, 'cancel', 'supervisor', 'the computer is suspending');
    supervisor?.operator({ command: 'stop_task', root_task_id: null });
  });
  powerMonitor.on('resume', () => {
    systemSuspended = false;
    if (!schedulesStoppedByOperator) void scheduleService?.resume().then(() => scheduleIpc?.publish()).catch(() => console.error('Schedules could not resume.'));
  });
  taskJournal = new TaskJournal(taskRepository, () => {
    try { publishTaskHistory(); } catch { console.error('Task history delivery failed.'); }
    try { taskQueue?.observe(); } catch { console.error('Task queue observation could not be persisted.'); }
  }, () => stopBridge?.press('operator_button'));
  const taskHistoryIpc = registerTaskHistoryIpc({
    handle: (channel, listener) => ipcMain.handle(channel, (event, ...args) =>
      listener({ senderFrame: event.senderFrame ? { url: event.senderFrame.url } : null }, ...args)),
    removeHandler: channel => ipcMain.removeHandler(channel),
  }, trusted, taskRepository, publishTaskHistory, () => taskJournal?.activeTaskId ?? null);
  retireTaskHistoryIpc = taskHistoryIpc.retire;
  const interruptHistory = () => {
    // EventEmitter listeners must not interrupt NativeSession's device Stop path.
    if (quitting) return;
    try { taskJournal?.interrupt(); } catch { console.error('Task history recovery could not be persisted.'); }
  };
  supervisor.on('sessionChanged', interruptHistory);
  supervisor.on('exit', interruptHistory);
  const bridge = new HostBridge(supervisor, stopBridge, supervisor, () => presentation, models, async (kind) => {
    if (!supervisor) throw new Error('The desktop session is unavailable.');
    const browserOptions = (kind === 'text' ? fixtureTextInputSupervisorOptions : fixtureBackgroundOptionSupervisorOptions)({
      isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, moduleDirectory, platform: process.platform,
    });
    await supervisor.startBrowserProfile(browserOptions);
  }, providers, taskJournal);
  workflowBridge = bridge;
  const publishTaskQueue = () => {
    if (window && !window.isDestroyed() && taskQueue) window.webContents.send(Channels.taskQueueChanged, taskQueue.snapshot());
    publishTaskHistory();
  };
  const requireQueuedTaskModel = () => {
    if (frozenTaskCatalog.status().state !== 'empty') throw new Error('Free-form queue tasks are unavailable while a frozen task catalog is loaded.');
    bridge.requireTaskModel();
  };
  taskQueue = new ProductTaskQueue({
    queue: new DurableTaskQueue(taskRepository), repository: taskRepository, journal: taskJournal,
    projection: () => supervisor?.projection ?? null,
    settings: () => providers!.snapshot,
    validateModel: (expected, connectionId) => {
      try {
        requireQueuedTaskModel();
        const settings = providers!.snapshot;
        const connection = settings.connections.find(item => item.id === connectionId);
        return settings.selected?.connection_id === connectionId && settings.selected.model === expected.modelId
          && connection?.provider_id === expected.providerId;
      } catch { return false; }
    },
    dispatch: objective => {
      requireQueuedTaskModel();
      if (!supervisor) throw new Error('The desktop session is unavailable.');
      return supervisor.operator({ command: 'create_task', text: objective });
    },
    changed: publishTaskQueue,
  });
  taskQueue.recoverAfterRestart();
  registerTaskQueueIpc({
    handle: (channel, listener) => ipcMain.handle(channel, (event, ...args) =>
      listener({ senderFrame: event.senderFrame ? { url: event.senderFrame.url } : null }, ...args)),
    removeHandler: channel => ipcMain.removeHandler(channel),
  }, trusted, taskRepository, taskQueue, requireQueuedTaskModel, publishTaskQueue);
  const interruptQueue = () => {
    try { taskQueue?.recoverAfterRestart(); }
    catch { console.error('Task queue recovery could not be persisted; dispatch remains paused.'); }
  };
  supervisor.on('sessionChanged', interruptQueue);
  supervisor.on('exit', interruptQueue);
  registerIpc(
    {
      handle: (channel, listener) =>
        ipcMain.handle(channel, (event, ...args) =>
          listener({ senderFrame: event.senderFrame ? { url: event.senderFrame.url } : null } satisfies IpcEventLike, ...args),
        ),
      removeHandler: (channel) => ipcMain.removeHandler(channel),
    },
    bridge,
    trusted,
    frozenTaskCatalog,
  );
  supervisor.on('projection', (projection) => {
    try { taskJournal?.observe(projection); } catch {
      try { stopBridge?.press('operator_button'); } catch { /* do not interrupt the supervisor event path */ }
      console.error('Task history could not be persisted; Stop was requested.');
    }
    try { taskQueue?.observe(); } catch { stopBridge?.press('operator_button'); }
    presentExecution(projection);
    stopBridge?.observeProjection(projection);
    if (window && !window.isDestroyed()) window.webContents.send(Channels.projection, projection);
  });
  supervisor.on('imageAvailability', (available) => {
    if (window && !window.isDestroyed()) window.webContents.send(Channels.imageAvailability, available);
  });
  supervisor.on('nativeAuthorization', (status) => {
    if (window && !window.isDestroyed()) window.webContents.send(Channels.nativeAuthorizationChanged, status);
  });
  supervisor.on('ownedDocumentStatus', (status) => {
    if (window && !window.isDestroyed()) window.webContents.send(Channels.ownedDocumentStatusChanged, status);
  });
  providers.on('status', (status) => {
    if (window && !window.isDestroyed()) window.webContents.send(Channels.providerSettingsChanged, status);
  });
  models.on('status', (status) => {
    if (window && !window.isDestroyed()) window.webContents.send(Channels.modelAuthorizationChanged, status);
  });
  stopBridge.on('status', (status) => {
    if (status === 'stopping') {
      try { taskQueue?.stopAll(); } catch { console.error('Task queue cancellation could not be persisted.'); }
      schedulesStoppedByOperator = true;
      scheduleStopGeneration += 1;
      void scheduleService?.suspend().catch(() => console.error('Schedule suspension remains unconfirmed.'));
      void scheduleIpc?.publish();
      void workflowService?.stop().catch(() => console.error('Workflow cleanup remains unconfirmed.'));
    }
    if (window && !window.isDestroyed()) window.webContents.send(Channels.stopStatus, status);
  });
  tray = createTray(stopBridge, () => showWindow?.());
}

async function shutdown(): Promise<ReturnType<ShutdownOutcome['snapshot']>> {
  const outcome = new ShutdownOutcome();
  // NativeSession sends direct Device Stop before yielding, so later cleanup
  // failures cannot prevent the independent Stop attempt.
  const stopResult = (async () => {
    try {
      await supervisor?.shutdown();
      return supervisor?.ownedDocumentStatus.reason !== 'Owned-document cleanup is unconfirmed after shutdown.';
    }
    catch { return false; }
  })();

  await Promise.all([
    attemptShutdownStep(outcome, 'task_queue_pause', async () => { taskQueue?.pause(); }),
    attemptShutdownStep(outcome, 'stop_bridge_dispose', async () => { stopBridge?.dispose(); }),
    attemptShutdownStep(outcome, 'global_shortcut_unregister', async () => { globalShortcut.unregisterAll(); }),
    attemptShutdownStep(outcome, 'schedule_service_close', async () => { await scheduleService?.close(); }),
    attemptShutdownStep(outcome, 'workflow_service_shutdown', async () => { await workflowService?.shutdown(); }),
  ]);
  await attemptShutdownStep(outcome, 'provider_settings_shutdown', async () => { await providers?.shutdown(); });
  if (models) {
    await attemptShutdownStep(outcome, 'model_access_shutdown', async () => {
      await models!.shutdown(async () => { await supervisor?.shutdown(); });
    });
  }

  const history = await stopInterruptDestroyAndCloseHistory(
    window && !window.isDestroyed() ? window : null,
    async () => { if (!await stopResult) throw new Error('Device Stop was not confirmed.'); },
    () => {
      try { taskJournal?.interrupt(); }
      catch {
        console.error('Task history shutdown could not be persisted.');
        throw new Error('Task history interruption failed.');
      }
    },
    () => {
      retireTaskHistoryIpc?.();
      retireTaskHistoryIpc = null;
      taskJournal = null;
    },
    () => {
      const repository = taskRepository;
      taskRepository = null;
      repository?.close();
    },
  );
  if (!history.stopConfirmed) outcome.fail('supervisor_stop');
  if (!history.interruptionPersisted) outcome.fail('task_history_interrupt');
  if (history.stopConfirmed && history.interruptionPersisted && !history.windowDestroyed) {
    outcome.fail('main_window_destroy');
  }
  if (history.windowDestroyed) window = null;
  if (history.windowDestroyed && !history.historyIpcRetired) outcome.fail('task_history_ipc_retire');
  if (history.historyIpcRetired && !history.repositoryClosed) outcome.fail('task_repository_close');

  if (history.repositoryClosed) {
    await attemptShutdownStep(outcome, 'workflow_run_store_close', async () => { workflowRunStore?.close(); });
    workflowRunStore = null;
    await attemptShutdownStep(outcome, 'workflow_store_close', async () => { workflowStore?.close(); });
    workflowStore = null;
    workflowService = null;
    scheduleService = null;
    await attemptShutdownStep(outcome, 'tray_destroy', async () => { tray?.destroy(); });
    tray = null;
  }

  const result = outcome.snapshot();
  if (result.exitCode !== 0) {
    console.error(`Computer Use shutdown is unconfirmed (${result.failedStages.join(',')}).`);
  }
  return result;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow?.());
  app.on('activate', () => showWindow?.());
  app.on('window-all-closed', () => undefined); // the tray keeps the stop control alive
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    // The shutdown function starts Device Stop before its first await. The
    // referenced fallback prevents a stuck child teardown from hanging quit.
    const shutdownTask = shutdown();
    const exitFallback = setTimeout(() => app.exit(1), 45_000);
    void shutdownTask.then(
      result => { clearTimeout(exitFallback); app.exit(result.exitCode); },
      () => { clearTimeout(exitFallback); app.exit(1); },
    );
  });
  void app
    .whenReady()
    .then(main)
    .catch((error: unknown) => {
      console.error('could not start:', error);
      app.exit(1);
    });
}
