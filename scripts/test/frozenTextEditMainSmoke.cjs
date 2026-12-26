// One frozen TextEdit task through the ordinary compiled Main and preload.
// Task identity is opaque; objective and file truth stay in the pinned frozen
// catalog and the independent evaluator.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { app, dialog } = require('electron');

const execFileAsync = promisify(execFile);

const root = process.env.CU_PRODUCT_ROOT;
const resultPath = process.env.CU_PRODUCT_MAIN_RESULT_PATH;
const finalReadPath = process.env.CU_PRODUCT_FINAL_READ_PATH;
const hostLedgerPath = process.env.CU_PRODUCT_HOST_LEDGER_PATH;
const ownedFirstSavePath = process.env.CU_PRODUCT_OWNED_FIRST_SAVE_EVIDENCE_PATH;
const ownedOverwritePath = process.env.CU_PRODUCT_OWNED_OVERWRITE_EVIDENCE_PATH;
const nodeRuntime = process.env.CU_PRODUCT_NODE_RUNTIME;
const consentDriver = process.env.CU_PRODUCT_CONSENT_DRIVER;
const taskId = process.env.CU_PRODUCT_TEXTEDIT_TASK_ID;
const seed = Number(process.env.CU_PRODUCT_TEXTEDIT_SEED);
const catalogId = process.env.CU_PRODUCT_CATALOG_ID;
const selector = process.env.CU_PRODUCT_SELECTOR;
const tmpRoot = process.env.TMPDIR;
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const TASK_ID = /^TEXTEDIT-(0[1-9]|1[0-9]|20)$/;
const NODE_CHILD_ROLES = ['cu-host', 'cu-device', 'cu-source'];

if (!root || !resultPath || !finalReadPath || !hostLedgerPath || !ownedFirstSavePath || !ownedOverwritePath || !nodeRuntime || !tmpRoot
    || !path.isAbsolute(root) || path.resolve(root) !== root || fs.realpathSync(root) !== root
    || !path.isAbsolute(nodeRuntime) || path.resolve(nodeRuntime) !== nodeRuntime
    || !consentDriver || !path.isAbsolute(consentDriver) || path.resolve(consentDriver) !== consentDriver
    || !path.isAbsolute(tmpRoot) || path.resolve(tmpRoot) !== tmpRoot
    || !path.isAbsolute(resultPath) || !path.isAbsolute(finalReadPath)
    || !path.isAbsolute(hostLedgerPath) || !path.isAbsolute(ownedFirstSavePath) || !path.isAbsolute(ownedOverwritePath)
    || new Set([resultPath, finalReadPath, hostLedgerPath, ownedFirstSavePath, ownedOverwritePath]).size !== 5
    || !TASK_ID.test(taskId || '') || seed !== 1 || !SHA256.test(catalogId || '') || !SHA256.test(selector || '')) {
  throw new Error('Normal Main TextEdit harness requires the bounded product-driver environment.');
}

function assertPrivateDirectory(directory) {
  const stat = fs.lstatSync(directory);
  assert(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(directory) === directory,
    'A private Main directory is missing or unsafe.');
  assert.equal(stat.uid, process.getuid());
  assert.equal(stat.mode & 0o777, 0o700);
}

function assertNewOutputPath(file) {
  assert.equal(path.resolve(file), file, 'Main output path must be normalized.');
  assertPrivateDirectory(path.dirname(file));
  assert(!fs.existsSync(file), 'Normal Main evidence files must be new.');
}

assertPrivateDirectory(tmpRoot);
for (const file of [resultPath, finalReadPath, hostLedgerPath, ownedFirstSavePath, ownedOverwritePath]) assertNewOutputPath(file);
const nodeRuntimeStat = fs.lstatSync(nodeRuntime);
assert(nodeRuntimeStat.isFile() && !nodeRuntimeStat.isSymbolicLink()
  && (nodeRuntimeStat.mode & 0o111) !== 0 && fs.realpathSync(nodeRuntime) === nodeRuntime,
'Pinned system Node runtime is unavailable or unsafe.');
const consentDriverStat = fs.lstatSync(consentDriver);
assert(consentDriverStat.isFile() && !consentDriverStat.isSymbolicLink()
  && (consentDriverStat.mode & 0o111) !== 0 && fs.realpathSync(consentDriver) === consentDriver,
'Pinned native consent driver is unavailable or unsafe.');

