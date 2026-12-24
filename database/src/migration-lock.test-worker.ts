import { writeSync } from 'node:fs';

import { migrateDatabase, openDatabase } from './connection.js';
import { withMigrationLock } from './migration-lock.js';

/**
 * Child process for `migration-lock.test.ts`. It reports `ready`, waits for a
 * line on stdin so that all workers start together, then opens the database and
 * either migrates it or takes the lock and never returns.
 */
const [mode, databasePath] = process.argv.slice(2);
if (!databasePath) throw new Error('usage: migration-lock.test-worker.ts <mode> <database path>');

writeSync(1, 'ready\n');
process.stdin.once('data', () => {
  process.stdin.destroy();
  const db = openDatabase({ databasePath });
  if (mode === 'hold') {
    withMigrationLock(db, () => {
      writeSync(1, 'locked\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    });
  }
  migrateDatabase(db);
  db.close();
});
