import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DecisionWorker, ScriptedTeacher } from '@computer-use/decision-worker';
import type { ScopedTaskRequest, WorkflowDefinition } from '@computer-use/desktop-api';
import { DecisionRelay } from '../src/main/decisionRelay.js';
import { HostBridge } from '../src/main/hostBridge.js';
import { NativeSession } from '../src/main/nativeSession.js';
import { StopBridge } from '../src/main/stopBridge.js';
import { Supervisor } from '../src/main/supervisor.js';
import { TaskAdmissionError } from '../src/main/taskAdmission.js';
import { TaskJournal } from '../src/main/taskJournal.js';
import { TaskRepository } from '../src/main/taskRepository.js';
import { CONTROL_WORKFLOW_CAPABILITIES } from '../src/main/workflows/controlAdapter.js';
import { createNativeWorkflowSession, NATIVE_WORKFLOW_CAPABILITIES } from '../src/main/workflows/hostAdapter.js';
import { HostResultReadError, readVerifiedHostRootResult } from '../src/main/workflows/hostResult.js';
import { WorkflowService, WorkflowServiceError } from '../src/main/workflows/service.js';
import { WorkflowStore } from '../src/main/workflows/store.js';
import type { ProviderSettings } from '../src/main/providerSettings.js';
import { alive, binaries, collectLogs, TEXT, until, worldInputs } from './helpers.js';

const SCOPE: ScopedTaskRequest['allowed_scope'] = {
  application: 'Settings',
  targets: [{ control: 'Daily picks', group: 'Push', disambiguator: 'Push' }],
  no_unrelated_controls: true,
};

function workflowDefinition(): WorkflowDefinition {
  return {
    id: 'native-host-process', version: 1,
    parameters: { objective: 'string', scope: 'json' }, outputs: { result: 'json' },
    limits: { maxStepExecutions: 2, maxActionExecutions: 1, maxWaitMs: 0 },
    steps: [
      {
        kind: 'action', id: 'run', capability: 'run_scoped_task', arguments: {
          objective: { kind: 'reference', reference: { kind: 'parameter', name: 'objective' } },
          scope: { kind: 'reference', reference: { kind: 'parameter', name: 'scope' } },
        },
      },
      { kind: 'output', id: 'result-output', name: 'result', value: { kind: 'reference', reference: { kind: 'stepOutput', stepId: 'run' } } },
    ],
  };
}

