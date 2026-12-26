import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';

import { createDurableHostDatabasePath, removeSupervisorTransientDirectory } from '../src/main/supervisor.js';

function privateTempDirectory(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'cu-durable-ledger-test-')));
}

test('durable Host ledgers get a unique private session directory and transient cleanup preserves them', () => {
  const root = privateTempDirectory();
  const transient = privateTempDirectory();
  try {
    const first = createDurableHostDatabasePath(root);
    const second = createDurableHostDatabasePath(root);
    assert.notEqual(first, second);
    assert.equal(dirname(dirname(first)), join(root, 'sessions'));
    assert.equal(dirname(dirname(second)), join(root, 'sessions'));
    assert.match(basename(dirname(first)), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    for (const database of [first, second]) {
      const sessionDirectory = dirname(database);
      const stat = lstatSync(sessionDirectory);
      assert.ok(stat.isDirectory());
      assert.equal(stat.isSymbolicLink(), false);
      assert.equal(stat.mode & 0o077, 0, 'session ledger directory is private');
      assert.equal(existsSync(database), false, 'allocating a new session does not open an old ledger or create a database');
    }

    writeFileSync(first, 'retained-ledger');
    writeFileSync(join(transient, 'device.sock'), 'transient');
    removeSupervisorTransientDirectory(transient);
    assert.equal(existsSync(transient), false, 'Supervisor transient IPC directory is removed');
    assert.equal(existsSync(first), true, 'durable Host database is outside transient cleanup');
    assert.equal(existsSync(second), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(transient, { recursive: true, force: true });
  }
});

test('durable ledger locations reject relative and symlinked roots or session directories', () => {
  const root = privateTempDirectory();
  const outside = privateTempDirectory();
  const linkedRoot = join(root, 'linked-root');
  const linkedSessions = join(outside, 'sessions');
  try {
    symlinkSync(root, linkedRoot, 'dir');
    assert.throws(() => createDurableHostDatabasePath('relative-data'), /absolute path/);
    assert.throws(() => createDurableHostDatabasePath(linkedRoot), /unavailable or unsafe/);

    symlinkSync(outside, linkedSessions, 'dir');
    assert.throws(() => createDurableHostDatabasePath(outside), /unavailable or unsafe/);
    assert.equal(lstatSync(linkedSessions).isSymbolicLink(), true, 'the unsafe linked directory is not followed or removed');

    unlinkSync(linkedSessions);
    const sessions = createDurableHostDatabasePath(outside);
    chmodSync(dirname(dirname(sessions)), 0o755);
    assert.throws(() => createDurableHostDatabasePath(outside), /unavailable or unsafe/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
