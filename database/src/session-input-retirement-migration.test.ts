import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { loadBetterSqlite3 } from './better-sqlite3-loader.js';
import { openInMemoryDatabase } from './connection.js';

const filename = '20261211170000_drop_agent_session_inputs.sql';
const migration = (dialect: 'sqlite' | 'postgres') =>
  readFileSync(new URL(`../${dialect}/migrations/${filename}`, import.meta.url), 'utf8');

test('both editions retire the same table with a replay-safe migration', () => {
  assert.equal(migration('postgres'), migration('sqlite'));
  const db = new (loadBetterSqlite3())(':memory:');
  try {
    db.exec(`
      CREATE TABLE agent_requests (id TEXT PRIMARY KEY);
      CREATE TABLE agent_session_inputs (id TEXT PRIMARY KEY);
      CREATE INDEX input_id_index ON agent_session_inputs (id);
      INSERT INTO agent_requests VALUES ('request');
      INSERT INTO agent_session_inputs VALUES ('input');
    `);
    db.exec(migration('sqlite'));
    db.exec(migration('sqlite'));
    assert.equal(
      db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name = 'agent_session_inputs'").get(),
      undefined
    );
    assert.deepEqual(db.prepare('SELECT id FROM agent_requests').all(), [{ id: 'request' }]);
  } finally {
    db.close();
  }
});

test('fresh SQLite migration chain omits the retired table', () => {
  const db = openInMemoryDatabase();
  try {
    assert.equal(
      db.prepare("SELECT name FROM sqlite_schema WHERE tbl_name = 'agent_session_inputs'").get(),
      undefined
    );
    assert.ok(
      db.prepare("SELECT name FROM sqlite_schema WHERE name = 'agent_session_channels'").get()
    );
  } finally {
    db.close();
  }
});
