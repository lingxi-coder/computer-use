import assert from 'node:assert/strict';
import test from 'node:test';

import type { OwnedDocumentSourceBootstrap, OwnedDocumentUntitledSourceBootstrap } from '../src/main/ownedDocumentBootstrap.js';
import { validateOwnedFirstSaveHandoffClaims } from '../src/main/supervisor.js';
import { OWNED_FIRST_SAVE_HANDOFF_BUDGET_MS, ownedFirstSaveHandoffDeadline,
  ownedFirstSaveHandoffRemainingMs, ownedFirstSaveHandoffTimeoutMs } from '../src/main/ownedFirstSaveHandoffBudget.js';

const old: OwnedDocumentUntitledSourceBootstrap = {
  kind: 'untitled_textedit_v1', version: 1, registration_id: '11111111-1111-4111-8111-111111111111',
  task_id: 'TEXTEDIT-01', pid: 42, start_seconds: 1_700_000_000, start_micros: 123_456,
  executable_path: '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit', bundle_id: 'com.apple.TextEdit',
  output_directory: '/private/tmp/first-save', document_name: 'cu-mvp-textedit-01.txt',
  directory_dev: 5, directory_ino: 90, target_file_absent: true, issued_unix_ms: 10_000,
};

const promoted: OwnedDocumentSourceBootstrap = {
  version: 1, registration_id: '22222222-2222-4222-8222-222222222222',
  pid: old.pid, start_seconds: old.start_seconds, start_micros: old.start_micros,
  executable_path: old.executable_path, bundle_id: old.bundle_id,
  document_path: '/private/tmp/first-save/cu-mvp-textedit-01.txt',
  document_sha256: 'a'.repeat(64), document_dev: 5, document_ino: 91,
  directory_dev: old.directory_dev, directory_ino: old.directory_ino, issued_unix_ms: 10_100,
};

test('first-save peer handoff pins the same TextEdit birth and original catalog directory inode', () => {
  assert.doesNotThrow(() => validateOwnedFirstSaveHandoffClaims(promoted, old));
  for (const changed of [
    { ...promoted, pid: promoted.pid + 1 },
    { ...promoted, start_micros: promoted.start_micros + 1 },
    { ...promoted, registration_id: old.registration_id },
    { ...promoted, document_path: `${promoted.document_path}.alias` },
    { ...promoted, directory_dev: promoted.directory_dev + 1 },
    { ...promoted, directory_ino: promoted.directory_ino + 1 },
    { ...promoted, bundle_id: 'com.apple.finder' },
  ]) assert.throws(() => validateOwnedFirstSaveHandoffClaims(changed, old));
  assert.throws(() => validateOwnedFirstSaveHandoffClaims(promoted, { ...old, task_id: 'TEXTEDIT-11' }));
});

test('first-save handoff uses one monotonic deadline and clips each blocking step', () => {
  const deadline = ownedFirstSaveHandoffDeadline(250);
  assert.equal(deadline, 250 + OWNED_FIRST_SAVE_HANDOFF_BUDGET_MS);
  assert.equal(ownedFirstSaveHandoffRemainingMs(deadline, 400), 3_850);
  assert.equal(ownedFirstSaveHandoffTimeoutMs(deadline, 400, 700), 700);
  assert.equal(ownedFirstSaveHandoffTimeoutMs(deadline, deadline - 25, 700), 25);
  assert.equal(ownedFirstSaveHandoffRemainingMs(deadline, deadline + 1), 0);
  assert.throws(() => ownedFirstSaveHandoffTimeoutMs(deadline, deadline, 700), /deadline expired/);
});

test('first-save handoff deadline rejects cancellation and invalid step budgets', () => {
  const controller = new AbortController();
  const deadline = ownedFirstSaveHandoffDeadline(10);
  controller.abort();
  assert.throws(() => ownedFirstSaveHandoffTimeoutMs(deadline, 11, 500, controller.signal), /cancelled/);
  assert.throws(() => ownedFirstSaveHandoffTimeoutMs(deadline, 11, 0), /timeout is invalid/);
});
