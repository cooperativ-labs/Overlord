import type { BetterSqlite3Database } from './better-sqlite3-loader.js';
import type { DatabaseClient } from './client.js';
import {
  finalizeMissionItemsPostgres,
  finalizeMissionItemsSqlite,
  isMissionItemsMigration
} from './mission-items-migration-runtime.js';
import {
  finalizeNextStatusTypeSqlite,
  isNextStatusTypeMigration
} from './next-status-type-migration-runtime.js';
import {
  finalizeObjectivesDisplayKeyPostgres,
  finalizeObjectivesDisplayKeySqlite,
  isObjectivesDisplayKeyMigration
} from './objective-display-key-migration-runtime.js';
import {
  finalizeProjectResourcesResourceKeySqlite,
  isProjectResourcesResourceKeyMigration
} from './project-resources-resource-key-migration-runtime.js';
import {
  finalizeProjectStatusesPostgres,
  finalizeProjectStatusesSqlite,
  isProjectStatusesMigration
} from './project-statuses-migration-runtime.js';

type MigrationIdentity = { version: string; component: string };

type MigrationFinalizer = {
  matches: (migration: MigrationIdentity) => boolean;
  sqlite: (db: BetterSqlite3Database) => void;
  postgres?: (client: DatabaseClient) => Promise<void>;
};

const finalizers: readonly MigrationFinalizer[] = [
  {
    matches: isProjectResourcesResourceKeyMigration,
    sqlite: finalizeProjectResourcesResourceKeySqlite
  },
  {
    matches: isObjectivesDisplayKeyMigration,
    sqlite: finalizeObjectivesDisplayKeySqlite,
    postgres: finalizeObjectivesDisplayKeyPostgres
  },
  {
    matches: isProjectStatusesMigration,
    sqlite: finalizeProjectStatusesSqlite,
    postgres: finalizeProjectStatusesPostgres
  },
  {
    matches: isNextStatusTypeMigration,
    sqlite: finalizeNextStatusTypeSqlite
  },
  {
    matches: isMissionItemsMigration,
    sqlite: finalizeMissionItemsSqlite,
    postgres: finalizeMissionItemsPostgres
  }
];

// Both runners call these hooks after the SQL succeeds and before recording the ledger row.
export function finalizeMigrationSqlite(
  db: BetterSqlite3Database,
  migration: MigrationIdentity
): void {
  finalizers.find(finalizer => finalizer.matches(migration))?.sqlite(db);
}

export async function finalizeMigrationPostgres(
  client: DatabaseClient,
  migration: MigrationIdentity
): Promise<void> {
  await finalizers.find(finalizer => finalizer.matches(migration))?.postgres?.(client);
}
