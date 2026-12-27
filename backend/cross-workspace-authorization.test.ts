import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { setupSecondaryWorkspaceFixture } from './secondary-workspace-fixture.ts';

const fixture = await setupSecondaryWorkspaceFixture({ namePrefix: 'Authorization Boundary' });
const dbModule = await import('./db.ts');
const {
  authorizedWorkspaceScopesInActiveOrganization,
  createMission,
  createProject,
  getMissionDetail,
  listInboxMissions,
  updateObjective
} = await import('./repository.ts');
const { listActivityFeed } = await import('./activity-feed.ts');
const { listObjectiveTranscript } = await import('./objective-transcript.ts');
const { runProtocolSubcommand } = await import('./protocol.ts');
const { seedDelivery } = await import('./test-helpers.ts');
const { buildDeliveryReport } = await import('../packages/core/service/delivery-report.ts');
const { resolveObjectiveIdForRest } = await import('./objective-ref.ts');
const { postProjectRepositoryRead } = await import('./repository-reads.ts');
const client = dbModule.requireDatabaseClient();

type WorkspaceSnapshotEntry = {
  workspaceId: string;
  workspaceUserId: string;
  roleKeys: string[];
  workspace: { id: string; slug: string; name: string; kind: string };
};

let workspaceA: WorkspaceSnapshotEntry;
let workspaceB: WorkspaceSnapshotEntry;
let objectiveDisplayId: string;

async function snapshotEntry(workspaceId: string): Promise<WorkspaceSnapshotEntry> {
  const row = await client.get<{
    id: string;
    slug: string;
    name: string;
    kind: string;
    workspace_user_id: string;
  }>(
    `SELECT w.id, w.slug, w.name, w.kind, wu.id AS workspace_user_id
       FROM workspaces w
       JOIN workspace_users wu ON wu.workspace_id = w.id
      WHERE w.id = ? AND wu.profile_id = 'operator-user'
        AND w.deleted_at IS NULL AND wu.deleted_at IS NULL`,
    [workspaceId]
  );
  assert.ok(row);
  const roles = await client.all<{ role_key: string }>(
    `SELECT role_key FROM role_assignments
      WHERE workspace_id = ? AND workspace_user_id = ? AND deleted_at IS NULL`,
    [workspaceId, row.workspace_user_id]
  );
  return {
    workspaceId,
    workspaceUserId: row.workspace_user_id,
    roleKeys: roles.map(role => role.role_key),
    workspace: { id: row.id, slug: row.slug, name: row.name, kind: row.kind }
  };
}

async function withAuthorized<T>(
  workspaces: WorkspaceSnapshotEntry[],
  fn: () => Promise<T>
): Promise<T> {
  return dbModule.withRequestContextAsync(async () => {
    dbModule.setActiveProfileId('operator-user');
    dbModule.setAuthorizedWorkspacesContext({
      organizationId: 'test-organization',
      workspaces
    });
    dbModule.setActiveWorkspaceContext(null);
    dbModule.setActiveWorkspaceUser(null);
    return fn();
  });
}

before(async () => {
  workspaceA = await snapshotEntry(fixture.workspaceAId);
  workspaceB = await snapshotEntry(fixture.secondary.id);
  const objective = await client.get<{ display_key: string }>(
    `SELECT display_key FROM objectives WHERE id = ?`,
    [fixture.objectiveId]
  );
  assert.ok(objective);
  objectiveDisplayId = `${fixture.mission.displayId}.${objective.display_key}`;
});

