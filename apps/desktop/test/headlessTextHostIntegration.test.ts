import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import type {
  AllowedControlScope,
  BrowserControlReply,
  BrowserControlSubmit,
  BrowserPageSnapshot,
  StopAck,
} from '@computer-use/desktop-api';

import { resolveBinaries } from '../src/main/binaries.js';
import { fixtureTextInputSupervisorOptions } from '../src/main/browserProfile.js';
import { Supervisor } from '../src/main/supervisor.js';
import { alive, collectLogs, until } from './helpers.js';

const EXPECTED_TEXT = 'MVP text profile process test 2026-10-17';
const OBJECTIVE = `Set browser fixture text entry to: ${EXPECTED_TEXT}`;
const SCOPE: AllowedControlScope = {
  application: 'Browser fixture',
  targets: [{ control: 'Text entry', group: null, disambiguator: null }],
  no_unrelated_controls: true,
};
const CHROME_PROFILE_PREFIX = 'cu-headless-owned-';
const MAX_FAILURE_CATEGORIES = 8;
const MAX_FAILURE_OCCURRENCES = 99;
const enabled = process.env['CU_RUN_HEADLESS_TEXT_HOST_INTEGRATION'] === '1'
  && process.platform === 'darwin'
  && typeof process.env['CU_HEADLESS_CHROME_PATH'] === 'string';

interface FailureCategorySummary {
  readonly first_index: number;
  readonly category: string;
  readonly occurrences: number;
}

interface CriticalTimelineSummary {
  readonly first_at_ms: number;
  readonly category: string;
  readonly occurrences: number;
}

const SAFE_SUPERVISOR_LOGS = new Map<string, string>([
  ['browser page observation unavailable', 'supervisor/browser-observation-unavailable'],
  ['browser verification observation unavailable', 'supervisor/browser-verification-unavailable'],
  ['browser page observation cleanup failed', 'supervisor/browser-cleanup-failed'],
  ['browser observation cleanup failed', 'supervisor/browser-cleanup-failed'],
  ['browser resource cleanup failed', 'supervisor/browser-resource-cleanup-failed'],
]);

const CLOSED_TRANSACTION_GUARD_CODES = [
  'root_changed',
  'attempt_root_or_input_fence_mismatch',
  'proof_goal_mismatch',
] as const;

const CLOSED_BROWSER_CURRENT_UI_FAILURES = [
  ['the active browser root changed before currentui completion', 'root_changed'],
  ['the browser currentui attempt does not match the active root or input fence', 'attempt_root_or_input_fence_mismatch'],
  ['browser currentui proof does not match the active frozen goal', 'proof_goal_mismatch'],
  ['the active browser root is no longer durable', 'root_missing'],
  ['the browser currentui attempt is no longer durable', 'attempt_missing'],
  ['browser currentui completion requires a running root', 'root_not_running'],
  ['browser currentui checkbox witness is invalid', 'checkbox_witness_invalid'],
  ['browser currentui text witness is invalid', 'text_witness_invalid'],
  ['browser currentui checkbox witness does not match its registered proof', 'checkbox_witness_proof_mismatch'],
  ['browser currentui text witness does not match its registered proof', 'text_witness_proof_mismatch'],
  ['browser currentui proof id is invalid', 'proof_id_invalid'],
] as const;

type RootCompletionStopReason =
  | 'browser_source_failed'
  | 'browser_source_closed'
  | 'root_failed'
  | 'root_unverified'
  | 'root_expired'
  | 'root_cancelled'
  | 'host_fatal_transaction_guard'
  | 'host_fatal_internal_error';

class RootCompletionWaitError extends Error {
  constructor(readonly reason: RootCompletionStopReason | 'deadline' | 'wait_failed') {
    super(reason);
    this.name = 'RootCompletionWaitError';
  }
}

function closedTransactionGuardCategory(line: string): string | null {
  const normalized = line.toLowerCase();
  const failure = CLOSED_BROWSER_CURRENT_UI_FAILURES.find(([prose]) => normalized.includes(prose));
  if (failure) return `transaction-guard/${failure[1]}`;
  const code = CLOSED_TRANSACTION_GUARD_CODES.find(candidate => normalized.includes(candidate));
  return code ? `transaction-guard/${code}` : null;
}