function safeText(value) {
  return String(value ?? '').replace(/(?:file:\/\/)?\/(?:Users|private|var|tmp|Volumes)\/[^\s"']+/g, '[path]')
    .replace(/[0-9a-f]{64}/gi, '[digest]').slice(0, 768);
}

function writeNewJson(file, value, maximum = MAX_RESULT_BYTES) {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  assert(bytes.length > 0 && bytes.length <= maximum, 'Main evidence JSON exceeds its byte bound.');
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, bytes); }
  finally { fs.closeSync(fd); }
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1
    && stat.uid === process.getuid() && (stat.mode & 0o077) === 0);
  return { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

function readStablePrivate(file, maximum, label) {
  const before = fs.lstatSync(file);
  assert(before.isFile() && !before.isSymbolicLink() && before.nlink === 1
    && before.uid === process.getuid() && (before.mode & 0o077) === 0
    && before.size > 0 && before.size <= maximum, `${label} is outside its private read bounds.`);
  assert.equal(fs.realpathSync(file), file, `${label} path contains a symbolic link.`);
  const bytes = fs.readFileSync(file);
  const after = fs.lstatSync(file);
  assert(after.isFile() && !after.isSymbolicLink() && after.nlink === 1
    && before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs && bytes.length === after.size,
  `${label} changed while being read.`);
  return { bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

function captureNativeChildren() {
  const binDir = path.join(root, 'target/debug');
  const stdout = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], {
    encoding: 'utf8', timeout: 5_000, maxBuffer: 8 * 1024 * 1024,
  });
  const children = stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match || Number(match[2]) !== process.pid) return [];
    const role = NODE_CHILD_ROLES.find(name => match[3].split(/\s+/)[0] === path.join(binDir, name));
    return role ? [{ role, pid: Number(match[1]) }] : [];
  });
  assert(children.length <= 8, 'Normal Main native child count exceeds its bound.');
  result.native_child_pids = [...new Map([...result.native_child_pids, ...children]
    .map(item => [item.pid, item])).values()];
  return children;
}

function recordSupervisorTempDirectories() {
  const owned = [];
  const names = fs.readdirSync(tmpRoot);
  for (const name of names.slice(0, 128)) {
    if (!/^cu[A-Za-z0-9]{6}$/.test(name)) continue;
    const full = path.join(tmpRoot, name);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(full) === full
          && stat.uid === process.getuid() && (stat.mode & 0o077) === 0) owned.push(full);
    } catch { /* A child may remove its directory during the bounded scan. */ }
  }
  result.cleanup.supervisor_temp_directories = [...new Set([
    ...result.cleanup.supervisor_temp_directories, ...owned,
  ])].slice(-128);
  return owned;
}

const result = {
  version: 1,
  kind: 'normal_main_textedit_result',
  status: 'running',
  selection: {
    suite: 'textedit', task_id: taskId, seed,
    catalog_id: catalogId, selector,
  },
  root: null,
  goal_confirmation: {
    received: false, accepted: false,
    root_task_id: null, task_revision: null, objective_sha256: null,
  },
  final_current_ui: null,
  stop: { status: 'not_requested', confirmed: false, root_task_id: null, root_task_revision: null },
  cleanup: { owned_processes: [], owned_directories: [], supervisor_temp_directories: [] },
  native_child_pids: [],
  consent_dialogs: [],
  consent_driver_failures: [],
  host_ledger_path: null,
  owned_first_save_evidence_path: null,
  cold_start: false,
  cold_start_knowledge: {
    before_root: null, after_root: null, host_ledger_refs_match: false, capture_errors: [],
  },
  failure_step: null,
  rejection_reason: null,
};

let window = null;
let flowFinished = false;
let finalizationPromise = null;
let timeoutHandle;
let waitForNormalMainWindowVisible = null;
let latestFlow = null;
let hostDatabasePath = null;
let rootObservationTracker = null;
let markRootStopUnknown = null;
let confirmedGoalRoot = null;
let goalConfirmationAccepted = false;
let isOwnedTextEditWindowConsent = null;
let rendererStopRequestSource = null;

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function js(source) {
  if (!window || window.isDestroyed()) throw new Error('Normal product Main window is unavailable.');
  return window.webContents.executeJavaScript(source);
}

