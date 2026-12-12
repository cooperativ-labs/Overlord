import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { DatabaseClient } from './client.js';
import { SCHEMA_CONTRACT_VERSION } from './constants.js';
import {
  MIGRATION_FILE_PATTERN,
  migrationChecksum,
  migrationComponent
} from './migration-files.js';
import { finalizeMigrationPostgres } from './migration-finalizers.js';
import {
  knownMigrationVersions,
  pruneObsoleteMigrationLedgerPostgres,
  resolveAppliedMigrationPostgres
} from './migration-ledger.js';
import {
  rethrowCredentialRetirementError,
  RETIRE_LEGACY_CREDENTIALS_VERSION,
  retireLegacyCredentialsPostgres
} from './retire-legacy-credentials.js';

/**
 * The PostgreSQL migrations ship inside this package (`@overlord/database`)
 * alongside the SQLite ones and are resolved relative to this module, so the
 * lookup works identically from TypeScript source or the compiled `dist/`.
 */
function postgresMigrationsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'postgres', 'migrations');
}

function loadMigrationSql(fileName: string): {
  version: string;
  component: string;
  sql: string;
  checksum: string;
} {
  // Match the SQLite convention (`connection.ts`): the version is the numeric
  // filename prefix, so the same logical migration shares a version across
  // adapters.
  const version = fileName.split('_', 1)[0] ?? fileName;
  const sql = readFileSync(path.join(postgresMigrationsDir(), fileName), 'utf8');
  return {
    version,
    component: migrationComponent(fileName),
    sql,
    checksum: migrationChecksum(sql)
  };
}

export function listPostgresMigrationFiles(): string[] {
  return readdirSync(postgresMigrationsDir())
    .filter(fileName => MIGRATION_FILE_PATTERN.test(fileName))
    .sort((left, right) => left.localeCompare(right));
}

async function schemaMigrationsExists(client: DatabaseClient): Promise<boolean> {
  const row = await client.get<{ present: string | null }>(
    `SELECT to_regclass('schema_migrations') AS present`
  );
  return Boolean(row?.present);
}

async function recordMigration(
  client: DatabaseClient,
  migration: ReturnType<typeof loadMigrationSql>
): Promise<void> {
  await client.run(
    `INSERT INTO schema_migrations (version, adapter, component, contract_version, checksum, applied_at)
     VALUES (?, 'postgres', ?, ?, ?, ?)`,
    [
      migration.version,
      migration.component,
      SCHEMA_CONTRACT_VERSION,
      migration.checksum,
      new Date().toISOString()
    ]
  );
}

/**
 * Apply the bundled PostgreSQL migrations against `client`, tracking applied
 * versions in `schema_migrations` (adapter `'postgres'`). Mirrors the SQLite
 * `migrateDatabase` semantics: idempotent (already-applied versions are skipped
 * after a checksum check), and it bootstraps the `schema_migrations` table —
 * created inside `002_initial_core.sql` — by buffering the migrations that run
 * before the table exists and recording them once it does.
 */
export async function migratePostgres(
  client: DatabaseClient,
  options: {
    /**
     * Test-only: apply migrations strictly older than this version, so an
     * upgrade test can seed pre-migration data and then finish the run through
     * this same runner.
     */
    stopBeforeVersion?: string;
  } = {}
): Promise<void> {
  if (client.dialect !== 'postgres') {
    throw new Error(`migratePostgres requires a postgres client, got '${client.dialect}'`);
  }

  const allMigrationFiles = listPostgresMigrationFiles();
  const knownVersions = knownMigrationVersions(allMigrationFiles);
  const migrationFiles = allMigrationFiles.filter(
    fileName =>
      options.stopBeforeVersion === undefined ||
      (fileName.split('_', 1)[0] ?? fileName).localeCompare(options.stopBeforeVersion) < 0
  );
  if (await schemaMigrationsExists(client)) {
    await pruneObsoleteMigrationLedgerPostgres({ client, knownVersions });
  }

  const pending: Array<ReturnType<typeof loadMigrationSql>> = [];
  for (const fileName of migrationFiles) {
    const migration = loadMigrationSql(fileName);

    if (!(await schemaMigrationsExists(client))) {
      await client.exec(migration.sql);
      await finalizeMigrationPostgres(client, migration);
      if (!(await schemaMigrationsExists(client))) {
        pending.push(migration);
        continue;
      }
      for (const buffered of [...pending, migration]) {
        await recordMigration(client, buffered);
      }
      pending.length = 0;
      continue;
    }

    const applied = await resolveAppliedMigrationPostgres({ client, migration });
    if (applied) {
      if (applied.checksum !== migration.checksum) {
        throw new Error(
          `Migration ${migration.version} checksum mismatch ` +
            `(stored ${applied.checksum}, file ${migration.checksum}).`
        );
      }
      continue;
    }

    if (migration.version === RETIRE_LEGACY_CREDENTIALS_VERSION) {
      await client
        .transaction(async tx => {
          await tx.exec('LOCK TABLE schema_migrations IN SHARE ROW EXCLUSIVE MODE');
          const concurrent = await resolveAppliedMigrationPostgres({ client: tx, migration });
          if (concurrent) {
            if (concurrent.checksum !== migration.checksum)
              throw new Error(`Migration ${migration.version} checksum mismatch.`);
            return;
          }
          await tx.exec(`LOCK TABLE account_connections, account_connection_authorizations,
          ext_everhour_user_connections, ext_github_user_connections, ext_github_user_oauth_states,
          ext_everhour_workspace_connections, ext_everhour_connection_attribution
          IN SHARE ROW EXCLUSIVE MODE`);
          await retireLegacyCredentialsPostgres(tx);
          await tx.exec(migration.sql);
          await recordMigration(tx, migration);
        })
        .catch(rethrowCredentialRetirementError);
      continue;
    }

    await client.exec(migration.sql);
    await finalizeMigrationPostgres(client, migration);
    await recordMigration(client, migration);
  }
}
