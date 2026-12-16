/**
 * Inline executor and the `delegated` execution request status (mission
 * coo:1528 Part B, ADR 0171): an orchestrating agent reserves an objective to
 * run itself, under a lease, and its subagent attaches with the request id.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const tempDir = mkdtempSync(path.join('/tmp', 'ovld-agent-inline-'));
const { bootstrapIntegrationTestDb } = await import('./test-helpers.ts');
const bootstrap = await bootstrapIntegrationTestDb({
  sqlitePath: path.join(tempDir, 'webapp.sqlite')
});
const { createProject, createProjectResource, updateMission } = await import('./repository.ts');
const { createIsolatedCheckout } = await import('@overlord/core/service/test-checkout');
const { runProtocolSubcommand } = await import('./protocol.ts');
const { patchRunQueue, postRunQueueEntry } = await import('./run-queue.ts');
const { dispatchProjectRunQueues } = await import('./run-queue-dispatch-worker.ts');
const { requireDatabaseClient, buildWebappServiceContext } = await import('./db.ts');
const { claimRunnerRequest, clearRunnerRequests } = await import('./execution/runner.ts');
const { expireStaleExecutionRequests } =
  await import('../packages/core/service/execution-requests.ts');

const db = bootstrap.db;

type Created = {
  mission: { id: string; displayId: string };
  objectives: Array<{ id: string; displayId: string }>;
};

type RequestDto = {
  id: string;
  status: string;
  requestedSource: string;
  executionTargetId: string | null;
  delegationExpiresAt?: string;
};

type ItemResult = {
  objectiveId: string;
  status: 'launched' | 'already_active' | 'rejected';
  request?: RequestDto;
  reason?: string;
  executor?: string;
  executionRequestId?: string;
  delegationExpiresAt?: string;
  attachCommand?: string;
  leaseRenewed?: boolean;
};

type BatchResult = { missionId: string; results: ItemResult[]; pausedQueueIds: string[] };

let runnerCounter = 0;

/** A project with a live runner, so a runner claim would see any queued request. */
async function reachableProject(label: string) {
  const project = await createProject({ name: `${label} ${Date.now()} ${Math.random()}` });
  await createProjectResource(project.id, {
    directoryPath: createIsolatedCheckout('ovld-agent-inline-resource-'),
    isPrimary: true
  });
  runnerCounter += 1;
  const poll = await claimRunnerRequest({
    projectId: project.id,
    runner: { runnerInstanceId: `agent-inline-runner-${runnerCounter}`, supportedAgents: ['codex'] }
  });
  assert.equal(poll.request, null);
  return project;
}

async function missionWith(
  projectId: string,
  instructions: string[],
  { parallel = true }: { parallel?: boolean } = {}
) {
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': projectId,
      '--objectives-json': JSON.stringify(instructions.map(text => ({ instructions: text })))
    }
  })) as Created;
  for (const objective of created.objectives)
    db.prepare("UPDATE objectives SET assigned_agent = 'codex' WHERE id = ?").run(objective.id);
  if (!parallel) await updateMission(created.mission.id, { allowParallelObjectives: false });
  return created;
}

function launchBatch(missionId: string, items: unknown[], operationId?: string) {
  return runProtocolSubcommand('launch-objectives', {
    flags: {
      '--mission-id': missionId,
      '--objectives-json': JSON.stringify(items),
      ...(operationId ? { '--operation-id': operationId } : {})
    }
  }) as Promise<BatchResult>;
}

function requestRow(id: string) {
  return db
    .prepare(
      `SELECT id, status, execution_target_id, requested_source, delegation_expires_at,
              launched_session_id, claimed_by_execution_target_id, last_error
         FROM execution_requests WHERE id = ?`
    )
    .get(id) as {
    id: string;
    status: string;
    execution_target_id: string | null;
    requested_source: string;
    delegation_expires_at: string | null;
    launched_session_id: string | null;
    claimed_by_execution_target_id: string | null;
    last_error: string | null;
  };
}

function objectiveState(id: string): string {
  return (db.prepare('SELECT state FROM objectives WHERE id = ?').get(id) as { state: string })
    .state;
}

function requestsFor(objectiveId: string) {
  return db
    .prepare(
      `SELECT id, status FROM execution_requests
        WHERE objective_id = ? AND deleted_at IS NULL ORDER BY created_at`
    )
    .all(objectiveId) as Array<{ id: string; status: string }>;
}

function sessionsFor(objectiveId: string): number {
  return (
    db
      .prepare('SELECT COUNT(*) AS n FROM agent_sessions WHERE objective_id = ?')
      .get(objectiveId) as { n: number }
  ).n;
}

