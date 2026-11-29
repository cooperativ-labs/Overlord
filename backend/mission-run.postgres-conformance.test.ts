import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  bindWebappDatabaseClient,
  conformanceAdapters,
  createConformanceDatabase
} from './test-helpers.ts';

process.env.OVERLORD_SQLITE_PATH = path.join(
  mkdtempSync(path.join(process.env.OVERLORD_TMPDIR ?? tmpdir(), 'bounded-')),
  'ambient.sqlite'
);
for (const adapter of conformanceAdapters()) {
  test(`bounded coordinator runs survive retries, shared queue edits and review [${adapter}]`, async t => {
    const { db, cleanup } = await createConformanceDatabase(adapter, 'ovld_bounded');
    t.after(cleanup);
    await bindWebappDatabaseClient({ client: db });
    const { createMission, createObjective, createProject, createProjectResource, updateMission } =
      await import('./repository.ts');
    const { createIsolatedCheckout } = await import('@overlord/core/service/test-checkout');
    const { dispatchProjectRunQueues } = await import('./run-queue-dispatch-worker.ts');
    const { runProtocolSubcommand } = await import('./protocol.ts');
    const { dispatchMcpRequest } = await import('../mcp/server.ts');
    const { createRunQueue, enqueueRunQueueEntry, removeRunQueueEntry } =
      await import('../packages/core/service/run-queue.ts');
    const project = await createProject({ name: 'Coordinator run' });
    await createProjectResource(project.id, {
      directoryPath: createIsolatedCheckout('bounded-checkout-'),
      executionTargetId: null,
      isPrimary: true
    });
    const mission = await createMission({ projectId: project.id, firstObjective: 'First' });
    await updateMission(mission.id, { allowParallelObjectives: true });
    const first = mission.objectives[0]!.id;
    const second = (await createObjective({ missionId: mission.id, instructionText: 'Second' })).id;
    const manual = (
      await createObjective({ missionId: mission.id, instructionText: 'Manual check' })
    ).id;
    const last = (await createObjective({ missionId: mission.id, instructionText: 'Final step' }))
      .id;
    const omitted = (
      await createObjective({ missionId: mission.id, instructionText: 'Leave idle' })
    ).id;
    const unrelated = await createMission({ projectId: project.id, firstObjective: 'Unrelated' });
    const peer = unrelated.objectives[0]!.id;
    await db.run("UPDATE objectives SET assigned_agent='codex' WHERE project_id=?", [project.id]);
    await db.run("UPDATE objectives SET assigned_agent='manual' WHERE id=?", [manual]);
    const shared = await createRunQueue(db, project.id, 'Shared', null);
    await enqueueRunQueueEntry(db, project.id, first, { queueId: shared.id, cascade: false });
    const protocol = (action: string, flags: Record<string, string> = {}) =>
      runProtocolSubcommand('mission-run', {
        flags: { '--action': action, '--mission-id': mission.id, ...flags }
      }) as Promise<Record<string, any>>;
    async function inspect(runId: string) {
      const rpc = (await dispatchMcpRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'overlord_mission_run',
          arguments: { action: 'inspect', missionId: mission.displayId, runId }
        }
      })) as Record<string, any>;
      assert.ok(!rpc.result.isError, JSON.stringify(rpc.result));
      return rpc.result.structuredContent;
    }
    const preview = () =>
      protocol('preview', {
        '--objectives-json': JSON.stringify([first, second, manual, last]),
        '--reviews-json': JSON.stringify([second]),
        '--parallelism': '2'
      });
    const stale = await preview();
    await enqueueRunQueueEntry(db, project.id, peer, { queueId: shared.id, cascade: false });
    await assert.rejects(protocol('start', { '--run-id': stale.runId }), /Preview changed/);
    const accepted = await preview();
    assert.ok(accepted.plan.suppressedCascade.includes(omitted));
    assert.deepEqual(accepted.plan.sharedQueuePeers, [peer]);
    const flags = { '--run-id': accepted.runId };
    const [a, b] = await Promise.all([protocol('start', flags), protocol('start', flags)]);
    assert.deepEqual(a, b);
    assert.deepEqual(Object.keys(a.progress.requests), [first, second]);
    assert.deepEqual(await inspect(a.runId), a);
    const { runProtocolCommand } = await import('../cli/src/commands.ts');
    const { openCliRuntime } = await import('../cli/src/runtime.ts');
    const runtime = openCliRuntime();
    const { mock } = await import('node:test');
    const output = mock.method(process.stdout, 'write', () => true);
    runtime.backend.post = async ({ path: route, body }) => {
      assert.equal(route, '/api/protocol/mission-run');
      return (await runProtocolSubcommand(
        'mission-run',
        body as Parameters<typeof runProtocolSubcommand>[1]
      )) as never;
    };
    try {
      await runProtocolCommand({
        runtime,
        subcommand: 'mission-run',
        args: ['--action', 'inspect', '--mission-id', mission.id, '--run-id', a.runId]
      });
      assert.deepEqual(JSON.parse(String(output.mock.calls.at(-1)!.arguments[0])), a);
    } finally {
      output.mock.restore();
      runtime.close();
    }
    await assert.rejects(
      protocol('inspect', { ...flags, '--mission-id': unrelated.id }),
      /not found/i
    );
    await Promise.all([
      enqueueRunQueueEntry(db, project.id, omitted, { queueId: shared.id, cascade: false }),
      dispatchProjectRunQueues(db, project.id)
    ]);
    await db.run("UPDATE objectives SET state='complete' WHERE id IN (?,?)", [first, second]);
    await dispatchProjectRunQueues(db, project.id);
    assert.equal((await inspect(a.runId)).progress.hold, 'review:' + second);
    assert.equal((await protocol('resume', flags)).progress.hold, 'review:' + second);
    assert.equal(
      (await protocol('resume', { ...flags, '--approve-review': second })).progress.hold,
      'manual:' + manual
    );
    const changedEntry = await enqueueRunQueueEntry(db, project.id, last, {
      queueId: shared.id,
      cascade: false
    });
    await db.run("UPDATE objectives SET state='complete' WHERE id=?", [manual]);
    await dispatchProjectRunQueues(db, project.id);
    assert.equal((await inspect(a.runId)).progress.hold, 'queue_changed:' + last);
    assert.equal(
      (await db.all('SELECT id FROM execution_requests WHERE project_id=?', [project.id])).length,
      2
    );
    await removeRunQueueEntry(db, changedEntry.id);
    await dispatchProjectRunQueues(db, project.id);
    const final = await inspect(a.runId);
    assert.deepEqual(Object.keys(final.progress.requests), [first, second, last]);
    assert.equal(
      (await db.all('SELECT id FROM execution_requests WHERE project_id=?', [project.id])).length,
      3
    );
    for (const id of [omitted, peer])
      assert.equal(
        (await db.get<{ state: string }>('SELECT state FROM objectives WHERE id=?', [id]))?.state,
        'draft'
      );
    await db.run("UPDATE objectives SET state='complete' WHERE id=?", [last]);
    await dispatchProjectRunQueues(db, project.id);
    assert.equal((await inspect(a.runId)).state, 'complete');
  });
}
