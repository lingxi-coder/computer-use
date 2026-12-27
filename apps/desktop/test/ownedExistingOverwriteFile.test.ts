import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdtempSync, openSync,
  readFileSync, realpathSync, rmdirSync, unlinkSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  createOwnedExistingOverwriteFile,
  inspectOwnedExistingOverwriteFileByDigest,
  ownedExistingOverwriteInitialText,
  removeOwnedExistingOverwriteSeed,
  type OwnedExistingOverwriteTarget,
} from '../src/main/ownedExistingOverwriteFile.js';

const taskId = 'TEXTEDIT-11';
const desiredText = 'Lingxi TextEdit verification TEXTEDIT-11.\nThis is new content.\n';

function withTarget(run: (target: OwnedExistingOverwriteTarget) => void): void {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'cu-overwrite-file-test-')));
  chmodSync(directory, 0o700);
  const directoryStat = lstatSync(directory);
  const target = Object.freeze({
    taskId,
    outputDirectory: directory,
    documentName: 'cu-mvp-textedit-11.txt',
    documentPath: join(directory, 'cu-mvp-textedit-11.txt'),
    directoryDev: directoryStat.dev,
    directoryIno: directoryStat.ino,
  });
  try { run(target); }
  finally {
    try { unlinkSync(target.documentPath); } catch { /* The case may have refused creation. */ }
    try { rmdirSync(directory); } catch { /* Preserve a failed case's unexpected files. */ }
  }
}

function replaceFile(target: OwnedExistingOverwriteTarget, contents: string): void {
  const descriptor = openSync(target.documentPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(descriptor, 0o600);
    const bytes = Buffer.from(contents, 'utf8');
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(descriptor, bytes, offset, bytes.length - offset, offset);
    fsyncSync(descriptor);
  } finally { closeSync(descriptor); }
}

test('stages only the fixed existing-task seed and records its initial identity', () => {
  withTarget(target => {
    const initialText = ownedExistingOverwriteInitialText(taskId);
    const identity = createOwnedExistingOverwriteFile(target, initialText);
    assert.ok(identity);
    assert.equal(identity.sha256, createHash('sha256').update(initialText, 'utf8').digest('hex'));
    assert.equal(identity.size, Buffer.byteLength(initialText, 'utf8'));
    assert.equal(readFileSync(target.documentPath, 'utf8'), initialText);
    const file = lstatSync(target.documentPath);
    assert.equal(file.mode & 0o777, 0o600);
    assert.equal(file.nlink, 1);
    assert.equal(inspectOwnedExistingOverwriteFileByDigest(target, identity.sha256, identity.size,
      { fileDev: identity.fileDev, fileIno: identity.fileIno })?.fileIno, identity.fileIno);
  });
});

test('refuses every preexisting target without changing its bytes', () => {
  withTarget(target => {
    const original = 'user file; must remain untouched\n';
    replaceFile(target, original);
    assert.equal(createOwnedExistingOverwriteFile(target, ownedExistingOverwriteInitialText(taskId)), null);
    assert.equal(readFileSync(target.documentPath, 'utf8'), original);
  });
});

test('captures an atomic replacement at the same frozen path without accepting the old inode', () => {
  withTarget(target => {
    const initialText = ownedExistingOverwriteInitialText(taskId);
    const initial = createOwnedExistingOverwriteFile(target, initialText);
    assert.ok(initial);
    const oldFileFd = openSync(target.documentPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      unlinkSync(target.documentPath);
      replaceFile(target, desiredText);

      const desiredHash = createHash('sha256').update(desiredText, 'utf8').digest('hex');
      const afterSave = inspectOwnedExistingOverwriteFileByDigest(target, desiredHash,
        Buffer.byteLength(desiredText, 'utf8'));
      assert.ok(afterSave);
      assert.equal(afterSave.sha256, desiredHash);
      assert.notEqual(afterSave.fileIno, initial.fileIno);
      assert.equal(inspectOwnedExistingOverwriteFileByDigest(target, desiredHash,
        Buffer.byteLength(desiredText, 'utf8'), { fileDev: initial.fileDev, fileIno: initial.fileIno }), null);
    } finally { closeSync(oldFileFd); }
  });
});

test('only removes an unchanged staged seed identity', () => {
  withTarget(target => {
    const initialText = ownedExistingOverwriteInitialText(taskId);
    const initial = createOwnedExistingOverwriteFile(target, initialText);
    assert.ok(initial);
    assert.equal(removeOwnedExistingOverwriteSeed(target, initial), true);
    assert.equal(inspectOwnedExistingOverwriteFileByDigest(target, initial.sha256, initial.size), null);
  });
});

test('does not remove a file after its identity or bytes change', () => {
  withTarget(target => {
    const initialText = ownedExistingOverwriteInitialText(taskId);
    const initial = createOwnedExistingOverwriteFile(target, initialText);
    assert.ok(initial);
    unlinkSync(target.documentPath);
    replaceFile(target, desiredText);
    assert.equal(removeOwnedExistingOverwriteSeed(target, initial), false);
    assert.equal(readFileSync(target.documentPath, 'utf8'), desiredText);
  });
});

test('rejects paths and task identities outside the frozen 11–20 catalog leaf', () => {
  withTarget(target => {
    assert.equal(createOwnedExistingOverwriteFile({ ...target, taskId: 'TEXTEDIT-10' }, 'x\n'), null);
    assert.equal(createOwnedExistingOverwriteFile({ ...target, documentName: 'document.txt' }, 'x\n'), null);
    assert.equal(createOwnedExistingOverwriteFile({ ...target, documentPath: join(target.outputDirectory, 'other.txt') }, 'x\n'), null);
  });
  assert.throws(() => ownedExistingOverwriteInitialText('TEXTEDIT-10'));
});