/** Move a lease into the past without waiting for it. */
function lapse(requestId: string) {
  db.prepare('UPDATE execution_requests SET delegation_expires_at = ? WHERE id = ?').run(
    new Date(Date.now() - 1000).toISOString(),
    requestId
  );
}

function attach(missionId: string, executionRequestId: string, agent = 'claude') {
  return runProtocolSubcommand('attach', {
    flags: {
      '--mission-id': missionId,
      '--execution-request-id': executionRequestId,
      '--agent': agent
    }
  }) as Promise<{ sessionKey: string; session: { objectiveId: string } }>;
}

async function inlineLaunch(label: string, leaseSeconds?: number) {
  const project = await reachableProject(label);
  const created = await missionWith(project.id, ['Run me inline', 'Another']);
  const objective = created.objectives[0]!;
  const result = await launchBatch(created.mission.id, [
    {
      objectiveId: objective.id,
      executor: leaseSeconds === undefined ? { kind: 'inline' } : { kind: 'inline', leaseSeconds }
    }
  ]);
  const item = result.results[0]!;
  assert.equal(item.status, 'launched', JSON.stringify(item));
  return { project, created, objective, item, request: item.request! };
}

test('inline launch reserves the objective as a delegated request with a lease and attach hand-off', async () => {
  const before = Date.now();
  const { project, created, objective, item, request } = await inlineLaunch('Inline create');

  assert.equal(item.executor, 'inline');
  assert.equal(request.status, 'delegated');
  assert.equal(request.requestedSource, 'agent');
  assert.equal(request.executionTargetId, null);
  assert.equal(item.executionRequestId, request.id);
  assert.equal(item.delegationExpiresAt, request.delegationExpiresAt);
  const leaseMs = Date.parse(item.delegationExpiresAt!) - before;
  assert.ok(leaseMs >= 15 * 60 * 1000 - 5000 && leaseMs <= 15 * 60 * 1000 + 5000, `${leaseMs}`);
  assert.equal(
    item.attachCommand,
    `ovld protocol attach --mission-id ${created.mission.displayId} --execution-request-id ${request.id}`
  );

  const row = requestRow(request.id);
  assert.equal(row.status, 'delegated');
  assert.equal(row.execution_target_id, null);
  assert.ok(row.delegation_expires_at);
  assert.equal(objectiveState(objective.id), 'launching', 'holds the sibling lock');

  // No runner path returns it: claim (and its long-poll) only see queued work.
  const poll = await claimRunnerRequest({
    projectId: project.id,
    runner: { runnerInstanceId: `agent-inline-runner-${runnerCounter}`, supportedAgents: ['codex'] }
  });
  assert.equal(poll.request, null, 'a runner never claims a delegated request');
  assert.equal(requestRow(request.id).status, 'delegated');
  assert.equal(requestRow(request.id).claimed_by_execution_target_id, null);

  // Stale recovery inside the lease leaves it alone.
  await expireStaleExecutionRequests({ ctx: buildWebappServiceContext() });
  assert.equal(requestRow(request.id).status, 'delegated');

  // It shows as active in capacity.
  const status = (await runProtocolSubcommand('mission-status', {
    flags: { '--mission-id': created.mission.id }
  })) as {
    capacity: { activeObjectiveIds: string[]; launchableNow: string[] };
    objectives: Array<{ id: string; blockers: Array<{ kind: string; reason: string }> }>;
  };
  assert.ok(status.capacity.activeObjectiveIds.includes(objective.id));
  assert.ok(!status.capacity.launchableNow.includes(objective.id));
  const blockers = status.objectives.find(entry => entry.id === objective.id)!.blockers;
  assert.ok(
    blockers.some(
      blocker => blocker.kind === 'launch' && blocker.reason === 'awaiting_delegated_attach'
    ),
    JSON.stringify(blockers)
  );
});

test('a second launch of a delegated objective returns already_active without a new request', async () => {
  const { created, objective, request } = await inlineLaunch('Inline twice');
  const again = await launchBatch(created.mission.id, [
    { objectiveId: objective.id, executor: { kind: 'inline' } }
  ]);
  assert.equal(again.results[0]!.status, 'already_active');
  assert.equal(again.results[0]!.request!.id, request.id);
  const single = (await runProtocolSubcommand('launch-objective', {
    flags: { '--objective-id': objective.id }
  })) as RequestDto;
  assert.equal(single.id, request.id, 'a default launch also sees the delegation as active');
  assert.equal(requestsFor(objective.id).length, 1);
});

