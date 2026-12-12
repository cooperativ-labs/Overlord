import { readDeliveryReportFromPayload } from '@overlord/contract/delivery-report';
import {
  createPostgresClient,
  createSqliteClient,
  type DatabaseClient,
  deriveMissionItems,
  INSERT_MISSION_ITEM_SQL,
  insertMissionItemParams,
  migratePostgres,
  openInMemoryDatabase,
  SUPERSEDED_ITEM_PREDICATE_SQL,
  supersedeMissionItemsSql
} from '@overlord/database';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type * as DbModule from './db.ts';
import { WORKSPACE_BUCKET_KEYS } from './storage-buckets.ts';

/** Legacy ambient workspace reads for integration tests only. */
export function createTestWorkspaceContext(dbModule: typeof DbModule) {
  const getActiveWorkspace = () => {
    const workspace = dbModule.buildWebappServiceContext().workspace;
    const row = dbModule.db
      .prepare('SELECT kind FROM workspaces WHERE id = ?')
      .get(workspace.id) as { kind: string } | undefined;
    return { ...workspace, kind: row?.kind ?? 'local' };
  };
  const WORKSPACE = {
    get id() {
      return getActiveWorkspace().id;
    },
    get slug() {
      return getActiveWorkspace().slug;
    },
    get name() {
      return getActiveWorkspace().name;
    },
    get kind() {
      return getActiveWorkspace().kind;
    }
  };
  return {
    WORKSPACE,
    getActiveWorkspace,
    getActiveWorkspaceId: () => getActiveWorkspace().id,
    getActiveWorkspaceIdOrNull: () => {
      try {
        return getActiveWorkspace().id;
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith('No active workspace for this request:')
        )
          return null;
        throw error;
      }
    },
    getDefaultActorWorkspaceUserId: () => dbModule.getActorWorkspaceUserId()
  };
}

/**
 * Stable organization id every test bootstrap helper below creates (idempotently)
 * alongside its default `workspaceId`. Exported so test files that call
 * `createWorkspace`/`createOrganizationOnboarding` directly (rather than only
 * seeding rows) can pass a real, existing `organizationId`.
 *
 * Historically these helpers assumed the migration-seeded `local-workspace` row
 * already existed; the organizations migration (coo:135) deletes that pristine
 * seed on a fresh install (Q10 — fresh instances boot with zero orgs/workspaces),
 * so the row must be created here instead of assumed.
 */
export const DEFAULT_TEST_ORGANIZATION_ID = 'test-organization';

export function seedAuthenticatedOperator({
  db,
  organizationId = DEFAULT_TEST_ORGANIZATION_ID,
  workspaceId = 'local-workspace',
  profileId = 'operator-user',
  workspaceUserId = 'operator-workspace-user'
}: {
  db: Database.Database;
  organizationId?: string;
  workspaceId?: string;
  profileId?: string;
  workspaceUserId?: string;
}): string {
  const now = new Date().toISOString();

  db.prepare(
    `INSERT OR IGNORE INTO organizations (id, name, settings_json, created_at, updated_at, revision)
     VALUES (?, ?, '{}', ?, ?, 1)`
  ).run(organizationId, 'Test Organization', now, now);

  db.prepare(
    `INSERT OR IGNORE INTO workspaces (
       id, organization_id, slug, name, kind, settings_json, created_at, updated_at, revision
     ) VALUES (?, ?, ?, ?, 'local', '{}', ?, ?, 1)`
  ).run(workspaceId, organizationId, workspaceId, workspaceId, now, now);

  for (const bucketKey of WORKSPACE_BUCKET_KEYS) {
    db.prepare(
      `INSERT OR IGNORE INTO storage_buckets (
         id, workspace_id, bucket_key, storage_backend, base_url, local_path, settings_json,
         created_at, updated_at, revision
       ) VALUES (?, ?, ?, 'local_fs', NULL, 'database/.local/storage', '{}', ?, ?, 1)`
    ).run(`${workspaceId}-${bucketKey}`, workspaceId, bucketKey, now, now);
  }

  db.prepare(
    `INSERT OR IGNORE INTO "user" (
       "id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt"
     ) VALUES (?, ?, ?, 1, NULL, ?, ?)`
  ).run(profileId, profileId, `${profileId}@overlord.local`, now, now);

  db.prepare(
    `INSERT OR IGNORE INTO workspace_users (
       id, workspace_id, profile_id, member_key, status, metadata_json,
       created_at, updated_at, revision
     ) VALUES (?, ?, ?, ?, 'active', '{}', ?, ?, 1)`
  ).run(workspaceUserId, workspaceId, profileId, `auth:${profileId}`, now, now);

  db.prepare(
    `INSERT OR IGNORE INTO role_assignments (
       id, workspace_id, workspace_user_id, role_key, resource_type, resource_id,
       assigned_by_workspace_user_id, created_at, updated_at, revision
     ) VALUES (?, ?, ?, 'ADMIN', '', '', ?, ?, ?, 1)`
  ).run(`${workspaceUserId}-admin-role`, workspaceId, workspaceUserId, workspaceUserId, now, now);

  return workspaceUserId;
}