test('simulated Host processes reject unsupported grouped scope without admitting a workflow root', { timeout: 90_000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'workflow-host-process-')));
  const taskRepository = new TaskRepository(join(directory, 'tasks', 'catalog.db'));
  const workflowStore = new WorkflowStore(join(directory, 'workflows', 'catalog.db'));
  let native: NativeSession | null = null;
  const hostRef: { current?: Supervisor } = {};
  let stop: StopBridge | null = null;
  let journal: TaskJournal | null = null;
  let service: WorkflowService | null = null;
  const diagnostics: string[] = [];
  const note = (value: string): void => {
    if (diagnostics.length < 48) diagnostics.push(value.slice(0, 192));
  };
  try {
    const providerSettings = {
      snapshot: {
        providers: [], connections: [], selected: null, keychain_available: true,
        busy: false, can_configure: false, reason: null,
      },
      configure: async () => { throw new Error('not used by the local simulation'); },
      refresh: async () => { throw new Error('not used by the local simulation'); },
      remove: async () => { throw new Error('not used by the local simulation'); },
      select: async () => { throw new Error('not used by the local simulation'); },
    } as unknown as ProviderSettings;
    const model = {
      providerConnectionId: null,
      authorization: {
        phase: 'not_configured' as const, route: null, credential_kind: null, storage: null,
        authorized_purposes: [], can_authorize: false, can_save: false, planning_available: true,
        saved: [], reason: null,
      },
      authorize: async () => {}, authorizeOpenAiLogin: async () => {}, authorizeSaved: async () => {},
      revoke: async () => {}, forgetSaved: async () => {},
    };
    native = await NativeSession.start({ binaries: binaries(), mode: 'execute', durableDataDirectory: join(directory, 'execution') },
      async () => true,
      async options => {
        hostRef.current = await Supervisor.start(options);
        return hostRef.current;
      });
    const session = native;
    assert.ok(session);
    const processSupervisor = hostRef.current;
    assert.ok(processSupervisor);
    const logs = collectLogs(processSupervisor);
    assert.equal(processSupervisor.projection?.capabilities?.backend, 'simulated');
    const pids = Object.values(processSupervisor.pids) as Array<number | undefined>;
    const relay = new DecisionRelay(processSupervisor, new DecisionWorker(new ScriptedTeacher()));
    relay.attach();

    stop = new StopBridge(session, { register: () => true, unregister: () => {} });
    stop.start();
    journal = new TaskJournal(taskRepository, () => {}, () => stop?.press('operator_button'));
    session.on('projection', value => journal?.observe(value));
    const bridge = new HostBridge(processSupervisor, stop, session, () => 'console', model, undefined, providerSettings, journal);
    session.operator({ command: 'set_mode', mode: 'execute' });
    await until(() => session.projection?.mode === 'execute', 'simulated Host Execute mode', logs);

    const confirmed = new Set<string>();
    session.on('projection', projection => {
      const pending = projection.pending_confirmation;
      if (pending?.kind.kind !== 'goal' || confirmed.has(pending.confirmation_id)) return;
      confirmed.add(pending.confirmation_id);
      void Promise.resolve(session.operator({ command: 'confirm_goal', confirmation_id: pending.confirmation_id, approved: true }))
        .catch((error: unknown) => logs.push(`test goal confirmation failed: ${String(error)}`));
    });

    const capabilities = Object.freeze({ ...CONTROL_WORKFLOW_CAPABILITIES, ...NATIVE_WORKFLOW_CAPABILITIES });
    const sessionIdentity = session.executionSessionIdentity;
    const ledgerPath = session.hostDatabasePath;
    assert.ok(sessionIdentity);
    assert.ok(ledgerPath);
    service = new WorkflowService(workflowStore, () => sessionIdentity ? {
      registry: capabilities,
      context: { environment: 'simulated-host-root', capabilityVersion: 1, processSession: true },
      createAdapter: (mode, signal) => {
        note(`adapter:create:${mode}`);
        const created = createNativeWorkflowSession(mode, {
        snapshot: () => session.projection,
        isCurrent: () => {
          const current = session.executionSessionIdentity === sessionIdentity;
          if (!current) note('session:identity-stale');
          return current;
        },
        subscribe: listener => {
          const observe = (projection: NonNullable<typeof session.projection>) => {
            const root = projection.root;
            note(root
              ? `projection:${projection.revision}:root=${root.root_task_id}:${root.state}:task=${root.task_revision}:epoch=${root.root_epoch}:cleanup=${projection.cleanup}`
              : `projection:${projection.revision}:root=none:cleanup=${projection.cleanup}`);
            listener(projection);
          };
          session.on('projection', observe);
          const invalidate = () => observe(session.projection ?? {
            mode: 'observe', revision: 0, root: null, pending_confirmation: null, capabilities: null,
            timeline: [], observation: null, cleanup: 'unknown', stop_status: 'stop_unconfirmed',
          });
          session.on('sessionChanged', invalidate);
          return () => { session.off('projection', observe); session.off('sessionChanged', invalidate); };
        },
        authorize: request => {
          note('authorize:start');
          const validated = JSON.stringify(request);
          assert.equal(validated, JSON.stringify({ objective: request.objective, allowed_scope: SCOPE }));
          if (session.executionSessionIdentity !== sessionIdentity || !session.hostDatabasePath
            || session.projection?.mode !== 'execute' || processSupervisor.projection?.capabilities?.backend !== 'simulated') {
            note('authorize:context-rejected');
            throw new Error('The test Host session changed or left simulated execution mode.');
          }
          try { bridge.requireTaskModel(); }
          catch (error) { note(`authorize:model-rejected:${error instanceof Error ? error.name : 'unknown'}`); throw error; }
          note('authorize:ok');
        },
        submit: async request => {
          note('admission:start');
          try {
            const accepted = await bridge.createScopedTaskAdmission(request);
            note(`admission:ack:${accepted.root?.root_task_id ?? 'no-root'}:${accepted.root?.state ?? 'no-state'}`);
            return accepted;
          } catch (error) {
            note(`admission:rejected:${error instanceof TaskAdmissionError ? `TaskAdmissionError:${error.outcome}` : error instanceof Error ? error.name : 'unknown'}`);
            throw error;
          }
        },
        readVerifiedRootResult: (root, request) => {
          if (session.hostDatabasePath !== ledgerPath || session.executionSessionIdentity !== sessionIdentity) {
            note('ledger:session-stale');
            return null;
          }
          try {
            const result = readVerifiedHostRootResult(ledgerPath, root, request);
            note(result
              ? `ledger:verified:${result.rootTaskId}:${result.resultId}:${result.resultRevision}`
              : `ledger:unverified:${root.rootTaskId}`);
            return result;
          } catch (error) {
            note(`ledger:error:${error instanceof HostResultReadError ? error.code : error instanceof Error ? error.name : 'unknown'}`);
            throw error;
          }
        },
        stopTaskAndWait: rootTaskId => session.stopTaskAndWait(rootTaskId),
        confirm: async () => false,
        }, signal);
        return {
          ...created,
          adapter: {
            ...created.adapter,
            async action(invocation) {
              note(`adapter:action:start:${invocation.capability}`);
              const result = await created.adapter.action(invocation);
              note(`adapter:action:${result.status}:${'reason' in result ? result.reason ?? 'none' : 'none'}`);
              return result;
            },
          },
        };
      },
    } : null);

    workflowStore.createDraft(workflowDefinition());
    const parameters = { objective: TEXT, scope: SCOPE };
    const trial = await service.trial('native-host-process', 1, parameters);
    assert.equal(trial.state, 'unknown', JSON.stringify({
      state: trial.state,
      reason: trial.reason ?? trial.result?.reason ?? null,
      resultStatus: trial.result?.status ?? null,
      resultEvents: trial.result?.events.map(({ stepId, kind, status, evidenceRef }) => ({ stepId, kind, status, evidenceRef })) ?? [],
      rootStatesAndPorts: diagnostics,
      journalActive: journal.activeTaskId !== null,
      hostLogCount: logs.length,
    }));
    assert.equal(trial.result?.reason, 'action_outcome_unknown', 'the workflow interpreter retains its conservative action-failure status');
    assert.equal(trial.result?.events.find(event => event.stepId === 'run')?.status, 'unknown');
    const admissionDiagnostic = JSON.stringify({
      reason: trial.result?.reason ?? null,
      resultEvents: trial.result?.events.map(({ stepId, status }) => ({ stepId, status })) ?? [],
      ports: diagnostics,
      hostLogCount: logs.length,
    });
    assert.ok(diagnostics.includes('admission:start'), admissionDiagnostic);
    assert.ok(diagnostics.some(value => value === 'admission:rejected:TaskAdmissionError:rejected'), admissionDiagnostic);
    assert.ok(!diagnostics.some(value => value.startsWith('ledger:')), 'an unadmitted request cannot produce a Host result read');
    assert.equal(journal.activeTaskId, null);
    assert.equal(confirmed.size, 0, 'rejected scope never reaches ordinary Goal confirmation');
    assert.equal(worldInputs(processSupervisor).length, 0, 'rejected scope never causes simulated device input');
    const hostLedger = new DatabaseSync(ledgerPath, { readOnly: true });
    let hostRootCount: number;
    try {
      hostRootCount = Number(hostLedger.prepare('SELECT COUNT(*) AS count FROM root_tasks').get()?.['count']);
    } finally { hostLedger.close(); }
    assert.equal(hostRootCount, 0, 'the Host persists no root for an explicitly rejected scope');
    assert.throws(() => service!.publish('native-host-process', 1, parameters),
      (error: unknown) => error instanceof WorkflowServiceError && error.code === 'trial_required');
    assert.equal(workflowStore.getVersion('native-host-process', 1), null, 'an unsuccessful trial cannot publish or execute');
    const history = taskRepository.list();
    assert.equal(history.tasks.length, 1);
    assert.equal(history.tasks[0]?.runs.length, 1);
    assert.equal(history.tasks[0]?.runs[0]?.rootTaskId, null);
    assert.equal(history.tasks[0]?.runs[0]?.state, 'failed');
    assert.deepEqual(history.tasks[0]?.runs[0]?.events.at(-1)?.data, { reason: 'rejected' });
    assert.equal(service.snapshot().activeWorkflowIds.length, 0);
    assert.equal(pids.length, 3);
    assert.ok(pids.every(alive), 'the retained Supervisor processes remain alive until explicit shutdown');
  } finally {
    await service?.shutdown();
    await native?.shutdown();
    stop?.dispose();
    journal?.interrupt();
    taskRepository.close();
    workflowStore.close();
    assert.ok(!hostRef.current || (Object.values(hostRef.current.pids) as Array<number | undefined>).every(pid => !alive(pid)),
      'all simulated Host children exit on shutdown');
    assert.ok(!hostRef.current || !existsSync(hostRef.current.dir), 'the Supervisor transient directory is removed on shutdown');
    rmSync(directory, { recursive: true, force: true });
  }
});
