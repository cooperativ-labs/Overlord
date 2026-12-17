import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { loadBetterSqlite3 } from './better-sqlite3-loader.js';

/**
 * The SQLite half of the `delegated` execution request status (mission coo:1528
 * Part B, ADR 0171) rebuilds `execution_requests` to replace its status CHECK
 * and add `delegation_expires_at`. A rebuild can silently lose rows or the
 * objects that hang off the table, so this pins: existing rows (every column
 * copied unchanged), the new status and its lease rule, the run-queue
 * idempotency triggers and every index.
 *
 * The pre-migration table is the real live shape: the 20260827 rebuild's
 * table plus the 20261121 `background_probe_key` column, both taken from the
 * migration files themselves.
 */

function migration(dialect: 'sqlite' | 'postgres', name: string): string {
  return readFileSync(new URL(`../${dialect}/migrations/${name}`, import.meta.url), 'utf8');
}

const rebuild20260827 = migration(
  'sqlite',
  '20260827120000_local_target_mutation_optional_mission.sql'
);
const probeKey = migration('sqlite', '20261121140000_background_latch_probes.sql');
const delegated = migration('sqlite', '20261216120000_execution_request_delegated_status.sql');
const delegatedPostgres = migration(
  'postgres',
  '20261216120000_execution_request_delegated_status.sql'
);

function preMigrationDatabase() {
  const db = new (loadBetterSqlite3())(':memory:');
  db.exec(`
    CREATE TABLE workspaces (id TEXT PRIMARY KEY);
    CREATE TABLE projects (id TEXT PRIMARY KEY);
    CREATE TABLE missions (id TEXT PRIMARY KEY);
    CREATE TABLE objectives (id TEXT PRIMARY KEY);
    CREATE TABLE execution_targets (id TEXT PRIMARY KEY);
    CREATE TABLE workspace_users (id TEXT PRIMARY KEY);
    CREATE TABLE devices (id TEXT PRIMARY KEY);
    CREATE TABLE agent_sessions (id TEXT PRIMARY KEY);
    CREATE TABLE project_resources (id TEXT PRIMARY KEY);
    CREATE TABLE execution_request_snapshots (id TEXT PRIMARY KEY);
    CREATE TABLE execution_target_runner_registrations (id TEXT PRIMARY KEY);
    CREATE TABLE run_queue_entries (
      id TEXT PRIMARY KEY,
      execution_request_id TEXT REFERENCES execution_requests (id) ON DELETE SET NULL
    );
  `);
  const create = rebuild20260827.slice(
    rebuild20260827.indexOf('CREATE TABLE execution_requests_new'),
    rebuild20260827.indexOf('INSERT INTO execution_requests_new')
  );
  db.exec(create.replace('execution_requests_new', 'execution_requests'));
  const objects = rebuild20260827.slice(
    rebuild20260827.indexOf('CREATE INDEX idx_execution_requests_workspace_status_created'),
    rebuild20260827.lastIndexOf('PRAGMA foreign_keys = ON;')
  );
  db.exec(objects);
  db.exec(probeKey);
  db.exec(`
    INSERT INTO workspaces (id) VALUES ('w1');
    INSERT INTO projects (id) VALUES ('p1');
    INSERT INTO missions (id) VALUES ('m1');
    INSERT INTO objectives (id) VALUES ('o1');
    INSERT INTO agent_sessions (id) VALUES ('s1');
    INSERT INTO execution_requests
      (id, workspace_id, project_id, mission_id, objective_id, launch_mode, launch_flags_json,
       requested_source, idempotency_key, status, claim_expires_at, launched_session_id,
       last_error, attempt_count, metadata_json, created_at, updated_at, revision)
    VALUES ('r1', 'w1', 'p1', 'm1', 'o1', 'run', '{"flags":["-x"]}', 'agent', 'agent_launch:op:o1',
            'launched', '2026-12-01T00:15:00.000Z', 's1', NULL, 2, '{"a":1}',
            '2026-12-01T00:00:00.000Z', '2026-12-01T00:05:00.000Z', 4);
    INSERT INTO execution_requests
      (id, workspace_id, project_id, mission_id, objective_id, launch_mode, launch_flags_json,
       requested_source, status, last_error, metadata_json, background_probe_key,
       created_at, updated_at, revision)
    VALUES ('r2', 'w1', 'p1', NULL, NULL, 'run', '{}', 'local_target_mutation', 'expired',
            'gone', '{}', 'probe-1', '2026-12-02T00:00:00.000Z', '2026-12-02T00:00:00.000Z', 1);
    INSERT INTO run_queue_entries (id, execution_request_id) VALUES ('e1', 'r1');
  `);
  return db;
}