/** Seed an operator on any {@link DatabaseClient} (SQLite or Postgres). */
export async function seedAuthenticatedOperatorClient({
  client,
  organizationId = DEFAULT_TEST_ORGANIZATION_ID,
  workspaceId = 'local-workspace',
  profileId = 'operator-user',
  workspaceUserId = 'operator-workspace-user'
}: {
  client: DatabaseClient;
  organizationId?: string;
  workspaceId?: string;
  profileId?: string;
  workspaceUserId?: string;
}): Promise<string> {
  const now = new Date().toISOString();
  const email = `${profileId}@overlord.local`;
  const emailVerified = client.dialect === 'postgres' ? true : 1;

  const existingOrganization = await client.get<{ id: string }>(
    `SELECT id FROM organizations WHERE id = ?`,
    [organizationId]
  );
  if (!existingOrganization) {
    await client.run(
      `INSERT INTO organizations (id, name, settings_json, created_at, updated_at, revision)
       VALUES (?, ?, '{}', ?, ?, 1)`,
      [organizationId, 'Test Organization', now, now]
    );
  }

  const existingWorkspace = await client.get<{ id: string }>(
    `SELECT id FROM workspaces WHERE id = ?`,
    [workspaceId]
  );
  if (!existingWorkspace) {
    await client.run(
      `INSERT INTO workspaces (
         id, organization_id, slug, name, kind, settings_json, created_at, updated_at, revision
       ) VALUES (?, ?, ?, ?, 'local', '{}', ?, ?, 1)`,
      [workspaceId, organizationId, workspaceId, workspaceId, now, now]
    );
    for (const bucketKey of WORKSPACE_BUCKET_KEYS) {
      await client.run(
        `INSERT INTO storage_buckets (
           id, workspace_id, bucket_key, storage_backend, base_url, local_path, settings_json,
           created_at, updated_at, revision
         ) VALUES (?, ?, ?, 'local_fs', NULL, 'database/.local/storage', '{}', ?, ?, 1)`,
        [`${workspaceId}-${bucketKey}`, workspaceId, bucketKey, now, now]
      );
    }
  }

  const existingUser = await client.get<{ id: string }>(`SELECT id FROM "user" WHERE id = ?`, [
    profileId
  ]);
  if (!existingUser) {
    await client.run(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt")
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      [profileId, profileId, email, emailVerified, now, now]
    );
  }

  const existingMember = await client.get<{ id: string }>(
    `SELECT id FROM workspace_users WHERE id = ?`,
    [workspaceUserId]
  );
  if (!existingMember) {
    await client.run(
      `INSERT INTO workspace_users (
         id, workspace_id, profile_id, member_key, status, metadata_json,
         created_at, updated_at, revision
       ) VALUES (?, ?, ?, ?, 'active', '{}', ?, ?, 1)`,
      [workspaceUserId, workspaceId, profileId, `auth:${profileId}`, now, now]
    );
  }

  const roleId = `${workspaceUserId}-admin-role`;
  const existingRole = await client.get<{ id: string }>(
    `SELECT id FROM role_assignments WHERE id = ?`,
    [roleId]
  );
  if (!existingRole) {
    await client.run(
      `INSERT INTO role_assignments (
         id, workspace_id, workspace_user_id, role_key, resource_type, resource_id,
         assigned_by_workspace_user_id, created_at, updated_at, revision
       ) VALUES (?, ?, ?, 'ADMIN', '', '', ?, ?, ?, 1)`,
      [roleId, workspaceId, workspaceUserId, workspaceUserId, now, now]
    );
  }

  return workspaceUserId;
}

