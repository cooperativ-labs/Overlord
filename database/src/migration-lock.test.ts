import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadBetterSqlite3 } from './better-sqlite3-loader.js';
import { listSqliteMigrationFiles, openDatabase, openInMemoryDatabase } from './connection.js';
import { withMigrationLock } from './migration-lock.js';

const sourceDir = path.dirname(fileURLToPath(import.meta.url));

function temporaryDatabasePath(t: TestContext): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'ovld-migration-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'Overlord.sqlite');
}

function run(t: TestContext, script: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(sourceDir, script), ...args],
    { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  const collect = (chunk: Buffer) => (output += chunk.toString());
  child.stdout!.on('data', collect);
  child.stderr!.on('data', collect);
  const exit = new Promise<{ code: number | null; output: string }>(resolve =>
    child.once('close', code => resolve({ code, output }))
  );
  const printed = (text: string) =>
    new Promise<void>((resolve, reject) => {
      const check = () => output.includes(text) && resolve();
      child.stdout!.on('data', check);
      child.once('close', () => reject(new Error(`Exited before printing "${text}": ${output}`)));
      check();
    });
  return { child, exit, printed };
}

function worker(t: TestContext, mode: 'migrate' | 'hold', databasePath: string) {
  return run(t, 'migration-lock.test-worker.ts', [mode, databasePath]);
}

function readLedger(db: ReturnType<typeof openInMemoryDatabase>): unknown[] {
  return db
    .prepare(
      `SELECT version, adapter, component, contract_version, checksum
         FROM schema_migrations ORDER BY component, version`
    )
    .all();
}

function assertFullyMigrated(databasePath: string): void {
  const expected = openInMemoryDatabase();
  const actual = openDatabase({ databasePath });
  try {
    assert.equal(readLedger(actual).length, listSqliteMigrationFiles().length);
    assert.deepEqual(readLedger(actual), readLedger(expected));
    assert.equal(actual.pragma('integrity_check', { simple: true }), 'ok');
  } finally {
    actual.close();
    expected.close();
  }
}

test('processes that migrate one fresh database file together all succeed', async t => {
  const databasePath = temporaryDatabasePath(t);
  const workers = Array.from({ length: 4 }, () => worker(t, 'migrate', databasePath));
  await Promise.all(workers.map(({ printed }) => printed('ready')));
  for (const { child } of workers) child.stdin!.write('go\n');

  for (const { code, output } of await Promise.all(workers.map(({ exit }) => exit)))
    assert.equal(code, 0, output);
  assertFullyMigrated(databasePath);
});

test('waiting runners finish the migration after the lock holder is killed', async t => {
  const databasePath = temporaryDatabasePath(t);
  const holder = worker(t, 'hold', databasePath);
  await holder.printed('ready');
  holder.child.stdin!.write('go\n');
  await holder.printed('locked');

  const waiter = worker(t, 'migrate', databasePath);
  const launcher = run(t, 'launch-local.ts', [], { OVERLORD_SQLITE_PATH: databasePath });
  await waiter.printed('ready');
  waiter.child.stdin!.write('go\n');
  const first = await Promise.race([
    waiter.exit,
    launcher.exit,
    new Promise<'waiting'>(resolve => setTimeout(resolve, 1500, 'waiting'))
  ]);
  assert.equal(first, 'waiting');

  holder.child.kill('SIGKILL');
  for (const { code, output } of await Promise.all([waiter.exit, launcher.exit]))
    assert.equal(code, 0, output);
  assertFullyMigrated(databasePath);
});

test('a symlinked path shares the lock, and a failed migration releases it', t => {
  const databasePath = temporaryDatabasePath(t);
  const db = openDatabase({ databasePath });
  const linkPath = path.join(path.dirname(databasePath), 'link.sqlite');
  symlinkSync(databasePath, linkPath);
  const linked = openDatabase({ databasePath: linkPath });
  const Database = loadBetterSqlite3();
  const probe = new Database(`${databasePath}.migrate-lock`, { timeout: 0 });
  try {
    assert.throws(
      () =>
        withMigrationLock(linked, () => {
          assert.throws(() => probe.exec('BEGIN EXCLUSIVE'), { code: 'SQLITE_BUSY' });
          throw new Error('migration failed');
        }),
      /migration failed/
    );
    assert.equal(existsSync(`${linkPath}.migrate-lock`), false);
    assert.equal(
      withMigrationLock(db, () => 'released'),
      'released'
    );
  } finally {
    probe.close();
    linked.close();
    db.close();
  }
});