test('delegation upgrade leaves populated launch and session links unassigned', () => {
  const db = preMigrationDatabase();
  try {
    db.exec(delegated);
    db.exec(migration('sqlite', '20261217140000_orchestrations.sql'));
    assert.deepEqual(
      db
        .prepare(
          'SELECT launched_session_id, orchestration_id, mailbox_session_id, mailbox_generation, mailbox_completed_at FROM execution_requests WHERE id = ?'
        )
        .get('r1'),
      {
        launched_session_id: 's1',
        orchestration_id: null,
        mailbox_session_id: null,
        mailbox_generation: null,
        mailbox_completed_at: null
      }
    );
    assert.deepEqual(db.prepare('SELECT execution_request_id FROM agent_sessions').get(), {
      execution_request_id: null
    });
    assert.equal(db.prepare('SELECT count(*) FROM orchestrations').pluck().get(), 0);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  } finally {
    db.close();
  }
});

function insertRequest(
  db: ReturnType<typeof preMigrationDatabase>,
  id: string,
  status: string,
  delegationExpiresAt: string | null
): void {
  db.prepare(
    `INSERT INTO execution_requests
       (id, workspace_id, project_id, mission_id, objective_id, launch_mode, launch_flags_json,
        requested_source, status, metadata_json, delegation_expires_at, created_at, updated_at, revision)
     VALUES (?, 'w1', 'p1', 'm1', 'o1', 'run', '{}', 'agent', ?, '{}', ?,
             '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z', 1)`
  ).run(id, status, delegationExpiresAt);
}

test('SQLite rebuild preserves every row and column and admits delegated with a lease', () => {
  const db = preMigrationDatabase();
  const before = db.prepare('SELECT * FROM execution_requests ORDER BY id').all() as Array<
    Record<string, unknown>
  >;
  assert.throws(
    () =>
      db.exec(`INSERT INTO execution_requests
        (id, workspace_id, project_id, mission_id, objective_id, launch_mode, requested_source,
         status, created_at, updated_at)
        VALUES ('pre', 'w1', 'p1', 'm1', 'o1', 'run', 'agent', 'delegated',
                '2026-12-16T00:00:00.000Z', '2026-12-16T00:00:00.000Z')`),
    /CHECK constraint failed/,
    'delegated is refused before the migration'
  );

  db.exec(delegated);

  const after = db.prepare('SELECT * FROM execution_requests ORDER BY id').all() as Array<
    Record<string, unknown>
  >;
  assert.equal(after.length, before.length);
  for (const [index, row] of before.entries()) {
    const migrated = after[index]!;
    for (const [column, value] of Object.entries(row))
      assert.equal(migrated[column], value, column);
    assert.equal(migrated.delegation_expires_at, null);
  }
  const entry = db
    .prepare('SELECT execution_request_id FROM run_queue_entries WHERE id = ?')
    .get('e1') as { execution_request_id: string };
  assert.equal(entry.execution_request_id, 'r1', 'references from other tables survive');

  insertRequest(db, 'd1', 'delegated', '2026-12-16T00:15:00.000Z');
  assert.throws(
    () => insertRequest(db, 'd2', 'delegated', null),
    /CHECK constraint failed/,
    'a delegated request must carry its lease'
  );
  assert.throws(
    () => insertRequest(db, 'd3', 'delegated', '2026-12-16 00:15'),
    /CHECK constraint failed/,
    'the lease uses the canonical timestamp format'
  );
  assert.throws(() => insertRequest(db, 'd4', 'parked', null), /CHECK constraint failed/);

  const triggers = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'execution_requests' ORDER BY name`
    )
    .all() as Array<{ name: string }>;
  assert.deepEqual(
    triggers.map(row => row.name),
    [
      'trg_execution_requests_run_queue_idempotency_insert',
      'trg_execution_requests_run_queue_idempotency_update'
    ]
  );
  const indexes = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'execution_requests' AND name LIKE 'idx_%' ORDER BY name`
    )
    .all() as Array<{ name: string }>;
  assert.deepEqual(
    indexes.map(row => row.name),
    [
      'idx_execution_requests_delegation_expiry',
      'idx_execution_requests_objective_status',
      'idx_execution_requests_probe_lookup',
      'idx_execution_requests_probe_retention',
      'idx_execution_requests_project_status_created',
      'idx_execution_requests_workspace_idempotency',
      'idx_execution_requests_workspace_status_created'
    ]
  );
  assert.equal((db.pragma('foreign_key_check') as unknown[]).length, 0);
  db.close();
});

test('Postgres migration replaces the status CHECK and adds the lease column and rule', () => {
  assert.match(delegatedPostgres, /ADD COLUMN delegation_expires_at timestamptz/);
  assert.match(delegatedPostgres, /'expired', 'delegated'\)\)/);
  assert.match(
    delegatedPostgres,
    /CHECK \(status <> 'delegated' OR delegation_expires_at IS NOT NULL\)/
  );
  // The runner wake trigger (20260723110000) fires only for `queued`; this
  // migration must not touch it.
  assert.doesNotMatch(delegatedPostgres, /notify_execution_request_queued/);
});
