import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { type BetterSqlite3Database, loadBetterSqlite3 } from './better-sqlite3-loader.js';
import { SCHEMA_CONTRACT_VERSION } from './constants.js';
import { resolveGlobalDatabasePath } from './local-paths.js';
import {
  MIGRATION_FILE_PATTERN,
  migrationChecksum,
  migrationComponent
} from './migration-files.js';
import { finalizeMigrationSqlite } from './migration-finalizers.js';
import {
  knownMigrationVersions,
  pruneObsoleteMigrationLedgerSqlite,
  resolveAppliedMigrationSqlite
} from './migration-ledger.js';
import { withMigrationLock } from './migration-lock.js';
import {
  applyLegacyCredentialRetirementSqlite,
  RETIRE_LEGACY_CREDENTIALS_VERSION,
  retireLegacyCredentialsSqlite
} from './retire-legacy-credentials.js';

export type OverlordDatabase = BetterSqlite3Database;

/**
 * What {@link migrateDatabase} did with one migration file: `applied`,
 * `applied-pending` (ran before the `schema_migrations` ledger existed; its
 * ledger row is written once a later file creates the ledger), or `skipped`
 * (already recorded with a matching checksum).
 */
export type MigrationOutcome = 'applied' | 'applied-pending' | 'skipped';

/**
 * The SQLite migrations ship inside this package (`@overlord/database`) and are
 * resolved relative to this module, so the lookup works identically when run
 * from TypeScript source, from the compiled `dist/`, or from a copy bundled into
 * the CLI tarball — no repo-root heuristics required.
 */
function migrationsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'sqlite', 'migrations');
}

function loadMigrationSql(fileName: string): {
  version: string;
  component: string;
  sql: string;
  checksum: string;
} {
  const version = fileName.split('_', 1)[0] ?? fileName;
  const filePath = path.join(migrationsDir(), fileName);
  const sql = readFileSync(filePath, 'utf8');
  return {
    version,
    component: migrationComponent(fileName),
    sql,
    checksum: migrationChecksum(sql)
  };
}

export function listSqliteMigrationFiles(): string[] {
  return readdirSync(migrationsDir())
    .filter(fileName => MIGRATION_FILE_PATTERN.test(fileName))
    .sort((left, right) => left.localeCompare(right));
}

function applyMigration(
  db: OverlordDatabase,
  migration: ReturnType<typeof loadMigrationSql>,
  inRetirementTransaction = false
): 'applied' | 'skipped' {
  const applied = resolveAppliedMigrationSqlite({ db, migration });

  if (applied) {
    if (applied.checksum !== migration.checksum) {
      throw new Error(
        `Migration ${migration.version} checksum mismatch ` +
          `(stored ${applied.checksum}, file ${migration.checksum}).`
      );
    }
    return 'skipped';
  }

  if (migration.version === RETIRE_LEGACY_CREDENTIALS_VERSION && !inRetirementTransaction)
    return applyLegacyCredentialRetirementSqlite(db, () => applyMigration(db, migration, true));
  if (inRetirementTransaction) retireLegacyCredentialsSqlite(db, migration.sql);
  else executeMigrationSql(db, migration.sql);
  finalizeMigrationSqlite(db, migration);
  db.prepare(
    `INSERT INTO schema_migrations (version, adapter, component, contract_version, checksum, applied_at)
     VALUES (?, 'sqlite', ?, ?, ?, ?)`
  ).run(
    migration.version,
    migration.component,
    SCHEMA_CONTRACT_VERSION,
    migration.checksum,
    new Date().toISOString()
  );
  return 'applied';
}

