import type { BetterSqlite3Database } from './better-sqlite3-loader.js';
import type { DatabaseClient } from './client.js';

export function knownMigrationVersions(fileNames: string[]): Set<string> {
  return new Set(fileNames.map(fileName => fileName.split('_', 1)[0] ?? fileName));
}

export async function pruneObsoleteMigrationLedgerPostgres({
  client,
  knownVersions
}: {
  client: DatabaseClient;
  knownVersions: Set<string>;
}): Promise<void> {
  const rows = await client.all<{ version: string }>(
    `SELECT version FROM schema_migrations WHERE adapter = 'postgres'`
  );
  for (const row of rows) {
    if (knownVersions.has(row.version)) continue;
    await client.run(
      `DELETE FROM schema_migrations
        WHERE adapter = 'postgres' AND version = ?`,
      [row.version]
    );
  }
}

export function pruneObsoleteMigrationLedgerSqlite({
  db,
  knownVersions
}: {
  db: BetterSqlite3Database;
  knownVersions: Set<string>;
}): void {
  const rows = db
    .prepare(`SELECT version FROM schema_migrations WHERE adapter = 'sqlite'`)
    .all() as Array<{ version: string }>;
  for (const row of rows) {
    if (knownVersions.has(row.version)) continue;
    db.prepare(
      `DELETE FROM schema_migrations
        WHERE adapter = 'sqlite' AND version = ?`
    ).run(row.version);
  }
}

export async function resolveAppliedMigrationPostgres({
  client,
  migration
}: {
  client: DatabaseClient;
  migration: { version: string; component: string };
}): Promise<{ checksum: string } | undefined> {
  return client.get<{ checksum: string }>(
    `SELECT checksum FROM schema_migrations
      WHERE adapter = 'postgres' AND component = ? AND version = ?`,
    [migration.component, migration.version]
  );
}

export function resolveAppliedMigrationSqlite({
  db,
  migration
}: {
  db: BetterSqlite3Database;
  migration: { version: string; component: string };
}): { checksum: string } | undefined {
  return db
    .prepare(
      `SELECT checksum FROM schema_migrations
       WHERE adapter = 'sqlite' AND component = ? AND version = ?`
    )
    .get(migration.component, migration.version) as { checksum: string } | undefined;
}
