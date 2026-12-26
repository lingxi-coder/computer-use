import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkflowStore } from '../src/main/workflows/store.js';

function createDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'cu-workflow-migration-'));
}

function createVersionTwoDatabase(path: string, includeNewColumn: boolean): void {
  const database = new DatabaseSync(path);
  try {
    database.exec(`
      CREATE TABLE workflow_drafts (
        id TEXT PRIMARY KEY NOT NULL,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        definition_json TEXT NOT NULL
      );
      CREATE TABLE workflow_versions (
        workflow_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        definition_json TEXT NOT NULL,
        execution_binding_json TEXT,
        ${includeNewColumn ? 'execution_parameters_json TEXT,' : ''}
        capabilities_json TEXT NOT NULL,
        workflow_digest TEXT NOT NULL,
        registry_digest TEXT NOT NULL,
        test_run_id TEXT NOT NULL,
        PRIMARY KEY(workflow_id, version)
      );
      INSERT INTO workflow_drafts(id, revision, updated_at, definition_json)
        VALUES ('legacy', 1, 42, '{"id":"legacy","version":1}');
      PRAGMA user_version = 2;
    `);
  } finally {
    database.close();
  }
}

test('schema-two workflow store migrates atomically to schema three and retains drafts', (context) => {
  const directory = createDirectory();
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'workflows.sqlite');
  createVersionTwoDatabase(databasePath, false);

  const store = new WorkflowStore(databasePath);
  try {
    assert.equal(store.listDrafts()[0]?.id, 'legacy');
    assert.deepEqual(store.listVersions('legacy'), []);
  } finally {
    store.close();
  }

  const database = new DatabaseSync(databasePath);
  try {
    const version = Number((database.prepare('PRAGMA user_version').get() as Record<string, unknown>)['user_version']);
    const columns = database.prepare('PRAGMA table_info(workflow_versions)').all() as Array<{ name: string }>;
    assert.equal(version, 3);
    assert.ok(columns.some(column => column.name === 'execution_binding_json'));
    assert.ok(columns.some(column => column.name === 'execution_parameters_json'));
  } finally {
    database.close();
  }
});

test('failed schema migration rolls back DDL and leaves the stored version unchanged', (context) => {
  const directory = createDirectory();
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'workflows.sqlite');
  // Simulate a schema-two file with a conflicting new column so the upgrade's
  // ALTER fails after transactional table/trigger setup has already begun.
  createVersionTwoDatabase(databasePath, true);

  assert.throws(() => new WorkflowStore(databasePath), /execution_parameters_json/i);

  const database = new DatabaseSync(databasePath);
  try {
    const version = Number((database.prepare('PRAGMA user_version').get() as Record<string, unknown>)['user_version']);
    const triggers = Number((database.prepare(`
      SELECT COUNT(*) AS count FROM sqlite_master
      WHERE type = 'trigger' AND name LIKE 'workflow_versions_immutable_%'
    `).get() as Record<string, unknown>)['count']);
    const draft = database.prepare('SELECT id FROM workflow_drafts').get() as Record<string, unknown> | undefined;
    assert.equal(version, 2);
    assert.equal(triggers, 0, 'trigger setup is rolled back with the failed migration');
    assert.equal(draft?.id, 'legacy', 'existing rows survive the failed migration');
  } finally {
    database.close();
  }
});