function safeHostLogCategory(line: string): string | null {
  const supervisorCategory = SAFE_SUPERVISOR_LOGS.get(line);
  if (supervisorCategory) return supervisorCategory;

  const role = /^(host|device|source):\s/u.exec(line)?.[1];
  if (!role) return null;
  const message = line.slice(role.length + 2).toLowerCase();
  if (/\b(provider|model|oauth|credential|secret|password|token|keychain|authorization|api key)\b/u.test(message)) {
    return null;
  }
  const guardCode = closedTransactionGuardCategory(message);
  if (guardCode) return `${role}/${guardCode}`;
  if (/\binternal error\b/u.test(message)) return `${role}/internal-error`;
  if (/\bacting is disabled\b/u.test(message)) return `${role}/acting-disabled`;
  if (/\b(transaction|txn|atomic)\b[\s\S]*(error|failed|failure|refused|rejected)/u.test(message)) {
    return `${role}/transaction-guard-error`;
  }
  if (!/\b(error|failed|fail|refused|rejected|invalid|unavailable|timeout|timed out|could not|cannot|dropped|unexpected|closed)\b/u.test(message)) {
    return null;
  }
  if (/\b(browser|snapshot|observation|source|clock|surface|sequence|freshness)\b/u.test(message)) {
    return `${role}/source-observation-error`;
  }
  if (/\b(scope|target|binding|profile|document)\b/u.test(message)) return `${role}/scope-error`;
  if (/\b(input|action|submission|receipt|attempt|gesture)\b/u.test(message)) return `${role}/action-error`;
  if (/\b(stop|cancel|shutdown|cleanup|close)\b/u.test(message)) return `${role}/lifecycle-error`;
  if (/\b(protocol|frame|socket|channel|ipc|transport)\b/u.test(message)) return `${role}/transport-error`;
  return `${role}/process-error`;
}

function safeTimelineCategory(line: string): string | null {
  const normalized = line.toLowerCase();
  const guardCode = closedTransactionGuardCategory(normalized);
  if (guardCode) return guardCode;
  if (/\b(transaction|txn|atomic)\b/u.test(normalized)
    && /\b(error|failed|failure|refused|rejected)\b/u.test(normalized)) return 'transaction-guard-error';
  if (normalized.includes('internal error')) {
    return normalized.includes('acting is disabled') ? 'internal-error-acting-disabled' : 'internal-error';
  }
  if (normalized.includes('acting is disabled')) return 'acting-disabled';
  if (normalized.includes('snapshot was refused')) {
    if (normalized.includes('another surface or clock')) return 'snapshot-refused-surface-or-clock';
    if (normalized.includes('sequence')) return 'snapshot-refused-sequence';
    if (normalized.includes('future')) return 'snapshot-refused-future';
    return 'snapshot-refused';
  }
  if (normalized.includes('browser page observation unavailable')) return 'browser-source-unavailable';
  if (normalized.includes('browser verification observation unavailable')) return 'browser-verification-unavailable';
  if (/\b(refused|rejected)\b/u.test(normalized)) return 'operation-refused';
  if (/\b(failed|failure)\b/u.test(normalized)) return 'operation-failed';
  if (/\b(unavailable|timed out|timeout)\b/u.test(normalized)) return 'resource-unavailable-or-timeout';
  if (/\bunknown\b/u.test(normalized)) return 'operation-unknown';
  if (/\bcancelled\b/u.test(normalized)) return 'operation-cancelled';
  return null;
}

function isFatalTimelineCategory(category: string): boolean {
  return category === 'transaction-guard-error' || category.startsWith('transaction-guard/')
    || category === 'internal-error' || category === 'internal-error-acting-disabled'
    || category === 'acting-disabled';
}

function isFatalHostLogCategory(category: string): boolean {
  return category === 'host/transaction-guard-error' || category.startsWith('host/transaction-guard/')
    || category === 'host/internal-error' || category === 'host/acting-disabled';
}

function firstFatalHostLogCategory(lines: readonly string[]): string | null {
  for (const line of lines) {
    const category = safeHostLogCategory(line);
    if (category && isFatalHostLogCategory(category)) return category;
  }
  return null;
}

function rootCompletionStopReason(
  rootState: string | null,
  source: { readonly phase: string; readonly errorCode: string | null } | null,
  fatalTimelineCategory: string | null,
  fatalHostLogCategory: string | null,
): RootCompletionStopReason | null {
  if (rootState === 'failed') return 'root_failed';
  if (rootState === 'unverified') return 'root_unverified';
  if (rootState === 'expired') return 'root_expired';
  if (rootState === 'cancelled') return 'root_cancelled';
  if (fatalTimelineCategory && isFatalTimelineCategory(fatalTimelineCategory)) {
    return fatalTimelineCategory.startsWith('transaction-guard')
      ? 'host_fatal_transaction_guard' : 'host_fatal_internal_error';
  }
  if (fatalHostLogCategory && isFatalHostLogCategory(fatalHostLogCategory)) {
    return fatalHostLogCategory.includes('transaction-guard')
      ? 'host_fatal_transaction_guard' : 'host_fatal_internal_error';
  }
  if (source?.phase === 'stopped' || source?.errorCode === 'session_closed') return 'browser_source_closed';
  if (source?.phase === 'failed') return 'browser_source_failed';
  return null;
}

function firstFailureCategories(
  lines: readonly string[],
  classify: (line: string) => string | null,
): FailureCategorySummary[] {
  const categories = new Map<string, { first_index: number; occurrences: number }>();
  for (let index = 0; index < lines.length; index += 1) {
    const category = classify(lines[index]!);
    if (!category) continue;
    const current = categories.get(category);
    if (current) current.occurrences = Math.min(MAX_FAILURE_OCCURRENCES, current.occurrences + 1);
    else if (categories.size < MAX_FAILURE_CATEGORIES) categories.set(category, { first_index: index, occurrences: 1 });
    else if (isFatalHostLogCategory(category)) {
      const replace = [...categories.keys()].reverse().find(existing => !isFatalHostLogCategory(existing));
      if (replace) {
        categories.delete(replace);
        categories.set(category, { first_index: index, occurrences: 1 });
      }
    }
  }
  return [...categories.entries()].slice(0, MAX_FAILURE_CATEGORIES).map(([category, value]) => ({
    first_index: value.first_index,
    category,
    occurrences: value.occurrences,
  }));
}

