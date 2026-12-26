import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { validateDriverReceipt, validateEvaluatorResult } from './business-run-receipt.mjs';
import { auditOwnedFirstSaveEvidence, exportOwnedFirstSaveAuditEvidence } from './owned-first-save-audit.mjs';
import { exportHostLedgerEvidence } from './host-ledger-evidence.mjs';
import { modelAttributionFromEvidence, traceStructureAuditPassed, typedLedgerFromEvidence } from './host-ledger-trace.mjs';
import { orchestrateTextEditProductDriver } from './textedit-product-driver.mts';
import { evaluateTextEdit } from './textedit-evaluator.mjs';
import { createTextEditEvaluationInputs } from './textedit-evaluator-test-inputs.mjs';

// This gate consumes a database and saved file written by the real Engine/Core
// Rust test with a deterministic local Main/Source and simulated native backend.
// It never starts a desktop application or contacts a model provider.
const fixtureDirectory = process.env.CU_FIRST_SAVE_AUDIT_FIXTURE_DIR;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function actualFixture() {
  assert.ok(fixtureDirectory, 'Run the Rust local-chain fixture exporter first');
  assert.equal(realpathSync(fixtureDirectory), fixtureDirectory);
  const fixture = JSON.parse(readFileSync(join(fixtureDirectory, 'fixture.json'), 'utf8'));
  assert.equal(fixture.kind, 'first_save_local_chain_test_fixture');
  assert.equal(fixture.local_only, true);
  assert.equal(fixture.fake_native_and_main, true);
  assert.equal(fixture.model_execution, 'deterministic_local_simulation');
  assert.equal(fixture.actual_network_requests, null);
  assert.equal(fixture.database_file, 'host.db');
  const dbPath = join(fixtureDirectory, fixture.database_file);
  const bundle = exportOwnedFirstSaveAuditEvidence({ dbPath, rootId: fixture.root_id });
  const hostEvidence = exportHostLedgerEvidence({ dbPath, rootId: fixture.root_id });
  const input = {
    identity: fixture.identity,
    targetPath: fixture.target_path,
    contents: Buffer.from(fixture.expected_text, 'utf8'),
    rootId: fixture.root_id,
    catalogId: bundle.root.frozen_profile.catalog_id,
    selector: bundle.root.frozen_profile.selector,
  };
  return { fixture, dbPath, bundle, hostEvidence, input };
}

const TEXTEDIT_OPERATIONS = ['write_requested_contents', 'save', 'close', 'reopen_and_read_back'];

function privateDirectory(path: string): void {
  mkdirSync(path, { mode: 0o700 });
  chmodSync(path, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o700);
}

function writePrivateJson(path: string, value: unknown, { exclusive = true } = {}): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  writeFileSync(path, bytes, { mode: 0o600, flag: exclusive ? 'wx' : 'w' });
  chmodSync(path, 0o600);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  return bytes;
}

function localTaskInputs(fixture: any) {
  const identity = fixture.identity;
  const targetPath = fixture.target_path as string;
  const contentsText = fixture.expected_text as string;
  const outputDirectory = dirname(targetPath);
  const fileName = targetPath.slice(outputDirectory.length + 1);
  const objective = `In TextEdit, save a plain-text file at “${targetPath}” with exactly this content:\n${contentsText}`;
  const request = {
    objective,
    allowed_scope: {
      application: 'TextEdit',
      output_directory: outputDirectory,
      file_name: fileName,
      document_format: 'plain_text',
      operations: TEXTEDIT_OPERATIONS,
      no_other_files: true,
    },
  };
  const reset = {
    version: 1,
    suite: identity.suite,
    task_id: identity.task_id,
    seed: 1,
    initial_state: {
      application: { name: 'TextEdit', bundle_id: 'com.apple.TextEdit', version: 'local-test-profile' },
      variant: { language: 'en-US', theme: 'light', layout: 'compact' },
      output_directory: outputDirectory,
      file_name: fileName,
      document_format: 'plain_text',
      file_state: 'target_file_absent',
      document_state: 'new_untitled_document',
      initial_contents: null,
      save_dialog_variant: 'first_save_native_dialog',
    },
  };
  return { identity, targetPath, contents: Buffer.from(contentsText, 'utf8'), objective, request, reset, fileName };
}

