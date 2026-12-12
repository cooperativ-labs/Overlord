import {
  LAUNCHABLE_OBJECTIVE_STATES,
  type ObjectiveState,
  QUEUE_LAUNCH_STATE_PREFERENCE
} from '@overlord/contract';
import { ServiceError } from '@overlord/core/service/errors';
import { createMissionWithObjectives, listObjectives } from '@overlord/core/service/missions';
import { createProject } from '@overlord/core/service/projects';
import { loadMissionContext } from '@overlord/core/service/protocol';
import { createSeededServiceContext } from '@overlord/core/service/test-helpers';
import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveActiveObjectiveId } from '../src/commands/launch.ts';

/** `[state, instructions?]` per objective, in position order. */
type Row = [ObjectiveState, string?];
type Expected = number | 'ambiguous';

const CASES: Array<{ name: string; rows: Row[]; expected: Expected }> = [
  { name: 'executing wins', rows: [['draft'], ['launching'], ['executing']], expected: 2 },
  { name: 'launching beats delivering', rows: [['pending_delivery'], ['launching']], expected: 1 },
  { name: 'delivering beats submitted', rows: [['submitted'], ['pending_delivery']], expected: 1 },
  { name: 'submitted beats an earlier draft', rows: [['draft'], ['submitted']], expected: 1 },
  { name: 'a blank draft is skipped', rows: [['draft', ''], ['draft']], expected: 1 },
  { name: 'only blank drafts', rows: [['complete'], ['draft', ''], ['draft', '']], expected: 1 },
  { name: 'two executing', rows: [['executing'], ['executing']], expected: 'ambiguous' },
  { name: 'two launching', rows: [['launching'], ['launching']], expected: 'ambiguous' },
  {
    name: 'two delivering',
    rows: [['pending_delivery'], ['pending_delivery']],
    expected: 'ambiguous'
  }
];

test('CLI and server resolve the same active objective', async t => {
  const { db, ctx } = await createSeededServiceContext({ source: 'protocol' });
  const project = await createProject({ ctx, name: 'Resolution parity' });

  for (const { name, rows, expected } of CASES) {
    await t.test(name, async () => {
      const { mission, objectives } = await createMissionWithObjectives({
        ctx,
        projectId: project.id,
        objectives: rows.map((_, index) => ({ instructions: `Objective ${index}` }))
      });
      for (const [index, [state, instructions]] of rows.entries()) {
        await ctx.db.run('UPDATE objectives SET state = ?, instruction_text = ? WHERE id = ?', [
          state,
          instructions ?? `Objective ${index}`,
          objectives[index]!.id
        ]);
      }
      // The shape `GET /api/missions/:id` hands the CLI.
      const dto = {
        objectives: (await listObjectives({ ctx, missionId: mission.id })).map(row => ({
          id: row.id,
          position: row.position,
          state: row.state,
          instructionText: row.objective
        }))
      };
      const server = loadMissionContext({ ctx, missionId: mission.displayId });

      if (expected === 'ambiguous') {
        await assert.rejects(
          server,
          (error: unknown) =>
            error instanceof ServiceError && error.code === 'ambiguous_active_objective'
        );
        assert.throws(() => resolveActiveObjectiveId(dto), /Multiple active objectives/);
        return;
      }
      assert.equal((await server).objective.id, objectives[expected]!.id);
      assert.equal(resolveActiveObjectiveId(dto), objectives[expected]!.id);
    });
  }

  await db.close();
});

test('CLI resolves nothing for a finished or empty mission', () => {
  assert.equal(
    resolveActiveObjectiveId({ objectives: [{ id: 'a', position: 0, state: 'complete' }] }),
    undefined
  );
  assert.equal(resolveActiveObjectiveId({ objectives: [] }), undefined);
  assert.equal(resolveActiveObjectiveId({}), undefined);
});

test('the attach queue preference covers exactly the launchable states', () => {
  assert.deepEqual(
    [...QUEUE_LAUNCH_STATE_PREFERENCE].sort(),
    [...LAUNCHABLE_OBJECTIVE_STATES].sort()
  );
});
