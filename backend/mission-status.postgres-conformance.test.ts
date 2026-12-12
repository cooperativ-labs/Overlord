import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { listenForTest, routerTestApp } from './http/test-app-fixture.ts';
import {
  bindWebappDatabaseClient,
  conformanceAdapters,
  createConformanceDatabase
} from './test-helpers.ts';

process.env.OVERLORD_SQLITE_PATH = path.join(
  mkdtempSync(path.join(process.env.OVERLORD_TMPDIR ?? tmpdir(), 'coordinator-')),
  'mission-status-ambient.sqlite'
);

for (const adapter of conformanceAdapters()) {
  test(`coordinator snapshots, reconnection and bounded waits [${adapter}]`, async t => {
    const { db, cleanup } = await createConformanceDatabase(adapter, 'ovld_mission_status');
    t.after(cleanup);
    await bindWebappDatabaseClient({ client: db });
    const { createMission, createObjective, createProject, listProjectStatuses, updateMission } =
      await import('./repository.ts');
    const { runProtocolSubcommand } = await import('./protocol.ts');
    const { dispatchMcpRequest } = await import('../mcp/server.ts');
    const project = await createProject({ name: 'Coordinator' });
    const mission = await createMission({ projectId: project.id, firstObjective: 'First worker' });
    await updateMission(mission.id, { allowParallelObjectives: true });
    const first = mission.objectives[0]!;
    const second = await createObjective({
      missionId: mission.id,
      instructionText: 'Parallel worker'
    });
    const protocol = (name: string, flags: Record<string, string>) =>
      runProtocolSubcommand(name, { flags: { '--mission-id': mission.id, ...flags } }) as Promise<
        Record<string, any>
      >;
    async function mcp(args: Record<string, unknown> = {}) {
      const rpc = (await dispatchMcpRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'overlord_mission_status',
          arguments: { missionId: mission.displayId, ...args }
        }
      })) as Record<string, any>;
      assert.ok(!rpc.result.isError, JSON.stringify(rpc.result));
      return rpc.result.structuredContent;
    }
    const entry = await protocol('queue-objective', { '--objective-id': second.displayId });
    const { holdRunQueueEntry } = await import('../packages/core/service/run-queue.ts');
    await holdRunQueueEntry(db, entry.id, new Date().toISOString(), {
      reason: 'mission_busy',
      waitingOnObjectiveId: first.id
    });
    const initial = await mcp();
    assert.equal(initial.objectives[1].queue.waitingReason, 'mission_busy');
    assert.equal(initial.objectives[1].queue.waitingOnObjectiveId, first.id);
    assert.equal(initial.objectives[1].queue.state, 'waiting');
    const timestamp = new Date().toISOString();
    await db.run(
      `INSERT INTO execution_requests
      (id,workspace_id,project_id,mission_id,objective_id,requested_source,status,launch_mode,created_at,updated_at)
      SELECT ?,workspace_id,project_id,mission_id,id,'manual_run','queued','run',?,? FROM objectives WHERE id=?`,
      [randomUUID(), timestamp, timestamp, first.id]
    );
    const queued = await mcp({ cursor: initial.cursor, waitMs: 5000 });
    assert.equal(queued.status, 'changed');
    assert.equal(queued.objectives[0].executionRequest.status, 'queued');
    assert.equal(queued.objectives[0].worker, null);
    await db.run("UPDATE execution_requests SET status='launched' WHERE id=?", [
      queued.objectives[0].executionRequest.id
    ]);
    const awaitingAttach = await mcp({ cursor: queued.cursor });
    assert.equal(awaitingAttach.objectives[0].blockers[0].reason, 'awaiting_worker_attach');
    assert.equal(initial.status, 'snapshot');
    assert.deepEqual(
      initial.objectives.map((o: { worker: unknown }) => o.worker),
      [null, null]
    );
    const active = [];
    for (const [objective, agent] of [
      [first, 'codex'],
      [second, 'claude-code']
    ] as const) {
      const attached = await protocol('attach', {
        '--objective-id': objective.id,
        '--agent': agent
      });
      active.push({ '--objective-id': objective.id, '--session-key': attached.sessionKey });
    }
    await protocol('update', { ...active[0]!, '--summary': 'Ran lifecycle checks' });
    await protocol('ask', { ...active[1]!, '--question': 'Choose release timing?' });
    const running = await mcp({ cursor: awaitingAttach.cursor });
    assert.deepEqual(
      running.objectives.map((o: { worker: { agent: string } }) => o.worker.agent),
      ['codex', 'claude-code']
    );
    assert.equal(running.objectives[0].lastProgress.summary, 'Ran lifecycle checks');
    assert.equal(running.objectives[1].pendingDecisions[0].summary, 'Choose release timing?');
    await protocol('heartbeat', active[0]!);
    assert.deepEqual(
      await protocol('mission-status', { '--cursor': running.cursor, '--wait-ms': '15' }),
      { status: 'timeout', cursor: running.cursor }
    );
    const wait = mcp({ cursor: running.cursor, waitMs: 5000 });
    await protocol('deliver', { ...active[0]!, '--summary': 'Verified first worker' });
    assert.equal((await wait).objectives[0].delivery.summary, 'Verified first worker');
    await protocol('deliver', { ...active[1]!, '--summary': 'Verified second worker' });
    const complete = (await listProjectStatuses(project.id)).find(s => s.type === 'complete')!;
    await updateMission(mission.id, { statusId: complete.id });
    const finished = await mcp();
    assert.equal(finished.mission.statusType, 'complete');
    assert.deepEqual(
      finished.objectives.map((o: { worker: unknown }) => o.worker),
      [null, null]
    );
    const other = await createMission({ projectId: project.id, firstObjective: 'Other' });
    await assert.rejects(
      protocol('mission-status', { '--mission-id': other.id, '--cursor': finished.cursor }),
      { code: 'invalid_cursor' }
    );
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 86_400_001 });
    assert.deepEqual(await mcp({ cursor: finished.cursor }), { status: 'cursor_expired' });
  });
}

