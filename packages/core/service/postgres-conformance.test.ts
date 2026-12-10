import {
  createPostgresSessionClient,
  createSqliteClient,
  type DatabaseClient,
  migratePostgres,
  openInMemoryDatabase,
  toPostgresPlaceholders
} from '@overlord/database';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, describe, it } from 'node:test';

import { seedMissionItemsFixture } from '../../../database/src/mission-items.test-fixture.ts';

import {
  ERASED_EVERHOUR_ACTOR,
  eraseEverhourActorEvidence,
  pruneChangeFeedBatch
} from './change-feed-retention.js';
import { listObjectiveFileChanges } from './changes.js';
import { createServiceContext } from './context.js';
import { buildDeliveryReport } from './delivery-report.js';
import { ServiceError } from './errors.js';
import { claimNextExecutionRequest, expireStaleExecutionRequests } from './execution-requests.js';
import { recordRunnerHeartbeat } from './execution-target-runners.js';
import { backendHostFingerprint, ensureCallerDeviceTarget } from './execution-targets.js';
import {
  applyMissionItemSupersedeRules,
  closeMissionItem,
  insertDeliveryMissionItems,
  listMissionItems,
  reconcileDeliveryMissionItems,
  restoreMissionItem
} from './mission-items.js';
import { createMissionWithObjectives, listObjectives } from './missions.js';
import {
  getProjectExecutionTargetSelection,
  listEligibleProjectExecutionTargets,
  resolveLaunchConfig
} from './project-execution-target.js';
import { createProject, findPrimaryProjectResource } from './projects.js';
import { attachSession, deliverSession, syncChanges } from './protocol.js';
import { claimNextQueuedRequest } from './queue-runtime.js';
import {
  blockRunQueueEntry,
  enqueueRunQueueEntry,
  holdRunQueueEntry,
  recordRunQueueDispatchFailure,
  resetWedgedLaunchingObjective,
  RUN_QUEUE_DISPATCH_JOB_TYPE
} from './run-queue.js';
import { seedServiceOperator } from './test-helpers.js';
import { generateSessionKey } from './util.js';

/**
 * Adapter conformance for the hosted-backend runtime path (mission `coo:5`,
 * objective "Make the backend Postgres-ready for Neon").
 *
 * The same battery runs against SQLite (always) and PostgreSQL (when
 * `TEST_DATABASE_URL` points at a reachable Postgres — e.g. a Neon branch on the
 * host/CI). It pins the concerns the cloud edition depends on: the
 * `entity_changes` feed, realtime/sync reads, protocol idempotency, atomic
 * execution-request queue claiming, stale-launch recovery, and service-layer
 * transaction atomicity — proving they behave identically on both adapters.
 */

const WORKSPACE_ID = 'local-workspace';
const ISO = (offsetMs = 0): string => new Date(Date.now() + offsetMs).toISOString();

// ---- Adapter factories ---------------------------------------------------

interface AdapterHandle {
  client: DatabaseClient;
  teardown: () => Promise<void>;
}
interface AdapterFactory {
  label: string;
  create: () => Promise<AdapterHandle>;
}

const sqliteFactory: AdapterFactory = {
  label: 'sqlite',
  create: async () => {
    const client = createSqliteClient(openInMemoryDatabase());
    await seedServiceOperator({ db: client, workspaceId: WORKSPACE_ID });
    return { client, teardown: () => client.close() };
  }
};

