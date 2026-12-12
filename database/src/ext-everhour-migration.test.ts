import assert from 'node:assert/strict';
import test from 'node:test';

import {
  loadBetterSqlite3,
  migrateDatabase,
  type OverlordDatabase,
  SCHEMA_CONTRACT_VERSION
} from './index.js';

const EXT_EVERHOUR_MIGRATION_VERSION = '20260706000000';
const NEXT_MIGRATION_VERSION = '20260707173400';

function seedLegacyEverhourRows(db: OverlordDatabase): {
  workspaceId: string;
  projectId: string;
} {
  const now = '2026-07-06T12:00:00.000Z';
  const organizationId = 'legacy-org';
  const workspaceId = 'legacy-workspace';
  const projectId = 'legacy-project';

  db.prepare(
    `INSERT INTO organizations (id, name, settings_json, created_at, updated_at, revision)
     VALUES (?, ?, '{}', ?, ?, 1)`
  ).run(organizationId, 'Legacy Org', now, now);

  db.prepare(
    `INSERT INTO workspaces (
       id, organization_id, slug, name, kind, settings_json, created_at, updated_at, revision
     ) VALUES (?, ?, ?, ?, 'local', ?, ?, ?, 1)`
  ).run(
    workspaceId,
    organizationId,
    workspaceId,
    workspaceId,
    JSON.stringify({ everhourApiKey: 'legacy-api-key' }),
    now,
    now
  );

  db.prepare(
    `INSERT INTO projects (
       id, workspace_id, slug, name, status, settings_json, position, created_at, updated_at, revision
     ) VALUES (?, ?, ?, ?, 'active', ?, 1, ?, ?, 1)`
  ).run(
    projectId,
    workspaceId,
    'legacy-project',
    'Legacy Project',
    JSON.stringify({
      'overlord.everhourProjectId': 'ev:legacy-project',
      'overlord.everhourProjectName': 'Legacy Everhour Project',
      'overlord.everhourSectionId': '42'
    }),
    now,
    now
  );

  return { workspaceId, projectId };
}

test('ext_everhour migration backfills legacy settings and records ext:everhour', () => {
  const Database = loadBetterSqlite3();
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');

  try {
    migrateDatabase(db, { stopBeforeVersion: EXT_EVERHOUR_MIGRATION_VERSION });
    const { workspaceId, projectId } = seedLegacyEverhourRows(db);
    migrateDatabase(db, { stopBeforeVersion: NEXT_MIGRATION_VERSION });

    const connection = db
      .prepare(
        `SELECT api_key_secret FROM ext_everhour_workspace_connections
         WHERE workspace_id = ? AND deleted_at IS NULL`
      )
      .get(workspaceId) as { api_key_secret: string };
    assert.equal(connection.api_key_secret, 'legacy-api-key');

    const projectLink = db
      .prepare(
        `SELECT everhour_project_id, everhour_project_name, everhour_section_id
           FROM ext_everhour_project_links
          WHERE project_id = ? AND deleted_at IS NULL`
      )
      .get(projectId) as {
      everhour_project_id: string;
      everhour_project_name: string;
      everhour_section_id: string;
    };
    assert.equal(projectLink.everhour_project_id, 'ev:legacy-project');
    assert.equal(projectLink.everhour_project_name, 'Legacy Everhour Project');
    assert.equal(projectLink.everhour_section_id, '42');

    const ledger = db
      .prepare(
        `SELECT component FROM schema_migrations
         WHERE adapter = 'sqlite' AND version = '20260706000000'`
      )
      .get() as { component: string };
    assert.equal(ledger.component, 'ext:everhour');
  } finally {
    db.close();
  }
});

test('ext_everhour migration applies cleanly on fresh installs without legacy mission column', () => {
  const Database = loadBetterSqlite3();
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');

  try {
    migrateDatabase(db, { stopBeforeVersion: NEXT_MIGRATION_VERSION });

    const missionColumns = db.prepare(`PRAGMA table_info(missions)`).all() as Array<{
      name: string;
    }>;
    assert.equal(
      missionColumns.some(column => column.name === 'everhour_task_id'),
      false
    );

    const tables = db
      .prepare(
        `SELECT name FROM sqlite_schema
         WHERE type = 'table' AND name LIKE 'ext_everhour_%'
         ORDER BY name`
      )
      .all() as Array<{ name: string }>;
    assert.deepEqual(
      tables.map(table => table.name),
      [
        'ext_everhour_mission_links',
        'ext_everhour_project_links',
        'ext_everhour_workspace_connections'
      ]
    );
  } finally {
    db.close();
  }
});

test('migrateDatabase prunes retired migration ledger versions', () => {
  const Database = loadBetterSqlite3();
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');

  try {
    migrateDatabase(db);
    db.prepare(
      `INSERT INTO schema_migrations (
         version, adapter, component, contract_version, checksum, applied_at
       ) VALUES (?, 'sqlite', 'core', ?, 'retired', ?)`
    ).run('20260625000000', SCHEMA_CONTRACT_VERSION, new Date().toISOString());

    migrateDatabase(db);

    const retired = db
      .prepare(
        `SELECT 1 FROM schema_migrations
         WHERE adapter = 'sqlite' AND version = '20260625000000'`
      )
      .get();
    assert.equal(retired, undefined);
  } finally {
    db.close();
  }
});