/** A failed table rebuild must not leave its transaction or FK override active. */
function executeMigrationSql(db: OverlordDatabase, sql: string): void {
  const wasInTransaction = db.inTransaction;
  const foreignKeys = db.pragma('foreign_keys', { simple: true });
  try {
    db.exec(sql);
  } catch (error) {
    if (!wasInTransaction && db.inTransaction) db.exec('ROLLBACK');
    if (!wasInTransaction) db.pragma(`foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
    throw error;
  }
}

export function openDatabase({ databasePath }: { databasePath: string }): OverlordDatabase {
  mkdirSync(path.dirname(databasePath), { recursive: true });
  const Database = loadBetterSqlite3();
  const db = new Database(databasePath);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  try {
    db.pragma('journal_mode = WAL');
  } catch {
    db.pragma('journal_mode = DELETE');
  }
  return db;
}

interface MigrateDatabaseOptions {
  /**
   * Test-only: apply migrations strictly older than this version, so an
   * upgrade test can seed pre-migration data and then finish the run through
   * this same runner.
   */
  stopBeforeVersion?: string;
  /** Called once per migration file, in order, with what the runner did. */
  onMigration?: (fileName: string, outcome: MigrationOutcome) => void;
}

/**
 * Apply every pending migration. Processes that open the same file take turns:
 * a later one waits, then finds the ledger complete and applies nothing.
 */
export function migrateDatabase(db: OverlordDatabase, options: MigrateDatabaseOptions = {}): void {
  withMigrationLock(db, () => applyPendingMigrations(db, options));
}

/** Reads the ledger and writes to it, so the caller must hold the migration lock. */
function applyPendingMigrations(db: OverlordDatabase, options: MigrateDatabaseOptions): void {
  const allMigrationFiles = listSqliteMigrationFiles();
  const knownVersions = knownMigrationVersions(allMigrationFiles);
  const migrationFiles = allMigrationFiles.filter(
    fileName =>
      options.stopBeforeVersion === undefined ||
      (fileName.split('_', 1)[0] ?? fileName).localeCompare(options.stopBeforeVersion) < 0
  );
  const hasSchemaLedger = Boolean(
    db
      .prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'`)
      .get()
  );
  if (hasSchemaLedger) {
    pruneObsoleteMigrationLedgerSqlite({ db, knownVersions });
  }

  const pendingMigrationRecords: Array<ReturnType<typeof loadMigrationSql>> = [];
  for (const fileName of migrationFiles) {
    const migration = loadMigrationSql(fileName);
    const hasSchema = db
      .prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'`)
      .get();
    if (!hasSchema) {
      executeMigrationSql(db, migration.sql);
      const createdSchema = db
        .prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'`)
        .get();
      if (!createdSchema) {
        pendingMigrationRecords.push(migration);
        options.onMigration?.(fileName, 'applied-pending');
        continue;
      }
      for (const pending of [...pendingMigrationRecords, migration]) {
        db.prepare(
          `INSERT INTO schema_migrations (version, adapter, component, contract_version, checksum, applied_at)
           VALUES (?, 'sqlite', ?, ?, ?, ?)`
        ).run(
          pending.version,
          pending.component,
          SCHEMA_CONTRACT_VERSION,
          pending.checksum,
          new Date().toISOString()
        );
      }
      pendingMigrationRecords.length = 0;
      options.onMigration?.(fileName, 'applied');
      continue;
    }
    const outcome = applyMigration(db, migration);
    options.onMigration?.(fileName, outcome);
  }
}

export function openInMemoryDatabase(): OverlordDatabase {
  const Database = loadBetterSqlite3();
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrateDatabase(db);
  return db;
}

export function resolveDefaultDatabasePath(startDir = process.cwd()): string {
  const explicit = process.env.OVERLORD_SQLITE_PATH;
  if (explicit) {
    return path.isAbsolute(explicit) ? explicit : path.resolve(startDir, explicit);
  }
  return resolveGlobalDatabasePath();
}

/**
 * Convert any relative `local_path` values in `storage_buckets` to absolute
 * paths derived from the database file's directory. This makes local storage
 * follow the database regardless of where it lives — when `database_path` in
 * `overlord.toml` points to `~/.ovld/Overlord.sqlite`, storage lands at
 * `~/.ovld/storage/<bucket_key>` instead of resolving relative to the repo.
 *
 * Idempotent: rows with an already-absolute `local_path` are skipped.
 */
export function fixupLocalStoragePaths(db: OverlordDatabase, databasePath: string): void {
  const storageDir = path.join(path.dirname(path.resolve(databasePath)), 'storage');

  const buckets = db
    .prepare(
      `SELECT id, bucket_key, local_path FROM storage_buckets
       WHERE storage_backend = 'local_fs' AND deleted_at IS NULL`
    )
    .all() as Array<{ id: string; bucket_key: string; local_path: string | null }>;

  const update = db.prepare(
    `UPDATE storage_buckets SET local_path = ?, updated_at = ? WHERE id = ?`
  );

  const now = new Date().toISOString();
  for (const bucket of buckets) {
    if (!bucket.local_path || path.isAbsolute(bucket.local_path)) continue;
    update.run(path.join(storageDir, bucket.bucket_key), now, bucket.id);
  }
}