test('re-sending with the same operation id renews the lease', async () => {
  const project = await reachableProject('Inline renew');
  const created = await missionWith(project.id, ['Long wait']);
  const objective = created.objectives[0]!;
  const items = [{ objectiveId: objective.id, executor: { kind: 'inline', leaseSeconds: 600 } }];
  const first = await launchBatch(created.mission.id, items, 'op-inline-renew-1');
  const requestId = first.results[0]!.executionRequestId!;
  const shortened = new Date(Date.now() + 30_000).toISOString();
  db.prepare('UPDATE execution_requests SET delegation_expires_at = ? WHERE id = ?').run(
    shortened,
    requestId
  );

  const renewed = await launchBatch(created.mission.id, items, 'op-inline-renew-1');
  const item = renewed.results[0]!;
  assert.equal(item.status, 'already_active');
  assert.equal(item.executionRequestId, requestId);
  assert.equal(item.leaseRenewed, true);
  const expiresAt = Date.parse(requestRow(requestId).delegation_expires_at!);
  assert.ok(expiresAt > Date.parse(shortened) + 500_000, 'extended by its lease');
  assert.equal(item.delegationExpiresAt, new Date(expiresAt).toISOString());
  assert.equal(requestsFor(objective.id).length, 1);

  // A lapsed delegation behind the same operation id is refused, not resurrected.
  lapse(requestId);
  await expireStaleExecutionRequests({ ctx: buildWebappServiceContext() });
  const stale = await launchBatch(created.mission.id, items, 'op-inline-renew-1');
  assert.equal(stale.results[0]!.status, 'rejected');
  assert.equal(stale.results[0]!.reason, 'delegation_expired');
  const fresh = await launchBatch(created.mission.id, items, 'op-inline-renew-2');
  assert.equal(fresh.results[0]!.status, 'launched', 'a new operation id launches again');
});

test('leaseSeconds is bounded 60..1800 and a bad value launches nothing', async () => {
  const project = await reachableProject('Inline bounds');
  const created = await missionWith(project.id, ['Lower', 'Upper']);
  const [lower, upper] = created.objectives;
  for (const leaseSeconds of [59, 1801, 90.5, '120', 0]) {
    await assert.rejects(
      launchBatch(created.mission.id, [
        { objectiveId: lower!.id, executor: { kind: 'inline', leaseSeconds } }
      ]),
      { status: 400 }
    );
  }
  assert.equal(requestsFor(lower!.id).length, 0);
  const before = Date.now();
  const result = await launchBatch(created.mission.id, [
    { objectiveId: lower!.id, executor: { kind: 'inline', leaseSeconds: 60 } },
    { objectiveId: upper!.id, executor: { kind: 'inline', leaseSeconds: 1800 } }
  ]);
  const [low, high] = result.results;
  const lowMs = Date.parse(low!.delegationExpiresAt!) - before;
  const highMs = Date.parse(high!.delegationExpiresAt!) - before;
  assert.ok(lowMs >= 55_000 && lowMs <= 65_000, `${lowMs}`);
  assert.ok(highMs >= 1_795_000 && highMs <= 1_805_000, `${highMs}`);
});

test('attach with the request id binds the session and moves request and objective in one step', async () => {
  const { created, objective, request } = await inlineLaunch('Inline attach');
  const attached = await attach(created.mission.displayId, request.id, 'claude');
  assert.equal(attached.session.objectiveId, objective.id);

  const row = requestRow(request.id);
  assert.equal(row.status, 'launched');
  assert.ok(row.launched_session_id, 'the session is bound to the request');
  assert.equal(objectiveState(objective.id), 'executing');
  const assigned = db
    .prepare('SELECT assigned_agent FROM objectives WHERE id = ?')
    .get(objective.id) as { assigned_agent: string };
  assert.equal(assigned.assigned_agent, 'claude', 'the attaching agent identity is recorded');

  // A launched-and-attached delegation is never swept as a stuck launch.
  await expireStaleExecutionRequests({
    ctx: buildWebappServiceContext(),
    now: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  });
  assert.equal(requestRow(request.id).status, 'launched');

  const event = db
    .prepare(
      `SELECT summary FROM mission_events WHERE mission_id = ? AND summary LIKE 'Delegated execution attached%'`
    )
    .get(created.mission.id);
  assert.ok(event, 'the attach is recorded on the mission timeline');
});

