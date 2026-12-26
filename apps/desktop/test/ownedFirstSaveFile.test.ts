import assert from 'node:assert/strict';
import {
  chmodSync, linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  inspectOwnedFirstSaveFile, inspectOwnedFirstSaveFileByDigest, ownedFirstSaveTargetIsAbsent,
  type OwnedFirstSaveFileTarget,
} from '../src/main/ownedFirstSaveFile.js';
import { ownedFirstSaveContentCommitment, ownedFirstSaveReceiptChainSha256 } from '../src/main/ownedDocumentBootstrap.js';

function setup(t: { after(callback: () => void): void }, taskId = 'TEXTEDIT-01') {
  const temporaryDirectory = mkdtempSync(join(tmpdir(), 'cu-first-save-file-test-'));
  t.after(() => rmSync(temporaryDirectory, { recursive: true, force: true }));
  const directory = realpathSync(temporaryDirectory);
  const documentName = `cu-mvp-${taskId.toLowerCase()}.txt`;
  const target: OwnedFirstSaveFileTarget = {
    taskId,
    outputDirectory: directory,
    documentName,
    documentPath: join(directory, documentName),
    directoryDev: lstatSync(directory).dev,
    directoryIno: lstatSync(directory).ino,
  };
  return { temporaryDirectory, directory, target };
}

test('first-save verifier accepts only exact owner-private bytes in the catalog leaf', (t) => {
  const { directory, target } = setup(t);
  const text = 'Frozen first-save content\nwith exact UTF-8 bytes.\n';
  const priorTaskLeaf = join(directory, 'cu-mvp-textedit-02.txt');
  writeFileSync(priorTaskLeaf, 'prior frozen task file\n', { mode: 0o600 });
  chmodSync(priorTaskLeaf, 0o600);
  assert.equal(ownedFirstSaveTargetIsAbsent(target), true);
  writeFileSync(target.documentPath, text, { mode: 0o600 });
  chmodSync(target.documentPath, 0o600);

  const identity = inspectOwnedFirstSaveFile(target, text);
  assert.ok(identity);
  assert.equal(identity.documentPath, target.documentPath);
  assert.equal(identity.directoryDev, target.directoryDev);
  assert.equal(identity.directoryIno, target.directoryIno);
  assert.equal(identity.size, Buffer.byteLength(text, 'utf8'));
  assert.equal(identity.sha256, '9d9d958c2e66bffed1299bef0a5abdd498494927fdbd661e3a3667d8532c71f8');
  assert.equal(inspectOwnedFirstSaveFileByDigest(target, identity.sha256, identity.size, {
    fileDev: identity.fileDev, fileIno: identity.fileIno,
  })?.fileIno, identity.fileIno);
  assert.equal(inspectOwnedFirstSaveFileByDigest(target, identity.sha256, identity.size, {
    fileDev: identity.fileDev, fileIno: identity.fileIno + 1,
  }), null);
  assert.equal(ownedFirstSaveTargetIsAbsent(target), false);
  assert.equal(readFileSync(priorTaskLeaf, 'utf8'), 'prior frozen task file\n');
});

test('first-save verification rejects changed bytes, non-private mode, and path aliases', (t) => {
  const { directory, target } = setup(t);
  const text = 'catalog-bound content\n';
  writeFileSync(target.documentPath, text, { mode: 0o600 });
  chmodSync(target.documentPath, 0o600);
  assert.equal(inspectOwnedFirstSaveFile(target, 'different content\n'), null);

  chmodSync(target.documentPath, 0o644);
  assert.equal(inspectOwnedFirstSaveFile(target, text), null);
  chmodSync(target.documentPath, 0o600);

  const alias = join(directory, 'directory-alias');
  symlinkSync(directory, alias, 'dir');
  const aliasTarget = {
    ...target,
    outputDirectory: alias,
    documentPath: join(alias, target.documentName),
  };
  assert.equal(ownedFirstSaveTargetIsAbsent(aliasTarget), false);
  assert.equal(inspectOwnedFirstSaveFile(aliasTarget, text), null);
});

test('first-save content commitments reject invalid Unicode and non-plain control bytes', () => {
  assert.throws(() => ownedFirstSaveContentCommitment('\ud800'), /bounded plain text/);
  assert.throws(() => ownedFirstSaveContentCommitment('text\u0001'), /bounded plain text/);
  assert.throws(() => ownedFirstSaveContentCommitment(''), /bounded plain text/);
});

test('first-save verification rejects symlink and multiply-linked leaves', (t) => {
  const { directory, target } = setup(t);
  const text = 'private saved bytes\n';
  const external = join(directory, 'external.txt');
  writeFileSync(external, text, { mode: 0o600 });
  chmodSync(external, 0o600);
  symlinkSync(external, target.documentPath);
  assert.equal(inspectOwnedFirstSaveFile(target, text), null);
  assert.equal(ownedFirstSaveTargetIsAbsent(target), false);

  rmSync(target.documentPath);
  linkSync(external, target.documentPath);
  assert.equal(inspectOwnedFirstSaveFile(target, text), null);
});

test('first-save verification rejects altered directory identity and writable directories', (t) => {
  const { directory, target } = setup(t);
  const text = 'verified content\n';
  writeFileSync(target.documentPath, text, { mode: 0o600 });
  chmodSync(target.documentPath, 0o600);
  assert.equal(inspectOwnedFirstSaveFile({ ...target, directoryIno: target.directoryIno + 1 }, text), null);

  chmodSync(directory, 0o777);
  assert.equal(ownedFirstSaveTargetIsAbsent(target), false);
  assert.equal(inspectOwnedFirstSaveFile(target, text), null);
});

test('Main receipt-chain digest matches the Rust serde declaration-order golden', () => {
  const goldenPath = new URL('../../../contracts/desktop-v1/owned-first-save-chain.json', import.meta.url);
  const golden = JSON.parse(readFileSync(fileURLToPath(goldenPath), 'utf8')) as {
    chain: Parameters<typeof ownedFirstSaveReceiptChainSha256>[0]; sha256: string;
  };
  assert.equal(golden.sha256, 'd5fe2cd5a84d01e6e011429424f9c2ecf30d1369e16a977f8d4744c17743f5a1');
  assert.equal(ownedFirstSaveReceiptChainSha256(golden.chain), golden.sha256);
});

