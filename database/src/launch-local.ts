import {
  migrateDatabase,
  type MigrationOutcome,
  openDatabase,
  type OverlordDatabase,
  resolveDefaultDatabasePath
} from './connection.js';

/**
 * Explain the common "native addon built for another platform" failure. Kept
 * here rather than in the shared loader because the remedy (reinstall
 * `node_modules`) only applies to a source checkout, not to the packaged CLI or
 * desktop app.
 */
function describeNativeModuleError(error: unknown): string | null {
  if (!(error instanceof Error)) {
    return null;
  }

  if ('code' in error && error.code === 'ERR_DLOPEN_FAILED') {
    return [
      'Failed to load `better-sqlite3` for the current runtime.',
      `Current runtime: ${process.platform}/${process.arch} on Node ${process.version}.`,
      'This usually means `node_modules` was installed on a different OS or CPU architecture and then reused here.',
      'Reinstall dependencies inside the same environment where you run Overlord.',
      'Suggested fix:',
      '  rm -rf node_modules',
      '  yarn install',
      'Then rerun `yarn db:start`.'
    ].join('\n');
  }

  return null;
}

function openLocalDatabase(databasePath: string): OverlordDatabase {
  try {
    return openDatabase({ databasePath });
  } catch (error) {
    const message = describeNativeModuleError(error);
    if (message) {
      throw new Error(message, { cause: error });
    }
    throw error;
  }
}

function main(): void {
  // `OVERLORD_SQLITE_PATH`, else the per-user global database
  // (`~/.ovld/Overlord.sqlite`) a globally installed `ovld` would use.
  const databasePath = resolveDefaultDatabasePath();
  const db = openLocalDatabase(databasePath);
  const results: string[] = [];

  try {
    migrateDatabase(db, {
      onMigration: (fileName: string, outcome: MigrationOutcome) => {
        results.push(`${fileName}: ${outcome}`);
      }
    });

    const tableCount = db
      .prepare(`SELECT count(*) AS count FROM sqlite_schema WHERE type = 'table'`)
      .get() as { count: number };

    console.log(`Local Overlord SQLite database is ready: ${databasePath}`);
    console.log(`Tables: ${tableCount.count}`);
    for (const result of results) {
      console.log(result);
    }
  } finally {
    db.close();
  }
}

main();
