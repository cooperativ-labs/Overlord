import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { loadBetterSqlite3 } from './better-sqlite3-loader.js';

/**
 * ADR 0157: the retired `overlord.push_notification.dispatch.v1` job type has
 * no producer or worker, so the cutover cancels leftover queued and running rows
 * and leaves every other row untouched.
 */

const sqlite = readFileSync(
  new URL('../sqlite/migrations/20261212100000_retire_push_notification_job.sql', import.meta.url),
  'utf8'
);
const postgres = readFileSync(
  new URL(
    '../postgres/migrations/20261212100000_retire_push_notification_job.sql',
    import.meta.url
  ),
  'utf8'
);

test('SQLite cancels only live jobs of the retired type', () => {
  const db = new (loadBetterSqlite3())(':memory:');
  db.exec(`CREATE TABLE worker_jobs (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL,
    locked_by TEXT, locked_until TEXT, last_error TEXT,
    updated_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0
  )`);
  const insert = db.prepare(
    `INSERT INTO worker_jobs (id, type, status, locked_by, locked_until, updated_at)
     VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')`
  );
  const old = 'overlord.push_notification.dispatch.v1';
  insert.run('queued', old, 'queued', null, null);
  insert.run('running', old, 'running', 'w1', '2026-12-12T00:00:00.000Z');
  insert.run('done', old, 'succeeded', null, null);
  insert.run('other', 'overlord.notification.dispatch.v1', 'queued', null, null);

  db.exec(sqlite);
  db.exec(sqlite); // idempotent

  const rows = Object.fromEntries(
    (
      db.prepare(`SELECT id, status, locked_by, revision FROM worker_jobs`).all() as Array<{
        id: string;
        status: string;
        locked_by: string | null;
        revision: number;
      }>
    ).map(row => [row.id, row])
  );
  assert.deepEqual(rows.queued, {
    id: 'queued',
    status: 'cancelled',
    locked_by: null,
    revision: 1
  });
  assert.deepEqual(rows.running, {
    id: 'running',
    status: 'cancelled',
    locked_by: null,
    revision: 1
  });
  assert.equal(rows.done?.status, 'succeeded');
  assert.equal(rows.done?.revision, 0);
  assert.equal(rows.other?.status, 'queued');
});

test('Postgres migration targets the same rows', () => {
  assert.match(postgres, /type = 'overlord\.push_notification\.dispatch\.v1'/);
  assert.match(postgres, /status IN \('queued', 'running'\)/);
  assert.match(postgres, /status = 'cancelled'/);
});