class CriticalTimelineCapture {
  private readonly seenEvents = new Set<string>();
  private readonly categories = new Map<string, { first_at_ms: number; occurrences: number }>();

  observe(timeline: readonly { readonly at_ms: number; readonly text: string }[]): void {
    for (const entry of timeline) {
      const category = safeTimelineCategory(entry.text);
      if (!category) continue;
      const eventKey = `${entry.at_ms}:${category}`;
      if (this.seenEvents.has(eventKey)) continue;
      if (this.seenEvents.size >= 512) continue;
      this.seenEvents.add(eventKey);
      const existing = this.categories.get(category);
      if (existing) existing.occurrences = Math.min(MAX_FAILURE_OCCURRENCES, existing.occurrences + 1);
      else if (this.categories.size < MAX_FAILURE_CATEGORIES) {
        this.categories.set(category, { first_at_ms: entry.at_ms, occurrences: 1 });
      } else if (isFatalTimelineCategory(category)) {
        const replace = [...this.categories.keys()].reverse().find(existing => !isFatalTimelineCategory(existing));
        if (replace) {
          this.categories.delete(replace);
          this.categories.set(category, { first_at_ms: entry.at_ms, occurrences: 1 });
        }
      }
    }
  }

  summary(): CriticalTimelineSummary[] {
    return [...this.categories.entries()].map(([category, value]) => ({
      first_at_ms: value.first_at_ms,
      category,
      occurrences: value.occurrences,
    })).sort((left, right) => left.first_at_ms - right.first_at_ms);
  }

  firstFatalCategory(): string | null {
    return [...this.categories.entries()]
      .filter(([category]) => isFatalTimelineCategory(category))
      .sort((left, right) => left[1].first_at_ms - right[1].first_at_ms)[0]?.[0] ?? null;
  }
}