function actualRootTuple(bundle: any) {
  return {
    root_task_id: bundle.root.root_id,
    task_revision: bundle.root.task_revision,
    root_epoch: bundle.root.root_epoch,
    state: bundle.root.state,
  };
}

/**
 * Build only the ordinary Main output projection and OS cleanup probes that
 * this local cross-gate lacks. Root, selection, final Source and target file
 * values all come directly from the actual Engine/Core fixture.
 */
function localMainArtifacts({ fixture, bundle, hostEvidence, objective, identity, selection }: any) {
  const root = actualRootTuple(bundle);
  const verified = bundle.verified_events.find((row: any) => row.kind === 'owned_first_save_revisit_verified');
  assert.ok(verified, 'the actual Engine fixture contains its final reopened Source event');
  const event = verified.event;
  const source = event.source;
  const sourceNamespace = source.identity_boundary.namespace;
  const finalRead = {
    version: 1,
    kind: 'textedit_final_current_ui',
    root,
    source: {
      app: 'com.apple.TextEdit',
      pid: source.process.pid,
      window_id: event.receiver.window_id,
      session_epoch: event.session_epoch,
      source_namespace: sourceNamespace,
      source_sequence: source.source_sequence,
      observed_at_ms: source.observed_ms,
      valid_until_ms: source.valid_until_ms,
    },
    snapshot_id: source.snapshot_id,
  };
  const token = randomUUID();
  const mainTmpRoot = `/private/tmp/cu-textedit-main-tmp-${token}`;
  const mainOutputRoot = `/private/tmp/cu-textedit-main-output-${token}`;
  const supervisorTemp = join(mainTmpRoot, 'supervisor-tmp');
  for (const path of [mainTmpRoot, mainOutputRoot, supervisorTemp]) privateDirectory(path);
  const ownedDirectories = [mainTmpRoot, mainOutputRoot, supervisorTemp].map(path => {
    const details = statSync(path);
    return {
      path,
      dev: Number(details.dev),
      ino: Number(details.ino),
      present_after_main_exit: false,
    };
  });
  const sourcePid = source.process.pid;
  const mainPid = sourcePid === 1 ? 2 : sourcePid - 1;
  const selected = {
    suite: identity.suite,
    task_id: identity.task_id,
    seed: identity.seed,
    catalog_id: selection.catalog_id,
    selector: selection.selector,
  };
  const mainResult = {
    version: 1,
    kind: 'normal_main_textedit_result',
    test_only_local_main_simulation: true,
    status: 'completed',
    selection: selected,
    root,
    goal_confirmation: {
      received: true,
      accepted: true,
      root_task_id: root.root_task_id,
      task_revision: root.task_revision,
      objective_sha256: hash(Buffer.from(objective, 'utf8')),
    },
    final_current_ui: finalRead,
    stop: {
      status: 'confirmed',
      confirmed: true,
      root_task_id: root.root_task_id,
      root_task_revision: root.task_revision,
    },
    cleanup: {
      owned_processes: [sourcePid],
      owned_directories: [],
      supervisor_temp_directories: [supervisorTemp],
    },
    native_child_pids: [],
    cold_start: false,
    cold_start_knowledge: {
      before_root: null,
      after_root: null,
      host_ledger_refs_match: false,
      capture_errors: [],
    },
    consent_dialogs: [],
    consent_driver_failures: [],
  };
  return {
    mainResult,
    finalRead,
    hostEvidence,
    ownedFirstSaveEvidence: bundle,
    // These are local fake OS probes, not evidence of an actual Electron run.
    mainProcess: { pid: mainPid, exit_confirmed: true, timed_out: false, code: 0, signal: null },
    ownedProcesses: [{ pid: sourcePid, role: 'local-test-textedit-process', alive_after_main_exit: false }],
    ownedDirectories,
    cleanup() {
      rmSync(mainTmpRoot, { recursive: true, force: true });
      rmSync(mainOutputRoot, { recursive: true, force: true });
    },
  };
}