test('attach after the lease lapsed is refused with delegation_expired and creates no session', async () => {
  const { created, objective, request } = await inlineLaunch('Inline lapsed');
  lapse(request.id);
  // Not yet swept: attach still refuses it.
  await assert.rejects(attach(created.mission.id, request.id), {
    code: 'delegation_expired',
    status: 409
  });
  assert.equal(sessionsFor(objective.id), 0);
  assert.equal(requestRow(request.id).status, 'delegated');
  assert.equal(objectiveState(objective.id), 'launching', 'the refused attach rolled back');

  // Swept: expired, never requeued, and the objective is free again.
  const { expired } = await expireStaleExecutionRequests({ ctx: buildWebappServiceContext() });
  assert.ok(expired >= 1);
  const row = requestRow(request.id);
  assert.equal(row.status, 'expired');
  assert.match(row.last_error ?? '', /Delegation lease expired/);
  assert.equal(objectiveState(objective.id), 'draft', 'lease expiry frees the objective');
  await assert.rejects(attach(created.mission.id, request.id), { code: 'delegation_expired' });
  assert.equal(sessionsFor(objective.id), 0);

  const relaunch = await launchBatch(created.mission.id, [
    { objectiveId: objective.id, executor: { kind: 'inline' } }
  ]);
  assert.equal(relaunch.results[0]!.status, 'launched');
  assert.notEqual(relaunch.results[0]!.executionRequestId, request.id);
});

test('clearing a delegation cancels it: attach is refused and the objective is freed', async () => {
  const { project, created, objective, request } = await inlineLaunch('Inline clear');
  const { cleared } = await clearRunnerRequests({
    objectiveId: objective.id,
    projectId: project.id
  });
  assert.equal(cleared, 1);
  assert.equal(requestRow(request.id).status, 'cleared');
  assert.equal(objectiveState(objective.id), 'draft');
  await assert.rejects(attach(created.mission.id, request.id), { code: 'delegation_expired' });
  assert.equal(sessionsFor(objective.id), 0);
});

test('a delegation holds the sibling lock on a serial mission until it ends', async () => {
  const project = await reachableProject('Inline serial');
  const created = await missionWith(project.id, ['First', 'Second'], { parallel: false });
  const [first, second] = created.objectives;
  const launched = await launchBatch(created.mission.id, [
    { objectiveId: first!.id, executor: { kind: 'inline' } },
    { objectiveId: second!.id, executor: { kind: 'inline' } }
  ]);
  assert.deepEqual(
    launched.results.map(item => [item.status, item.reason ?? null]),
    [
      ['launched', null],
      ['rejected', 'sibling_active']
    ]
  );
  lapse(launched.results[0]!.executionRequestId!);
  await expireStaleExecutionRequests({ ctx: buildWebappServiceContext() });
  const next = await launchBatch(created.mission.id, [
    { objectiveId: second!.id, executor: { kind: 'inline' } }
  ]);
  assert.equal(next.results[0]!.status, 'launched', 'the expired delegation freed the lock');
});

test('an inline launch pauses a running queue of the same mission like any agent launch', async () => {
  const project = await reachableProject('Inline running queue');
  const created = await missionWith(project.id, ['X', 'Y', 'Z']);
  const [x, y, z] = created.objectives;
  for (const objective of [x, y, z])
    await postRunQueueEntry(project.id, { objectiveId: objective!.id });
  const queue = db
    .prepare('SELECT queue_id FROM run_queue_entries WHERE objective_id = ? AND deleted_at IS NULL')
    .get(x!.id) as { queue_id: string };
  await patchRunQueue(queue.queue_id, { paused: false });
  await dispatchProjectRunQueues(requireDatabaseClient(), project.id);

  const result = await launchBatch(created.mission.id, [
    { objectiveId: z!.id, executor: { kind: 'inline' } }
  ]);
  assert.equal(result.results[0]!.status, 'launched');
  assert.deepEqual(result.pausedQueueIds, [queue.queue_id]);
  const paused = db.prepare('SELECT paused FROM run_queues WHERE id = ?').get(queue.queue_id) as {
    paused: number;
  };
  assert.equal(paused.paused, 1);
  const entry = db
    .prepare(
      'SELECT state, execution_request_id FROM run_queue_entries WHERE objective_id = ? AND deleted_at IS NULL'
    )
    .get(z!.id) as { state: string; execution_request_id: string };
  assert.equal(entry.state, 'running', 'queue bookkeeping follows the delegated objective');
  assert.equal(entry.execution_request_id, result.results[0]!.executionRequestId);
  assert.equal(requestsFor(y!.id).length, 0);
});

test('hosted MCP attach accepts executionRequestId for a delegated request', async () => {
  const { created, objective, request } = await inlineLaunch('Inline MCP attach');
  const { dispatchMcpRequest } = await import('../mcp/server.ts');
  const rpc = (await dispatchMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'overlord_attach_session',
      arguments: {
        missionId: created.mission.displayId,
        executionRequestId: request.id,
        agent: 'claude'
      }
    }
  })) as { result: { isError?: boolean } };
  assert.ok(!rpc.result.isError, JSON.stringify(rpc.result));
  assert.equal(requestRow(request.id).status, 'launched');
  assert.equal(objectiveState(objective.id), 'executing');
});
