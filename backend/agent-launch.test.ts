/**
 * Agent-orchestrated objective launch (mission coo:1528, ADR 0170): protocol
 * `launch-objective`, `launch-objectives`, `list-execution-targets` and the
 * mission-status `capacity` object, and how agent launches treat Run Queues.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const tempDir = mkdtempSync(path.join('/tmp', 'ovld-agent-launch-'));
const { bootstrapIntegrationTestDb } = await import('./test-helpers.ts');
const bootstrap = await bootstrapIntegrationTestDb({
  sqlitePath: path.join(tempDir, 'webapp.sqlite')
});
const { createProject, createProjectResource, updateMission } = await import('./repository.ts');
const { createIsolatedCheckout } = await import('@overlord/core/service/test-checkout');
const { runProtocolSubcommand } = await import('./protocol.ts');
const { getProjectRunQueues, patchRunQueue, postRunQueueEntry } = await import('./run-queue.ts');
const { dispatchProjectRunQueues } = await import('./run-queue-dispatch-worker.ts');
const { requireDatabaseClient } = await import('./db.ts');
const { launchObjective } = await import('./execution/launch.ts');
const { claimRunnerRequest } = await import('./execution/runner.ts');

const db = bootstrap.db;

type Created = {
  mission: { id: string; displayId: string };
  objectives: Array<{ id: string; displayId: string }>;
};

type RequestDto = {
  status: string;
  id: string;
  objectiveId: string;
  requestedSource: string;
  executionTargetId: string | null;
  pausedQueueIds?: string[];
};

type ItemResult = {
  objectiveId: string;
  status: 'launched' | 'already_active' | 'rejected';
  request?: RequestDto;
  reason?: string;
  targetReason?: string;
  executionTargetId?: string | null;
};

type BatchResult = { missionId: string; results: ItemResult[]; pausedQueueIds: string[] };

let runnerCounter = 0;

/**
 * A project whose acting-machine target is reachable: linking the checkout
 * declares the target, and an empty runner poll registers a live runner.
 */