test('headless failure diagnostics keep the first unique safe log and timeline categories', () => {
  const logs = firstFailureCategories([
    'browser page observation unavailable',
    'browser page observation unavailable',
    'host: snapshot rejected for target Text entry with value=private text',
    'device: input action timed out for target Text entry',
    'host: provider token refresh failed with secret content',
  ], safeHostLogCategory);
  assert.deepEqual(logs, [
    { first_index: 0, category: 'supervisor/browser-observation-unavailable', occurrences: 2 },
    { first_index: 2, category: 'host/source-observation-error', occurrences: 1 },
    { first_index: 3, category: 'device/scope-error', occurrences: 1 },
  ]);

  const timeline = new CriticalTimelineCapture();
  const first = [
    { at_ms: 100, text: 'transaction guard rejected a private action value' },
    { at_ms: 101, text: 'internal error, acting is disabled: secret value was present here' },
    { at_ms: 102, text: 'a snapshot was refused: snapshot is invalid: snapshot is from another surface or clock' },
  ];
  timeline.observe(first);
  timeline.observe([...first, { at_ms: 103, text: 'internal error, acting is disabled: another secret value' }]);
  const summary = timeline.summary();
  assert.deepEqual(summary, [
    { first_at_ms: 100, category: 'transaction-guard-error', occurrences: 1 },
    { first_at_ms: 101, category: 'internal-error-acting-disabled', occurrences: 2 },
    { first_at_ms: 102, category: 'snapshot-refused-surface-or-clock', occurrences: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify({ logs, timeline: summary }), /private text|secret value|provider token|Text entry/u);
  assert.equal(safeDiagnosticId('root-1'), 'root-1');
  assert.equal(safeDiagnosticId('private identifier'), null);
  assert.equal(rootCompletionStopReason('running', null, null, null), null);
  assert.equal(rootCompletionStopReason('suspended', null, null, null), null);
  assert.equal(rootCompletionStopReason('failed', null, null, null), 'root_failed');
  assert.equal(rootCompletionStopReason('running', { phase: 'failed', errorCode: 'source_unavailable' }, null, null),
    'browser_source_failed');
  assert.equal(rootCompletionStopReason('running', null, 'transaction-guard/root_changed', null),
    'host_fatal_transaction_guard');
  assert.equal(rootCompletionStopReason('running', { phase: 'stopped', errorCode: 'stopped' }, null, null),
    'browser_source_closed');
  assert.equal(safeTimelineCategory('internal error: proof_goal_mismatch'), 'transaction-guard/proof_goal_mismatch');
  assert.equal(safeTimelineCategory(
    'internal error, acting is disabled: conflict: the active browser root changed before CurrentUi completion',
  ), 'transaction-guard/root_changed');
  assert.equal(safeTimelineCategory(
    'internal error, acting is disabled: conflict: the browser CurrentUi attempt does not match the active root or input fence',
  ), 'transaction-guard/attempt_root_or_input_fence_mismatch');
  assert.equal(safeTimelineCategory(
    'internal error, acting is disabled: conflict: browser CurrentUi proof does not match the active frozen goal',
  ), 'transaction-guard/proof_goal_mismatch');
  assert.equal(safeHostLogCategory('host: atomic fence failed: attempt_root_or_input_fence_mismatch'),
    'host/transaction-guard/attempt_root_or_input_fence_mismatch');
  assert.equal(safeHostLogCategory(
    'host: internal error, acting is disabled: conflict: the browser CurrentUi attempt is no longer durable',
  ), 'host/transaction-guard/attempt_missing');
  assert.equal(rootCompletionStopReason('running', null, null,
    'host/transaction-guard/attempt_root_or_input_fence_mismatch'), 'host_fatal_transaction_guard');
});

interface OwnerRecord {
  supervisorDir: string;
  profileParent: string;
  pids: Partial<Record<'device' | 'host' | 'source', number>>;
}

interface LedgerEffect {
  result_id: string;
  revision: number;
  root_id: string;
  root_task_id: string;
  attempt_id: string | null;
  intent_id: string | null;
  predicate: string;
  target: string | null;
  status: string;
  evidence_group: string[];
  input_span: { from_ms: number; to_ms: number } | null;
  observed_ms: number;
  confirmation_scope: string;
  causality: string;
}

interface LedgerRoot {
  root_id: string;
  user_text: string;
  state: string;
  task_revision: number;
  root_epoch: number;
  plan_revision: number;
  activation_seq: number;
  frozen_ms: number | null;
  deadline_ms: number | null;
  cancel_requested: number;
  goal_json: string | null;
  failure: string | null;
}

interface LedgerAttempt {
  root_id: string;
  attempt_id: string;
  generation: number;
  state: string;
  skill: string;
  activation_seq: number;
  root_epoch: number;
  task_revision: number;
  plan_revision: number;
  deadline_ms: number;
  intent_id: string | null;
}

function fixedProfileOptions() {
  const moduleDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../src/main');
  return fixtureTextInputSupervisorOptions({
    isPackaged: false,
    resourcesPath: '',
    moduleDirectory,
  });
}

function textInput(snapshot: BrowserPageSnapshot) {
  const matches = snapshot.nodes.filter(node => node.role === 'textbox' && node.name === 'Text entry'
    && node.text_input?.kind === 'input_text');
  return matches.length === 1 ? matches[0]!.text_input! : null;
}

function safeDiagnosticId(value: string | null | undefined): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/u.test(value) ? value : null;
}

function chromePidsForProfile(profileDirectory: string): number[] {
  const output = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', timeout: 3_000 });
  const needle = `--user-data-dir=${profileDirectory}`;
  return output.split('\n').flatMap(line => {
    if (!line.includes(needle)) return [];
    const match = /^\s*(\d+)\s/u.exec(line);
    return match ? [Number(match[1])] : [];
  });
}

function readLedger(path: string): { roots: LedgerRoot[]; attempts: LedgerAttempt[]; effects: LedgerEffect[] } {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    database.exec('PRAGMA query_only=ON');
    const roots = database.prepare(
      'SELECT root_id, user_text, state, task_revision, root_epoch, plan_revision, activation_seq, frozen_ms, deadline_ms, cancel_requested, goal_json, failure FROM root_tasks ORDER BY seq',
    ).all() as unknown as LedgerRoot[];
    const attempts = database.prepare(
      'SELECT root_id, attempt_id, generation, state, skill, activation_seq, root_epoch, task_revision, plan_revision, deadline_ms, intent_id FROM attempts ORDER BY created_ms',
    ).all() as unknown as LedgerAttempt[];
    const effects = database.prepare(
      'SELECT root_id, json FROM effect_results ORDER BY root_id, revision',
    ).all().map(row => ({
      ...JSON.parse(String(row['json'])) as Omit<LedgerEffect, 'root_id'>,
      root_id: String(row['root_id']),
    }));
    return { roots, attempts, effects };
  } finally {
    database.close();
  }
}

async function waitForBrowserRootCompletion(
  supervisor: Supervisor,
  rootId: string,
  logs: readonly string[],
  criticalTimeline: CriticalTimelineCapture,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const root = supervisor.projection?.root;
    if (root?.root_task_id === rootId && root.state === 'completed') return;
    const reason = rootCompletionStopReason(
      root?.root_task_id === rootId ? root.state : null,
      supervisor.browserObservationStatus(),
      criticalTimeline.firstFatalCategory(),
      firstFatalHostLogCategory(logs),
    );
    if (reason) throw new RootCompletionWaitError(reason);
    if (Date.now() > deadline) throw new RootCompletionWaitError('deadline');
    await new Promise(resolveWait => setTimeout(resolveWait, 10));
  }
}

