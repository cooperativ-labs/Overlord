/**
 * Cross-entry launch concurrency (mission coo:1528, ADR 0170): the web-app Run
 * button, a single agent launch, a batch agent launch and the Run Queue
 * dispatcher racing on one mission must leave one active request per objective
 * and one active objective per serial mission, never deadlock, and never let a
 * dispatcher tick start another entry of a mission once an agent launch that
 * paused its queue has committed.
 */
import { createIsolatedCheckout } from '@overlord/core/service/test-checkout';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  bindWebappDatabaseClient,
  conformanceAdapters,
  createConformanceDatabase
} from './test-helpers.ts';

const ACTIVE = ['queued', 'claimed', 'launching', 'launched'];

for (const adapter of conformanceAdapters()) {
  describe(`agent launch races [${adapter}]`, () => {
    async function setup(name: string, objectives: string[], parallel: boolean) {
      const { db, cleanup } = await createConformanceDatabase(adapter, 'ovld_agent_launch_race');
      await bindWebappDatabaseClient({ client: db });
      const repo = await import('./repository.ts');
      const project = await repo.createProject({ name });
      // Project-global checkout and no target: the default executor is "any
      // eligible runner", which an agent launch accepts.
      await repo.createProjectResource(project.id, {
        directoryPath: createIsolatedCheckout('ovld-agent-launch-race-'),
        executionTargetId: null,
        isPrimary: true
      });
      const mission = await repo.createMission({
        projectId: project.id,
        firstObjective: objectives[0]!
      });
      const ids = [mission.objectives[0]!.id];
      for (const text of objectives.slice(1))
        ids.push((await repo.createObjective({ missionId: mission.id, instructionText: text })).id);
      await db.run(`UPDATE objectives SET assigned_agent = 'codex' WHERE mission_id = ?`, [
        mission.id
      ]);
      await repo.updateMission(mission.id, { allowParallelObjectives: parallel });
      return { db, cleanup, project, missionId: mission.id, ids };
    }

    async function activeRequests(
      db: Awaited<ReturnType<typeof setup>>['db'],
      objectiveId: string
    ) {
      return db.all<{ id: string; created_at: string; requested_source: string }>(
        `SELECT id, created_at, requested_source FROM execution_requests
          WHERE objective_id = ? AND deleted_at IS NULL
            AND status IN (${ACTIVE.map(() => '?').join(', ')})`,
        [objectiveId, ...ACTIVE]
      );
    }

    it('REST, single agent, batch and dispatcher keep one active objective on a serial mission', async () => {
      const { db, cleanup, project, missionId, ids } = await setup(
        'Serial race',
        ['A', 'B', 'C'],
        false
      );
      try {
        const [a, b, c] = ids as [string, string, string];
        const queues = await import('./run-queue.ts');
        const { dispatchProjectRunQueues } = await import('./run-queue-dispatch-worker.ts');
        const { launchObjective, launchObjectiveAsAgent } = await import('./execution/launch.ts');
        await queues.postRunQueueEntry(project.id, { objectiveId: c });
        const queue = (await queues.getProjectRunQueues(project.id)).queues[0]!;
        await queues.patchRunQueue(queue.id, { paused: false });

        const settled = await Promise.allSettled([
          launchObjective(a, { agent: 'codex' }),
          launchObjectiveAsAgent({ objectiveRef: b }),
          launchObjectiveAsAgent({ objectiveRef: a, idempotencyKey: 'agent_launch:race-op-1:a' }),
          launchObjectiveAsAgent({ objectiveRef: c }),
          dispatchProjectRunQueues(db, project.id)
        ]);
        for (const result of settled) {
          if (result.status === 'rejected') {
            const code = (result.reason as { code?: string; reason?: string }).reason;
            assert.ok(
              code === 'sibling_active' || /already active/.test(String(result.reason?.message)),
              String(result.reason)
            );
          }
        }
        const blocking = await db.all<{ id: string }>(
          `SELECT id FROM objectives WHERE mission_id = ?
             AND state IN ('launching', 'executing', 'pending_delivery')`,
          [missionId]
        );
        assert.equal(blocking.length, 1, 'one active objective on a serial mission');
        for (const id of ids) assert.ok((await activeRequests(db, id)).length <= 1);
      } finally {
        await cleanup();
      }
    });

    it('a dispatcher tick cannot start another entry once an agent launch paused the queue', async () => {
      const { db, cleanup, project, ids } = await setup('Pause race', ['X', 'Y'], true);
      try {
        const [x, y] = ids as [string, string];
        const queues = await import('./run-queue.ts');
        const { dispatchProjectRunQueues } = await import('./run-queue-dispatch-worker.ts');
        const { launchObjectiveAsAgent } = await import('./execution/launch.ts');
        await queues.postRunQueueEntry(project.id, { objectiveId: x });
        await queues.postRunQueueEntry(project.id, { objectiveId: y });
        const queue = (await queues.getProjectRunQueues(project.id)).queues[0]!;
        await queues.patchRunQueue(queue.id, { paused: false });

        const [launch, tick] = await Promise.allSettled([
          launchObjectiveAsAgent({ objectiveRef: y }),
          dispatchProjectRunQueues(db, project.id)
        ]);
        assert.equal(launch.status, 'fulfilled', String((launch as PromiseRejectedResult).reason));
        assert.equal(tick.status, 'fulfilled', String((tick as PromiseRejectedResult).reason));

        const [agentRequest] = await activeRequests(db, y);
        assert.ok(agentRequest);
        assert.equal(agentRequest.requested_source, 'agent');
        const paused = await db.get<{ paused: number | boolean }>(
          'SELECT paused FROM run_queues WHERE id = ?',
          [queue.id]
        );
        const isPaused = paused?.paused === true || paused?.paused === 1;
        // Either the tick committed first and dispatched X (no waiting entry of
        // the mission was left, so nothing to pause), or the launch committed
        // first, paused the queue, and the tick dispatched nothing.
        const xRequests = await activeRequests(db, x);
        assert.ok(xRequests.length <= 1);
        if (xRequests[0]) {
          assert.equal(xRequests[0].requested_source, 'run_queue');
          assert.ok(xRequests[0].created_at <= agentRequest.created_at);
          assert.equal(isPaused, false);
        } else {
          assert.equal(isPaused, true, 'the launch paused the queue');
        }

        // Every later tick sees the paused queue.
        const before = xRequests.length;
        await dispatchProjectRunQueues(db, project.id);
        assert.equal((await activeRequests(db, x)).length, before);
        assert.equal((await activeRequests(db, y)).length, 1);
      } finally {
        await cleanup();
      }
    });
  });
}