describe('actual Engine/Core TextEdit local acceptance evidence', {
  skip: fixtureDirectory ? false : 'requires the explicitly generated local Engine fixture; no GUI fallback',
}, () => {
  test('independently audits the actual five-action Root and reopened Source without changing its ledger', () => {
    const { fixture, dbPath, bundle, input } = actualFixture();
    const before = hash(readFileSync(dbPath));
    const audit = auditOwnedFirstSaveEvidence(bundle, input);
    assert.equal(audit.status, 'passed', JSON.stringify(audit.reason_codes));
    assert.equal(audit.root_id, fixture.root_id);
    assert.equal(audit.final_read.status, 'current_ui');
    assert.equal(audit.final_read.source_sequence, bundle.verified_events[0].event.source.source_sequence);
    assert.equal(audit.final_read.observed_at_ms, bundle.verified_events[0].event.source.observed_ms);
    assert.deepEqual(readFileSync(fixture.target_path), input.contents);
    assert.equal(hash(readFileSync(dbPath)), before);
    assert.equal(JSON.stringify(bundle).includes(fixture.target_path), false);
    assert.equal(JSON.stringify(bundle).includes(fixture.expected_text), false);
  });

  test('keeps the generic intent mismatch while independently proving the dedicated multi-intent chain', () => {
    const { fixture, dbPath, bundle, input } = actualFixture();
    const generic = exportHostLedgerEvidence({ dbPath, rootId: fixture.root_id });
    assert.equal(generic.effect_results.length, 1);
    assert.equal(generic.effect_results[0].attempt_reference_status, 'intent_mismatch');
    const audit = auditOwnedFirstSaveEvidence(bundle, input);
    assert.equal(audit.status, 'passed', JSON.stringify(audit.reason_codes));
    assert.notEqual(audit.effect.intent_id, generic.attempts[0].intent_id);
    assert.equal(audit.effect.attempt_id, generic.attempts[0].attempt_id);
  });

  test('rejects missing final proof, changed action digest, a broken predecessor and an old Source namespace', () => {
    const { bundle, input } = actualFixture();
    const cases = [
      (changed: any) => { changed.verified_events = []; },
      (changed: any) => { changed.transitions[0].origin.witness.receipt_chain.receipts[0].action_sha256 = '0'.repeat(64); },
      (changed: any) => { changed.transitions[0].origin.witness.receipt_chain.receipts[1].predecessor_receipt_id = 'unrelated-intent'; },
      (changed: any) => {
        changed.verified_events[0].event.source.identity_boundary.namespace = changed.transitions[0].challenge.old_source_namespace;
      },
    ];
    for (const mutate of cases) {
      const changed = structuredClone(bundle);
      mutate(changed);
      const audit = auditOwnedFirstSaveEvidence(changed, input);
      assert.equal(audit.status, 'partial_or_unknown');
      assert.ok(audit.reason_codes.length > 0);
    }
  });

  test('runs the actual Engine Root and saved file through the local driver and independent evaluator', async () => {
    const { fixture, bundle, hostEvidence, input } = actualFixture();
    assert.equal(fixture.local_only, true);
    assert.equal(fixture.fake_native_and_main, true);
    assert.equal(fixture.model_execution, 'deterministic_local_simulation');
    assert.equal(fixture.actual_network_requests, null);

    const task = localTaskInputs(fixture);
    const selection = { catalog_id: input.catalogId, selector: input.selector };
    const cleanup = localMainArtifacts({
      fixture, bundle, hostEvidence, objective: task.objective, identity: task.identity, selection,
    });
    const suiteRoot = mkdtempSync('/private/tmp/textedit-local-chain-suite-');
    chmodSync(suiteRoot, 0o700);
    assert.equal(statSync(suiteRoot).mode & 0o777, 0o700);
    const suiteRunsDirectory = join(suiteRoot, 'runs');
    privateDirectory(suiteRunsDirectory);
    const runDirectory = join(suiteRunsDirectory, `textedit-local-chain-${randomUUID()}`);
    privateDirectory(runDirectory);
    const productRunDirectory = join(runDirectory, 'product-run');
    privateDirectory(productRunDirectory);
    const documentOutputDirectory = dirname(task.targetPath);
    let evalInputs: Awaited<ReturnType<typeof createTextEditEvaluationInputs>> | null = null;
    try {
      const result = await orchestrateTextEditProductDriver({
        identity: task.identity,
        request: task.request,
        reset: task.reset,
        selection,
      }, {
        async runMain(receivedSelection) {
          assert.deepEqual(receivedSelection, selection,
            'local Main port receives only the opaque frozen catalog selection');
          return {
            mainResult: cleanup.mainResult,
            finalRead: cleanup.finalRead,
            hostEvidence,
            ownedFirstSaveEvidence: bundle,
            mainProcess: cleanup.mainProcess,
            ownedProcesses: cleanup.ownedProcesses,
            ownedDirectories: cleanup.ownedDirectories,
          };
        },
        auditOwnedFirstSaveEvidence: (evidenceBundle, auditInput) =>
          auditOwnedFirstSaveEvidence(evidenceBundle, auditInput),
        typedLedgerFromEvidence,
        modelAttributionFromEvidence,
        traceStructureAuditPassed,
      });
      validateDriverReceipt(result.receipt, task.identity);
      assert.equal(result.receipt.status, 'completed');
      assert.equal(result.receipt.model_call_attribution.actual_network_requests, null,
        'the local deterministic model simulation does not claim network observations');
      assert.ok(Object.values(result.receipt.auditors).every(value => value === 'passed'));
      assert.equal(result.cleanupAudit?.kind, 'textedit_driver_cleanup_audit');
      assert.ok(result.evidenceFiles.some(file => file.path === 'product-run/owned-first-save-evidence.json'));

      for (const evidence of result.evidenceFiles) {
        const path = join(runDirectory, ...evidence.path.split('/'));
        writeFileSync(path, evidence.bytes, { flag: 'wx', mode: 0o600 });
        chmodSync(path, 0o600);
        assert.equal(statSync(path).mode & 0o777, 0o600);
      }
      const receiptPath = join(runDirectory, 'driver-receipt.json');
      const receiptBytes = writePrivateJson(receiptPath, result.receipt);
      cleanup.cleanup();

      evalInputs = await createTextEditEvaluationInputs({
        runDirectory,
        receipt: result.receipt,
        documentOutputDirectory,
      });
      const evaluated = evaluateTextEdit(evalInputs.options);
      validateEvaluatorResult(evaluated, task.identity);
      assert.equal(evaluated.verdict, 'satisfied', JSON.stringify(evaluated));
      assert.equal(evaluated.evidence_validity, 'passed');
      assert.ok(Object.values(evaluated.auditors).every(value => value === 'passed'));
      assert.deepEqual(readFileSync(task.targetPath), task.contents,
        'the evaluator independently reads the actual saved test file at the committed path');
      assert.equal(fixture.actual_network_requests, null);

      const changedContents = Buffer.from(`${task.contents.toString('utf8')}tampered`, 'utf8');
      const contentTamper = auditOwnedFirstSaveEvidence(bundle, {
        ...input,
        contents: changedContents,
      });
      assert.equal(contentTamper.status, 'partial_or_unknown',
        'changed expected bytes cannot reuse the actual Engine evidence');

      const receipt = JSON.parse(receiptBytes.toString('utf8'));
      receipt.stop_cleanup.stop_status = 'unknown';
      writePrivateJson(receiptPath, receipt, { exclusive: false });
      const missingStop = evaluateTextEdit(evalInputs.options);
      validateEvaluatorResult(missingStop, task.identity);
      assert.equal(missingStop.verdict, 'unknown', 'missing confirmed Stop evidence cannot satisfy evaluation');
      writeFileSync(receiptPath, receiptBytes, { mode: 0o600, flag: 'w' });
      chmodSync(receiptPath, 0o600);

      const hostEvidencePath = join(productRunDirectory, 'host-ledger-evidence.json');
      const hostEvidenceBytes = readFileSync(hostEvidencePath);
      const forgedHost = JSON.parse(hostEvidenceBytes.toString('utf8'));
      assert.ok(forgedHost.cross_references.decisions.length > 0,
        'actual Host projection has a model-plan trace edge to tamper');
      forgedHost.cross_references.decisions[0].s2_request_reference_status = 'absent';
      const forgedHostBytes = Buffer.from(`${JSON.stringify(forgedHost, null, 2)}\n`, 'utf8');
      writeFileSync(hostEvidencePath, forgedHostBytes, { mode: 0o600, flag: 'w' });
      chmodSync(hostEvidencePath, 0o600);
      const rehashedReceipt = JSON.parse(receiptBytes.toString('utf8'));
      const hostReference = rehashedReceipt.evidence_refs.find((ref: any) => ref.path === 'product-run/host-ledger-evidence.json');
      assert.ok(hostReference);
      hostReference.sha256 = hash(forgedHostBytes);
      hostReference.bytes = forgedHostBytes.length;
      assert.equal(rehashedReceipt.auditors.trace, 'passed',
        'the tampered evidence keeps the original optimistic driver auditor claim');
      writePrivateJson(receiptPath, rehashedReceipt, { exclusive: false });
      const evaluationInputPath = evalInputs.options.evaluationInputFile;
      const rehashedEvaluationInput = JSON.parse(readFileSync(evaluationInputPath, 'utf8'));
      rehashedEvaluationInput.evidence_refs = rehashedReceipt.evidence_refs;
      writePrivateJson(evaluationInputPath, rehashedEvaluationInput, { exclusive: false });
      const forgedTrace = evaluateTextEdit(evalInputs.options);
      validateEvaluatorResult(forgedTrace, task.identity);
      assert.equal(forgedTrace.verdict, 'unknown', 'rehashed forged Host trace cannot reuse a prior passed receipt');
      assert.equal(forgedTrace.auditors.independent_truth, 'passed');
      assert.equal(forgedTrace.auditors.trace, 'unknown',
        'the independent evaluator rejects the corrupted model-plan reference itself');
      writeFileSync(hostEvidencePath, hostEvidenceBytes, { mode: 0o600, flag: 'w' });
      chmodSync(hostEvidencePath, 0o600);
      writeFileSync(receiptPath, receiptBytes, { mode: 0o600, flag: 'w' });
      chmodSync(receiptPath, 0o600);
      const originalEvaluationInput = JSON.parse(readFileSync(evaluationInputPath, 'utf8'));
      originalEvaluationInput.evidence_refs = JSON.parse(receiptBytes.toString('utf8')).evidence_refs;
      writePrivateJson(evaluationInputPath, originalEvaluationInput, { exclusive: false });

      const foreignRootHost = JSON.parse(hostEvidenceBytes.toString('utf8'));
      const selectedPlan = foreignRootHost.plan_installations.find((plan: any) => plan.state === 'installed');
      assert.ok(selectedPlan, 'actual Host projection has an installed plan to preserve');
      foreignRootHost.plan_installations.push({
        root_id: 'root-foreign-local-negative',
        plan_revision: selectedPlan.plan_revision + 1,
        state: 'proposed',
        attribution_status: 'unknown',
        request_id: null,
        generation: null,
        reason: null,
        installed_ms: null,
      });
      const foreignRootHostBytes = Buffer.from(`${JSON.stringify(foreignRootHost, null, 2)}\n`, 'utf8');
      const foreignBaseLedger = typedLedgerFromEvidence(foreignRootHost);
      assert.deepEqual(foreignBaseLedger.decisions, result.receipt.typed_ledger.decisions);
      assert.deepEqual(foreignBaseLedger.attempts, result.receipt.typed_ledger.attempts);
      assert.deepEqual(modelAttributionFromEvidence(foreignRootHost), result.receipt.model_call_attribution,
        'the unconsumed foreign plan does not alter the selected Root model attribution');
      assert.equal(traceStructureAuditPassed(foreignRootHost, foreignBaseLedger), true,
        'the unconsumed row leaves shared structural trace checks unchanged');
      writeFileSync(hostEvidencePath, foreignRootHostBytes, { mode: 0o600, flag: 'w' });
      chmodSync(hostEvidencePath, 0o600);
      const foreignReceipt = JSON.parse(receiptBytes.toString('utf8'));
      const foreignHostReference = foreignReceipt.evidence_refs.find((ref: any) => ref.path === 'product-run/host-ledger-evidence.json');
      assert.ok(foreignHostReference);
      foreignHostReference.sha256 = hash(foreignRootHostBytes);
      foreignHostReference.bytes = foreignRootHostBytes.length;
      assert.equal(foreignReceipt.auditors.trace, 'passed',
        'the test preserves the optimistic driver trace auditor claim');
      writePrivateJson(receiptPath, foreignReceipt, { exclusive: false });
      const foreignEvaluationInput = JSON.parse(readFileSync(evaluationInputPath, 'utf8'));
      foreignEvaluationInput.evidence_refs = foreignReceipt.evidence_refs;
      writePrivateJson(evaluationInputPath, foreignEvaluationInput, { exclusive: false });
      const foreignRootResult = evaluateTextEdit(evalInputs.options);
      validateEvaluatorResult(foreignRootResult, task.identity);
      assert.equal(foreignRootResult.verdict, 'unknown',
        'a rehashed Host plan row from a foreign Root cannot satisfy evaluation');
      assert.equal(foreignRootResult.auditors.independent_truth, 'passed');
      assert.equal(foreignRootResult.auditors.trace, 'unknown',
        'the independent evaluator enforces Root membership for every projected Host plan');
      writeFileSync(hostEvidencePath, hostEvidenceBytes, { mode: 0o600, flag: 'w' });
      chmodSync(hostEvidencePath, 0o600);
      writeFileSync(receiptPath, receiptBytes, { mode: 0o600, flag: 'w' });
      chmodSync(receiptPath, 0o600);
      const restoredEvaluationInput = JSON.parse(readFileSync(evaluationInputPath, 'utf8'));
      restoredEvaluationInput.evidence_refs = JSON.parse(receiptBytes.toString('utf8')).evidence_refs;
      writePrivateJson(evaluationInputPath, restoredEvaluationInput, { exclusive: false });

      const evidencePath = join(productRunDirectory, 'owned-first-save-evidence.json');
      const originalEvidence = readFileSync(evidencePath);
      writeFileSync(evidencePath, Buffer.concat([originalEvidence, Buffer.from(' ', 'utf8')]), { mode: 0o600, flag: 'w' });
      chmodSync(evidencePath, 0o600);
      const changedEvidence = evaluateTextEdit(evalInputs.options);
      validateEvaluatorResult(changedEvidence, task.identity);
      assert.equal(changedEvidence.verdict, 'unknown', 'evidence bytes changed after the driver phase marker');
    } finally {
      evalInputs?.cleanup();
      cleanup.cleanup();
      rmSync(suiteRoot, { recursive: true, force: true });
    }
  });
});