async function submitAndComplete(supervisor: Supervisor, expectedPreviousRoot: string | null,
  logs: string[], evidence: {
    snapshots: BrowserPageSnapshot[];
    executions: Array<{ submission: BrowserControlSubmit; reply: BrowserControlReply }>;
    criticalTimeline: CriticalTimelineCapture;
  }): Promise<string> {
  supervisor.operator({ command: 'set_mode', mode: 'observe' });
  await until(() => supervisor.projection?.mode === 'observe', 'observe mode before task admission', logs);
  const admitted = await supervisor.operator({
    command: 'create_scoped_task',
    objective: OBJECTIVE,
    allowed_scope: SCOPE,
  });
  assert.ok(admitted, 'the normal operator command returns a correlated admission projection');
  const rootId = admitted.root?.root_task_id;
  assert.ok(rootId, 'the correlated create_scoped_task reply must identify its new Root');
  assert.notEqual(rootId, expectedPreviousRoot, 'each request receives a distinct Root');
  await until(() => supervisor.projection?.pending_confirmation?.root_task_id === rootId,
    'the admitted browser text goal to await operator approval', logs);
  const pending = supervisor.projection!.pending_confirmation!;
  assert.equal(pending.kind.kind, 'goal');
  supervisor.operator({ command: 'confirm_goal', confirmation_id: pending.confirmation_id, approved: true });
  await until(() => {
    const root = supervisor.projection?.root;
    return root?.root_task_id === rootId && root.state === 'ready';
  }, 'the approved Root to become ready', logs);
  supervisor.operator({ command: 'set_mode', mode: 'execute' });
  try {
    await waitForBrowserRootCompletion(supervisor, rootId, logs, evidence.criticalTimeline, 45_000);
  } catch (error) {
    const projection = supervisor.projection;
    const source = supervisor.browserObservationStatus();
    let ledger: ReturnType<typeof readLedger> | { error: string };
    try { ledger = readLedger(supervisor.hostDatabasePath); }
    catch { ledger = { error: 'unavailable' }; }
    const diagnostic = {
      root: projection?.root ? {
        root_task_id: safeDiagnosticId(projection.root.root_task_id),
        state: projection.root.state,
        attempts_used: projection.root.attempts_used,
        attempts_max: projection.root.attempts_max,
      } : null,
      wait_stop_reason: error instanceof RootCompletionWaitError ? error.reason : 'wait_failed',
      mode: projection?.mode ?? null,
      critical_timeline: evidence.criticalTimeline.summary(),
      first_failure_logs: firstFailureCategories(logs, safeHostLogCategory),
      browser_source: source ? {
        phase: source.phase,
        last_sequence: source.lastSequence,
        error_code: source.errorCode,
        diagnostic_stage: source.diagnostic?.stage ?? null,
      } : null,
      snapshots: evidence.snapshots.slice(-8).map(snapshot => {
        const node = snapshot.nodes.find(candidate => candidate.role === 'textbox' && candidate.name === 'Text entry');
        return {
          sequence: snapshot.source_sequence,
          observed_ms: snapshot.observed_ms,
          read_finished_ms: snapshot.read_finished_ms,
          text_input: node?.text_input ? {
            kind: node.text_input.kind,
            value_length: Buffer.byteLength(node.text_input.value, 'utf8'),
            value_matches_expected: node.text_input.value === EXPECTED_TEXT,
            read_only: node.text_input.read_only,
          } : null,
        };
      }),
      executions: evidence.executions.slice(-4).map(({ submission, reply }) => ({
        request_id: safeDiagnosticId(reply.request_id),
        sequence: reply.sequence,
        action: submission.intent.action.type,
        outcome: reply.outcome,
        failure_code: reply.failure_code ?? null,
        submitted_at_ms: reply.submitted_at_ms ?? null,
        input_end_ms: reply.input_end_ms ?? null,
      })),
      ledger: 'error' in ledger ? ledger : {
        roots: ledger.roots.slice(-4).map(item => ({
          root_id: safeDiagnosticId(item.root_id),
          state: item.state,
          task_revision: item.task_revision,
          root_epoch: item.root_epoch,
          plan_revision: item.plan_revision,
          activation_seq: item.activation_seq,
          frozen_ms: item.frozen_ms,
          deadline_ms: item.deadline_ms,
          cancel_requested: item.cancel_requested !== 0,
          has_failure: item.failure !== null,
        })),
        attempts: ledger.attempts.slice(-8).map(item => ({
          root_id: safeDiagnosticId(item.root_id),
          attempt_id: safeDiagnosticId(item.attempt_id),
          state: item.state,
          skill: item.skill,
          generation: item.generation,
          activation_seq: item.activation_seq,
          root_epoch: item.root_epoch,
          task_revision: item.task_revision,
          plan_revision: item.plan_revision,
          deadline_ms: item.deadline_ms,
          has_intent: item.intent_id !== null,
        })),
        effects: ledger.effects.slice(-8).map(item => ({
          root_id: item.root_id,
          predicate: item.predicate,
          target_is_text_fixture: item.target === 'browser.fixture.text_input',
          status: item.status,
          has_input_span: item.input_span !== null,
          confirmation_scope: item.confirmation_scope,
          causality: item.causality,
        })),
      },
    };
    throw new Error(`browser text Root completion wait failed\nheadless text terminal evidence: ${JSON.stringify(diagnostic)}`);
  }
  return rootId;
}