function postgresFactory(connectionString: string): AdapterFactory {
  return {
    label: 'postgres',
    create: async () => {
      const pg = await import('pg');
      const Pool = (pg.default ?? pg).Pool;
      const schema = `ovld_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

      // Each test runs in its own throwaway schema so migrations and rows never
      // collide with the shared Neon database (or with a parallel test).
      const admin = new Pool({ connectionString });
      await admin.query(`CREATE SCHEMA ${schema}`);

      // A single checked-out connection keeps search_path pinned for migrations
      // and DML. Pool round-robin ignores per-connection SET on Neon poolers.
      const scoped = new Pool({ connectionString });
      const session = await scoped.connect();
      // Isolate fully from the shared public schema — including to_regclass()
      // lookups inside migratePostgres.
      await session.query(`SET search_path TO ${schema}`);
      const client = createPostgresSessionClient(session);
      await migratePostgres(client);
      await seedServiceOperator({ db: client, workspaceId: WORKSPACE_ID });

      return {
        client,
        teardown: async () => {
          session.release();
          await scoped.end();
          await admin.query(`DROP SCHEMA ${schema} CASCADE`);
          await admin.end();
        }
      };
    }
  };
}

const adapters: AdapterFactory[] = [sqliteFactory];
if (process.env.TEST_DATABASE_URL) {
  adapters.push(postgresFactory(process.env.TEST_DATABASE_URL));
}

// ---- Portable seed helpers ----------------------------------------------

/**
 * Insert the minimal project → mission → objective graph (plus a device and a
 * local execution target) that an execution request references. Uses only the
 * required columns so the same SQL runs on both adapters; defaulted/nullable
 * columns are omitted. Returns the ids the queue tests need.
 */
async function seedGraph(client: DatabaseClient): Promise<{
  projectId: string;
  missionId: string;
  objectiveId: string;
  executionTargetId: string;
}> {
  const now = ISO();
  const projectId = `proj_${randomUUID()}`;
  const missionId = `mission_${randomUUID()}`;
  const objectiveId = `obj_${randomUUID()}`;
  const deviceId = `dev_${randomUUID()}`;
  const executionTargetId = `tgt_${randomUUID()}`;
  const sequenceRow = await client.get<{ next_value: number }>(
    `SELECT next_value FROM mission_sequences
       WHERE workspace_id = ? AND counter_name = 'mission'`,
    [WORKSPACE_ID]
  );
  const sequenceNumber = sequenceRow?.next_value ?? 1;

  await client.run(
    `INSERT INTO projects (id, workspace_id, slug, name, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    [projectId, WORKSPACE_ID, `slug-${projectId}`, 'Conformance Project', now, now]
  );
  const draftStatusId = `status_${randomUUID()}`;
  await client.run(
    `INSERT INTO project_statuses
       (id, workspace_id, project_id, key, name, type, position, is_default, is_terminal,
        created_at, updated_at, revision)
     VALUES (?, ?, ?, 'draft', 'Draft', 'draft', 0, TRUE, FALSE, ?, ?, 1)`,
    [draftStatusId, WORKSPACE_ID, projectId, now, now]
  );
  await client.run(
    `INSERT INTO missions
       (id, workspace_id, project_id, display_id, sequence_number, title,
        status_id, status_type, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
    [
      missionId,
      WORKSPACE_ID,
      projectId,
      `coo:test-${missionId.slice(-6)}`,
      sequenceNumber,
      'Conformance Mission',
      draftStatusId,
      now,
      now
    ]
  );
  await client.run(
    `INSERT INTO objectives
       (id, workspace_id, project_id, mission_id, position, title, state, display_key,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, 'draft', ?, ?, ?)`,
    [objectiveId, WORKSPACE_ID, projectId, missionId, 'Conformance Objective', 'k7xm', now, now]
  );
  await client.run(
    `INSERT INTO devices (id, workspace_id, fingerprint, label, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    [deviceId, WORKSPACE_ID, `fp-${deviceId}`, 'Conformance Device', now, now]
  );
  await client.run(
    `INSERT INTO execution_targets
       (id, workspace_id, device_id, type, label, status, created_at, updated_at)
     VALUES (?, ?, ?, 'local', ?, 'active', ?, ?)`,
    [executionTargetId, WORKSPACE_ID, deviceId, 'Conformance Target', now, now]
  );

  return { projectId, missionId, objectiveId, executionTargetId };
}

/**
 * Link a primary `local_checkout` resource for `graph.projectId` on
 * `graph.executionTargetId`.
 *
 * Contract v39 split resource identity from per-target linkage: the logical
 * resource lives in `project_resources` (keyed by `resource_key`) while the
 * target-scoped checkout path lives in a `project_resource_sources` row. Both
 * rows are required for the launch-path resolvers to see a linked primary.
 */
async function insertPrimaryProjectResource(
  client: DatabaseClient,
  graph: Awaited<ReturnType<typeof seedGraph>>,
  options: { path?: string } = {}
): Promise<string> {
  const now = ISO();
  const resourceId = randomUUID();
  await client.run(
    `INSERT INTO project_resources
       (id, workspace_id, project_id, resource_key, label, is_primary, status,
        created_at, updated_at)
     VALUES (?, ?, ?, 'primary', 'Primary', true, 'active', ?, ?)`,
    [resourceId, WORKSPACE_ID, graph.projectId, now, now]
  );
  await client.run(
    `INSERT INTO project_resource_sources
       (id, workspace_id, project_id, resource_id, execution_target_id, source_kind,
        descriptor_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'local_checkout', ?, ?, ?)`,
    [
      randomUUID(),
      WORKSPACE_ID,
      graph.projectId,
      resourceId,
      graph.executionTargetId,
      JSON.stringify({ path: options.path ?? '/tmp/conformance-primary' }),
      now,
      now
    ]
  );
  return resourceId;
}

async function insertQueuedRequest(
  client: DatabaseClient,
  graph: Awaited<ReturnType<typeof seedGraph>>,
  options: { idempotencyKey?: string | null; createdAt?: string } = {}
): Promise<string> {
  const id = `req_${randomUUID()}`;
  const now = options.createdAt ?? ISO();
  await client.run(
    `INSERT INTO execution_requests
       (id, workspace_id, project_id, mission_id, objective_id,
        launch_mode, requested_source, idempotency_key, status,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'run', 'webapp', ?, 'queued', ?, ?)`,
    [
      id,
      WORKSPACE_ID,
      graph.projectId,
      graph.missionId,
      graph.objectiveId,
      options.idempotencyKey ?? null,
      now,
      now
    ]
  );
  return id;
}

async function appendChange(
  client: DatabaseClient,
  input: { entityType: string; entityId: string; operation: string }
): Promise<void> {
  await client.run(
    `INSERT INTO entity_changes
       (id, workspace_id, entity_type, entity_id, operation, changed_fields_json, source, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?, 'webapp', ?)`,
    [randomUUID(), WORKSPACE_ID, input.entityType, input.entityId, input.operation, '[]', ISO()]
  );
}

async function insertChangedFile(
  client: DatabaseClient,
  input: {
    missionId: string;
    objectiveId: string;
    projectId: string;
    filePath: string;
    resourceId?: string | null;
    source?: 'declared_edit' | 'agent_declared' | null;
  }
): Promise<string> {
  const id = `cf_${randomUUID()}`;
  const now = ISO();
  await client.run(
    `INSERT INTO changed_files
       (id, workspace_id, project_id, mission_id, objective_id, resource_id, file_path, source,
        first_observed_at, last_observed_at, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [
      id,
      WORKSPACE_ID,
      input.projectId,
      input.missionId,
      input.objectiveId,
      input.resourceId ?? null,
      input.filePath,
      input.source ?? null,
      now,
      now,
      now,
      now
    ]
  );
  return id;
}

// ---- Dialect-independent unit checks -------------------------------------

describe('toPostgresPlaceholders', () => {
  it('rewrites positional placeholders to $n', () => {
    assert.equal(
      toPostgresPlaceholders('SELECT * FROM t WHERE a = ? AND b = ?'),
      'SELECT * FROM t WHERE a = $1 AND b = $2'
    );
  });

  it('leaves ? inside string literals untouched', () => {
    assert.equal(
      toPostgresPlaceholders(`SELECT '? literal' AS q WHERE a = ?`),
      `SELECT '? literal' AS q WHERE a = $1`
    );
  });

  it('rewrites placeholders after an apostrophe in a comment', () => {
    const sql = `SELECT o.id
       -- The objective's newest session, resolved once rather than once per column.
      WHERE o.state IN (?, ?) AND o.id = ?`;
    assert.equal(
      toPostgresPlaceholders(sql),
      `SELECT o.id
       -- The objective's newest session, resolved once rather than once per column.
      WHERE o.state IN ($1, $2) AND o.id = $3`
    );
  });

  it('leaves ? inside comments untouched', () => {
    assert.equal(
      toPostgresPlaceholders(`SELECT 1 -- what?\nWHERE a = ? /* the objective's row? */ AND b = ?`),
      `SELECT 1 -- what?\nWHERE a = $1 /* the objective's row? */ AND b = $2`
    );
  });

  it('does not treat comment markers inside a string as comments', () => {
    assert.equal(
      toPostgresPlaceholders(`SELECT '-- it''s ?' AS q /* not this */ WHERE a = ?`),
      `SELECT '-- it''s ?' AS q /* not this */ WHERE a = $1`
    );
  });
});

// ---- Per-adapter conformance battery -------------------------------------

for (const adapter of adapters) {
  describe(`backend runtime conformance [${adapter.label}]`, () => {
    it('anonymizes preserved and unpruned Everhour actors while retaining ambiguity', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const actor = await client.get<{ id: string }>(
          `SELECT id FROM workspace_users WHERE workspace_id = ? LIMIT 1`,
          [WORKSPACE_ID]
        );
        assert.ok(actor);
        await client.run(
          `INSERT INTO ext_everhour_connection_attribution (connection_id, actor_workspace_user_id) VALUES (?, ?)`,
          ['preserved', actor.id]
        );
        await client.run(
          `INSERT INTO entity_changes (id, workspace_id, entity_type, entity_id, operation, actor_workspace_user_id, source, occurred_at)
          VALUES (?, ?, 'everhour:workspace_connection', 'unpruned', 'insert', ?, 'test', ?)`,
          [randomUUID(), WORKSPACE_ID, actor.id, ISO()]
        );
        await client.transaction(tx => eraseEverhourActorEvidence(tx, actor.id));
        const rows = await client.all<{ connection_id: string; actor_workspace_user_id: string }>(
          `SELECT connection_id, actor_workspace_user_id FROM ext_everhour_connection_attribution ORDER BY connection_id`
        );
        assert.deepEqual(rows, [
          { connection_id: 'preserved', actor_workspace_user_id: ERASED_EVERHOUR_ACTOR },
          { connection_id: 'unpruned', actor_workspace_user_id: ERASED_EVERHOUR_ACTOR }
        ]);
        await client.transaction(tx => eraseEverhourActorEvidence(tx, ERASED_EVERHOUR_ACTOR));
        const markerCount = await client.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ext_everhour_connection_attribution WHERE actor_workspace_user_id = ?`,
          [ERASED_EVERHOUR_ACTOR]
        );
        assert.equal(Number(markerCount?.n), 2);
      } finally {
        await teardown();
      }
    });
    it('prunes bounded old prefixes and atomically preserves attribution', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const actor = await client.get<{ id: string }>(
          `SELECT id FROM workspace_users WHERE workspace_id = ? LIMIT 1`,
          [WORKSPACE_ID]
        );
        assert.ok(actor);
        const insert = async (id: string, at: string) => {
          await client.run(
            `INSERT INTO entity_changes (id, workspace_id, entity_type, entity_id, operation, actor_workspace_user_id, source, occurred_at)
            VALUES (?, ?, 'everhour:workspace_connection', ?, 'insert', ?, 'test', ?)`,
            [randomUUID(), WORKSPACE_ID, id, actor.id, at]
          );
        };
        await insert('legacy-a', ISO(-30 * 24 * 60 * 60 * 1000));
        await insert('legacy-b', ISO(-30 * 24 * 60 * 60 * 1000));
        await insert('recent', ISO());
        await assert.rejects(
          () =>
            client.transaction(async tx => {
              await pruneChangeFeedBatch(tx, { limit: 1 });
              throw new Error('simulate rollback');
            }),
          /simulate rollback/
        );
        const rolledBack = await client.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM entity_changes WHERE entity_id = 'legacy-a'`
        );
        assert.equal(Number(rolledBack?.n), 1);
        const rolledBackBoundary = await client.get<{ retained_through: number }>(
          `SELECT retained_through FROM entity_change_retention WHERE id = 1`
        );
        assert.equal(Number(rolledBackBoundary?.retained_through), 0);
        const rolledBackEvidence = await client.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ext_everhour_connection_attribution`
        );
        assert.equal(Number(rolledBackEvidence?.n), 0);
        const first = await pruneChangeFeedBatch(client, { limit: 1 });
        assert.equal(first.deleted, 1);
        assert.ok(first.retainedThrough > 0);
        const second = await pruneChangeFeedBatch(client, { limit: 10 });
        assert.equal(second.deleted, 1);
        assert.ok(second.retainedThrough > first.retainedThrough);
        const retry = await pruneChangeFeedBatch(client, { limit: 10 });
        assert.deepEqual(retry, { deleted: 0, retainedThrough: second.retainedThrough });
        const evidence = await client.all<{ connection_id: string }>(
          `SELECT connection_id FROM ext_everhour_connection_attribution ORDER BY connection_id`
        );
        assert.deepEqual(
          evidence.map(row => row.connection_id),
          ['legacy-a', 'legacy-b']
        );
        const recent = await client.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM entity_changes WHERE entity_id = 'recent'`
        );
        assert.equal(Number(recent?.n), 1);
      } finally {
        await teardown();
      }
    });
    it('preserves legacy Everhour actor evidence on migration replay', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const actor = await client.get<{ id: string }>(
          `SELECT id FROM workspace_users WHERE workspace_id = ? LIMIT 1`,
          [WORKSPACE_ID]
        );
        assert.ok(actor);
        await client.run(
          `INSERT INTO entity_changes (id, workspace_id, entity_type, entity_id, operation, actor_workspace_user_id, source, occurred_at)
           VALUES (?, ?, 'everhour:workspace_connection', 'legacy-key', 'insert', ?, 'webapp', ?)`,
          [randomUUID(), WORKSPACE_ID, actor.id, ISO()]
        );
        const dialect = client.dialect;
        const sql = readFileSync(
          new URL(
            `../../../database/${dialect}/migrations/20261121120000_ext_everhour_attribution_evidence.sql`,
            import.meta.url
          ),
          'utf8'
        );
        await client.exec(sql);
        await client.exec(sql);
        const rows = await client.all<{ actor_workspace_user_id: string }>(
          `SELECT actor_workspace_user_id FROM ext_everhour_connection_attribution WHERE connection_id = ?`,
          ['legacy-key']
        );
        assert.deepEqual(
          rows.map(row => row.actor_workspace_user_id),
          [actor.id]
        );
      } finally {
        await teardown();
      }
    });
    it('appends entity_changes and reads them back in seq order (realtime/sync)', async () => {
      const { client, teardown } = await adapter.create();
      try {
        await appendChange(client, { entityType: 'mission', entityId: 'm1', operation: 'insert' });
        await appendChange(client, { entityType: 'mission', entityId: 'm1', operation: 'update' });
        await appendChange(client, {
          entityType: 'objective',
          entityId: 'o1',
          operation: 'insert'
        });

        const all = await client.all<{ seq: number; entity_type: string; operation: string }>(
          `SELECT seq, entity_type, operation FROM entity_changes
            WHERE workspace_id = ? ORDER BY seq ASC`,
          [WORKSPACE_ID]
        );
        assert.equal(all.length, 3);
        assert.equal(typeof all[0]!.seq, 'number');
        // Monotonic increasing seq is what the realtime poller relies on.
        assert.ok(all[0]!.seq < all[1]!.seq && all[1]!.seq < all[2]!.seq);

        // "changes since" cursor read.
        const since = all[0]!.seq;
        const delta = await client.all<{ seq: number }>(
          `SELECT seq FROM entity_changes WHERE workspace_id = ? AND seq > ? ORDER BY seq ASC`,
          [WORKSPACE_ID, since]
        );
        assert.equal(delta.length, 2);
      } finally {
        await teardown();
      }
    });

    it('enforces idempotency-key uniqueness per workspace (protocol idempotency)', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        await insertQueuedRequest(client, graph, { idempotencyKey: 'dup-key' });
        await assert.rejects(
          async () => await insertQueuedRequest(client, graph, { idempotencyKey: 'dup-key' }),
          /duplicate|unique|constraint/i
        );
        // A null key never collides.
        await insertQueuedRequest(client, graph, { idempotencyKey: null });
        await insertQueuedRequest(client, graph, { idempotencyKey: null });
      } finally {
        await teardown();
      }
    });

    it('claims a queued request exactly once under concurrency (queue claiming)', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        await insertQueuedRequest(client, graph);

        const [a, b] = await Promise.all([
          await claimNextQueuedRequest(client, {
            workspaceId: WORKSPACE_ID,
            executionTargetId: graph.executionTargetId
          }),
          await claimNextQueuedRequest(client, {
            workspaceId: WORKSPACE_ID,
            executionTargetId: graph.executionTargetId
          })
        ]);

        const winners = [a, b].filter(Boolean);
        assert.equal(winners.length, 1, 'exactly one claimer wins the single queued request');

        const row = await client.get<{ status: string; attempt_count: number; revision: number }>(
          `SELECT status, attempt_count, revision FROM execution_requests WHERE id = ?`,
          [winners[0]!.id]
        );
        assert.equal(row!.status, 'claimed');
        assert.equal(row!.attempt_count, 1);
        assert.equal(row!.revision, 2);

        // Nothing left to claim.
        const third = await claimNextQueuedRequest(client, {
          workspaceId: WORKSPACE_ID,
          executionTargetId: graph.executionTargetId
        });
        assert.equal(third, null);
      } finally {
        await teardown();
      }
    });

    it('recovers stale claimed and launched requests (stale-launch recovery)', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        const staleClaimed = await insertQueuedRequest(client, graph);
        const staleLaunched = await insertQueuedRequest(client, graph);
        const past = ISO(-60 * 60 * 1000); // one hour ago

        // A claim that expired before the runner started launching.
        await client.run(
          `UPDATE execution_requests
              SET status = 'claimed', claim_expires_at = ?, updated_at = ? WHERE id = ?`,
          [past, past, staleClaimed]
        );
        // A launch whose agent never attached within the TTL.
        await client.run(
          `UPDATE execution_requests
              SET status = 'launched', launched_session_id = NULL,
                  launch_completed_at = ?, updated_at = ? WHERE id = ?`,
          [past, past, staleLaunched]
        );

        const ctx = await createServiceContext({ db: client, source: 'runner' });
        const recovered = await expireStaleExecutionRequests({ ctx });
        assert.equal(recovered.expired, 2);

        for (const id of [staleClaimed, staleLaunched]) {
          const row = await client.get<{ status: string }>(
            `SELECT status FROM execution_requests WHERE id = ?`,
            [id]
          );
          assert.equal(row!.status, 'expired');
        }
      } finally {
        await teardown();
      }
    });

    it('claims a queued request stamped for a client device fingerprint (remote runner)', async () => {
      if (adapter.label !== 'postgres') return;
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        const now = ISO();
        const workspaceUserId = `wu_${randomUUID()}`;
        const profileId = `profile_${randomUUID()}`;
        const clientFingerprint = `fp_client_${randomUUID().slice(0, 8)}`;

        await client.run(
          `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
           VALUES (?, ?, ?, true, ?, ?)`,
          [profileId, 'Conformance User', `${profileId}@example.test`, now, now]
        );
        await client.run(
          `INSERT INTO workspace_users
             (id, workspace_id, profile_id, member_key, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?)`,
          [workspaceUserId, WORKSPACE_ID, profileId, `auth:${profileId}`, now, now]
        );
        await client.run(
          `UPDATE devices SET fingerprint = ? WHERE id = (
             SELECT device_id FROM execution_targets WHERE id = ?
           )`,
          [clientFingerprint, graph.executionTargetId]
        );
        await client.run(
          `INSERT INTO workspace_user_execution_targets
             (id, workspace_id, workspace_user_id, execution_target_id, access_status,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?)`,
          [randomUUID(), WORKSPACE_ID, workspaceUserId, graph.executionTargetId, now, now]
        );
        await insertPrimaryProjectResource(client, graph);
        await client.run(`UPDATE objectives SET state = 'launching' WHERE id = ?`, [
          graph.objectiveId
        ]);
        await insertQueuedRequest(client, graph);
        await client.run(
          `UPDATE execution_requests
              SET execution_target_id = ?
            WHERE objective_id = ?`,
          [graph.executionTargetId, graph.objectiveId]
        );

        const ctx = await createServiceContext({ db: client, source: 'runner' });
        ctx.actorWorkspaceUserId = workspaceUserId;

        const claimed = await claimNextExecutionRequest({
          ctx,
          clientDevice: {
            deviceFingerprint: clientFingerprint,
            deviceLabel: 'conformance-client',
            devicePlatform: 'darwin'
          },
          runner: { runnerInstanceId: 'conformance-runner', runnerVersion: '0.0.0-test' }
        });

        assert.ok(claimed, 'runner should claim request stamped for its device fingerprint');
        assert.equal(claimed.executionTargetId, graph.executionTargetId);
        assert.equal(claimed.status, 'claimed');

        // Contract v40 runner-instance registration and claim attribution must
        // behave identically on both adapters (jsonb vs TEXT, timestamptz vs
        // ISO text, partial unique index).
        const registration = (await client.get(
          `SELECT id, execution_target_id, relation, health, last_heartbeat_at
             FROM execution_target_runner_registrations
            WHERE workspace_id = ? AND runner_instance_id = ? AND deleted_at IS NULL`,
          [WORKSPACE_ID, 'conformance-runner']
        )) as
          | {
              id: string;
              execution_target_id: string;
              relation: string;
              health: string;
              last_heartbeat_at: string | null;
            }
          | undefined;
        assert.ok(registration, 'claim registers this runner instance');
        assert.equal(registration.execution_target_id, graph.executionTargetId);
        assert.equal(registration.relation, 'native');
        assert.equal(registration.health, 'healthy');
        assert.ok(registration.last_heartbeat_at);

        const registrationEvents = async () =>
          Number(
            (await client.get<{ n: number }>(
              `SELECT COUNT(*) AS n FROM entity_changes WHERE entity_type = 'execution_target_runner_registration' AND entity_id = ?`,
              [registration.id]
            ))!.n
          );
        assert.equal(await registrationEvents(), 1);
        await recordRunnerHeartbeat({
          ctx,
          executionTargetId: graph.executionTargetId,
          runnerInstanceId: 'conformance-runner',
          relation: 'native',
          runnerVersion: '0.0.0-test'
        });
        assert.equal(await registrationEvents(), 1, 'a fresh heartbeat creates no feed event');
        await recordRunnerHeartbeat({
          ctx,
          executionTargetId: graph.executionTargetId,
          runnerInstanceId: 'conformance-runner',
          relation: 'native',
          runnerVersion: '0.0.0-test',
          health: 'degraded'
        });
        assert.equal(await registrationEvents(), 2, 'a health change creates a feed event');

        const attribution = (await client.get(
          `SELECT claimed_by_runner_registration_id AS reg FROM execution_requests WHERE id = ?`,
          [claimed.id]
        )) as { reg: string | null } | undefined;
        assert.equal(attribution?.reg, registration.id);
      } finally {
        await teardown();
      }
    });

    it('resolves primary project resources and execution-target selection (launch path)', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        const now = ISO();
        const workspaceUserId = `wu_${randomUUID()}`;
        const profileId = `profile_${randomUUID()}`;

        await client.run(
          `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
           VALUES (?, ?, ?, true, ?, ?)`,
          [profileId, 'Conformance User', `${profileId}@example.test`, now, now]
        );
        await client.run(
          `INSERT INTO workspace_users
             (id, workspace_id, profile_id, member_key, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?)`,
          [workspaceUserId, WORKSPACE_ID, profileId, `auth:${profileId}`, now, now]
        );
        await client.run(
          `INSERT INTO workspace_user_execution_targets
             (id, workspace_id, workspace_user_id, execution_target_id, access_status,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?)`,
          [randomUUID(), WORKSPACE_ID, workspaceUserId, graph.executionTargetId, now, now]
        );
        await insertPrimaryProjectResource(client, graph);

        const ctx = await createServiceContext({ db: client, source: 'webapp' });
        ctx.actorWorkspaceUserId = workspaceUserId;

        const primary = await findPrimaryProjectResource({
          ctx,
          projectId: graph.projectId,
          executionTargetId: graph.executionTargetId
        });
        assert.ok(primary);
        assert.equal(primary.executionTargetId, graph.executionTargetId);

        // A launch without an objective resource key falls back to the primary
        // resource. This specifically guards boolean binding on PostgreSQL,
        // where `is_primary = 1` is invalid.
        const launchConfig = await resolveLaunchConfig({
          ctx,
          objectiveLaunchConfigJson: null,
          executionTargetId: graph.executionTargetId,
          agentKey: 'codex',
          userConfigs: {},
          projectId: graph.projectId
        });
        assert.equal(launchConfig.source, 'none');

        const selection = await getProjectExecutionTargetSelection({
          ctx,
          projectId: graph.projectId
        });
        assert.equal(selection.eligibleTargets.length, 1);
        assert.equal(selection.eligibleTargets[0]!.executionTargetId, graph.executionTargetId);
      } finally {
        await teardown();
      }
    });

    it('rejects provisioning the backend host as an execution target on Postgres', async () => {
      if (adapter.label !== 'postgres') return;
      const { client, teardown } = await adapter.create();
      try {
        const ctx = await createServiceContext({ db: client, source: 'webapp' });
        await assert.rejects(
          () => ensureCallerDeviceTarget({ ctx }),
          (error: unknown) =>
            error instanceof ServiceError && error.code === 'backend_not_execution_target'
        );
      } finally {
        await teardown();
      }
    });

    it('excludes the backend host target from eligible project targets', async () => {
      if (adapter.label !== 'postgres') return;
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        const now = ISO();
        const workspaceUserId = `wu_${randomUUID()}`;
        const profileId = `profile_${randomUUID()}`;

        await client.run(
          `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
           VALUES (?, ?, ?, true, ?, ?)`,
          [profileId, 'Conformance User', `${profileId}@example.test`, now, now]
        );
        await client.run(
          `INSERT INTO workspace_users
             (id, workspace_id, profile_id, member_key, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?)`,
          [workspaceUserId, WORKSPACE_ID, profileId, `auth:${profileId}`, now, now]
        );
        await client.run(
          `UPDATE devices SET fingerprint = ? WHERE id = (
             SELECT device_id FROM execution_targets WHERE id = ?
           )`,
          [backendHostFingerprint(), graph.executionTargetId]
        );
        await client.run(
          `INSERT INTO workspace_user_execution_targets
             (id, workspace_id, workspace_user_id, execution_target_id, access_status,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?)`,
          [randomUUID(), WORKSPACE_ID, workspaceUserId, graph.executionTargetId, now, now]
        );
        await insertPrimaryProjectResource(client, graph);

        const ctx = await createServiceContext({ db: client, source: 'webapp' });
        ctx.actorWorkspaceUserId = workspaceUserId;

        const eligible = await listEligibleProjectExecutionTargets({
          ctx,
          projectId: graph.projectId
        });
        assert.equal(eligible.length, 0);
      } finally {
        await teardown();
      }
    });

    it('projects compact objective path evidence identically on both adapters', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        const ctx = await createServiceContext({ db: client, source: 'webapp' });

        await insertChangedFile(client, {
          missionId: graph.missionId,
          objectiveId: graph.objectiveId,
          projectId: graph.projectId,
          filePath: 'src/native.ts',
          source: 'declared_edit'
        });
        await insertChangedFile(client, {
          missionId: graph.missionId,
          objectiveId: graph.objectiveId,
          projectId: graph.projectId,
          filePath: 'src/unknown.ts'
        });

        const read = await listObjectiveFileChanges({
          ctx,
          missionId: graph.missionId,
          objectiveId: graph.objectiveId
        });
        assert.equal(read.scope, 'server_objective');
        assert.deepEqual(
          read.items.map(item => [item.filePath, item.source]),
          [
            ['src/native.ts', 'declared_edit'],
            ['src/unknown.ts', null]
          ]
        );
        assert.equal(read.total, 2);
        assert.equal(read.truncated, false);
        assert.match(read.items[0]!.observedAt, /^\d{4}-\d{2}-\d{2}T/);
      } finally {
        await teardown();
      }
    });

    it('upserts evidence with provenance precedence and capture diagnostics identically', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        const ctx = await createServiceContext({ db: client, source: 'webapp' });
        const { rawKey, prefix, hash } = generateSessionKey();
        const now = ISO();
        await client.run(
          `INSERT INTO agent_sessions
             (id, workspace_id, project_id, mission_id, objective_id, session_key_prefix,
              session_key_hash, agent_identifier, connection_method, phase, delivery_state,
              started_at, created_at, updated_at, revision)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'conformance', 'cli', 'execute', 'not_delivered',
                   ?, ?, ?, 1)`,
          [
            `sess_${randomUUID()}`,
            WORKSPACE_ID,
            graph.projectId,
            graph.missionId,
            graph.objectiveId,
            prefix,
            hash,
            now,
            now,
            now
          ]
        );
        const sync = (
          key: string,
          source: 'declared_edit' | 'agent_declared',
          observedAt: string,
          capture?: unknown
        ) =>
          syncChanges({
            ctx,
            missionId: graph.missionId,
            sessionKey: rawKey,
            changes: [{ filePath: 'src/up.ts', idempotencyKey: key, source, observedAt }],
            ...(capture !== undefined ? { capture } : {})
          });
        const first = await sync('k1', 'agent_declared', '2026-10-02T00:00:00Z', {
          bindingState: 'bound',
          callbackObservedAt: '2026-10-02T00:00:00Z',
          health: [{ code: 'direct_path_unavailable', at: '2026-10-02T00:00:00Z' }]
        });
        assert.equal(first.outcomes[0]?.status, 'accepted');
        assert.equal(first.capture?.status, 'accepted');
        const upgrade = await sync('k2', 'declared_edit', '2026-10-01T00:00:00Z');
        assert.equal(upgrade.outcomes[0]?.status, 'accepted');
        const replay = await sync('k2', 'declared_edit', '2026-10-01T00:00:00Z');
        assert.equal(replay.outcomes[0]?.status, 'ignored');
        const downgrade = await sync('k3', 'agent_declared', '2026-10-03T00:00:00Z');
        assert.equal(downgrade.outcomes[0]?.status, 'accepted');

        const read = await listObjectiveFileChanges({
          ctx,
          missionId: graph.missionId,
          objectiveId: graph.objectiveId
        });
        assert.equal(read.items.length, 1);
        assert.equal(read.items[0]?.source, 'declared_edit');
        assert.equal(read.items[0]?.observedAt, '2026-10-03T00:00:00.000Z');
        assert.equal(read.capture.sessions[0]?.bindingState, 'bound');
        assert.equal(read.capture.sessions[0]?.callbackObservedAt, '2026-10-02T00:00:00.000Z');
        assert.deepEqual(read.capture.warnings, ['tool_activity_uncaptured']);
        const row = await client.get<{ first_observed_at: string | Date }>(
          `SELECT first_observed_at FROM changed_files WHERE file_path = 'src/up.ts'`
        );
        assert.equal(new Date(row!.first_observed_at).toISOString(), '2026-10-01T00:00:00.000Z');
        await client.run(
          "UPDATE agent_sessions SET delivery_state = 'delivered', ended_at = ? WHERE session_key_hash = ?",
          [now, hash]
        );
        assert.equal(
          (await sync('late', 'agent_declared', '2026-10-04T00:00:00Z')).outcomes[0]?.status,
          'accepted'
        );
        assert.equal(
          (await sync('late', 'agent_declared', '2026-10-04T00:00:00Z')).outcomes[0]?.status,
          'ignored'
        );
        await client.run(
          "UPDATE agent_sessions SET delivery_state = 'not_delivered' WHERE session_key_hash = ?",
          [hash]
        );
        await assert.rejects(sync('cancelled', 'declared_edit', now), /Invalid or expired/);
      } finally {
        await teardown();
      }
    });

    it('keeps the same relative path distinct per resource but unique within one', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        const now = ISO();
        const resourceIds = [`res_${randomUUID()}`, `res_${randomUUID()}`];
        for (const [index, resourceId] of resourceIds.entries()) {
          await client.run(
            `INSERT INTO project_resources
               (id, workspace_id, project_id, resource_key, label, is_primary, status,
                created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, false, 'active', ?, ?)`,
            [resourceId, WORKSPACE_ID, graph.projectId, `res-${index}`, `Res ${index}`, now, now]
          );
        }
        const insert = (resourceId: string | null) =>
          insertChangedFile(client, {
            missionId: graph.missionId,
            objectiveId: graph.objectiveId,
            projectId: graph.projectId,
            filePath: 'src/same.ts',
            resourceId
          });
        await insert(resourceIds[0]!);
        await insert(resourceIds[1]!);
        await insert(null);
        await assert.rejects(insert(resourceIds[0]!));
        await assert.rejects(insert(null));
      } finally {
        await teardown();
      }
    });

    it('filters changed files to the requested objectiveId', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        const ctx = await createServiceContext({ db: client, source: 'webapp' });

        const secondObjectiveId = `obj_${randomUUID()}`;
        const now = ISO();
        await client.run(
          `INSERT INTO objectives
             (id, workspace_id, project_id, mission_id, position, title, state, display_key,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, 'draft', ?, ?, ?)`,
          [
            secondObjectiveId,
            WORKSPACE_ID,
            graph.projectId,
            graph.missionId,
            'Second Objective',
            'n4w2',
            now,
            now
          ]
        );

        await insertChangedFile(client, {
          missionId: graph.missionId,
          objectiveId: graph.objectiveId,
          projectId: graph.projectId,
          filePath: 'src/shared.ts'
        });
        await insertChangedFile(client, {
          missionId: graph.missionId,
          objectiveId: secondObjectiveId,
          projectId: graph.projectId,
          filePath: 'src/shared.ts'
        });

        const filtered = await listObjectiveFileChanges({
          ctx,
          missionId: graph.missionId,
          objectiveId: graph.objectiveId
        });
        assert.equal(filtered.items.length, 1);
        assert.equal(filtered.items[0]!.filePath, 'src/shared.ts');
        const second = await listObjectiveFileChanges({
          ctx,
          missionId: graph.missionId,
          objectiveId: secondObjectiveId
        });
        assert.equal(second.total, 1, 'same path in two objectives remains independent');
      } finally {
        await teardown();
      }
    });

    it('wakes the Run Queue on delivery with membership independent of legacy flags', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const ctx = await createServiceContext({ db: client, source: 'cli' });
        const project = await createProject({ ctx, name: 'Delivery Queue Conformance' });
        const {
          mission,
          objectives: [first, second]
        } = await createMissionWithObjectives({
          ctx,
          projectId: project.id,
          objectives: [
            { instructions: 'Deliver this objective', agent: 'codex' },
            { instructions: 'Queue this successor', agent: 'codex' }
          ]
        });
        assert.ok(first && second);
        await enqueueRunQueueEntry(client, project.id, second.id);
        const attached = await attachSession({
          ctx,
          missionId: mission.displayId,
          objectiveId: first.id,
          agentIdentifier: 'codex'
        });
        await client.run('DELETE FROM worker_jobs WHERE type = ?', [RUN_QUEUE_DISPATCH_JOB_TYPE]);

        await deliverSession({
          ctx,
          missionId: mission.displayId,
          sessionKey: attached.sessionKey,
          summary: 'Delivered the first objective.'
        });

        const remaining = await listObjectives({ ctx, missionId: mission.displayId });
        assert.deepEqual(
          remaining.map(objective => [objective.id, objective.state, objective.autoAdvance]),
          [
            [first.id, 'complete', false],
            [second.id, 'draft', true]
          ]
        );
        const job = await client.get<{ payload_json: string }>(
          "SELECT payload_json FROM worker_jobs WHERE type = ? AND status = 'queued'",
          [RUN_QUEUE_DISPATCH_JOB_TYPE]
        );
        assert.ok(job);
        assert.equal(JSON.parse(job.payload_json).projectId, project.id);
      } finally {
        await teardown();
      }
    });

    it('writes Run Queue retry-pending holds and the wedged-launch guard identically (run queue)', async () => {
      const { client, teardown } = await adapter.create();
      try {
        const graph = await seedGraph(client);
        const entry = await enqueueRunQueueEntry(client, graph.projectId, graph.objectiveId);
        const row = async () =>
          (await client.get<{
            state: string;
            waiting_reason: string | null;
            blocked_reason: string | null;
            attempt_count: number;
            execution_request_id: string | null;
          }>(
            `SELECT state, waiting_reason, blocked_reason, attempt_count, execution_request_id
               FROM run_queue_entries WHERE id = ?`,
            [entry.id]
          ))!;

        // A failed dispatch attempt: retryable, counted, cause kept.
        await recordRunQueueDispatchFailure(client, entry.id, ISO(), { detail: 'no target' });
        assert.deepEqual(await row(), {
          state: 'waiting',
          waiting_reason: 'retry_pending',
          blocked_reason: 'dispatch_failed: no target',
          attempt_count: 1,
          execution_request_id: null
        });
        // Re-holding as retry_pending keeps that cause; the ceiling block keeps it too.
        await holdRunQueueEntry(client, entry.id, ISO(), {
          reason: 'retry_pending',
          keepFailureDetail: true
        });
        assert.equal((await row()).blocked_reason, 'dispatch_failed: no target');
        await blockRunQueueEntry(client, entry.id, ISO(), {
          reason: 'dispatch_failed',
          keepFailureDetail: true
        });
        assert.equal((await row()).state, 'blocked');
        assert.equal((await row()).blocked_reason, 'dispatch_failed: no target');
        // An explicit retry refunds the budget and clears the cause.
        await holdRunQueueEntry(client, entry.id, ISO(), {
          reason: 'retry_pending',
          resetAttempts: true
        });
        assert.deepEqual(await row(), {
          state: 'waiting',
          waiting_reason: 'retry_pending',
          blocked_reason: null,
          attempt_count: 0,
          execution_request_id: null
        });

        // The wedged-launch reset honors an active request on both dialects.
        await client.run("UPDATE objectives SET state = 'launching' WHERE id = ?", [
          graph.objectiveId
        ]);
        const requestId = await insertQueuedRequest(client, graph);
        assert.equal(await resetWedgedLaunchingObjective(client, graph.objectiveId, ISO()), false);
        await client.run("UPDATE execution_requests SET status = 'expired' WHERE id = ?", [
          requestId
        ]);
        assert.equal(await resetWedgedLaunchingObjective(client, graph.objectiveId, ISO()), true);
        const objective = await client.get<{ state: string }>(
          'SELECT state FROM objectives WHERE id = ?',
          [graph.objectiveId]
        );
        assert.equal(objective!.state, 'draft');
      } finally {
        await teardown();
      }
    });

    it('rolls back a failed transaction and commits a successful one (service-layer transactions)', async () => {
      const { client, teardown } = await adapter.create();
      try {
        // Rollback: a throw mid-transaction leaves no rows behind.
        await assert.rejects(
          client.transaction(async tx => {
            await appendChange(tx, {
              entityType: 'mission',
              entityId: 'rollback',
              operation: 'insert'
            });
            throw new Error('boom');
          }),
          /boom/
        );
        const afterRollback = await client.all(
          `SELECT id FROM entity_changes WHERE entity_id = 'rollback'`
        );
        assert.equal(afterRollback.length, 0);

        // Commit: a clean transaction persists its writes.
        await client.transaction(async tx => {
          await appendChange(tx, {
            entityType: 'mission',
            entityId: 'commit',
            operation: 'insert'
          });
        });
        const afterCommit = await client.all(
          `SELECT id FROM entity_changes WHERE entity_id = 'commit'`
        );
        assert.equal(afterCommit.length, 1);
      } finally {
        await teardown();
      }
    });
  });
}

// ---- Mission items (coo:1260, ADR 0060) -------------------------------------

for (const adapter of adapters) {
  describe(`mission items service conformance [${adapter.label}]`, () => {
    it('writes, reconciles, supersedes, closes, restores and lists identically', async () => {
      const { client, teardown } = await adapter.create();
      try {
        await seedMissionItemsFixture(client, { legacyResolutions: false });
        const attribution = { actorWorkspaceUserId: null, source: 'protocol' } as const;
        const report = buildDeliveryReport({
          summary: 'Delivered.',
          deliveryReport: {
            schemaVersion: 1,
            agentReport: {
              humanActions: [{ action: 'Set FOO in production.', category: 'environment' }],
              knownRisks: ['Retry storms.'],
              deferredWork: [
                { title: 'Add metrics', change: 'Add them.', location: 'x.ts', doneWhen: 'Added.' }
              ]
            }
          }
        });
        const deliveries = ['2026-11-10T00:00:00.000Z', '2026-11-11T00:00:00.000Z'].map(
          (deliveredAt, index) => ({
            id: `d-conf-${index}`,
            workspaceId: 'w-items',
            projectId: 'p-items',
            missionId: 'm-items',
            objectiveId: 'oa',
            deliveredAt
          })
        );
        const deliver = async (delivery: (typeof deliveries)[number]) => {
          await client.run(
            `INSERT INTO deliveries (id, workspace_id, project_id, mission_id, objective_id, summary,
               payload_json, delivered_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'Delivered.', ?, ?, ?, ?)`,
            [
              delivery.id,
              delivery.workspaceId,
              delivery.projectId,
              delivery.missionId,
              delivery.objectiveId,
              JSON.stringify({ deliveryReport: report }),
              delivery.deliveredAt,
              delivery.deliveredAt,
              delivery.deliveredAt
            ]
          );
          return insertDeliveryMissionItems(client, { delivery, report, attribution });
        };
        const [first, second] = deliveries as [(typeof deliveries)[0], (typeof deliveries)[0]];
        assert.equal((await deliver(first)).superseded.length, 0);
        const inserted = await deliver(second);
        assert.equal(inserted.inserted.length, 3);
        assert.equal(inserted.superseded.length, 1, 'the first delivery’s human action');

        const reworded = {
          ...report,
          presentation: {
            ...report.presentation,
            status: 'composed' as const,
            generatedBy: 'gemini' as const,
            humanActions: report.presentation.humanActions.map(action => ({
              ...action,
              action: 'Set the FOO variable in production.'
            }))
          }
        };
        const reconciled = await reconcileDeliveryMissionItems(client, {
          delivery: second,
          report: reworded,
          attribution
        });
        assert.equal(reconciled.updated.length, 1);

        const originalAction = await client.get<{ detail_json: string }>(
          `SELECT detail_json FROM mission_items WHERE delivery_id = ? AND kind = 'human_action'`,
          [second.id]
        );
        await client.run(
          `UPDATE mission_items SET detail_json = ? WHERE delivery_id = ? AND kind = 'human_action'`,
          [JSON.stringify({ blocking: true, command: 'apply', verify: 'inspect' }), second.id]
        );
        const prioritized = await listMissionItems(client, {
          missionId: 'm-items',
          order: 'blocking',
          limit: 1
        });
        assert.equal(prioritized.items[0]?.kind, 'human_action');
        assert.equal(prioritized.items[0]?.detail.command, 'apply');
        assert.equal(prioritized.truncated, true);
        const rest = await listMissionItems(client, {
          missionId: 'm-items',
          order: 'blocking',
          offset: 1
        });
        assert.equal(prioritized.total, rest.items.length + 1);
        assert.ok(rest.items.every(item => item.id !== prioritized.items[0]!.id));
        await client.run(
          `UPDATE mission_items SET detail_json = ? WHERE delivery_id = ? AND kind = 'human_action'`,
          [originalAction!.detail_json, second.id]
        );
        const open = await listMissionItems(client, { missionId: 'm-items' });
        assert.deepEqual(
          open.items.map(item => [item.deliveryId, item.kind, item.text]),
          [
            ['d-conf-1', 'human_action', 'Set the FOO variable in production.'],
            ['d-conf-1', 'risk', 'Retry storms.'],
            ['d-conf-1', 'suggestion', 'Add metrics'],
            ['d-conf-0', 'risk', 'Retry storms.'],
            ['d-conf-0', 'suggestion', 'Add metrics']
          ]
        );
        const action = open.items[0]!;
        assert.equal(action.reportedAt, '2026-11-11T00:00:00.000Z');
        assert.equal(action.detail.actionId, 'human-action-1');
        assert.equal(action.revision, 2);

        const risk = open.items[1]!;
        const closed = await closeMissionItem(client, {
          itemId: risk.id,
          missionId: 'm-items',
          status: 'dismissed',
          reason: 'The retry path was removed.',
          resolver: { kind: 'agent', objectiveId: 'ob', deliveryId: 'dB2' },
          attribution
        });
        assert.ok(closed.ok);
        assert.deepEqual(closed.item.resolvedBy, {
          kind: 'agent',
          objectiveId: 'ob',
          deliveryId: 'dB2',
          missionId: 'm-items',
          sessionId: null,
          missionDisplayId: 'w-items:1',
          objectiveDisplayId: 'w-items:1.bbbb'
        });
        const restored = await restoreMissionItem(client, { itemId: risk.id, attribution });
        assert.ok(restored.ok && restored.changed && restored.item.status === 'open');

        await client.run(`UPDATE objectives SET reopened_at = ? WHERE id = 'oa'`, [
          '2026-11-12T00:00:00.000Z'
        ]);
        const superseded = await applyMissionItemSupersedeRules(client, {
          objectiveId: 'oa',
          attribution
        });
        assert.equal(superseded.length, 5);
        assert.deepEqual((await listMissionItems(client, { missionId: 'm-items' })).items, []);

        const changes = await client.get<{ total: number | string }>(
          `SELECT COUNT(*) AS total FROM entity_changes WHERE entity_type = 'mission_item'`
        );
        // 6 inserts, 1 + 5 supersedes, 1 reword, 1 close, 1 restore.
        assert.equal(Number(changes?.total), 15);
      } finally {
        await teardown();
      }
    });
  });
}

after(() => {
  if (!process.env.TEST_DATABASE_URL) {
    // Surfaced once so a green local run does not imply Postgres was exercised.
    console.error(
      '[postgres-conformance] TEST_DATABASE_URL not set — Postgres battery skipped; SQLite battery ran.'
    );
  }
});
