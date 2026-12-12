import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { loadBetterSqlite3 } from './better-sqlite3-loader.js';
import { createPostgresClient, createSqliteClient, type DatabaseClient } from './client.js';
import { migrateDatabase } from './connection.js';
import { migratePostgres } from './migrate-postgres.js';

/**
 * Migration `20261211120000_workspace_resources` (coo:1478): every live project
 * resource registered before the migration receives its own, distinct
 * workspace resource; nothing is merged by label, key or path, and project
 * keys, sources and row revisions are untouched. Both editions run the same
 * seed and assertions (Postgres only when `TEST_DATABASE_URL` is set).
 */

const VERSION = '20261211120000';
const REPAIR_VERSION = '20261212120000';
const FILE = `${VERSION}_workspace_resources.sql`;
const read = (dialect: 'sqlite' | 'postgres') =>
  readFileSync(new URL(`../${dialect}/migrations/${FILE}`, import.meta.url), 'utf8');

const STAMP = '2026-11-01T00:00:00.000Z';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Seeded = {
  liveIds: string[];
  deletedId: string;
};

async function seedPreMigration(client: DatabaseClient): Promise<Seeded> {
  const truthy = client.dialect === 'postgres' ? true : 1;
  const falsy = client.dialect === 'postgres' ? false : 0;
  for (const workspaceId of ['ws-a', 'ws-b']) {
    await client.run(
      `INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
      [`${workspaceId}-org`, workspaceId, STAMP, STAMP]
    );
    await client.run(
      `INSERT INTO workspaces (id, organization_id, slug, name, kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'local', ?, ?)`,
      [workspaceId, `${workspaceId}-org`, workspaceId, workspaceId, STAMP, STAMP]
    );
  }
  const projects = [
    ['proj-a1', 'ws-a'],
    ['proj-a2', 'ws-a'],
    ['proj-b1', 'ws-b']
  ] as const;
  for (const [projectId, workspaceId] of projects) {
    await client.run(
      `INSERT INTO projects (id, workspace_id, slug, name, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      [projectId, workspaceId, projectId, projectId, STAMP, STAMP]
    );
  }
  // Same label, key and checkout path in two projects and two workspaces: the
  // backfill must still give each its own identity.
  const resources = [
    ['res-a1', 'ws-a', 'proj-a1', 'overlord', 'Overlord', truthy, null],
    ['res-a1-docs', 'ws-a', 'proj-a1', 'docs', null, falsy, null],
    ['res-a2', 'ws-a', 'proj-a2', 'overlord', 'Overlord', truthy, null],
    ['res-b1', 'ws-b', 'proj-b1', 'overlord', 'Overlord', truthy, null],
    ['res-a2-gone', 'ws-a', 'proj-a2', 'retired', 'Retired', falsy, STAMP]
  ] as const;
  for (const [id, workspaceId, projectId, key, label, isPrimary, deletedAt] of resources) {
    await client.run(
      `INSERT INTO project_resources
         (id, workspace_id, project_id, resource_key, label, is_primary, status,
          created_at, updated_at, deleted_at, revision)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 3)`,
      [id, workspaceId, projectId, key, label, isPrimary, STAMP, STAMP, deletedAt]
    );
    await client.run(
      `INSERT INTO project_resource_sources
         (id, workspace_id, project_id, resource_id, execution_target_id, source_kind,
          descriptor_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 'local_checkout', ?, ?, ?)`,
      [
        `${id}-source`,
        workspaceId,
        projectId,
        id,
        JSON.stringify({ path: '/work/overlord' }),
        STAMP,
        STAMP
      ]
    );
  }
  return { liveIds: ['res-a1', 'res-a1-docs', 'res-a2', 'res-b1'], deletedId: 'res-a2-gone' };
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

async function seedMissingLiveIdentity(client: DatabaseClient): Promise<void> {
  await client.run(
    `INSERT INTO project_resources
       (id, workspace_id, project_id, resource_key, status, created_at, updated_at, revision)
     VALUES ('res-legacy', 'ws-a', 'proj-a2', 'legacy', 'active', ?, ?, 3)`,
    [STAMP, STAMP]
  );
}

async function assertRepair(client: DatabaseClient, seeded: Seeded): Promise<void> {
  const rows = await client.all<{
    id: string;
    identity: string;
    identity_deleted_at: unknown;
    resource_deleted_at: unknown;
    revision: number;
    updated_at: unknown;
  }>(
    `SELECT pr.id, wr.id AS identity, wr.deleted_at AS identity_deleted_at,
             pr.deleted_at AS resource_deleted_at, pr.revision, pr.updated_at
        FROM project_resources pr
        JOIN workspace_resources wr ON wr.id = pr.workspace_resource_id
                                   AND wr.workspace_id = pr.workspace_id
       WHERE pr.id IN (?, ?)
       ORDER BY pr.id`,
    [seeded.deletedId, 'res-legacy']
  );
  assert.deepEqual(
    rows.map(row => row.id),
    [seeded.deletedId, 'res-legacy']
  );
  for (const row of rows) {
    assert.match(row.identity, UUID);
    assert.equal(row.identity_deleted_at === null, row.resource_deleted_at === null);
    assert.equal(Number(row.revision), 3);
    assert.equal(iso(row.updated_at), STAMP);
  }
  assert.notEqual(rows[0]!.identity, rows[1]!.identity);
  assert.equal(
    await client.get('SELECT id FROM project_resources WHERE workspace_resource_id IS NULL'),
    undefined
  );
}

async function assertBackfill(client: DatabaseClient, seeded: Seeded): Promise<void> {
  const rows = await client.all<{
    id: string;
    workspace_id: string;
    resource_key: string;
    label: string | null;
    workspace_resource_id: string | null;
    revision: number;
    updated_at: unknown;
  }>(
    `SELECT id, workspace_id, resource_key, label, workspace_resource_id, revision, updated_at
       FROM project_resources ORDER BY id`
  );
  const byId = new Map(rows.map(row => [row.id, row]));

  const identities = seeded.liveIds.map(id => byId.get(id)?.workspace_resource_id);
  for (const identity of identities) assert.match(String(identity), UUID);
  assert.equal(new Set(identities).size, seeded.liveIds.length, 'every live resource is distinct');
  assert.equal(
    byId.get(seeded.deletedId)?.workspace_resource_id,
    null,
    'tombstones keep no identity'
  );

  for (const id of seeded.liveIds) {
    const row = byId.get(id)!;
    assert.equal(Number(row.revision), 3, `${id} revision unchanged`);
    assert.equal(iso(row.updated_at), STAMP, `${id} updated_at unchanged`);
    const identity = await client.get<{ workspace_id: string; label: string | null }>(
      `SELECT workspace_id, label FROM workspace_resources WHERE id = ? AND deleted_at IS NULL`,
      [row.workspace_resource_id]
    );
    assert.equal(identity?.workspace_id, row.workspace_id, `${id} identity in its own workspace`);
    assert.equal(identity?.label, row.label ?? row.resource_key);
  }
  assert.equal(byId.get('res-a1')?.resource_key, 'overlord');
  const sources = await client.all<{ resource_id: string }>(
    `SELECT resource_id FROM project_resource_sources WHERE deleted_at IS NULL ORDER BY resource_id`
  );
  assert.equal(sources.length, 5, 'sources are untouched');

  const counts = await client.get<{ total: number }>(
    `SELECT COUNT(*) AS total FROM workspace_resources`
  );
  assert.equal(Number(counts?.total), seeded.liveIds.length);

  // A project resource can never point at another workspace's identity.
  const foreign = byId.get('res-b1')!.workspace_resource_id;
  await assert.rejects(
    client.run(`UPDATE project_resources SET workspace_resource_id = ? WHERE id = 'res-a1'`, [
      foreign
    ])
  );
  // One link per identity within a project.
  await assert.rejects(
    client.run(`UPDATE project_resources SET workspace_resource_id = ? WHERE id = 'res-a1-docs'`, [
      byId.get('res-a1')!.workspace_resource_id
    ])
  );
  // Two projects of one workspace may share an identity.
  await client.run(`UPDATE project_resources SET workspace_resource_id = ? WHERE id = 'res-a2'`, [
    byId.get('res-a1')!.workspace_resource_id
  ]);
  // A verified repository belongs to one live identity per workspace.
  await client.run(
    `UPDATE workspace_resources SET provider = 'github', provider_repository_id = '42' WHERE id = ?`,
    [byId.get('res-a1')!.workspace_resource_id]
  );
  await assert.rejects(
    client.run(
      `UPDATE workspace_resources SET provider = 'github', provider_repository_id = '42' WHERE id = ?`,
      [byId.get('res-a1-docs')!.workspace_resource_id]
    )
  );
  await client.run(
    `UPDATE workspace_resources SET provider = 'github', provider_repository_id = '42' WHERE id = ?`,
    [byId.get('res-b1')!.workspace_resource_id]
  );
  // Provider and repository ID are set together or not at all.
  await assert.rejects(
    client.run(`UPDATE workspace_resources SET provider = 'github' WHERE id = ?`, [
      byId.get('res-a1-docs')!.workspace_resource_id
    ])
  );
}

describe('workspace resources migration', () => {
  it('ships under the same name in both editions', () => {
    for (const dialect of ['sqlite', 'postgres'] as const) {
      const sql = read(dialect);
      assert.match(sql, /CREATE TABLE IF NOT EXISTS workspace_resources/);
      assert.match(sql, /workspace_resource_id/);
      assert.match(sql, /idx_project_resources_active_project_workspace_resource/);
      assert.match(sql, /idx_workspace_resources_active_provider_repository/);
    }
  });

  it('[sqlite] backfills distinct identities for live resources and tombstones', async () => {
    const Database = loadBetterSqlite3();
    const raw = new Database(':memory:');
    raw.pragma('foreign_keys = ON');
    migrateDatabase(raw, { stopBeforeVersion: VERSION });
    const client = createSqliteClient(raw);
    const seeded = await seedPreMigration(client);
    migrateDatabase(raw, { stopBeforeVersion: REPAIR_VERSION });
    await assertBackfill(client, seeded);
    await seedMissingLiveIdentity(client);
    migrateDatabase(raw);
    await assertRepair(client, seeded);
    // Re-running the runner is a no-op.
    migrateDatabase(raw);
    const total = await client.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM workspace_resources`
    );
    assert.equal(Number(total?.total), seeded.liveIds.length + 2);
    await client.close();
  });

  const connectionString = process.env.TEST_DATABASE_URL?.trim();
  it(
    '[postgres] backfills distinct identities for live resources and tombstones',
    { skip: !connectionString },
    async () => {
      const pg = await import('pg');
      const Pool = (pg.default ?? pg).Pool;
      const name = `ovld_wsres_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const admin = new Pool({ connectionString });
      await admin.query(`CREATE DATABASE ${name}`);
      const target = new URL(connectionString!);
      target.pathname = `/${name}`;
      const client = createPostgresClient(new Pool({ connectionString: target.toString() }), {
        ownsPool: true
      });
      try {
        await migratePostgres(client, { stopBeforeVersion: VERSION });
        const seeded = await seedPreMigration(client);
        await migratePostgres(client, { stopBeforeVersion: REPAIR_VERSION });
        await assertBackfill(client, seeded);
        await seedMissingLiveIdentity(client);
        await migratePostgres(client);
        await assertRepair(client, seeded);
      } finally {
        await client.close();
        await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
        await admin.end();
      }
    }
  );
});