test('real Host and Device complete two fixed text-profile roots with one input, fresh read, and Stop cleanup', {
  skip: !enabled,
  timeout: 90_000,
}, async t => {
  const chromePath = process.env['CU_HEADLESS_CHROME_PATH']!;
  const binaries = resolveBinaries(); // This opt-in test consumes prebuilt binaries and never invokes Cargo.
  const fixed = fixedProfileOptions();
  assert.equal(realpathSync(chromePath), fixed.browserSource.chromeExecutable,
    'the opt-in browser path must be the fixed installed Chrome executable');
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'cu-browser-text-host-')));
  let supervisor: Supervisor | null = null;
  const ownerState: { current: OwnerRecord | null } = { current: null };
  let browserProfile: string | null = null;
  let browserPids: number[] = [];
  const snapshots: BrowserPageSnapshot[] = [];
  const executions: Array<{ submission: BrowserControlSubmit; reply: BrowserControlReply }> = [];
  let stopAck: StopAck | null = null;
  let rolePids: number[] = [];

  t.after(async () => {
    if (supervisor) {
      try { await supervisor.shutdown(); }
      finally {
        assert.ok(rolePids.every(pid => !alive(pid)), 'Host, Device, and Source exit on cleanup');
        assert.equal(existsSync(supervisor.dir), false, 'Supervisor removes its transient process directory');
        if (ownerState.current) {
          assert.equal(existsSync(ownerState.current.profileParent), false, 'Stop/shutdown removes the owned Chrome profile parent');
          assert.equal(existsSync(ownerState.current.supervisorDir), false, 'Stop/shutdown removes the owned Supervisor directory');
        }
        if (browserProfile) {
          assert.equal(existsSync(browserProfile), false, 'the private Chrome profile is removed');
          assert.deepEqual(chromePidsForProfile(browserProfile), [], 'the owned Chrome process exits');
        }
      }
    }
    rmSync(directory, { recursive: true, force: true });
  });

  supervisor = await Supervisor.start({
    binaries,
    mode: 'observe',
    durableDataDirectory: join(directory, 'host-ledger'),
    browserSource: fixed.browserSource,
    browserPageProfile: fixed.browserPageProfile,
    observeBrowserSourceOwner: value => { ownerState.current = value; },
    observeBrowserSnapshot: snapshot => { snapshots.push(snapshot); },
    observeBrowserExecution: value => { executions.push(value); },
  });
  rolePids = Object.values(supervisor.pids).filter((pid): pid is number => pid !== undefined);
  const logs = collectLogs(supervisor);
  const criticalTimeline = new CriticalTimelineCapture();
  const captureProjectionTimeline = (projection: { readonly timeline: readonly { readonly at_ms: number; readonly text: string }[] }) => {
    criticalTimeline.observe(projection.timeline);
  };
  supervisor.on('projection', captureProjectionTimeline);
  if (supervisor.projection) captureProjectionTimeline(supervisor.projection);

  try {
    await until(() => supervisor!.projection?.capabilities?.backend === 'headless_browser'
      && supervisor!.browserObservationStatus()?.phase === 'ready'
      && snapshots.some(snapshot => textInput(snapshot) !== null),
    'the real owned browser Source to publish its native text input', logs, 30_000);
  } catch {
    const projection = supervisor.projection;
    const capabilities = projection?.capabilities;
    const source = supervisor.browserObservationStatus();
    const lastSnapshot = snapshots.at(-1);
    const diagnostic = {
      capabilities: capabilities ? {
        backend: capabilities.backend,
        execution_domain: capabilities.execution_domain,
        input: capabilities.input,
        human_input: capabilities.human_input,
        domains: capabilities.domains.slice(0, 8).map(domain => ({
          domain: domain.domain,
          state: domain.state,
          actions: domain.actions.slice(0, 8),
        })),
      } : null,
      browser_phase: source?.phase ?? null,
      browser_source_diagnostic_stage: source?.diagnostic?.stage ?? null,
      snapshot_count: snapshots.length,
      critical_timeline: criticalTimeline.summary(),
      first_failure_logs: firstFailureCategories(logs, safeHostLogCategory),
      last_nodes: lastSnapshot?.nodes.slice(0, 24).map(node => ({
        role: node.role?.slice(0, 80) ?? null,
        name: node.name?.slice(0, 128) ?? null,
        has_text_input: node.text_input != null,
      })) ?? [],
    };
    throw new Error(`browser startup wait failed\nstartup browser diagnostic: ${JSON.stringify(diagnostic)}`);
  }
  assert.equal(supervisor.projection?.capabilities?.execution_domain, 'headless_browser');
  assert.equal(supervisor.browserObservationStatus()?.phase, 'ready');
  const initialSnapshot = snapshots.at(-1)!;
  const initialInput = textInput(initialSnapshot);
  assert.ok(initialInput, 'the fixed Text entry control has native DOM evidence');
  assert.equal(initialInput.value, '', 'the owned fixture starts with an empty text input');
  assert.equal(initialInput.read_only, false);

  const processEvidence = { snapshots, executions, criticalTimeline };
  const firstRootId = await submitAndComplete(supervisor, null, logs, processEvidence);
  const firstCompletedSnapshot = snapshots.at(-1);
  assert.ok(firstCompletedSnapshot && firstCompletedSnapshot.source_sequence > initialSnapshot.source_sequence,
    'the completed first Root used a later browser Source snapshot');
  assert.equal(textInput(firstCompletedSnapshot)?.value, EXPECTED_TEXT,
    'the actual fixed fixture text input contains the requested value');

  supervisor.operator({ command: 'set_mode', mode: 'observe' });
  await until(() => supervisor!.projection?.mode === 'observe', 'observe mode between independent Roots', logs);
  await supervisor.refreshBrowserObservation();
  const beforeSecondRootSequence = snapshots.at(-1)?.source_sequence;
  assert.ok(beforeSecondRootSequence && beforeSecondRootSequence > firstCompletedSnapshot.source_sequence,
    'the second request starts from a newer read-only browser snapshot');
  assert.equal(textInput(snapshots.at(-1)!)?.value, EXPECTED_TEXT);

  const secondRootId = await submitAndComplete(supervisor, firstRootId, logs, processEvidence);
  assert.notEqual(secondRootId, firstRootId);
  const execution = executions.filter(value => value.submission.intent.action.type === 'set_text');
  assert.equal(execution.length, 1, 'the Host/Device path submits exactly one actual SetText action across both Roots');
  const submitted = execution[0]!;
  assert.equal(submitted.submission.intent.action.type, 'set_text');
  if (submitted.submission.intent.action.type !== 'set_text') throw new Error('unexpected browser action');
  assert.equal(submitted.submission.intent.action.value, EXPECTED_TEXT);
  assert.equal(submitted.submission.intent.evidence.binding.kind, 'text_input');
  assert.equal(submitted.reply.outcome, 'completed');
  assert.equal(submitted.reply.request_id, submitted.submission.request_id);
  assert.ok(submitted.reply.submitted_at_ms !== null && submitted.reply.submitted_at_ms !== undefined);
  assert.ok(submitted.reply.input_end_ms !== null && submitted.reply.input_end_ms !== undefined);

  await until(() => {
    const record = ownerState.current;
    return record !== null && ['host', 'device', 'source'].every(role => Number.isSafeInteger(record.pids[role as keyof OwnerRecord['pids']]));
  },
    'the Main-owned browser record to include all three process IDs', logs);
  const owner = ownerState.current;
  assert.ok(owner);
  rolePids = Object.values(owner.pids).filter((pid): pid is number => pid !== undefined);
  assert.equal(rolePids.length, 3);
  assert.equal(owner.profileParent, join(realpathSync(owner.supervisorDir), 'headless-profiles'));
  const profileNames = readdirSync(owner.profileParent).filter(name => name.startsWith(CHROME_PROFILE_PREFIX));
  assert.equal(profileNames.length, 1, 'one Main-owned private Chrome profile exists');
  browserProfile = join(owner.profileParent, profileNames[0]!);
  browserPids = chromePidsForProfile(browserProfile);
  assert.ok(browserPids.length > 0, 'the private profile is owned by a live Chrome process');

  const hostDatabasePath = supervisor.hostDatabasePath;
  stopAck = await supervisor.stopAtDeviceAndWait({ scope: 'all' }, 'cancel', 'operator_button',
    'the integration test is verifying browser Stop cleanup');
  assert.equal(stopAck.source, 'operator_button');
  assert.deepEqual(stopAck.scope, { scope: 'all' });
  assert.equal(stopAck.disposition, 'cancel');
  await until(() => !existsSync(browserProfile!) && chromePidsForProfile(browserProfile!).length === 0,
    'the acknowledged Stop to close Chrome and remove its private profile', logs, 15_000);
  assert.ok(browserPids.every(pid => !alive(pid)), 'all Chrome PIDs tied to the profile have exited');
  assert.ok(stopAck, 'the Device returned its correlated Stop acknowledgement');

  await supervisor.shutdown();
  assert.ok(rolePids.every(pid => !alive(pid)), 'the Host, Device, and Source processes exited before ledger verification');
  const ledger = readLedger(hostDatabasePath);
  assert.equal(ledger.roots.length, 2, 'both tasks remain durably admitted as separate Roots after Host exit');
  assert.deepEqual(ledger.roots.map(root => root.root_id), [firstRootId, secondRootId]);
  assert.ok(ledger.roots.every(root => root.user_text === OBJECTIVE && root.state === 'completed' && root.goal_json),
    'both exact browser requests have completed frozen goals');
  const frozenGoals = ledger.roots.map(root => JSON.parse(root.goal_json!) as {
    root_task_id: string;
    browser_page_profile: { kind: string } | null;
    scope: { app: string };
    target: { semantic_target: string; label: string; role_hint: string | null };
    desired: { type: string; value?: string };
    confirmation_scope: string;
  });
  assert.deepEqual(frozenGoals.map(goal => ({
    root_task_id: goal.root_task_id,
    browser_page_profile: goal.browser_page_profile,
    app: goal.scope.app,
    target: goal.target.semantic_target,
    label: goal.target.label,
    role_hint: goal.target.role_hint,
    desired: goal.desired,
    confirmation_scope: goal.confirmation_scope,
  })), [firstRootId, secondRootId].map(root_task_id => ({
    root_task_id,
    browser_page_profile: { kind: 'fixture_text_input' },
    app: 'browser.fixture',
    target: 'browser.fixture.text_input',
    label: 'Text entry',
    role_hint: 'textbox',
    desired: { type: 'text', value: EXPECTED_TEXT },
    confirmation_scope: 'current_ui',
  })), 'both durable Roots retain the exact frozen text-profile goal');

  const textEffects = (rootId: string) => ledger.effects.filter(effect => effect.root_id === rootId
    && effect.root_task_id === rootId && effect.predicate === 'browser.text_value@1' && effect.status === 'satisfied');
  const goalEffects = (rootId: string) => ledger.effects.filter(effect => effect.root_id === rootId
    && effect.root_task_id === rootId && effect.result_id === `effect-${rootId}`
    && effect.predicate === 'goal.required@1' && effect.status === 'satisfied');
  const firstEffect = textEffects(firstRootId);
  const secondEffect = textEffects(secondRootId);
  const firstGoalEffects = goalEffects(firstRootId);
  const secondGoalEffects = goalEffects(secondRootId);
  assert.equal(firstEffect.length, 1, 'the first Root has one durable CurrentUi text-value result');
  assert.equal(secondEffect.length, 1, 'the second Root has one durable CurrentUi text-value result');
  assert.ok(firstGoalEffects.length >= 1, 'the first Root has a durable satisfied frozen-goal result');
  assert.ok(secondGoalEffects.length >= 1, 'the second Root has a durable satisfied frozen-goal result');
  const firstGoalEffect = firstGoalEffects.at(-1)!;
  const secondGoalEffect = secondGoalEffects.at(-1)!;
  assert.equal(firstEffect[0]!.intent_id, submitted.submission.intent.intent_id);
  assert.equal(firstEffect[0]!.attempt_id, submitted.submission.intent.attempt_id);
  assert.deepEqual(firstEffect[0]!.input_span, {
    from_ms: submitted.reply.submitted_at_ms,
    to_ms: submitted.reply.input_end_ms,
  }, 'the durable effect retains the one correlated Device input span');
  assert.equal(firstEffect[0]!.confirmation_scope, 'current_ui');
  assert.equal(firstEffect[0]!.causality, 'unknown');
  assert.equal(firstEffect[0]!.target, 'browser.fixture.text_input');
  assert.equal(firstGoalEffect.root_task_id, firstRootId);
  assert.equal(firstGoalEffect.result_id, `effect-${firstRootId}`);
  assert.ok(firstGoalEffect.revision > 0, 'the frozen-goal conclusion is a durable verification revision');
  assert.equal(firstGoalEffect.confirmation_scope, 'current_ui');
  assert.deepEqual(firstGoalEffect.input_span, firstEffect[0]!.input_span,
    'the durable satisfied frozen-goal result preserves the one correlated input span');
  assert.ok(firstEffect[0]!.evidence_group.some(id => firstGoalEffect.evidence_group.includes(id)),
    'the frozen-goal conclusion retains the text CurrentUi proof evidence');
  assert.equal(secondEffect[0]!.intent_id, null);
  assert.equal(secondEffect[0]!.input_span, null,
    'the second Root proves the already-correct text without another input event');
  assert.equal(secondEffect[0]!.confirmation_scope, 'current_ui');
  assert.equal(secondEffect[0]!.causality, 'not_applicable');
  assert.equal(secondEffect[0]!.target, 'browser.fixture.text_input');
  assert.equal(secondGoalEffect.root_task_id, secondRootId);
  assert.equal(secondGoalEffect.result_id, `effect-${secondRootId}`);
  assert.ok(secondGoalEffect.revision > 0, 'the second frozen-goal conclusion is a durable verification revision');
  assert.equal(secondGoalEffect.confirmation_scope, 'current_ui');
  assert.equal(secondGoalEffect.input_span, null,
    'the second frozen-goal result also records completion without synthetic input');
  assert.ok(secondEffect[0]!.evidence_group.some(id => secondGoalEffect.evidence_group.includes(id)),
    'the second frozen-goal conclusion retains its no-input CurrentUi evidence');
  const secondProofSnapshot = snapshots.find(snapshot => secondEffect[0]!.evidence_group.includes(snapshot.snapshot_id));
  assert.ok(secondProofSnapshot, 'the durable second-Root result refers to a captured real Source snapshot');
  assert.ok(secondProofSnapshot.source_sequence > beforeSecondRootSequence,
    'the second Root is proven by a separately newer CurrentUi read');
  assert.equal(textInput(secondProofSnapshot)?.value, EXPECTED_TEXT);
  assert.equal(executions.length, 1, 'the second Root leaves the text input event count unchanged');
});