async function readProjection() {
  const projection = await js('window.desktop.snapshot()');
  assert(projection && typeof projection === 'object' && !Array.isArray(projection), 'Normal Main projection is invalid.');
  assert(Buffer.byteLength(JSON.stringify(projection), 'utf8') <= 1024 * 1024, 'Normal Main projection exceeds its byte bound.');
  return projection;
}

async function until(read, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try { const value = await read(); if (value) return value; }
    catch (error) { lastError = error; }
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? '.' : '.'}`);
}

async function findHostDatabase() {
  const module = await import(pathToFileURL(path.join(root, 'scripts/mvp/host-ledger-evidence.mjs')).href);
  return module.discoverMainHostDatabasePath({
    userDataDirectory: app.getPath('userData'),
    mainPid: process.pid,
  });
}

function captureColdStartKnowledge(rootId, database) {
  const output = execFileSync(nodeRuntime, [
    path.join(root, 'scripts/mvp/host-ledger-evidence.mjs'),
    '--cold-start-knowledge', '--db', database,
    '--workflow-catalog', path.join(app.getPath('userData'), 'workflows', 'catalog.db'),
    ...(rootId ? ['--root', rootId] : []),
    '--max-rows', '10000', '--max-bytes', String(MAX_RESULT_BYTES),
  ], { encoding: 'utf8', timeout: 10_000, maxBuffer: MAX_RESULT_BYTES });
  assert(Buffer.byteLength(output, 'utf8') <= MAX_RESULT_BYTES, 'Cold-start projection exceeds its byte bound.');
  return JSON.parse(output);
}

async function recordColdStartCaptureError(phase, error) {
  result.cold_start = false;
  result.cold_start_knowledge.capture_errors = [...result.cold_start_knowledge.capture_errors, {
    phase,
    code: typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)
      ? error.code : 'projection_unavailable',
  }].slice(-4);
}

async function exportRootEvidence(rootTuple, initialSource = null) {
  captureNativeChildren();
  recordSupervisorTempDirectories();
  const database = await findHostDatabase();
  hostDatabasePath = database;
  const hostCli = path.join(root, 'scripts/mvp/host-ledger-evidence.mjs');
  if (!fs.existsSync(hostLedgerPath)) {
    execFileSync(nodeRuntime, [hostCli, '--db', database, '--root', rootTuple.root_task_id,
      '--output', hostLedgerPath, '--max-rows', '10000', '--max-bytes', String(MAX_RESULT_BYTES)], {
      encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024,
    });
  }
  const hostEvidence = JSON.parse(readStablePrivate(hostLedgerPath, MAX_RESULT_BYTES, 'Root-scoped Host ledger').bytes.toString('utf8'));
  assert.equal(hostEvidence.scope?.root_id, rootTuple.root_task_id, 'Host evidence belongs to another Root.');
  assert.equal(hostEvidence.root?.task_revision, rootTuple.task_revision, 'Host ledger Root revision differs.');

  try {
    result.cold_start_knowledge.after_root = captureColdStartKnowledge(rootTuple.root_task_id, database);
    const helper = await import(pathToFileURL(hostCli).href);
    const refsMatch = JSON.stringify(result.cold_start_knowledge.after_root.root_knowledge)
      === JSON.stringify(hostEvidence.root?.knowledge_refs ?? null);
    result.cold_start_knowledge.host_ledger_refs_match = refsMatch;
    result.cold_start = helper.verifyColdStartKnowledgeEvidence(
      result.cold_start_knowledge.before_root,
      result.cold_start_knowledge.after_root,
    ) && refsMatch;
  } catch (error) { await recordColdStartCaptureError('after_root_admission', error); }

  const overwriteScenario = Number(taskId.slice(-2)) >= 11;
  const auditPath = overwriteScenario ? ownedOverwritePath : ownedFirstSavePath;
  const auditCli = path.join(root, 'scripts/mvp', overwriteScenario
    ? 'owned-overwrite-audit.mjs' : 'owned-first-save-audit.mjs');
  if (!fs.existsSync(auditPath)) {
    execFileSync(nodeRuntime, [auditCli, '--db', database, '--root', rootTuple.root_task_id, '--output', auditPath], {
      encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024,
    });
  }
  const bundle = JSON.parse(readStablePrivate(auditPath, MAX_RESULT_BYTES,
    overwriteScenario ? 'Owned overwrite audit bundle' : 'Owned first-save audit bundle').bytes.toString('utf8'));
  const event = !overwriteScenario && Array.isArray(bundle.verified_events)
    ? bundle.verified_events.find(item => item?.kind === 'owned_first_save_revisit_verified'
      && item.root_id === rootTuple.root_task_id && item.event?.root_task_id === rootTuple.root_task_id)
    : null;
  const transition = !overwriteScenario && Array.isArray(bundle.transitions)
    ? bundle.transitions.find(item => item?.root_id === rootTuple.root_task_id && item.origin !== null)
    : null;
  const ownedProcesses = [
    initialSource?.pid,
    overwriteScenario ? bundle.initial_registration?.pid : null,
    overwriteScenario ? bundle.revisit?.source?.process?.pid : null,
    transition?.origin?.promoted_source?.process?.pid,
    event?.event?.source?.process?.pid,
  ]
    .filter(pid => Number.isSafeInteger(pid) && pid > 0);
  return {
    bundle,
    ...(overwriteScenario ? { overwriteBundle: bundle } : {}),
    hostEvidence,
    hostLedgerPath: path.basename(hostLedgerPath),
    ...(overwriteScenario
      ? { ownedOverwritePath: path.basename(ownedOverwritePath) }
      : { ownedFirstSavePath: path.basename(ownedFirstSavePath) }),
    ownedProcesses,
    ownedDirectories: [],
    supervisorTempDirectories: recordSupervisorTempDirectories(),
    coldStart: {
      cold_start: result.cold_start,
      cold_start_knowledge: structuredClone(result.cold_start_knowledge),
    },
  };
}

async function captureBeforeRootColdStart() {
  try {
    hostDatabasePath = await findHostDatabase();
    result.cold_start_knowledge.before_root = captureColdStartKnowledge(null, hostDatabasePath);
  } catch (error) {
    await recordColdStartCaptureError('before_root_admission', error);
  }
}

async function requestPublicStop(rootTuple, timeoutMs = 5_000) {
  if (typeof rendererStopRequestSource !== 'function') {
    throw new Error('Renderer Stop request source is unavailable.');
  }
  const rendererResult = await js(rendererStopRequestSource(rootTuple, timeoutMs));
  const status = rendererResult?.status;
  return {
    status: status === 'confirmed' ? 'confirmed' : status === 'unconfirmed' ? 'unconfirmed' : 'unknown',
    root_task_id: rootTuple.root_task_id,
    task_revision: rootTuple.task_revision,
  };
}

const originalShowMessageBox = dialog.showMessageBox.bind(dialog);

function recordConsentDriverFailure(reasonCode, action) {
  result.consent_driver_failures = [...result.consent_driver_failures, {
    kind: 'native_window', action,
    reason_code: /^[a-z0-9_-]{1,64}$/i.test(reasonCode) ? reasonCode : 'native_consent_driver_failed',
  }].slice(-8);
}

async function pressNativeWindowConsent(action, args, targetPid = null) {
  assert(action === 'allow' || action === 'cancel', 'Native consent action must be closed.');
  const options = args.at(-1);
  const pendingDialog = originalShowMessageBox(...args);
  let helperReceipt;
  try {
    const { stdout } = await execFileAsync(consentDriver, [action, 'window'], {
      encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024,
    });
    helperReceipt = JSON.parse(stdout);
    assert.equal(helperReceipt?.status, 'pressed', 'Native TextEdit window consent was not pressed.');
  } catch (error) {
    recordConsentDriverFailure(error?.code === 'ETIMEDOUT' ? 'native_consent_driver_timeout' : 'native_consent_driver_failed', action);
    if (action === 'allow') {
      try {
        const { stdout } = await execFileAsync(consentDriver, ['cancel', 'window'], {
          encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024,
        });
        const cancelReceipt = JSON.parse(stdout);
        if (cancelReceipt?.status === 'pressed') {
          const response = await pendingDialog;
          assert.equal(response?.response, 0, 'Native TextEdit cancel response differs from the pressed button.');
          result.consent_dialogs = [...result.consent_dialogs, {
            kind: 'native_window', action: 'cancel', response: response.response,
            helper_status: cancelReceipt.status,
            pid: Number.isSafeInteger(targetPid) && targetPid > 0 ? targetPid : null,
          }].slice(-8);
          return response;
        }
      } catch {
        recordConsentDriverFailure('native_consent_cancel_unconfirmed', 'cancel');
      }
    }
    void pendingDialog.catch(() => undefined);
    throw new Error('Native TextEdit window consent could not be confirmed by the physical dialog driver.');
  }
  const response = await pendingDialog;
  const expectedResponse = action === 'allow' ? 1 : 0;
  assert.equal(response?.response, expectedResponse, 'Native TextEdit window consent response differs from the pressed button.');
  result.consent_dialogs = [...result.consent_dialogs, {
    kind: 'native_window', action, response: response.response, helper_status: helperReceipt.status,
    pid: Number.isSafeInteger(targetPid) && targetPid > 0 ? targetPid : null,
  }].slice(-8);
  if (action === 'cancel') recordConsentDriverFailure('native_textedit_context_not_approved', action);
  return response;
}

dialog.showMessageBox = async (...args) => {
  const options = args.at(-1);
  const detail = String(options?.detail ?? '');
  if (options?.title !== 'Allow this window?' || !detail.split('\n').includes('com.apple.TextEdit')) {
    return originalShowMessageBox(...args);
  }
  let projection = null;
  let nativeAuthorization = null;
  try {
    [projection, nativeAuthorization] = await Promise.all([
      readProjection(), js('window.desktop.nativeAuthorization()'),
    ]);
  } catch { /* Any incomplete context remains on the Cancel button path. */ }
  const target = nativeAuthorization?.candidate;
  const nowUnixMs = Date.now();
  const approved = typeof isOwnedTextEditWindowConsent === 'function'
    && isOwnedTextEditWindowConsent({
      title: options.title,
      options,
      detail,
      projection,
      nativeAuthorization,
      confirmedRoot: confirmedGoalRoot,
      goalConfirmationAccepted,
      selection: result.selection,
      nowUnixMs,
    });
  return pressNativeWindowConsent(approved ? 'allow' : 'cancel', args, target?.pid ?? null);
};

function flowPort() {
  return {
    readProjection,
    onRootObserved: observedRoot => {
      if (!rootObservationTracker?.observe(observedRoot)) {
        throw new Error('Normal Main Root observation changed its first identity.');
      }
    },
    nativeAuthorization: () => js('window.desktop.nativeAuthorization()'),
    providerSettings: () => js('window.desktop.providerSettings()'),
    modelAuthorization: () => js('window.desktop.modelAuthorization()'),
    configureProvider: request => js(`window.desktop.configureProvider(${JSON.stringify(request)})`),
    selectTaskModel: selection => js(`window.desktop.selectTaskModel(${JSON.stringify(selection)})`),
    frozenTaskCatalog: () => js('window.desktop.frozenTaskCatalog()'),
    createFrozenTask: selection => js(`window.desktop.createFrozenTask(${JSON.stringify(selection)})`),
    confirm: async (id, approved) => {
      const projection = await readProjection();
      const prompt = projection?.pending_confirmation;
      const root = projection?.root;
      if (approved === true && prompt?.confirmation_id === id && prompt.kind?.kind === 'goal'
          && typeof root?.root_task_id === 'string' && Number.isSafeInteger(root.task_revision)
          && Number.isSafeInteger(root.root_epoch)) {
        confirmedGoalRoot = {
          root_task_id: root.root_task_id,
          task_revision: root.task_revision,
          root_epoch: root.root_epoch,
        };
      }
      await js(`window.desktop.confirm(${JSON.stringify(id)}, ${approved ? 'true' : 'false'})`);
      if (approved === true && confirmedGoalRoot) goalConfirmationAccepted = true;
    },
    setMode: mode => js(`window.desktop.setMode(${JSON.stringify(mode)})`),
    exportEvidence: (rootTuple, initialSource) => exportRootEvidence(rootTuple, initialSource),
    requestStop: (rootTuple, timeoutMs) => requestPublicStop(rootTuple, timeoutMs),
  };
}

async function runProductFlow() {
  const projection = await readProjection();
  assert.equal(projection.mode, 'observe', 'Normal Main must begin in Observe mode.');
  assert.equal(projection.root ?? null, null, 'Normal Main already has a Root.');
  await captureBeforeRootColdStart();
  const {
    createRootObservationTracker: createTracker,
    isOwnedTextEditWindowConsent: consentContext,
    markRootStopUnknown: markStopUnknown,
    rendererStopRequestSource: buildStopRequestSource,
    runTextEditMainFlow,
  } = await import(pathToFileURL(
    path.join(root, 'scripts/mvp/textedit-main-flow.mjs'),
  ).href);
  rootObservationTracker = createTracker(observedRoot => { result.root = observedRoot; });
  markRootStopUnknown = markStopUnknown;
  isOwnedTextEditWindowConsent = consentContext;
  rendererStopRequestSource = buildStopRequestSource;
  const flow = await runTextEditMainFlow(flowPort(), {
    suite: 'textedit', task_id: taskId, seed,
    catalog_id: catalogId, selector,
  });
  latestFlow = flow;
  Object.assign(result, flow);

  const overwriteScenario = Number(taskId.slice(-2)) >= 11;
  const auditPath = overwriteScenario ? ownedOverwritePath : ownedFirstSavePath;
  if (flow.root?.root_task_id && (!fs.existsSync(hostLedgerPath) || !fs.existsSync(auditPath))) {
    try {
      const evidence = await exportRootEvidence(flow.root, null);
      result.host_ledger_path = evidence.hostLedgerPath;
      result.owned_first_save_evidence_path = evidence.ownedFirstSavePath;
      result.owned_overwrite_evidence_path = evidence.ownedOverwritePath;
      result.cold_start = evidence.coldStart.cold_start;
      result.cold_start_knowledge = evidence.coldStart.cold_start_knowledge;
      result.cleanup.owned_processes = [...new Set([
        ...result.cleanup.owned_processes, ...evidence.ownedProcesses,
      ])].sort((a, b) => a - b);
      result.cleanup.supervisor_temp_directories = [...new Set([
        ...result.cleanup.supervisor_temp_directories, ...evidence.supervisorTempDirectories,
      ])];
    } catch (error) {
      result.rejection_reason ??= typeof error?.code === 'string' ? error.code : 'root_evidence_export_failed';
      result.failure_step ??= 'root_evidence_export';
      if (result.status === 'completed') result.status = 'unverified';
    }
  }

  if (flow.root?.root_task_id && result.stop.status === 'not_requested') {
    try {
      const current = await readProjection();
      const rootView = current?.root;
      if (rootView?.root_task_id === flow.root.root_task_id
          && rootView.task_revision === flow.root.task_revision
          && rootView.root_epoch === flow.root.root_epoch) {
        const latestRoot = {
          root_task_id: rootView.root_task_id,
          task_revision: rootView.task_revision,
          root_epoch: rootView.root_epoch,
          state: rootView.state,
        };
        result.root = latestRoot;
        const stop = await requestPublicStop(latestRoot, 5_000);
        result.stop = {
          status: stop.status,
          confirmed: stop.status === 'confirmed',
          root_task_id: latestRoot.root_task_id,
          root_task_revision: latestRoot.task_revision,
        };
        if (result.status === 'completed' && !result.stop.confirmed) result.status = 'failed';
      }
    } catch {
      result.stop = {
        status: 'unknown', confirmed: false,
        root_task_id: flow.root.root_task_id,
        root_task_revision: flow.root.task_revision,
      };
      if (result.status === 'completed') result.status = 'failed';
    }
  }

  if (result.final_current_ui) writeNewJson(finalReadPath, result.final_current_ui, 1024 * 1024);
  result.native_child_pids = captureNativeChildren();
  result.cleanup.supervisor_temp_directories = [...new Set([
    ...result.cleanup.supervisor_temp_directories, ...recordSupervisorTempDirectories(),
  ])];
}

function writeResult() {
  try { writeNewJson(resultPath, result); }
  catch { /* The product driver reports a missing or malformed result. */ }
}

function finish(error = null, step = 'complete') {
  if (flowFinished) return;
  flowFinished = true;
  if (error) {
    result.status = 'failed';
    result.failure_step = /^[a-z0-9_-]{1,80}$/i.test(step) ? step : 'harness_error';
    result.rejection_reason = typeof error?.code === 'string' ? error.code : 'normal_main_harness_failed';
  }
  clearTimeout(timeoutHandle);
  result.native_child_pids = captureNativeChildren();
  result.cleanup.supervisor_temp_directories = [...new Set([
    ...result.cleanup.supervisor_temp_directories, ...recordSupervisorTempDirectories(),
  ])];
  writeResult();
  if (error) process.exitCode = 1;
  try { app.quit(); }
  catch { app.exit(error ? 1 : 0); }
  const fallback = setTimeout(() => app.exit(error ? 1 : 0), 45_000);
  fallback.unref();
}

function finalize(error = null, step = 'complete') {
  if (finalizationPromise) return finalizationPromise;
  finalizationPromise = (async () => {
    if (error) {
      if (!result.root?.root_task_id && latestFlow?.root?.root_task_id) result.root = latestFlow.root;
      markRootStopUnknown?.(result);
    }
    finish(error, step);
  })();
  return finalizationPromise;
}

app.setName('Computer Use');
process.env.CU_BIN_DIR = path.join(root, 'target/debug');
process.env.TMPDIR = tmpRoot;
process.env.TMP = tmpRoot;
process.env.TEMP = tmpRoot;
delete process.env.ELECTRON_RENDERER_URL;
for (const name of [
  'CU_SOURCE_BACKEND', 'CU_TARGET_PID', 'CU_TARGET_BUNDLE_ID', 'CU_NATIVE_SOURCE_HELPER',
  'CU_NATIVE_REFERENCE_PLANNER', 'CU_NATIVE_DEVICE_GUARD', 'CU_SOURCE_READ_WINDOW_ID',
  'CU_SOURCE_BACKGROUND_WINDOW_ID', 'CU_SOURCE_TABLE_SCOPE', 'CU_BROWSER_PAGE_PROFILE',
]) delete process.env[name];
for (const name of Object.keys(process.env)) {
  if (/(?:API.?KEY|ACCESS.?TOKEN|(?:OPENAI|ANTHROPIC)_|MODEL.*(?:KEY|TOKEN))/i.test(name)) delete process.env[name];
}

app.on('browser-window-created', (_event, created) => {
  window = created;
  created.webContents.on('console-message', details => {
    if (details.level === 'error') { /* Renderer output is not product evidence. */ }
  });
  created.webContents.once('did-fail-load', (_event, code, description) => {
    if (code !== -3) void finalize(new Error(safeText(description)), 'renderer_load');
  });
  Promise.resolve(waitForNormalMainWindowVisible(created))
    .then(() => runProductFlow().then(() => finalize()).catch(error => finalize(error, 'product_flow')))
    .catch(error => finalize(error, 'normal_main_visibility'));
});

process.on('uncaughtException', error => { void finalize(error, 'uncaught_exception'); });
process.on('unhandledRejection', error => { void finalize(error, 'unhandled_rejection'); });
process.once('exit', writeResult);
timeoutHandle = setTimeout(() => { void finalize(new Error('TextEdit task exceeded the harness deadline.'), 'task_timeout'); }, 24 * 60 * 1000);
timeoutHandle.unref();

async function importNormalMain() {
  const readiness = await import(pathToFileURL(path.join(root, 'scripts/mvp/normal-main-window-gate.mjs')).href);
  waitForNormalMainWindowVisible = readiness.waitForNormalMainWindowVisible;
  const mainPath = path.join(root, 'apps/desktop/out/main/index.js');
  const stat = fs.lstatSync(mainPath);
  assert(stat.isFile() && !stat.isSymbolicLink(), 'Compiled normal Main entry is missing or unsafe.');
  assert.equal(fs.realpathSync(mainPath), mainPath, 'Compiled normal Main path contains a symbolic link.');
  await import(pathToFileURL(mainPath).href);
}

void importNormalMain().catch(error => { void finalize(error, 'normal_main_import'); });

