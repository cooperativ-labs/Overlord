import { type BetterSqlite3Database, loadBetterSqlite3 } from './better-sqlite3-loader.js';

const LOCK_SUFFIX = '.migrate-lock';

/**
 * How long a process waits for another one to finish migrating. A crashed
 * holder releases the lock at once, so only a live migration uses this time.
 */
const LOCK_WAIT_MS = 5 * 60 * 1000;

/**
 * Run `migrate` while no other process migrates the same database file.
 *
 * The lock is an exclusive transaction on an empty SQLite file next to the
 * database. It cannot be a transaction on the database itself, because some
 * migrations run their own transactions and `foreign_keys` cannot change inside
 * one. The operating system drops the lock when its holder exits or crashes, so
 * there is no stale state to detect. The file must stay in place: deleting it
 * would let a waiter and a newcomer lock two different files.
 */
export function withMigrationLock<T>(db: BetterSqlite3Database, migrate: () => T): T {
  // SQLite reports the absolute path with symlinks resolved, so every process
  // derives the same lock path. It is empty for in-memory databases.
  const main = (db.pragma('database_list') as Array<{ name: string; file: string | null }>).find(
    database => database.name === 'main'
  );
  if (!main?.file) return migrate();

  const lockPath = `${main.file}${LOCK_SUFFIX}`;
  const Database = loadBetterSqlite3();
  const lock = new Database(lockPath, { timeout: LOCK_WAIT_MS });
  try {
    try {
      lock.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      if (error instanceof Database.SqliteError && error.code.startsWith('SQLITE_BUSY')) {
        throw new Error(
          `Another process is still migrating ${main.file} after ` +
            `${LOCK_WAIT_MS / 1000} seconds (lock file ${lockPath}).`,
          { cause: error }
        );
      }
      throw error;
    }
    return migrate();
  } finally {
    // Closing rolls back the empty transaction, which releases the lock.
    lock.close();
  }
}