describe('organization-bounded resource addressing', () => {
  it('resolves mission and objective display ids in a secondary authorized workspace', async () => {
    await withAuthorized([workspaceA, workspaceB], async () => {
      const mission = await getMissionDetail(fixture.mission.displayId);
      assert.equal(mission.id, fixture.mission.id);
      assert.equal(mission.workspaceId, fixture.secondary.id);

      const objective = await resolveObjectiveIdForRest({
        ref: objectiveDisplayId,
        db: client
      });
      assert.equal(objective.id, fixture.objectiveId);
      assert.equal(objective.workspaceId, fixture.secondary.id);
    });
  });

  it('rejects a saved coordinator cursor when the owning workspace is outside consent', async () => {
    const flags = { '--mission-id': fixture.mission.id };
    const snapshot = (await withAuthorized([workspaceA, workspaceB], () =>
      runProtocolSubcommand('mission-status', { flags })
    )) as { cursor: string };
    assert.ok(snapshot.cursor);
    await withAuthorized([workspaceA], () =>
      assert.rejects(
        runProtocolSubcommand('mission-status', {
          flags: { ...flags, '--cursor': snapshot.cursor }
        }),
        { status: 404 }
      )
    );
  });

  it('returns not found for a repository read on a project in an unauthorized workspace', async () => {
    // The handler behind `POST /api/projects/:id/repository-reads`. The body is
    // valid, so the 404 comes from project authorization, not request parsing.
    await withAuthorized([workspaceA], () =>
      assert.rejects(
        postProjectRepositoryRead({
          projectId: fixture.project.id,
          body: {
            operation: 'observe',
            operationId: 'repository-read-denied',
            executionTargetId: 'any-execution-target',
            projectId: fixture.project.id,
            resourceKey: 'any-resource-key'
          }
        }),
        { status: 404, message: 'Project not found' }
      )
    );
  });

  it('returns not found instead of leaking labels when consent excludes the owning workspace', async () => {
    await withAuthorized([workspaceA], async () => {
      await assert.rejects(
        () => getMissionDetail(fixture.mission.displayId),
        (error: unknown) => {
          assert.equal((error as { status?: number }).status, 404);
          assert.equal((error as Error).message, 'Mission not found');
          assert.ok(!(error as Error).message.includes(fixture.secondary.name));
          return true;
        }
      );
      await assert.rejects(
        () => resolveObjectiveIdForRest({ ref: objectiveDisplayId, db: client }),
        (error: unknown) => {
          assert.equal((error as { status?: number }).status, 404);
          assert.equal((error as Error).message, 'Objective not found');
          return true;
        }
      );
    });
  });
});

/**
 * The organization-aggregate reads (refactor review 2026-12-13, F1): with the caller a
 * member of both workspaces of one organization but holding the read permission in only
 * one, every aggregate read lists that workspace's rows and skips the other without
 * failing. Pinned on both authorization paths: a session snapshot, where the restricted
 * membership carries no roles, and the loopback path (no snapshot), where its live role
 * rows are withdrawn for the duration of the read.
 */
