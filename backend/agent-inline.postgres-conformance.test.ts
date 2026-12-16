/**
 * Inline executor and the `delegated` status on both adapters (mission coo:1528
 * Part B, ADR 0171): the migrated schema admits `delegated` only with a lease,
 * the runner wake trigger and claim never see it, lease expiry frees the
 * objective without requeueing, attach binds it, and concurrent inline launches
 * of one objective leave one delegation.
 */
import { createIsolatedCheckout } from '@overlord/core/service/test-checkout';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  bindWebappDatabaseClient,
  conformanceAdapters,
  createConformanceDatabase
} from './test-helpers.ts';

for (const adapter of conformanceAdapters()) {
  describe(`inline delegation [${adapter}]`, () => {
    async function setup(name: string) {
      const { db, cleanup } = await createConformanceDatabase(adapter, 'ovld_agent_inline');
      await bindWebappDatabaseClient({ client: db });
      const repo = await import('./repository.ts');
      const project = await repo.createProject({ name });
      await repo.createProjectResource(project.id, {
        directoryPath: createIsolatedCheckout('ovld-agent-inline-pg-'),
        executionTargetId: null,
        isPrimary: true
      });
      const mission = await repo.createMission({ projectId: project.id, firstObjective: 'Inline' });
      const objectiveId = mission.objectives[0]!.id;
      await db.run(`UPDATE objectives SET assigned_agent = 'codex' WHERE mission_id = ?`, [
        mission.id
      ]);
      return { db, cleanup, project, missionId: mission.id, objectiveId };
    }

    it('delegates, is never claimed, expires without requeueing and frees the objective', async () => {
      const { db, cleanup, objectiveId } = await setup('Inline lifecycle');
      try {
        const { launchObjectiveAsAgent } = await import('./execution/launch.ts');
        const { expireStaleExecutionRequests } =
          await import('../packages/core/service/execution-requests.ts');
        const { buildWebappServiceContext } = await import('./db.ts');
        const launched = await launchObjectiveAsAgent({
          objectiveRef: objectiveId,
          inline: { leaseMs: 60_000 }
        });
        assert.equal(launched.request.status, 'delegated');
        assert.ok(launched.request.delegationExpiresAt);
        const lease = Date.parse(launched.request.delegationExpiresAt) - Date.now();
        assert.ok(lease > 50_000 && lease <= 61_000, String(lease));

        // The schema refuses a delegation without its lease.
        await assert.rejects(
          db.run(`UPDATE execution_requests SET delegation_expires_at = NULL WHERE id = ?`, [
            launched.request.id
          ]),
          /check constraint|CHECK constraint/i
        );

        if (adapter === 'postgres') {
          // The claim long-poll wake hint fires for `queued` only.
          const fn = await db.get<{ def: string }>(
            `SELECT pg_get_functiondef('notify_execution_request_queued'::regproc) AS def`
          );
          assert.match(fn!.def, /NEW\.status = 'queued'/);
        }

        const { claimNextExecutionRequest } =
          await import('../packages/core/service/execution-requests.ts');
        const claimed = await claimNextExecutionRequest({ ctx: buildWebappServiceContext() }).catch(
          () => null
        );
        assert.notEqual(claimed?.id, launched.request.id, 'a runner never claims a delegation');

        await db.run(`UPDATE execution_requests SET delegation_expires_at = ? WHERE id = ?`, [
          new Date(Date.now() - 1000).toISOString(),
          launched.request.id
        ]);
        await expireStaleExecutionRequests({ ctx: buildWebappServiceContext() });
        const row = await db.get<{ status: string }>(
          'SELECT status FROM execution_requests WHERE id = ?',
          [launched.request.id]
        );
        assert.equal(row?.status, 'expired');
        const objective = await db.get<{ state: string }>(
          'SELECT state FROM objectives WHERE id = ?',
          [objectiveId]
        );
        assert.equal(objective?.state, 'draft');
        const queued = await db.get<{ n: number | string }>(
          `SELECT COUNT(*) AS n FROM execution_requests WHERE objective_id = ? AND status = 'queued'`,
          [objectiveId]
        );
        assert.equal(Number(queued?.n), 0, 'never requeued');
      } finally {
        await cleanup();
      }
    });

    it('attach with the request id binds a delegation in the attach transaction', async () => {
      const { db, cleanup, missionId, objectiveId } = await setup('Inline attach');
      try {
        const { launchObjectiveAsAgent } = await import('./execution/launch.ts');
        const { runProtocolSubcommand } = await import('./protocol.ts');
        const launched = await launchObjectiveAsAgent({ objectiveRef: objectiveId, inline: {} });
        await runProtocolSubcommand('attach', {
          flags: {
            '--mission-id': missionId,
            '--execution-request-id': launched.request.id,
            '--agent': 'claude'
          }
        });
        const row = await db.get<{ status: string; launched_session_id: string | null }>(
          'SELECT status, launched_session_id FROM execution_requests WHERE id = ?',
          [launched.request.id]
        );
        assert.equal(row?.status, 'launched');
        assert.ok(row?.launched_session_id);
        const objective = await db.get<{ state: string }>(
          'SELECT state FROM objectives WHERE id = ?',
          [objectiveId]
        );
        assert.equal(objective?.state, 'executing');
      } finally {
        await cleanup();
      }
    });

    it('concurrent inline launches of one objective leave one delegation', async () => {
      const { db, cleanup, objectiveId } = await setup('Inline race');
      try {
        const { launchObjectiveAsAgent } = await import('./execution/launch.ts');
        const settled = await Promise.allSettled([
          launchObjectiveAsAgent({ objectiveRef: objectiveId, inline: {} }),
          launchObjectiveAsAgent({ objectiveRef: objectiveId, inline: {} }),
          launchObjectiveAsAgent({ objectiveRef: objectiveId })
        ]);
        for (const result of settled)
          assert.equal(
            result.status,
            'fulfilled',
            String((result as PromiseRejectedResult).reason)
          );
        const active = await db.all<{ id: string; status: string }>(
          `SELECT id, status FROM execution_requests
            WHERE objective_id = ? AND status IN ('queued', 'claimed', 'launching', 'delegated')`,
          [objectiveId]
        );
        assert.equal(active.length, 1, JSON.stringify(active));
      } finally {
        await cleanup();
      }
    });
  });
}