async function reachableProject(label: string) {
  const project = await createProject({ name: `${label} ${Date.now()} ${Math.random()}` });
  await createProjectResource(project.id, {
    directoryPath: createIsolatedCheckout('ovld-agent-launch-resource-'),
    isPrimary: true
  });
  runnerCounter += 1;
  const poll = await claimRunnerRequest({
    projectId: project.id,
    runner: { runnerInstanceId: `agent-launch-runner-${runnerCounter}`, supportedAgents: ['codex'] }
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

function queueOf(objectiveId: string) {
  return db
    .prepare(
      `SELECT q.id, q.paused, e.state FROM run_queue_entries e JOIN run_queues q ON q.id = e.queue_id
        WHERE e.objective_id = ? AND e.deleted_at IS NULL`
    )
    .get(objectiveId) as { id: string; paused: number; state: string } | undefined;
}

function requestsFor(objectiveId: string) {
  return db
    .prepare(
      `SELECT id, status, requested_source FROM execution_requests
        WHERE objective_id = ? AND deleted_at IS NULL ORDER BY created_at`
    )
    .all(objectiveId) as Array<{ id: string; status: string; requested_source: string }>;
}

function coordinationOf(missionId: string) {
  return db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM orchestrations WHERE mission_id = ?) AS coordinators,
        (SELECT COUNT(*) FROM execution_requests
          WHERE mission_id = ? AND orchestration_id IS NOT NULL) AS linked`
    )
    .get(missionId, missionId) as { coordinators: number; linked: number };
}

async function deliver(missionId: string, objectiveId: string) {
  const attached = (await runProtocolSubcommand('attach', {
    flags: { '--mission-id': missionId, '--objective-id': objectiveId, '--agent': 'codex' }
  })) as { sessionKey: string };
  await runProtocolSubcommand('deliver', {
    flags: {
      '--mission-id': missionId,
      '--session-key': attached.sessionKey,
      '--summary': 'Done.'
    }
  });
}

test('protocol launch-objective records agent, defaults the agent and leaves a paused queue paused', async () => {
  const project = await reachableProject('Agent single launch');
  const created = await missionWith(project.id, ['Queued work', 'Other']);
  const [queued] = created.objectives;
  await postRunQueueEntry(project.id, { objectiveId: queued!.id });
  assert.equal(queueOf(queued!.id)?.paused, 1);

  const request = (await runProtocolSubcommand('launch-objective', {
    flags: { '--objective-id': queued!.displayId }
  })) as RequestDto & { requestedAgent: string };

  assert.equal(request.requestedSource, 'agent');
  assert.equal(request.requestedAgent, 'codex', 'agent defaults to the assigned agent');
  assert.deepEqual(request.pausedQueueIds, []);
  const queue = queueOf(queued!.id)!;
  assert.equal(queue.paused, 1, 'an agent launch never resumes a queue');
  assert.equal(queue.state, 'running', 'bookkeeping follows the objective');
  const metadata = JSON.parse(
    (
      db.prepare('SELECT metadata_json FROM execution_requests WHERE id = ?').get(request.id) as {
        metadata_json: string;
      }
    ).metadata_json
  );
  assert.equal(metadata.launchedBy, 'agent');
  assert.deepEqual(metadata.executor, { kind: 'default' });
});

test('the web-app Run button still records webapp and resumes the queue', async () => {
  const project = await reachableProject('Webapp run');
  const created = await missionWith(project.id, ['Queued work']);
  const objectiveId = created.objectives[0]!.id;
  await postRunQueueEntry(project.id, { objectiveId });
  const request = await launchObjective(objectiveId, { agent: 'codex' });
  assert.equal(request.requestedSource, 'webapp');
  assert.equal(queueOf(objectiveId)?.paused, 0);
  // Human and queue launches open no coordinator (ADR 0186).
  assert.ok(!('requestCoordination' in request) && !('coordinatorKey' in request));
  assert.deepEqual(coordinationOf(created.mission.id), { coordinators: 0, linked: 0 });
});

test('a Run Queue dispatch opens no coordinator', async () => {
  const project = await reachableProject('Queue dispatch');
  const created = await missionWith(project.id, ['Queued work']);
  const objectiveId = created.objectives[0]!.id;
  await postRunQueueEntry(project.id, { objectiveId });
  await patchRunQueue(queueOf(objectiveId)!.id, { paused: false });
  await dispatchProjectRunQueues(requireDatabaseClient(), project.id);
  assert.equal(requestsFor(objectiveId).length, 1);
  assert.notEqual(requestsFor(objectiveId)[0]!.requested_source, 'agent');
  assert.deepEqual(coordinationOf(created.mission.id), { coordinators: 0, linked: 0 });
});

test('launch-objective opens a coordinator for an agent launch and honours the opt-out', async () => {
  const project = await reachableProject('Single coordination');
  const created = await missionWith(project.id, ['One', 'Two']);
  const launch = (index: number, flags: Record<string, string> = {}) =>
    runProtocolSubcommand('launch-objective', {
      flags: { '--objective-id': created.objectives[index]!.displayId, ...flags }
    }) as Promise<
      RequestDto & {
        coordinatorKey?: string;
        orchestrationId?: string;
        coordination?: { orchestrationId: string };
        coordinationWarning?: string;
      }
    >;
  const one = await launch(0, { '--operation-id': 'single-0001' });
  assert.match(one.coordinatorKey!, /^coord_/);
  assert.equal(one.coordination?.orchestrationId, one.orchestrationId);
  const replay = await launch(0, { '--operation-id': 'single-0001' });
  assert.equal(replay.id, one.id);
  assert.equal(replay.orchestrationId, one.orchestrationId);
  const two = await launch(1, { '--coordinate': 'false' });
  assert.equal(two.coordinatorKey, undefined);
  assert.match(two.coordinationWarning!, /^uncoordinated: /);
  assert.deepEqual(coordinationOf(created.mission.id), { coordinators: 1, linked: 1 });
});

test('launch-objective refuses a manual objective with the stable code', async () => {
  const project = await reachableProject('Agent manual');
  const created = await missionWith(project.id, ['Call the vendor']);
  db.prepare("UPDATE objectives SET assigned_agent = 'manual' WHERE id = ?").run(
    created.objectives[0]!.id
  );
  await assert.rejects(
    runProtocolSubcommand('launch-objective', {
      flags: { '--objective-id': created.objectives[0]!.displayId }
    }),
    (error: { status?: number; code?: string }) =>
      error.status === 400 && error.code === 'manual_agent_not_launchable'
  );
});

test('a batch on a parallel mission launches in the supplied order, not position order', async () => {
  const project = await reachableProject('Batch order');
  const created = await missionWith(project.id, ['X', 'Y', 'Z']);
  const [x, y, z] = created.objectives;
  const result = await launchBatch(created.mission.id, [
    { objectiveId: z!.id },
    { objectiveId: x!.displayId },
    { objectiveId: y!.id, executor: { kind: 'default' } }
  ]);
  assert.deepEqual(
    result.results.map(item => [item.objectiveId, item.status]),
    [
      [z!.id, 'launched'],
      [x!.displayId, 'launched'],
      [y!.id, 'launched']
    ]
  );
  const order = db
    .prepare(
      `SELECT objective_id FROM execution_requests WHERE mission_id = ? ORDER BY created_at, rowid`
    )
    .all(created.mission.id) as Array<{ objective_id: string }>;
  assert.deepEqual(
    order.map(row => row.objective_id),
    [z!.id, x!.id, y!.id]
  );
  for (const item of result.results) assert.equal(item.request?.requestedSource, 'agent');
});

test('a batch on a serial mission launches the first and holds the rest', async () => {
  const project = await reachableProject('Batch serial');
  const created = await missionWith(project.id, ['A', 'B', 'C'], { parallel: false });
  const [a, b, c] = created.objectives;
  const result = await launchBatch(created.mission.id, [
    { objectiveId: c!.id },
    { objectiveId: a!.id },
    { objectiveId: b!.id }
  ]);
  assert.deepEqual(
    result.results.map(item => [item.status, item.reason ?? null]),
    [
      ['launched', null],
      ['rejected', 'sibling_active'],
      ['rejected', 'sibling_active']
    ]
  );
  assert.equal(requestsFor(a!.id).length, 0);
});

test('re-sending a batch returns already_active without duplicate requests', async () => {
  const project = await reachableProject('Batch resend');
  const created = await missionWith(project.id, ['One', 'Two']);
  const items = created.objectives.map(objective => ({ objectiveId: objective.id }));
  const first = await launchBatch(created.mission.id, items, 'op-resend-0001');
  const again = await launchBatch(created.mission.id, items, 'op-resend-0001');
  const withoutOperation = await launchBatch(created.mission.id, items);
  assert.deepEqual(
    first.results.map(item => item.status),
    ['launched', 'launched']
  );
  assert.deepEqual(
    again.results.map(item => item.status),
    ['already_active', 'already_active']
  );
  assert.deepEqual(
    withoutOperation.results.map(item => item.status),
    ['already_active', 'already_active']
  );
  for (const [index, objective] of created.objectives.entries()) {
    assert.equal(requestsFor(objective.id).length, 1);
    assert.equal(again.results[index]!.request!.id, first.results[index]!.request!.id);
  }
  const keyed = db
    .prepare('SELECT idempotency_key FROM execution_requests WHERE objective_id = ?')
    .get(created.objectives[0]!.id) as { idempotency_key: string };
  assert.equal(keyed.idempotency_key, `agent_launch:op-resend-0001:${created.objectives[0]!.id}`);
});

test('bad items get their own reasons without stopping the others', async () => {
  const project = await reachableProject('Batch reasons');
  const created = await missionWith(project.id, [
    'Good',
    'Manual',
    'Empty',
    'Done',
    'Inline',
    'Bad target'
  ]);
  const [good, manual, empty, done, inline, badTarget] = created.objectives;
  const other = await missionWith(project.id, ['Elsewhere']);
  db.prepare("UPDATE objectives SET assigned_agent = 'manual' WHERE id = ?").run(manual!.id);
  db.prepare("UPDATE objectives SET instruction_text = '  ' WHERE id = ?").run(empty!.id);
  db.prepare("UPDATE objectives SET state = 'complete' WHERE id = ?").run(done!.id);

  const result = await launchBatch(created.mission.id, [
    { objectiveId: manual!.id },
    { objectiveId: empty!.id },
    { objectiveId: done!.id },
    { objectiveId: inline!.id, executor: { kind: 'inline' } },
    {
      objectiveId: badTarget!.id,
      executor: { kind: 'target', executionTargetId: crypto.randomUUID() }
    },
    { objectiveId: crypto.randomUUID() },
    { objectiveId: other.objectives[0]!.id },
    { objectiveId: good!.id }
  ]);
  assert.deepEqual(
    result.results.map(item => [item.status, item.reason ?? null, item.targetReason ?? null]),
    [
      ['rejected', 'manual', null],
      ['rejected', 'no_instruction', null],
      ['rejected', 'not_launchable', null],
      ['launched', null, null],
      ['rejected', 'target_unavailable', 'no_access'],
      ['rejected', 'not_found', null],
      ['rejected', 'wrong_mission', null],
      ['launched', null, null]
    ]
  );
  for (const objective of [manual, empty, done, badTarget, other.objectives[0]])
    assert.equal(requestsFor(objective!.id).length, 0);
  // Inline is available since ADR 0171: it reserves the objective as delegated.
  assert.equal(requestsFor(inline!.id)[0]?.status, 'delegated');
});

test('a malformed batch launches nothing', async () => {
  const project = await reachableProject('Batch malformed');
  const created = await missionWith(project.id, ['Only']);
  for (const items of [
    [],
    Array.from({ length: 21 }, () => ({ objectiveId: created.objectives[0]!.id })),
    [{ objectiveId: created.objectives[0]!.id }, { objectiveId: created.objectives[0]!.id }],
    [{ objectiveId: created.objectives[0]!.id, executor: { kind: 'cloud' } }]
  ]) {
    await assert.rejects(launchBatch(created.mission.id, items), { status: 400 });
  }
  assert.equal(requestsFor(created.objectives[0]!.id).length, 0);
});

test('paused queue X, Y, Z: agent launches Z then Y; the queue stays paused and resuming dispatches only X', async () => {
  const project = await reachableProject('Paused queue');
  const created = await missionWith(project.id, ['X', 'Y', 'Z']);
  const [x, y, z] = created.objectives;
  for (const objective of [x, y, z])
    await postRunQueueEntry(project.id, { objectiveId: objective!.id });
  const queueId = queueOf(x!.id)!.id;
  assert.equal(queueOf(x!.id)!.paused, 1);

  const result = await launchBatch(created.mission.id, [
    { objectiveId: z!.id },
    { objectiveId: y!.id }
  ]);
  assert.deepEqual(result.pausedQueueIds, []);
  assert.equal(queueOf(z!.id)!.state, 'running');
  assert.equal(queueOf(y!.id)!.state, 'running');
  assert.equal(queueOf(x!.id)!.state, 'waiting');
  assert.equal(queueOf(x!.id)!.paused, 1);

  await deliver(created.mission.id, z!.id);
  await dispatchProjectRunQueues(requireDatabaseClient(), project.id);
  assert.equal(queueOf(z!.id), undefined, 'delivery removes the entry');
  assert.equal(queueOf(x!.id)!.paused, 1, 'a delivery does not resume the queue');
  assert.equal(queueOf(x!.id)!.state, 'waiting');
  assert.equal(requestsFor(x!.id).length, 0);

  // The planner never dispatches past an in-flight entry, so a resumed queue
  // still waits while the agent-launched Y runs.
  await patchRunQueue(queueId, { paused: false });
  await dispatchProjectRunQueues(requireDatabaseClient(), project.id);
  assert.equal(requestsFor(x!.id).length, 0, 'Y is still in flight in this queue');

  await deliver(created.mission.id, y!.id);
  await dispatchProjectRunQueues(requireDatabaseClient(), project.id);
  assert.equal(requestsFor(x!.id).length, 1, 'resuming dispatches the untouched entry');
  assert.equal(requestsFor(y!.id).length, 1, 'the agent-launched entry is not dispatched again');
});

test('running queue: an agent launch pauses it in the same transaction and X keeps running', async () => {
  const project = await reachableProject('Running queue');
  const created = await missionWith(project.id, ['X', 'Y', 'Z'], { parallel: false });
  const [x, y, z] = created.objectives;
  for (const objective of [x, y, z])
    await postRunQueueEntry(project.id, { objectiveId: objective!.id });
  const queueId = queueOf(x!.id)!.id;
  await patchRunQueue(queueId, { paused: false });
  await dispatchProjectRunQueues(requireDatabaseClient(), project.id);
  assert.equal(requestsFor(x!.id).length, 1, 'X is in flight from the queue');
  assert.equal(requestsFor(x!.id)[0]!.requested_source, 'run_queue');

  // On a serial mission Z is held by X; parallel would launch it. Use a parallel
  // flag flip so the launch succeeds while X is in flight.
  await updateMission(created.mission.id, { allowParallelObjectives: true });
  const result = await launchBatch(created.mission.id, [{ objectiveId: z!.id }]);
  assert.equal(result.results[0]!.status, 'launched');
  assert.deepEqual(result.pausedQueueIds, [queueId]);
  assert.equal(queueOf(y!.id)!.paused, 1);
  assert.equal(queueOf(x!.id)!.state === 'dispatched' || queueOf(x!.id)!.state === 'running', true);
  const event = db
    .prepare(
      `SELECT summary, payload_json FROM mission_events
        WHERE mission_id = ? AND type = 'status_change' AND payload_json LIKE '%run_queue_paused_by_agent_launch%'`
    )
    .get(created.mission.id) as { summary: string; payload_json: string } | undefined;
  assert.ok(event, 'a mission event records the pause');
  assert.equal(JSON.parse(event.payload_json).queueId, queueId);
  assert.equal(JSON.parse(event.payload_json).objectiveId, z!.id);

  await deliver(created.mission.id, x!.id);
  await dispatchProjectRunQueues(requireDatabaseClient(), project.id);
  assert.equal(requestsFor(y!.id).length, 0, 'Y is not dispatched when X delivers');
});

test('a rejected agent launch pauses nothing', async () => {
  const project = await reachableProject('Rejected pause');
  const created = await missionWith(project.id, ['X', 'Y']);
  const [x, y] = created.objectives;
  for (const objective of [x, y])
    await postRunQueueEntry(project.id, { objectiveId: objective!.id });
  const queueId = queueOf(x!.id)!.id;
  db.prepare('UPDATE run_queues SET paused = 0 WHERE id = ?').run(queueId);
  db.prepare("UPDATE objectives SET assigned_agent = 'manual' WHERE id = ?").run(y!.id);
  const result = await launchBatch(created.mission.id, [{ objectiveId: y!.id }]);
  assert.equal(result.results[0]!.reason, 'manual');
  assert.deepEqual(result.pausedQueueIds, []);
  assert.equal(queueOf(x!.id)!.paused, 0);
});

test('an unreachable default target is refused with no fallback', async () => {
  const project = await reachableProject('Unreachable default');
  const created = await missionWith(project.id, ['Needs a runner']);
  db.prepare(
    "UPDATE execution_target_runner_registrations SET last_heartbeat_at = '2000-01-01T00:00:00.000Z'"
  ).run();
  try {
    const result = await launchBatch(created.mission.id, [
      { objectiveId: created.objectives[0]!.id }
    ]);
    assert.equal(result.results[0]!.reason, 'target_unavailable');
    assert.equal(result.results[0]!.targetReason, 'unreachable');
    assert.equal(requestsFor(created.objectives[0]!.id).length, 0);
    const targets = (await runProtocolSubcommand('list-execution-targets', {
      flags: { '--mission-id': created.mission.id }
    })) as {
      targets: Array<{ reachable: boolean }>;
      defaultExecutor: { kind: string; reachable?: boolean };
    };
    assert.equal(targets.defaultExecutor.kind, 'target');
    assert.equal(targets.defaultExecutor.reachable, false);
  } finally {
    db.prepare('UPDATE execution_target_runner_registrations SET last_heartbeat_at = ?').run(
      new Date().toISOString()
    );
  }
});

test('an explicit target whose runners report other agents is refused', async () => {
  const project = await reachableProject('Agent unsupported');
  const created = await missionWith(project.id, ['Needs claude']);
  const listed = (await runProtocolSubcommand('list-execution-targets', {
    flags: { '--project-id': project.id }
  })) as {
    targets: Array<{
      executionTargetId: string;
      reachable: boolean;
      supportedAgents: string[];
      resources: Array<{ resourceKey: string; connected: boolean }>;
    }>;
    defaultExecutor: { kind: string; executionTargetId?: string };
  };
  const target = listed.targets.find(
    entry => entry.executionTargetId === listed.defaultExecutor.executionTargetId
  );
  assert.ok(target, 'the default executor is a listed target');
  assert.equal(target.reachable, true);
  assert.ok(target.supportedAgents.includes('codex'));
  assert.ok(target.resources.some(resource => resource.connected));

  const result = await launchBatch(created.mission.id, [
    {
      objectiveId: created.objectives[0]!.id,
      agent: 'claude-not-installed',
      executor: { kind: 'target', executionTargetId: target.executionTargetId }
    }
  ]);
  assert.equal(result.results[0]!.reason, 'target_unavailable');
  assert.equal(result.results[0]!.targetReason, 'agent_unsupported');

  const launched = await launchBatch(created.mission.id, [
    {
      objectiveId: created.objectives[0]!.id,
      executor: { kind: 'target', executionTargetId: target.executionTargetId }
    }
  ]);
  assert.equal(launched.results[0]!.status, 'launched');
  assert.equal(launched.results[0]!.executionTargetId, target.executionTargetId);
});

test('mission-status capacity matches launch and moves the cursor', async () => {
  const project = await reachableProject('Capacity');
  const created = await missionWith(project.id, ['Queued', 'Free', 'Manual'], { parallel: false });
  const [queued, free, manual] = created.objectives;
  await postRunQueueEntry(project.id, { objectiveId: queued!.id });
  db.prepare("UPDATE objectives SET assigned_agent = 'manual' WHERE id = ?").run(manual!.id);

  type Status = {
    cursor: string;
    status: string;
    capacity: {
      parallelAllowed: boolean;
      activeObjectiveIds: string[];
      launchableNow: string[];
      held: Array<{ objectiveId: string; reason: string }>;
      defaultExecutor: { kind: string };
    };
  };
  const before = (await runProtocolSubcommand('mission-status', {
    flags: { '--mission-id': created.mission.id }
  })) as Status;
  assert.equal(before.capacity.parallelAllowed, false);
  assert.deepEqual(before.capacity.activeObjectiveIds, []);
  assert.deepEqual(before.capacity.launchableNow.sort(), [queued!.id, free!.id].sort());
  assert.deepEqual(before.capacity.held, [{ objectiveId: manual!.id, reason: 'manual' }]);
  assert.equal(before.capacity.defaultExecutor.kind, 'target');

  const launched = await launchBatch(created.mission.id, [{ objectiveId: queued!.id }]);
  assert.equal(launched.results[0]!.status, 'launched', 'launch accepts the queued objective');

  const after = (await runProtocolSubcommand('mission-status', {
    flags: { '--mission-id': created.mission.id, '--cursor': before.cursor }
  })) as Status;
  assert.equal(after.status, 'changed');
  assert.deepEqual(after.capacity.activeObjectiveIds, [queued!.id]);
  assert.deepEqual(after.capacity.launchableNow, []);
  assert.deepEqual(after.capacity.held.map(entry => entry.reason).sort(), [
    'manual',
    'sibling_active'
  ]);
  const refused = await launchBatch(created.mission.id, [{ objectiveId: free!.id }]);
  assert.equal(refused.results[0]!.reason, 'sibling_active');
});

test('the default executor follows the caller web-app selection', async () => {
  const project = await reachableProject('Default selection');
  const created = await missionWith(project.id, ['First', 'Second']);
  const listed = (await runProtocolSubcommand('list-execution-targets', {
    flags: { '--project-id': project.id }
  })) as {
    targets: Array<{ executionTargetId: string }>;
    defaultExecutor: { kind: string; executionTargetId?: string };
  };
  const targetId = listed.defaultExecutor.executionTargetId!;
  const first = await launchBatch(created.mission.id, [{ objectiveId: created.objectives[0]!.id }]);
  assert.equal(first.results[0]!.executionTargetId, targetId);

  // Clearing the selection with several eligible targets would mean "any"; with
  // one eligible target the sole target stays the default, as for the Run button.
  const { updateProjectExecutionTargetSelection } =
    await import('../packages/core/service/project-execution-target.ts');
  const { buildWebappServiceContext } = await import('./db.ts');
  await updateProjectExecutionTargetSelection({
    ctx: buildWebappServiceContext(),
    projectId: project.id,
    executionTargetId: targetId
  });
  const second = await launchBatch(created.mission.id, [
    { objectiveId: created.objectives[1]!.id }
  ]);
  assert.equal(second.results[0]!.executionTargetId, targetId);
});

test('agent requests are claimed like webapp requests', async () => {
  const project = await reachableProject('Agent claim');
  const created = await missionWith(project.id, ['Claim me']);
  const launched = await launchBatch(created.mission.id, [
    { objectiveId: created.objectives[0]!.id }
  ]);
  const claimed = await claimRunnerRequest({
    projectId: project.id,
    runner: { runnerInstanceId: `agent-launch-runner-${runnerCounter}`, supportedAgents: ['codex'] }
  });
  assert.equal(claimed.request?.id, launched.results[0]!.request!.id);
  assert.equal(claimed.request?.requestedSource, 'agent');
});

test('queues remain inspectable after agent launches', async () => {
  const project = await reachableProject('Queue view');
  const created = await missionWith(project.id, ['Only']);
  await postRunQueueEntry(project.id, { objectiveId: created.objectives[0]!.id });
  await launchBatch(created.mission.id, [{ objectiveId: created.objectives[0]!.id }]);
  const queues = await getProjectRunQueues(project.id);
  assert.equal(queues.queues[0]!.entries[0]!.state, 'running');
});

test('hosted MCP overlord_launch_objectives runs the same agent launch', async () => {
  const project = await reachableProject('Hosted MCP batch');
  const created = await missionWith(project.id, ['Through MCP']);
  const { dispatchMcpRequest } = await import('../mcp/server.ts');
  const rpc = (await dispatchMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'overlord_launch_objectives',
      arguments: {
        missionId: created.mission.displayId,
        operationId: 'op-hosted-0001',
        objectives: [{ objectiveId: created.objectives[0]!.displayId }]
      }
    }
  })) as { result: { isError?: boolean; structuredContent: BatchResult } };
  assert.ok(!rpc.result.isError, JSON.stringify(rpc.result));
  assert.equal(rpc.result.structuredContent.results[0]!.status, 'launched');
  assert.equal(rpc.result.structuredContent.results[0]!.request!.requestedSource, 'agent');
});

/** A runner job (answer delivery) as the queue stores it: under the mission's first objective. */
function runnerJob(objectiveId: string, status: 'queued' | 'launched'): string {
  const id = `runner-job-${status}-${objectiveId}`;
  db.prepare(
    `INSERT INTO execution_requests
       (id, workspace_id, project_id, mission_id, objective_id, requested_source, status,
        launch_mode, launch_flags_json, metadata_json, created_at, updated_at, revision)
     SELECT ?, workspace_id, project_id, mission_id, id, 'local_target_mutation', ?,
        'run', '{}', '{}', ?, ?, 1
       FROM objectives WHERE id = ?`
  ).run(id, status, new Date().toISOString(), new Date().toISOString(), objectiveId);
  return id;
}

for (const status of ['queued', 'launched'] as const) {
  test(`a ${status} runner job is not treated as a launch of its objective`, async () => {
    const project = await reachableProject(`Runner job ${status}`);
    const byAgent = await missionWith(project.id, ['Agent launch']);
    const byButton = await missionWith(project.id, ['Run button']);
    const agentObjective = byAgent.objectives[0]!.id;
    const buttonObjective = byButton.objectives[0]!.id;
    const jobId = runnerJob(agentObjective, status);
    runnerJob(buttonObjective, status);

    const before = (await runProtocolSubcommand('mission-status', {
      flags: { '--mission-id': byAgent.mission.id }
    })) as { objectives: Array<{ executionRequest: { id: string } | null }> };
    assert.equal(before.objectives[0]!.executionRequest, null);

    const [agentResult] = (await launchBatch(byAgent.mission.id, [{ objectiveId: agentObjective }]))
      .results;
    assert.equal(agentResult!.status, 'launched');
    assert.equal(agentResult!.request?.requestedSource, 'agent');
    assert.notEqual(agentResult!.request?.id, jobId);

    const button = await launchObjective(buttonObjective, { agent: 'codex' });
    assert.equal(button.requestedSource, 'webapp');
  });
}

test('coordinator never adopts a human launch and a failed keyed runner replay reports failed', async () => {
  const project = await reachableProject('Delegated runner');
  const { mission, objectives } = await missionWith(project.id, [
    'Human',
    'Agent',
    'Inline mailbox'
  ]);
  const human = await launchObjective(objectives[0]!.id, { agent: 'codex' });
  const { dispatchMcpRequest } = await import('../mcp/server.ts');
  async function tool(name: string, args: Record<string, unknown>) {
    const rpc = (await dispatchMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: { missionId: mission.id, ...args } }
    })) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } };
    assert.ok(!rpc.result.isError, JSON.stringify(rpc.result));
    return rpc.result.structuredContent;
  }
  const { coordinatorKey, orchestrationId } = await tool('overlord_open_orchestration', {
    operationId: 'runner'
  });
  const batch = async () =>
    (
      await tool('overlord_launch_objectives', {
        coordinatorKey,
        operationId: 'runner_launch',
        objectives: objectives.map((o, index) => ({
          objectiveId: o.id,
          ...(index === 2 ? { executor: { kind: 'inline' }, agent: 'codex' } : {})
        }))
      })
    ).results as Array<
      ItemResult & { coordination?: { requestStatus: string; orchestrationId: string } }
    >;
  const first = await batch();
  assert.equal(first[0]!.request?.id, human.id);
  assert.equal(first[0]!.coordination, undefined);
  assert.equal(first[1]!.coordination?.orchestrationId, orchestrationId);
  const requestId = first[2]!.request!.id;
  const receipt = await tool('overlord_send_message', {
    coordinatorKey,
    operationId: 'private_message',
    to: requestId,
    kind: 'question',
    body: '  Is the runner ready?  ',
    needsReply: false
  });
  const worker = await tool('overlord_attach_session', { executionRequestId: requestId });
  const workerInbox = await tool('overlord_inbox', { sessionKey: worker.sessionKey });
  const received = (workerInbox.messages as Record<string, unknown>[])[0]!;
  assert.equal(received.messageId, receipt.messageId);
  assert.equal(received.body, '  Is the runner ready?  ');
  assert.equal(received.needsReply, false);
  await tool('overlord_ack', { sessionKey: worker.sessionKey, messageIds: [receipt.messageId] });
  const thread = await tool('overlord_thread', { coordinatorKey, threadId: requestId });
  assert.ok((thread.messages as Record<string, unknown>[])[0]!.acknowledgedAt);
  assert.deepEqual((await tool('overlord_mission_status', { coordinatorKey })).coordination, {
    unreadMessages: 0,
    latestInboxSequence: '0'
  });
  db.prepare("UPDATE execution_requests SET status = 'failed' WHERE id = ?").run(
    first[1]!.request!.id
  );
  const replay = (await batch())[1]!;
  assert.equal(replay.request?.id, first[1]!.request!.id);
  assert.equal(replay.request?.status, 'failed');
  assert.equal(replay.coordination?.requestStatus, 'failed');
  assert.equal(
    (await tool('overlord_close_orchestration', { coordinatorKey })).orchestrationId,
    orchestrationId
  );
});

// ---- Characterization: one per-objective launch (refactor review 2026-12-20, F3) ----

type CoordinatedLaunch = {
  coordination?: {
    orchestrationId: string;
    executionRequestId: string;
    requestStatus: string;
    adopted?: true;
  };
  requestCoordination?: { coordinated: boolean; orchestrationId: string | null; state: string };
  coordinationWarning?: string;
  coordinationError?: string;
  orchestrationId?: string;
  coordinatorKey?: string;
  coordinatorNotice?: string;
};

function storedRequest(requestId: string) {
  return db
    .prepare('SELECT metadata_json, idempotency_key FROM execution_requests WHERE id = ?')
    .get(requestId) as { metadata_json: string; idempotency_key: string | null };
}

/** The coordination fields of one launch, with this launch's ids replaced. */
function coordinationShape(fields: CoordinatedLaunch, requestId: string) {
  const orchestrationId = fields.coordination?.orchestrationId;
  const mask = (value: string | null | undefined) =>
    value === undefined || value === null
      ? value
      : value === orchestrationId
        ? '<orchestration>'
        : value === requestId
          ? '<request>'
          : value;
  return {
    coordination: fields.coordination && {
      ...fields.coordination,
      orchestrationId: mask(fields.coordination.orchestrationId),
      executionRequestId: mask(fields.coordination.executionRequestId)
    },
    requestCoordination: fields.requestCoordination && {
      ...fields.requestCoordination,
      orchestrationId: mask(fields.requestCoordination.orchestrationId)
    },
    coordinationWarning: fields.coordinationWarning,
    coordinationError: fields.coordinationError,
    orchestrationId: mask(fields.orchestrationId),
    coordinatorKey: fields.coordinatorKey === undefined ? undefined : typeof fields.coordinatorKey,
    coordinatorNotice: fields.coordinatorNotice
  };
}

test('launch-objective and a one-item launch-objectives store the same executor and coordination', async () => {
  const project = await reachableProject('Single and batch alike');
  const listed = (await runProtocolSubcommand('list-execution-targets', {
    flags: { '--project-id': project.id }
  })) as { defaultExecutor: { executionTargetId?: string } };
  const targetId = listed.defaultExecutor.executionTargetId!;
  assert.ok(targetId);

  for (const [index, variant] of (['default', 'target'] as const).entries()) {
    const single = await missionWith(project.id, [`Single ${variant}`]);
    const batch = await missionWith(project.id, [`Batch ${variant}`]);
    const singleOperation = `alike-single-000${index}`;
    const batchOperation = `alike-batch-000${index}`;

    const singleResult = (await runProtocolSubcommand('launch-objective', {
      flags: {
        '--objective-id': single.objectives[0]!.displayId,
        '--operation-id': singleOperation,
        ...(variant === 'target' ? { '--execution-target-id': targetId } : {})
      }
    })) as RequestDto & CoordinatedLaunch;
    const batchResult = (await launchBatch(
      batch.mission.id,
      [
        {
          objectiveId: batch.objectives[0]!.displayId,
          executor:
            variant === 'target'
              ? { kind: 'target', executionTargetId: targetId }
              : { kind: 'default' }
        }
      ],
      batchOperation
    )) as BatchResult & CoordinatedLaunch;
    const item = batchResult.results[0]! as ItemResult & CoordinatedLaunch;
    assert.equal(item.status, 'launched');

    const singleStored = storedRequest(singleResult.id);
    const batchStored = storedRequest(item.request!.id);
    const singleMetadata = JSON.parse(singleStored.metadata_json);
    assert.deepEqual(singleMetadata.executor, { kind: variant });
    assert.deepEqual(
      Object.keys(singleMetadata),
      ['launchConfigSource', 'launchedBy', 'actorWorkspaceUserId', 'executor'],
      'the singular command stores no operationId'
    );
    // Byte for byte: the batch adds only operationId, after the shared keys.
    assert.equal(
      batchStored.metadata_json,
      JSON.stringify({ ...singleMetadata, operationId: batchOperation })
    );

    assert.deepEqual(
      coordinationShape(item, item.request!.id),
      coordinationShape(
        {
          coordination: singleResult.coordination,
          requestCoordination: singleResult.requestCoordination,
          coordinationWarning: singleResult.coordinationWarning,
          coordinationError: singleResult.coordinationError
        },
        singleResult.id
      )
    );
    assert.deepEqual(
      coordinationShape(
        {
          coordination: { ...item.coordination!, orchestrationId: batchResult.orchestrationId! },
          orchestrationId: batchResult.orchestrationId,
          coordinatorKey: batchResult.coordinatorKey,
          coordinatorNotice: batchResult.coordinatorNotice
        },
        item.request!.id
      ),
      coordinationShape(
        {
          coordination: {
            ...singleResult.coordination!,
            orchestrationId: singleResult.orchestrationId!
          },
          orchestrationId: singleResult.orchestrationId,
          coordinatorKey: singleResult.coordinatorKey,
          coordinatorNotice: singleResult.coordinatorNotice
        },
        singleResult.id
      )
    );
    assert.equal(singleResult.coordination?.orchestrationId, singleResult.orchestrationId);
    assert.equal(item.coordination?.orchestrationId, batchResult.orchestrationId);
    assert.match(singleResult.coordinatorKey!, /^coord_/);
    assert.equal(item.executionTargetId, singleResult.executionTargetId);
  }

  // Only the batch has the inline executor; its stored metadata has the same layout.
  const inline = await missionWith(project.id, ['Batch inline']);
  const inlineResult = await launchBatch(inline.mission.id, [
    { objectiveId: inline.objectives[0]!.id, executor: { kind: 'inline', leaseSeconds: 600 } }
  ]);
  const inlineMetadata = JSON.parse(
    storedRequest(inlineResult.results[0]!.request!.id).metadata_json
  );
  assert.deepEqual(Object.keys(inlineMetadata), [
    'launchConfigSource',
    'launchedBy',
    'actorWorkspaceUserId',
    'executor'
  ]);
  assert.deepEqual(inlineMetadata.executor, { kind: 'inline' });
});

test('launch idempotency keys: the singular command keys on the objective UUID, the batch on the supplied ref', async () => {
  const project = await reachableProject('Idempotency keys');
  const created = await missionWith(project.id, ['Single', 'Batch display', 'Batch uuid', 'Bare']);
  const [single, byDisplay, byUuid, bare] = created.objectives;

  const singleResult = (await runProtocolSubcommand('launch-objective', {
    flags: { '--objective-id': single!.displayId, '--operation-id': 'keys-single-0001' }
  })) as RequestDto;
  assert.equal(
    storedRequest(singleResult.id).idempotency_key,
    `agent_launch:keys-single-0001:${single!.id}`
  );

  const batch = await launchBatch(
    created.mission.id,
    [{ objectiveId: byDisplay!.displayId }, { objectiveId: byUuid!.id }],
    'keys-batch-0001'
  );
  assert.deepEqual(
    batch.results.map(item => storedRequest(item.request!.id).idempotency_key),
    [
      `agent_launch:keys-batch-0001:${byDisplay!.displayId}`,
      `agent_launch:keys-batch-0001:${byUuid!.id}`
    ]
  );

  const bareResult = (await runProtocolSubcommand('launch-objective', {
    flags: { '--objective-id': bare!.displayId, '--coordinate': 'false' }
  })) as RequestDto;
  const bareStored = storedRequest(bareResult.id);
  assert.equal(bareStored.idempotency_key, null, 'no operation id, no key');
  assert.equal('operationId' in JSON.parse(bareStored.metadata_json), false);
});

test('launch events persist and return channel and actor independently', async () => {
  const { listMissionEvents } = await import('./repository.ts');
  const { dispatchMcpRequest } = await import('../mcp/server.ts');
  const project = await reachableProject('Launch attribution');
  const { mission, objectives } = await missionWith(project.id, [
    'Origin',
    'Web',
    'CLI',
    'Protocol single',
    'Protocol batch',
    'MCP automatic coordinator',
    'MCP keyed batch',
    'MCP session',
    'MCP invalid session',
    'Local MCP batch',
    'MCP invalid coordinator',
    'MCP wrong mission session'
  ]);
  const [
    origin,
    web,
    cli,
    single,
    batch,
    auto,
    keyed,
    session,
    invalid,
    local,
    rejected,
    wrongMission
  ] = objectives.map(objective => objective.id);
  const attached = (await runProtocolSubcommand('attach', {
    flags: { '--mission-id': mission.id, '--objective-id': origin!, '--agent': 'codex' }
  })) as { sessionKey: string; session: { id: string } };

  async function mcp(name: string, args: Record<string, unknown>) {
    const rpc = (await dispatchMcpRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args }
    })) as {
      result: {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent: { coordinatorKey: string; orchestrationId: string };
      };
    };
    return rpc.result;
  }

  await launchObjective(web!, { agent: 'codex' });
  await launchObjective(cli!, { agent: 'codex', launchChannel: 'cli' });
  await runProtocolSubcommand('launch-objective', {
    flags: { '--objective-id': single!, '--coordinate': false }
  });
  assert.equal(
    (await launchBatch(mission.id, [{ objectiveId: batch }])).results[0]?.status,
    'launched'
  );

  const automatic = await mcp('overlord_launch_objective', { objectiveId: auto });
  assert.ok(!automatic.isError);
  const { coordinatorKey, orchestrationId } = automatic.structuredContent;
  assert.ok(coordinatorKey);
  const coordinated = await mcp('overlord_launch_objectives', {
    missionId: mission.id,
    coordinatorKey,
    objectives: [{ objectiveId: keyed }]
  });
  assert.ok(!coordinated.isError);

  for (const [objectiveId, sessionKey] of [
    [session, attached.sessionKey],
    [invalid, 'invalid-session']
  ]) {
    const result = await mcp('overlord_launch_objective', {
      objectiveId,
      sessionKey,
      coordinate: false
    });
    assert.ok(!result.isError);
  }

  const other = await missionWith(project.id, ['Other origin']);
  const otherSession = (await runProtocolSubcommand('attach', {
    flags: {
      '--mission-id': other.mission.id,
      '--objective-id': other.objectives[0]!.id,
      '--agent': 'codex'
    }
  })) as { sessionKey: string };
  assert.ok(
    !(
      await mcp('overlord_launch_objective', {
        objectiveId: wrongMission,
        sessionKey: otherSession.sessionKey
      })
    ).isError
  );

  const localResult = (await runProtocolSubcommand('launch-objectives', {
    launchChannel: 'mcp',
    flags: {
      '--mission-id': mission.id,
      '--session-key': attached.sessionKey,
      '--objectives-json': JSON.stringify([{ objectiveId: local }]),
      '--coordinate': false
    }
  })) as BatchResult;
  assert.equal(localResult.results[0]?.status, 'launched');

  const rejectedResult = await mcp('overlord_launch_objective', {
    objectiveId: rejected,
    coordinatorKey: 'invalid-coordinator'
  });
  assert.equal(rejectedResult.isError, true);
  assert.match(rejectedResult.content[0]!.text, /invalid key/i);
  assert.deepEqual(requestsFor(rejected!), []);

  const legacyId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO mission_events
      (id, workspace_id, project_id, mission_id, objective_id, type, summary, payload_json, source, created_at)
     SELECT ?, workspace_id, project_id, mission_id, objective_id, type, summary, '{}', 'webapp', created_at
       FROM mission_events WHERE objective_id = ? AND type = 'execution_requested'`
  ).run(legacyId, web);

  const returned = await listMissionEvents(mission.id);
  const { history } = (await runProtocolSubcommand('load-context', {
    flags: { '--mission-id': mission.id, '--objective-id': origin! }
  })) as { history: Array<{ id: string; launchAttribution?: unknown }> };
  assert.ok(!Object.hasOwn(history.find(event => event.id === legacyId)!, 'launchAttribution'));

  assert.equal(returned.find(event => event.id === legacyId)?.source, 'webapp');
  assert.ok(!Object.hasOwn(returned.find(event => event.id === legacyId)!, 'launchAttribution'));
  const expected = [
    [web, 'webapp', { channel: 'webapp', actorKind: 'human' }],
    [cli, 'webapp', { channel: 'cli', actorKind: 'human' }],
    [single, 'protocol', { channel: 'cli', actorKind: 'agent' }],
    [batch, 'protocol', { channel: 'cli', actorKind: 'agent' }],
    [auto, 'protocol', { channel: 'mcp', actorKind: 'unknown' }],
    [keyed, 'protocol', { channel: 'mcp', actorKind: 'agent', coordinatorId: orchestrationId }],
    [
      session,
      'protocol',
      { channel: 'mcp', actorKind: 'agent', initiatingSessionId: attached.session.id }
    ],
    [invalid, 'protocol', { channel: 'mcp', actorKind: 'unknown' }],
    [
      local,
      'protocol',
      { channel: 'mcp', actorKind: 'agent', initiatingSessionId: attached.session.id }
    ],
    [wrongMission, 'protocol', { channel: 'mcp', actorKind: 'unknown' }]
  ] as const;
  const findEvent = db.prepare(
    "SELECT id, source, payload_json FROM mission_events WHERE objective_id = ? AND id <> ? AND type = 'execution_requested'"
  );
  for (const [objectiveId, source, attribution] of expected) {
    const rows = findEvent.all(objectiveId, legacyId) as Array<{
      id: string;
      source: string;
      payload_json: string;
    }>;
    assert.equal(rows.length, 1, objectiveId);
    const [row] = rows;
    assert.equal(row!.source, source);
    assert.deepEqual(JSON.parse(row!.payload_json).launchAttribution, attribution);
    assert.ok(!row!.payload_json.includes(coordinatorKey));
    assert.ok(!row!.payload_json.includes(attached.sessionKey));
    assert.equal(returned.find(event => event.id === row!.id)?.source, source);
    assert.deepEqual(returned.find(event => event.id === row!.id)?.launchAttribution, attribution);
    assert.deepEqual(history.find(event => event.id === row!.id)?.launchAttribution, attribution);
  }
  assert.deepEqual(findEvent.all(rejected, legacyId), []);
});
