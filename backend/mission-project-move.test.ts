import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  bindWebappDatabaseClient,
  bootstrapIntegrationTestDb,
  type ConformanceAdapter,
  conformanceAdapters,
  createConformanceDatabase
} from './test-helpers.ts';

/**
 * Adapter conformance for cross-project mission moves on the hosted-backend
 * Postgres path.
 *
 * The same battery runs against SQLite (always) and PostgreSQL (when
 * `TEST_DATABASE_URL` points at a reachable Postgres). Postgres must defer the
 * objectives `(project_id, mission_id)` FK so denormalized rows can repoint
 * before the mission row in one transaction.
 */

const adapters = conformanceAdapters();

/** SQLite keeps the suite's file-backed integration bootstrap; Postgres binds a conformance schema. */
async function open(adapter: ConformanceAdapter): Promise<{ cleanup: () => Promise<void> }> {
  if (adapter === 'sqlite') {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ovld-project-move-'));
    await bootstrapIntegrationTestDb({ sqlitePath: path.join(dir, 'Overlord.sqlite') });
    return { cleanup: async () => {} };
  }
  const handle = await createConformanceDatabase(adapter, 'ovld_move_test');
  await bindWebappDatabaseClient({ client: handle.db });
  return handle;
}

async function runMissionProjectMoveCase(): Promise<void> {
  const { createProject, createMission, updateMission, getMissionDetail, listProjectStatuses } =
    await import('./repository.ts');

  const p1 = await createProject({ name: 'Project A' });
  const p2 = await createProject({ name: 'Project B' });
  const mission = await createMission({ projectId: p1.id, firstObjective: 'Move me' });
  assert.equal(mission.projectId, p1.id);

  // A delivered risk is a mission item whose denormalized project follows the mission.
  const { requireDatabaseClient } = await import('./db.ts');
  const { buildDeliveryReport } = await import('../packages/core/service/delivery-report.ts');
  const { insertDeliveryMissionItems } = await import('../packages/core/service/mission-items.ts');
  const db = requireDatabaseClient();
  const deliveredAt = new Date().toISOString();
  const delivery = {
    id: `delivery-move-${Date.now()}`,
    workspaceId: mission.workspaceId,
    projectId: p1.id,
    missionId: mission.id,
    objectiveId: mission.objectives[0]!.id,
    deliveredAt
  };
  const report = buildDeliveryReport({
    summary: 'Moved work.',
    deliveryReport: { schemaVersion: 1, agentReport: { knownRisks: ['Moves are rare.'] } }
  });
  await db.run(
    `INSERT INTO deliveries (id, workspace_id, project_id, mission_id, objective_id, summary,
                             payload_json, delivered_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'Moved work.', ?, ?, ?, ?)`,
    [
      delivery.id,
      delivery.workspaceId,
      p1.id,
      mission.id,
      delivery.objectiveId,
      JSON.stringify({ deliveryReport: report }),
      deliveredAt,
      deliveredAt,
      deliveredAt
    ]
  );
  await insertDeliveryMissionItems(db, {
    delivery,
    report,
    attribution: { actorWorkspaceUserId: null, actorTokenId: null, source: 'webapp' }
  });
  const eventId = `event-move-${mission.id}`;
  await db.run(
    `INSERT INTO mission_events (id, workspace_id, project_id, mission_id, type, summary, source, created_at)
     VALUES (?, ?, ?, ?, 'update', 'Confirm project move', 'agent', ?)`,
    [eventId, mission.workspaceId, p1.id, mission.id, delivery.deliveredAt]
  );

  const updated = await updateMission(mission.id, { projectId: p2.id });
  const indexedProjects = await db.all<{ entity_id: string; project_id: string }>(
    'SELECT entity_id, project_id FROM search_documents WHERE mission_id = ? AND workspace_id = ?',
    [mission.id, mission.workspaceId]
  );
  for (const id of [mission.id, mission.objectives[0]!.id, delivery.id, eventId]) {
    assert.equal(
      indexedProjects.find(doc => doc.entity_id === id)?.project_id,
      p2.id,
      `search document ${id} follows the mission to its new project`
    );
  }
  const movedItems = await db.all<{ id: string; project_id: string }>(
    'SELECT id, project_id FROM mission_items WHERE mission_id = ?',
    [mission.id]
  );
  assert.deepEqual(
    movedItems.map(item => item.project_id),
    [p2.id],
    'mission items follow the mission to its new project'
  );
  const itemChange = await db.get<{ changed_fields_json: string }>(
    `SELECT changed_fields_json FROM entity_changes
      WHERE entity_type = 'mission_item' AND entity_id = ? ORDER BY seq DESC LIMIT 1`,
    [movedItems[0]!.id]
  );
  assert.deepEqual(JSON.parse(itemChange!.changed_fields_json), ['project_id']);
  assert.equal(updated.projectId, p2.id);
  const p2Default = (await listProjectStatuses(p2.id)).find(status => status.isDefault)!;
  assert.equal(updated.statusId, p2Default.id, 'the target project receives its matching status');

  const detail = await getMissionDetail(mission.id);
  assert.equal(detail.projectId, p2.id);
  assert.equal(detail.objectives.length, 1);
  assert.equal(detail.objectives[0]?.projectId, p2.id);

  const p2Execute = (await listProjectStatuses(p2.id)).find(status => status.type === 'execute')!;
  await assert.rejects(
    updateMission(mission.id, { projectId: p1.id, statusId: p2Execute.id }),
    (error: unknown) => (error as { status?: number }).status === 409
  );
}