/**
 * Point the webapp server modules at an already-migrated {@link DatabaseClient}
 * and seed an ADMIN operator for workspace mutations.
 */
export async function bindWebappDatabaseClient({
  client,
  organizationId = DEFAULT_TEST_ORGANIZATION_ID,
  workspaceId = 'local-workspace',
  profileId = 'operator-user',
  workspaceUserId = 'operator-workspace-user'
}: {
  client: DatabaseClient;
  organizationId?: string;
  workspaceId?: string;
  profileId?: string;
  workspaceUserId?: string;
}): Promise<string> {
  const operatorWorkspaceUserId = await seedAuthenticatedOperatorClient({
    client,
    organizationId,
    workspaceId,
    profileId,
    workspaceUserId
  });

  const dbModule = await import('./db.ts');
  // The workspace/organization rows above are seeded *before* this, so the
  // client-bind's active-workspace refresh (which picks the oldest live
  // workspace) already finds a real row — see the ordering note on
  // `bootstrapIntegrationTestDb` below, which must instead re-refresh after
  // seeding since `initDatabase()` there runs first, against an empty DB.
  await dbModule.bindDatabaseClient(client);
  dbModule.setActiveWorkspaceUser(operatorWorkspaceUserId);
  return operatorWorkspaceUserId;
}

/** Bootstrap a fresh SQLite integration DB with migrations and an ADMIN operator. */
export async function bootstrapIntegrationTestDb({
  sqlitePath,
  organizationId = DEFAULT_TEST_ORGANIZATION_ID,
  workspaceId = 'local-workspace'
}: {
  sqlitePath: string;
  organizationId?: string;
  workspaceId?: string;
}): Promise<{
  db: Database.Database;
  operatorWorkspaceUserId: string;
  setActiveWorkspaceUser: (workspaceUserId: string) => void;
  WORKSPACE: { id: string; slug: string; name: string; kind: string };
}> {
  process.env.OVERLORD_SQLITE_PATH = sqlitePath;
  const dbModule = await import('./db.ts');
  // `initDatabase()` runs its active-workspace refresh against a still-empty
  // (zero-workspace, Q10) database here, before the seed below creates one —
  // unlike `bindWebappDatabaseClient`, which seeds first. Re-point the
  // process-wide default workspace explicitly afterward rather than relying
  // on that refresh.
  await dbModule.initDatabase();
  const operatorWorkspaceUserId = seedAuthenticatedOperator({
    db: dbModule.db,
    organizationId,
    workspaceId
  });
  await dbModule.setActiveWorkspace(workspaceId);
  dbModule.setActiveWorkspaceUser(operatorWorkspaceUserId);
  return {
    db: dbModule.db,
    operatorWorkspaceUserId,
    setActiveWorkspaceUser: dbModule.setActiveWorkspaceUser,
    WORKSPACE: createTestWorkspaceContext(dbModule).WORKSPACE
  };
}