for (const adapter of conformanceAdapters()) {
  test(`Claude connector and ChatGPT hosted coordinator see the same live blockers [${adapter}]`, async t => {
    const { db, cleanup } = await createConformanceDatabase(adapter, 'ovld_coordinator_blockers');
    t.after(cleanup);
    const actor = await bindWebappDatabaseClient({ client: db });
    const { createMission, createObjective, createProject, updateMission } =
      await import('./repository.ts');
    const { getLaunchSettings } = await import('./execution/launch-settings.ts');
    const { listWorkspaces } = await import('./workspaces.ts');
    const { runProtocolSubcommand } = await import('./protocol.ts');
    const { handleMcpPost } = await import('../mcp/server.ts');
    const { buildWebappServiceContextForWorkspace, setActiveTokenAuth, withRequestContextAsync } =
      await import('./db.ts');
    const { createAgentRequestHumanRouter } = await import('./agent-request-routes.ts');
    const { createRequest, recordRequestApplication, mintControlPlaneLaunchChannel, getChannel } =
      await import('../packages/core/service/agent-session/index.ts');
    const { holdRunQueueEntry } = await import('../packages/core/service/run-queue.ts');
    const project = await createProject({ name: 'Coordinator blockers' });
    const mission = await createMission({ projectId: project.id, firstObjective: 'Claude worker' });
    await updateMission(mission.id, { allowParallelObjectives: true });
    const claude = mission.objectives[0]!;
    const codex = await createObjective({ missionId: mission.id, instructionText: 'Codex worker' });
    const waiting = await createObjective({
      missionId: mission.id,
      instructionText: 'Waiting worker'
    });
    const protocol = (name: string, flags: Record<string, string>) =>
      runProtocolSubcommand(name, { flags: { '--mission-id': mission.id, ...flags } }) as Promise<
        Record<string, any>
      >;
    const entry = await protocol('queue-objective', { '--objective-id': waiting.id });
    const failed = await createObjective({
      missionId: mission.id,
      instructionText: 'Failed worker'
    });
    await db.run('UPDATE run_queues SET paused = ? WHERE id = ?', [
      adapter === 'postgres' ? false : 0,
      entry.queueId
    ]);
    await holdRunQueueEntry(db, entry.id, new Date().toISOString(), {
      reason: 'mission_busy',
      waitingOnObjectiveId: claude.id
    });
    const attached = await protocol('attach', { '--objective-id': claude.id, '--agent': 'claude' });
    await protocol('ask', {
      '--objective-id': claude.id,
      '--session-key': attached.sessionKey,
      '--question': 'Which release window should I use?'
    });
    const ctx = await buildWebappServiceContextForWorkspace('local-workspace', db, actor);
    const channel = await mintControlPlaneLaunchChannel({
      ctx,
      objectiveId: codex.id,
      adapterKey: 'codex-app-server'
    });
    const codexChannel = await getChannel({ ctx, channelId: channel.channelId });
    const approval = await createRequest({
      ctx,
      channel: codexChannel,
      kind: 'permission',
      summary: 'Confirm build command',
      options: [{ optionId: 'allow', label: 'Allow once', kind: 'allow' }]
    });
    const choice = await createRequest({
      ctx,
      channel: codexChannel,
      kind: 'choice',
      summary: 'Which test target?',
      options: [{ optionId: 'sqlite', label: 'SQLite', kind: 'other' }]
    });
    const now = new Date().toISOString();
    await db.run(
      `INSERT INTO execution_requests
        (id,workspace_id,project_id,mission_id,objective_id,requested_source,status,launch_mode,requested_agent,last_error,created_at,updated_at)
       SELECT ?,workspace_id,project_id,mission_id,id,'manual_run','failed','run','codex','Runner could not open terminal',?,? FROM objectives WHERE id=?`,
      [randomUUID(), now, now, failed.id]
    );
    const server = await listenForTest(
      routerTestApp((app, handle) => {
        app.get(
          '/api/workspaces',
          handle(() => listWorkspaces())
        );
        app.get(
          '/api/workspaces/:id/launch-settings',
          handle(req => getLaunchSettings(req.params.id))
        );
        app.post(
          '/api/protocol/:subcommand',
          handle(req => runProtocolSubcommand(req.params.subcommand, req.body))
        );
        app.use('/api/agent-requests', createAgentRequestHumanRouter());
        app.post('/mcp', (req, res, next) => {
          void withRequestContextAsync(async () => {
            if (req.header('x-test-read-only') === 'true') {
              setActiveTokenAuth({
                workspaceUserId: actor,
                tokenId: null,
                scopeGrants: [
                  'mission:read',
                  'objective:read',
                  'session:read',
                  'event:read',
                  'execution_request:read'
                ]
              });
            }
            await handleMcpPost(req, res, next);
          }).catch(next);
        });
      })
    );
    t.after(() => server.close());
    const scratch = mkdtempSync(
      path.join(process.env.OVERLORD_TMPDIR ?? tmpdir(), 'coordinator-cli-')
    );
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const { renderConnectorMcpShim } = await import('../cli/src/connector-core-render.ts');
    const shim = path.join(scratch, 'overlord-claude.mjs');
    writeFileSync(shim, renderConnectorMcpShim({ adapterKey: 'claude' }));
    const binary = path.join(scratch, 'ovld.mjs');
    const cli = new URL('../cli/src/index.ts', import.meta.url).href;
    writeFileSync(
      binary,
      `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
const result = spawnSync(process.execPath, [
  '--import', 'tsx', '--input-type=module', '--eval',
  ${JSON.stringify(`import { runCli } from ${JSON.stringify(cli)}; await runCli({ primaryCommand: 'ovld', argv: process.argv.slice(1) });`)},
  '--', ...process.argv.slice(2)
], { stdio: 'inherit' });
process.exit(result.status ?? 1);
`,
      { mode: 0o755 }
    );
    async function call(
      client: 'claude' | 'chatgpt',
      name: string,
      args: Record<string, unknown>,
      readOnly = false
    ) {
      const call = {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args }
      };
      let response;
      if (client === 'chatgpt') {
        const http = await fetch(`${server.baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-test-read-only': String(readOnly) },
          body: JSON.stringify(call)
        });
        assert.equal(http.status, 200);
        response = await http.json();
      } else {
        const child = spawn(process.execPath, [shim], {
          env: {
            PATH: process.env.PATH,
            OVLD_BIN: binary,
            OVLD_HOME: scratch,
            OVERLORD_BACKEND_URL: server.baseUrl
          }
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on('data', chunk => stdout.push(Buffer.from(chunk)));
        child.stderr.on('data', chunk => stderr.push(Buffer.from(chunk)));
        const body = JSON.stringify(call);
        child.stdin.end(`${body}\n`);
        const code = await new Promise(resolve => child.on('close', resolve));
        assert.equal(code, 0, Buffer.concat(stderr).toString());
        const line = Buffer.concat(stdout).toString().trim();
        assert.ok(line, Buffer.concat(stderr).toString());
        response = JSON.parse(line);
      }
      const result = response.result;
      assert.ok(result && !result.isError, JSON.stringify(response));
      return result.structuredContent;
    }
    const read = (client: 'claude' | 'chatgpt', args = {}, readOnly = false) =>
      call(client, 'overlord_mission_status', { missionId: mission.displayId, ...args }, readOnly);
    const first = await read('claude');
    const find = (view: any, id: string) =>
      view.objectives.find((objective: { id: string }) => objective.id === id);
    const question = find(first, claude.id).pendingDecisions[0];
    assert.equal(question.reason, 'no_latch_session');
    assert.deepEqual(question.actions, []);
    assert.equal(question.humanRoute.surface, 'worker_terminal');
    const codexDecision = (view: any, id: string) =>
      find(view, codex.id).pendingDecisions.find((decision: { id: string }) => decision.id === id);
    const permission = codexDecision(first, approval.id);
    assert.equal(permission.actor, 'session_owner');
    assert.equal(permission.reason, 'human_decision_required');
    assert.deepEqual(permission.actions, []);
    assert.equal(permission.humanRoute.requestId, approval.id);
    assert.match(permission.humanRoute.path, new RegExp(mission.id + '$'));
    const wait = find(first, waiting.id).blockers[0];
    assert.equal(wait.reason, 'mission_busy');
    assert.equal(wait.actor, 'queue');
    assert.deepEqual(wait.actions, []);
    assert.equal(wait.humanRoute, null);
    const launch = find(first, failed.id).blockers.find(
      (item: { kind: string }) => item.kind === 'launch'
    );
    assert.equal(launch.reason, 'Runner could not open terminal');
    assert.equal(launch.actions[0].tool, 'overlord_launch_objective');
    assert.deepEqual(await read('chatgpt', { cursor: first.cursor, waitMs: 15 }), {
      status: 'timeout',
      cursor: first.cursor
    });

    assert.deepEqual(codexDecision(first, choice.id).actions[0].options, [
      { optionId: 'sqlite', label: 'SQLite' }
    ]);
    const scoped = await read('chatgpt', { cursor: first.cursor }, true);
    assert.equal(scoped.status, 'changed');
    assert.equal(codexDecision(scoped, choice.id).reason, 'session_attach_required');
    assert.deepEqual(codexDecision(scoped, choice.id).actions, []);
    assert.deepEqual(find(scoped, failed.id).blockers[0].actions, []);

    const resolve = await fetch(`${server.baseUrl}/api/agent-requests/${approval.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: approval.revision,
        resolution: { optionId: 'allow' }
      })
    });
    assert.equal(resolve.status, 200, await resolve.text());
    await holdRunQueueEntry(db, entry.id, new Date().toISOString(), { reason: null });
    const recorded = await read('chatgpt', { cursor: first.cursor });
    assert.equal(recorded.status, 'changed');
    assert.equal(codexDecision(recorded, approval.id), undefined);
    assert.equal(find(recorded, codex.id).answerDeliveries[0].stage, 'recorded');
    assert.equal(find(recorded, waiting.id).blockers[0].reason, 'queue_turn');

    await recordRequestApplication({ ctx, requestId: approval.id, applicationState: 'applied' });
    const applied = await read('claude', { cursor: recorded.cursor });
    assert.equal(applied.status, 'changed');
    assert.equal(find(applied, codex.id).answerDeliveries[0].stage, 'confirmed');
    assert.equal(find(applied, codex.id).answerDeliveries[0].state, 'applied');

    const { createProjectResource } = await import('./repository.ts');
    const { createIsolatedCheckout } = await import('@overlord/core/service/test-checkout');
    const { dispatchProjectRunQueues } = await import('./run-queue-dispatch-worker.ts');
    for (const client of ['claude', 'chatgpt'] as const) {
      await t.test(
        `${client} coordinates the same two-worker run with a review handoff`,
        async () => {
          const runProject = await createProject({ name: `Coordinator walkthrough ${client}` });
          await createProjectResource(runProject.id, {
            directoryPath: createIsolatedCheckout('coordinator-walkthrough-'),
            executionTargetId: null,
            isPrimary: true
          });
          const briefs = [
            'Verify that the CSV header is "name,count". Report the literal header.',
            'Verify the exported row total. Report the count of data rows, excluding the header.',
            'Leave this objective idle.'
          ];
          const deliveries = ['Observed CSV header: name,count', 'Observed data rows: 2'];
          const created = (await runProtocolSubcommand('create', {
            flags: {
              '--project-id': runProject.id,
              '--objectives-json': JSON.stringify(
                briefs.map((instructions, index) => ({
                  instructions,
                  agent: index === 1 ? 'codex' : 'claude-code'
                }))
              )
            }
          })) as {
            mission: { id: string; displayId: string };
            objectives: Array<{ id: string; displayId: string }>;
          };
          const [header, count, omitted] = created.objectives;
          const missionId = created.mission.displayId;
          const coordinator = (name: string, args = {}) =>
            call(client, name, { missionId, ...args });
          const status = (args = {}) => coordinator('overlord_mission_status', args);
          const run = (action: string, args = {}) =>
            coordinator('overlord_mission_run', { action, ...args });
          const worker = (name: string, flags: Record<string, string>) =>
            runProtocolSubcommand(name, {
              flags: { '--mission-id': created.mission.id, ...flags }
            }) as Promise<Record<string, any>>;
          const before = await status();
          assert.deepEqual(
            before.objectives.map((o: { id: string }) => o.id),
            [header!.id, count!.id, omitted!.id]
          );
          for (const [index, objective] of [header!, count!].entries()) {
            const context = await coordinator('overlord_load_mission_context', {
              objectiveId: objective.displayId
            });
            assert.equal(context.objective.objective, briefs[index]);
          }
          const preview = await run('preview', {
            objectiveIds: [header!.displayId, count!.displayId],
            reviewAfter: [header!.displayId],
            parallelism: 1
          });
          const { runId } = preview;
          assert.equal(preview.plan.parallelism, 1);
          assert.deepEqual(
            preview.plan.steps.map(
              (step: { objectiveId: string; agent: string; reviewAfter: boolean }) => [
                step.objectiveId,
                step.agent,
                step.reviewAfter
              ]
            ),
            [
              [header!.id, 'claude-code', true],
              [count!.id, 'codex', false]
            ]
          );
          assert.deepEqual(await status({ cursor: before.cursor, waitMs: 10 }), {
            status: 'timeout',
            cursor: before.cursor
          });
          const started = await run('start', { runId });
          assert.deepEqual(await run('start', { runId }), started);
          assert.deepEqual(Object.keys(started.progress.requests), [header!.id]);
          const queued = await status({ cursor: before.cursor });
          assert.equal(queued.status, 'changed');
          assert.equal(find(queued, header!.id).worker, null);
          assert.equal(
            find(queued, header!.id).executionRequest.id,
            started.progress.requests[header!.id]
          );

          // The fixture stands in for a runner starting the worker harness.
          const firstWorker = await worker('attach', {
            '--objective-id': header!.id,
            '--agent': 'claude-code'
          });
          const headerSession = {
            '--objective-id': header!.id,
            '--session-key': firstWorker.sessionKey
          };
          await worker('ask', { ...headerSession, '--question': 'Which export should I check?' });
          const blocked = await status({ cursor: queued.cursor, waitMs: 5000 });
          assert.equal(find(blocked, header!.id).worker.agent, 'claude-code');
          const decision = find(blocked, header!.id).pendingDecisions[0];
          assert.equal(decision.reason, 'no_latch_session');
          assert.equal(decision.humanRoute.surface, 'worker_terminal');
          assert.deepEqual(decision.actions, []);
          // The worker fixture proceeds after the simulated human handoff.
          await worker('deliver', { ...headerSession, '--summary': deliveries[0]! });
          await dispatchProjectRunQueues(db, runProject.id);

          // A fresh tool request only has the IDs and cursor from the handoff.
          const review = await run('inspect', { runId });
          assert.equal(review.progress.hold, 'review:' + header!.id);
          assert.deepEqual(Object.keys(review.progress.requests), [header!.id]);
          const reviewView = await status({ cursor: blocked.cursor });
          assert.equal(reviewView.status, 'changed');
          assert.equal(find(reviewView, header!.id).delivery.summary, deliveries[0]);
          const resumed = await run('resume', { runId, approveReview: header!.id });
          assert.deepEqual(Object.keys(resumed.progress.requests), [header!.id, count!.id]);
          const secondWorker = await worker('attach', {
            '--objective-id': count!.id,
            '--agent': 'codex'
          });
          await worker('deliver', {
            '--objective-id': count!.id,
            '--session-key': secondWorker.sessionKey,
            '--summary': deliveries[1]!
          });
          await dispatchProjectRunQueues(db, runProject.id);
          assert.equal((await run('inspect', { runId })).state, 'complete');
          const final = await status({ cursor: reviewView.cursor });
          assert.equal(find(final, omitted!.id).state, 'draft');
          assert.equal(find(final, omitted!.id).executionRequest, null);
          const evidence = await coordinator('overlord_list_deliveries');
          assert.equal(evidence.total, 2);
          assert.deepEqual(
            [header!, count!].map(o => {
              const delivery = find(final, o.id).delivery;
              return evidence.items.find((item: { id: string }) => item.id === delivery.id)
                ?.summary;
            }),
            deliveries
          );
        }
      );
    }
  });
}