/**
 * A Run Queue belongs to its project, so a mission whose objective holds a live
 * queue entry cannot leave that project: the move is refused (409
 * `mission_has_queued_objectives`) and nothing changes. Once the entry is removed
 * the move succeeds on both adapters, the mission's finished queue history no
 * longer pins it to the source project, and it can be queued in the target.
 */
async function runQueuedMissionProjectMoveCase(): Promise<void> {
  const { createProject, createMission, updateMission, getMissionDetail } =
    await import('./repository.ts');
  const { deleteRunQueueEntry, getProjectRunQueues, postProjectRunQueue, postRunQueueEntry } =
    await import('./run-queue.ts');
  const { requireDatabaseClient } = await import('./db.ts');
  const db = requireDatabaseClient();

  const p1 = await createProject({ name: 'Queue source' });
  const p2 = await createProject({ name: 'Queue target' });
  const mission = await createMission({ projectId: p1.id, firstObjective: 'Queued work' });
  const objectiveId = mission.objectives[0]!.id;

  const entry = await postRunQueueEntry(p1.id, { objectiveId });
  assert.equal(entry.state, 'waiting');

  await assert.rejects(updateMission(mission.id, { projectId: p2.id }), (error: unknown) => {
    const apiError = error as { status?: number; code?: string };
    return apiError.status === 409 && apiError.code === 'mission_has_queued_objectives';
  });
  const unchanged = await getMissionDetail(mission.id);
  assert.equal(unchanged.projectId, p1.id, 'a refused move leaves the mission where it was');
  assert.equal(unchanged.objectives[0]?.projectId, p1.id);
  const stillQueued = await db.get<{ project_id: string; deleted_at: string | null }>(
    'SELECT project_id, deleted_at FROM run_queue_entries WHERE id = ?',
    [entry.id]
  );
  assert.equal(stillQueued?.project_id, p1.id);
  assert.equal(stillQueued?.deleted_at, null, 'a refused move keeps the queue entry');

  // Removing the entry leaves soft-deleted queue history in the source project.
  await deleteRunQueueEntry(entry.id);
  // A pristine mission queue (never held an entry) is also tied to the mission.
  await postProjectRunQueue(p1.id, { name: 'Pristine mission queue', missionId: mission.id });

  const moved = await updateMission(mission.id, { projectId: p2.id });
  assert.equal(moved.projectId, p2.id);
  assert.equal(moved.objectives[0]?.projectId, p2.id);
  const leftover = await db.all<{ id: string }>(
    'SELECT id FROM run_queue_entries WHERE mission_id = ? AND project_id = ?',
    [mission.id, p1.id]
  );
  assert.deepEqual(leftover, [], 'no queue entry of the mission stays in the source project');
  const sourceQueues = (await getProjectRunQueues(p1.id)).queues;
  assert.equal(
    sourceQueues.some(queue => queue.missionId === mission.id),
    false,
    'the source project keeps no live queue for the departed mission'
  );

  // The mission can be queued in its new project.
  const requeued = await postRunQueueEntry(p2.id, { objectiveId });
  assert.equal(requeued.state, 'waiting');
  const targetQueues = (await getProjectRunQueues(p2.id)).queues;
  assert.equal(targetQueues.find(queue => queue.missionId === mission.id)?.entries.length, 1);

  // A mission queue still holding another mission's entry stays in the source
  // project, unlinked from the departing mission, with that entry untouched.
  const host = await createMission({ projectId: p1.id, firstObjective: 'Host mission' });
  const guest = await createMission({ projectId: p1.id, firstObjective: 'Guest work' });
  const hostQueue = await postProjectRunQueue(p1.id, { name: 'Host queue', missionId: host.id });
  const guestEntry = await postRunQueueEntry(p1.id, {
    objectiveId: guest.objectives[0]!.id,
    queueId: hostQueue.id
  });
  assert.equal((await updateMission(host.id, { projectId: p2.id })).projectId, p2.id);
  const keptQueue = (await getProjectRunQueues(p1.id)).queues.find(
    queue => queue.id === hostQueue.id
  );
  assert.equal(keptQueue?.missionId ?? null, null, 'the shared queue is unlinked from the mission');
  assert.deepEqual(
    keptQueue?.entries.map(queued => queued.id),
    [guestEntry.id]
  );
}

for (const adapter of adapters) {
  describe(`mission project move [${adapter}]`, () => {
    it('updates mission project_id via updateMission', async () => {
      const { cleanup } = await open(adapter);
      try {
        await runMissionProjectMoveCase();
      } finally {
        await cleanup();
      }
    });

    it('refuses to move a mission with a queued objective, then moves it once dequeued', async () => {
      const { cleanup } = await open(adapter);
      try {
        await runQueuedMissionProjectMoveCase();
      } finally {
        await cleanup();
      }
    });
  });
}

after(() => {
  if (!process.env.TEST_DATABASE_URL) {
    console.warn(
      '[mission project move postgres-conformance] TEST_DATABASE_URL not set — Postgres battery skipped; SQLite battery ran.'
    );
  }
});