/** Create an isolated SQLite file and bootstrap the usual integration operator. */
export async function createIntegrationTestDb(
  prefix: string,
  options: { organizationId?: string; workspaceId?: string; filename?: string } = {}
) {
  const tempDir = mkdtempSync(path.join(tmpdir(), prefix));
  const sqlitePath = path.join(tempDir, options.filename ?? 'webapp.sqlite');
  const bootstrap = await bootstrapIntegrationTestDb({
    sqlitePath,
    organizationId: options.organizationId,
    workspaceId: options.workspaceId
  });
  return { ...bootstrap, tempDir, sqlitePath };
}

export type ConformanceAdapter = 'sqlite' | 'postgres';

/** The editions a conformance battery runs on: SQLite always, Postgres when `TEST_DATABASE_URL` is set. */
export function conformanceAdapters(): ConformanceAdapter[] {
  return process.env.TEST_DATABASE_URL ? ['sqlite', 'postgres'] : ['sqlite'];
}

/** Minimal adapter-neutral identities; callers keep domain-specific roles and projects. */
export async function seedConformanceIdentities(
  db: DatabaseClient,
  input: {
    stamp: string;
    profiles: { id: string; name?: string; email?: string }[];
    workspaces?: {
      id: string;
      name?: string;
      organizationId: string;
      organizationName?: string;
      members: { id: string; profileId: string; memberKey?: string }[];
    }[];
  }
) {
  const { stamp, profiles, workspaces = [] } = input;
  const bool = db.dialect === 'sqlite' ? '0' : 'FALSE';
  for (const profile of profiles)
    await db.run(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ${bool}, ?, ?)`,
      [
        profile.id,
        profile.name ?? profile.id,
        profile.email ?? `${profile.id}@test.invalid`,
        stamp,
        stamp
      ]
    );
  const organizations = new Set<string>();
  for (const workspace of workspaces) {
    if (!organizations.has(workspace.organizationId)) {
      await db.run(
        'INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)',
        [
          workspace.organizationId,
          workspace.organizationName ?? workspace.organizationId,
          stamp,
          stamp
        ]
      );
      organizations.add(workspace.organizationId);
    }
    await db.run(
      "INSERT INTO workspaces (id, organization_id, slug, name, kind, created_at, updated_at) VALUES (?, ?, ?, ?, 'hosted', ?, ?)",
      [
        workspace.id,
        workspace.organizationId,
        workspace.id,
        workspace.name ?? workspace.id,
        stamp,
        stamp
      ]
    );
    for (const member of workspace.members)
      await db.run(
        "INSERT INTO workspace_users (id, workspace_id, profile_id, member_key, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
        [
          member.id,
          workspace.id,
          member.profileId,
          member.memberKey ?? member.profileId,
          stamp,
          stamp
        ]
      );
  }
}

/**
 * A fully migrated, isolated database for one conformance test.
 *
 * SQLite is a fresh in-memory database. Postgres is a random schema on
 * `TEST_DATABASE_URL`: one session connection owns the schema's lifetime, and a
 * bounded pool pinned to it with `search_path` serves the client. `cleanup()`
 * closes the client and drops the schema.
 */
export async function createConformanceDatabase(
  adapter: ConformanceAdapter,
  prefix: string,
  options: Parameters<typeof migratePostgres>[1] = {}
): Promise<{ db: DatabaseClient; cleanup: () => Promise<void> }> {
  if (adapter === 'sqlite') {
    const raw = openInMemoryDatabase();
    return {
      db: createSqliteClient(raw),
      cleanup: async () => {
        raw.close();
      }
    };
  }
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) throw new Error('TEST_DATABASE_URL is required for the postgres adapter');
  if (!/^[a-z_][a-z0-9_]{0,29}$/.test(prefix)) {
    throw new Error(`Conformance schema prefix must be a short lowercase identifier: ${prefix}`);
  }
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, max: 1 });
  const session = await pool.connect();
  const schema = `${prefix}_${randomUUID().replaceAll('-', '')}`;
  await session.query(`CREATE SCHEMA ${schema}`);
  const scoped = new pg.Pool({ connectionString, options: `-c search_path=${schema}`, max: 6 });
  const db = createPostgresClient(scoped, { ownsPool: true });
  const cleanup = async () => {
    await db.close();
    await session.query(`DROP SCHEMA ${schema} CASCADE`);
    session.release();
    await pool.end();
  };
  try {
    await migratePostgres(db, options);
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { db, cleanup };
}

/** Insert a delivery with one consistent set of defaults across backend tests. */
export function seedDelivery(
  db: Database.Database,
  {
    id = randomUUID(),
    workspaceId,
    projectId,
    missionId,
    objectiveId,
    summary,
    payload = {},
    deliveredAt = new Date().toISOString(),
    deliveredByWorkspaceUserId = null
  }: {
    id?: string;
    workspaceId: string;
    projectId: string;
    missionId: string;
    objectiveId: string;
    summary: string;
    payload?: unknown;
    deliveredAt?: string;
    deliveredByWorkspaceUserId?: string | null;
  }
): string {
  db.prepare(
    `INSERT INTO deliveries (
       id, workspace_id, project_id, mission_id, objective_id, session_id,
       summary, payload_json, verification_summary, follow_up_notes,
       delivered_at, delivered_by_workspace_user_id, created_at, updated_at, revision
     ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?, ?, ?, ?, 1)`
  ).run(
    id,
    workspaceId,
    projectId,
    missionId,
    objectiveId,
    summary,
    JSON.stringify(payload),
    deliveredAt,
    deliveredByWorkspaceUserId,
    deliveredAt,
    deliveredAt
  );
  syncSeededMissionItems(db, id);
  return id;
}

/**
 * Brings a seeded delivery's `mission_items` rows in line with its stored
 * report, as the live write path does (`insertDeliveryMissionItems` at
 * delivery, `reconcileDeliveryMissionItems` when a presentation is saved): new
 * items are inserted `open`, `open` rows the presentation no longer lists are
 * deleted, and the supersede rules run. Call it again after a test rewrites a
 * seeded delivery's payload. Writes no `entity_changes`.
 */
export function syncSeededMissionItems(db: Database.Database, deliveryId: string): void {
  const row = db
    .prepare(
      `SELECT id, workspace_id, project_id, mission_id, objective_id, delivered_at, summary,
              payload_json
         FROM deliveries WHERE id = ?`
    )
    .get(deliveryId) as
    | {
        id: string;
        workspace_id: string;
        project_id: string;
        mission_id: string;
        objective_id: string;
        delivered_at: string;
        summary: string;
        payload_json: string;
      }
    | undefined;
  if (!row) return;
  const now = new Date().toISOString();
  const items = deriveMissionItems(readDeliveryReportFromPayload(row.payload_json, row.summary));
  const keys = new Set(items.map(item => `${item.kind}:${item.itemRef}`));
  db.transaction(() => {
    const existing = db
      .prepare(
        `SELECT id, kind, item_ref FROM mission_items WHERE delivery_id = ? AND status = 'open'`
      )
      .all(deliveryId) as Array<{ id: string; kind: string; item_ref: string }>;
    for (const stale of existing) {
      if (!keys.has(`${stale.kind}:${stale.item_ref}`)) {
        db.prepare(`DELETE FROM mission_items WHERE id = ?`).run(stale.id);
      }
    }
    const insert = db.prepare(INSERT_MISSION_ITEM_SQL);
    for (const item of items) {
      insert.run(
        ...insertMissionItemParams({
          id: randomUUID(),
          delivery: {
            id: row.id,
            workspaceId: row.workspace_id,
            projectId: row.project_id,
            missionId: row.mission_id,
            objectiveId: row.objective_id,
            deliveredAt: row.delivered_at
          },
          item,
          now
        })
      );
    }
    db.prepare(
      supersedeMissionItemsSql(
        `${SUPERSEDED_ITEM_PREDICATE_SQL} AND mission_items.objective_id = ?`
      )
    ).run(now, row.objective_id);
  })();
}