describe('organization-aggregate reads skip a workspace without the permission', () => {
  type Seeded = { missionId: string; objectiveId: string; queuedObjectiveId: string };
  const seeded = new Map<string, Seeded>();

  async function seedWorkspace(workspaceId: string): Promise<Seeded> {
    const project = await createProject({ name: `Aggregate ${workspaceId}`, workspaceId });
    assert.equal(project.workspaceId, workspaceId);
    const mission = await createMission({
      projectId: project.id,
      title: `Aggregate mission in ${workspaceId}`,
      firstObjective: 'Run for the aggregate reads'
    });
    assert.equal(mission.workspaceId, workspaceId);
    const objectiveId = mission.objectives[0]!.id;

    // Activity feed: a live run.
    await updateObjective(objectiveId, { state: 'executing' });
    // Inbox missions: due today.
    const today = new Date();
    today.setUTCHours(12, 0, 0, 0);
    await client.run(`UPDATE missions SET due_datetime = ? WHERE id = ?`, [
      today.toISOString(),
      mission.id
    ]);
    // Action items: an open human action from a delivery.
    const summary = 'Delivered.';
    seedDelivery(dbModule.db, {
      workspaceId,
      projectId: project.id,
      missionId: mission.id,
      objectiveId,
      summary,
      payload: {
        deliveryReport: buildDeliveryReport({
          summary,
          deliveryReport: {
            schemaVersion: 1,
            agentReport: {
              humanActions: [{ action: `Act in ${workspaceId}`, category: 'environment' }]
            }
          }
        })
      }
    });
    // Objective queue: a queued objective in its own project.
    const queueProject = await createProject({
      name: `Aggregate queue ${workspaceId}`,
      workspaceId
    });
    const created = (await runProtocolSubcommand('create', {
      flags: {
        '--project-id': queueProject.id,
        '--objectives-json': JSON.stringify([
          { instructions: `Queued in ${workspaceId}`, autoAdvance: true }
        ])
      }
    })) as { objectives: Array<{ id: string }> };
    const queuedObjectiveId = created.objectives[0]!.id;
    const entry = await client.get<{ workspace_id: string }>(
      `SELECT workspace_id FROM run_queue_entries WHERE objective_id = ? AND deleted_at IS NULL`,
      [queuedObjectiveId]
    );
    assert.equal(entry?.workspace_id, workspaceId, 'the queued objective has a Run Queue entry');
    return { missionId: mission.id, objectiveId, queuedObjectiveId };
  }

  before(async () => {
    seeded.set(fixture.workspaceAId, await seedWorkspace(fixture.workspaceAId));
    seeded.set(fixture.secondary.id, await seedWorkspace(fixture.secondary.id));
  });

  /** Every aggregate read, reduced to the workspace ids and seeded row ids it returned. */
  async function readAggregates() {
    const actionItems = (await runProtocolSubcommand('action-items', { flags: {} })) as {
      scope: { kind: string };
      items: Array<{ mission: { id: string }; project: { workspaceId: string } }>;
    };
    assert.equal(actionItems.scope.kind, 'all');
    const queue = (await runProtocolSubcommand('objective-queue', { flags: {} })) as {
      scope: { kind: string };
      queues: Array<{
        project: { workspaceId: string };
        entries: Array<{ objective: { id: string } }>;
      }>;
    };
    assert.equal(queue.scope.kind, 'all');
    const feed = await listActivityFeed();
    const inbox = await listInboxMissions();
    const transcript = await listObjectiveTranscript();
    return {
      'action-items': {
        workspaceIds: actionItems.items.map(item => item.project.workspaceId),
        ids: actionItems.items.map(item => item.mission.id)
      },
      'objective-queue': {
        workspaceIds: queue.queues.map(group => group.project.workspaceId),
        ids: queue.queues.flatMap(group => group.entries.map(entry => entry.objective.id))
      },
      'activity feed': {
        workspaceIds: feed.items.map(item => item.workspaceId),
        ids: feed.items.map(item => ('missionId' in item ? item.missionId : ''))
      },
      'inbox missions': {
        workspaceIds: inbox.missions.map(mission => mission.workspaceId),
        ids: inbox.missions.map(mission => mission.id)
      },
      'objective transcript': {
        workspaceIds: transcript.items.map(item => item.workspaceId),
        ids: transcript.items.map(item => item.id)
      }
    };
  }

  function expectedId(read: string, rows: Seeded): string {
    if (read === 'objective-queue') return rows.queuedObjectiveId;
    if (read === 'objective transcript') return rows.objectiveId;
    return rows.missionId;
  }

  function assertOnly(
    reads: Awaited<ReturnType<typeof readAggregates>>,
    permittedId: string,
    deniedId: string
  ) {
    const permitted = seeded.get(permittedId)!;
    const denied = seeded.get(deniedId)!;
    for (const [read, result] of Object.entries(reads)) {
      assert.ok(result.workspaceIds.length > 0, `${read}: the permitted workspace is read`);
      assert.deepEqual(
        [...new Set(result.workspaceIds)],
        [permittedId],
        `${read}: only the permitted workspace's rows`
      );
      assert.ok(result.ids.includes(expectedId(read, permitted)), `${read}: permitted row listed`);
      assert.ok(!result.ids.includes(expectedId(read, denied)), `${read}: denied row skipped`);
    }
  }

  /** Withdraw the operator's live role rows in `workspaceId` while `fn` runs (loopback path). */
  async function withoutLiveRoles<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const workspaceUserId =
      workspaceId === workspaceA.workspaceId
        ? workspaceA.workspaceUserId
        : workspaceB.workspaceUserId;
    const roles = await client.all<{ id: string }>(
      `SELECT id FROM role_assignments
        WHERE workspace_id = ? AND workspace_user_id = ? AND deleted_at IS NULL`,
      [workspaceId, workspaceUserId]
    );
    assert.ok(roles.length > 0);
    const marks = roles.map(() => '?').join(', ');
    const ids = roles.map(role => role.id);
    await client.run(`UPDATE role_assignments SET deleted_at = ? WHERE id IN (${marks})`, [
      new Date().toISOString(),
      ...ids
    ]);
    try {
      return await fn();
    } finally {
      await client.run(`UPDATE role_assignments SET deleted_at = NULL WHERE id IN (${marks})`, ids);
    }
  }

  for (const deniedSide of ['A', 'B'] as const) {
    const ids = () =>
      deniedSide === 'A'
        ? { permitted: fixture.secondary.id, denied: fixture.workspaceAId }
        : { permitted: fixture.workspaceAId, denied: fixture.secondary.id };

    it(`session snapshot: lists only the permitted workspace when ${deniedSide} lacks the permission`, async () => {
      const { permitted, denied } = ids();
      const entries = [workspaceA, workspaceB].map(entry =>
        entry.workspaceId === denied ? { ...entry, roleKeys: [] } : entry
      );
      const reads = await withAuthorized(entries, readAggregates);
      assertOnly(reads, permitted, denied);
    });

    it(`loopback: lists only the permitted workspace when ${deniedSide} lacks the permission`, async () => {
      const { permitted, denied } = ids();
      const reads = await withoutLiveRoles(denied, readAggregates);
      assertOnly(reads, permitted, denied);
    });
  }

  it('reads both workspaces when the caller holds the permission in both', async () => {
    for (const reads of [
      await withAuthorized([workspaceA, workspaceB], readAggregates),
      await readAggregates()
    ]) {
      for (const [read, result] of Object.entries(reads)) {
        assert.deepEqual(
          [...new Set(result.workspaceIds)].sort(),
          [fixture.workspaceAId, fixture.secondary.id].sort(),
          `${read}: both workspaces`
        );
      }
    }
  });

  it('a permission list means all of them, not any one', async () => {
    const both = [fixture.workspaceAId, fixture.secondary.id].sort();
    const workspaceIds = (scopes: Array<{ workspaceId: string }>) =>
      scopes.map(scope => scope.workspaceId).sort();
    await withAuthorized([workspaceA, workspaceB], async () => {
      // A token scoped to mission:read keeps the role grants for it and drops objective:read.
      dbModule.setActiveTokenAuth({
        workspaceUserId: workspaceA.workspaceUserId,
        tokenId: 'mission-read-only',
        scopeGrants: ['mission:read']
      });
      assert.deepEqual(
        workspaceIds(await authorizedWorkspaceScopesInActiveOrganization('mission:read')),
        both
      );
      assert.deepEqual(
        await authorizedWorkspaceScopesInActiveOrganization(['mission:read', 'objective:read']),
        []
      );
      assert.deepEqual((await listObjectiveTranscript()).items, []);
    });
    await withAuthorized([workspaceA, workspaceB], async () => {
      assert.deepEqual(
        workspaceIds(
          await authorizedWorkspaceScopesInActiveOrganization(['mission:read', 'objective:read'])
        ),
        both
      );
    });
  });
});

after(async () => {
  await client.close();
});
