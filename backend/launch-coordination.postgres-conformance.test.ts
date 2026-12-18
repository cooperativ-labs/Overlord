/**
 * Coordinator by default and adoption of running requests (mission coo:1561,
 * ADR 0186), on both adapters.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  bindWebappDatabaseClient,
  bootstrapIntegrationTestDb,
  type ConformanceAdapter,
  conformanceAdapters,
  createConformanceDatabase,
  seedAuthenticatedOperatorClient
} from './test-helpers.ts';

async function open(adapter: ConformanceAdapter): Promise<{ cleanup: () => Promise<void> }> {
  if (adapter === 'sqlite') {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ovld-launch-coordination-'));
    await bootstrapIntegrationTestDb({ sqlitePath: path.join(dir, 'Overlord.sqlite') });
    return { cleanup: async () => {} };
  }
  const handle = await createConformanceDatabase(adapter, 'ovld_launch_coord_test');
  await bindWebappDatabaseClient({ client: handle.db });
  return handle;
}

type RequestCoordination = {
  coordinated: boolean;
  orchestrationId: string | null;
  state: string | null;
};
type Item = {
  status: string;
  reason?: string;
  leaseRenewed?: boolean;
  request: { id: string; status: string };
  coordination?: { orchestrationId: string; executionRequestId: string; adopted?: true };
  requestCoordination?: RequestCoordination;
  coordinationWarning?: string;
  coordinationError?: string;
};
type Batch = {
  results: Item[];
  orchestrationId?: string;
  coordinatorKey?: string;
  coordinatorNotice?: string;
};
type Worker = { sessionKey: string; session: { id: string }; coordination?: { mode: string } };
type Mail = { messages: { messageId: string; body: string; from: string }[] };
type CheckIn = { unreadMessages?: number; unreadInstruction?: string };

const KEY = /^coord_[\w-]{43}$/;

async function fixture() {
  const { createProject, createMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { requireDatabaseClient } = await import('./db.ts');
  const db = requireDatabaseClient();
  const project = await createProject({ name: `Launch coordination ${crypto.randomUUID()}` });
  async function mission() {
    const created = await createMission({ projectId: project.id, firstObjective: 'Work' });
    const objectiveId = created.objectives[0]!.id;
    const call = <T>(command: string, flags: Record<string, string> = {}) =>
      runProtocolSubcommand(command, {
        flags: { '--mission-id': created.id, ...flags }
      }) as Promise<T>;
    const launch = (flags: Record<string, string> = {}) =>
      call<Batch>('launch-objectives', {
        '--objectives-json': JSON.stringify([
          { objectiveId, agent: 'codex', executor: { kind: 'inline' } }
        ]),
        ...flags
      });
    const start = (id: string) =>
      call<{ orchestrationId: string; coordinatorKey: string }>('open-orchestration', {
        '--operation-id': id
      });
    const send = (key: string, to: string, operationId: string, body = 'New instruction') =>
      call<{ messageId: string }>('send-message', {
        '--coordinator-key': key,
        '--to': to,
        '--operation-id': operationId,
        '--kind': 'guidance',
        '--body': body
      });
    const coordinators = async () =>
      Number(
        (await db.get<{ count: string | number }>(
          'SELECT COUNT(*) AS count FROM orchestrations WHERE mission_id = ?',
          [created.id]
        ))!.count
      );
    const status = async (flags: Record<string, string> = {}) => {
      const view = await call<{
        objectives: { executionRequest: { coordination: RequestCoordination } }[];
      }>('mission-status', flags);
      assert.ok(!JSON.stringify(view).includes('coord_'), 'status never exposes a key');
      return view.objectives[0]!.executionRequest.coordination;
    };
    return {
      id: created.id,
      workspaceId: created.workspaceId,
      objectiveId,
      call,
      launch,
      start,
      send,
      coordinators,
      status
    };
  }
  return { db, mission, runProtocolSubcommand };
}

async function coordinatesByDefault() {
  const { mission, runProtocolSubcommand, db } = await fixture();
  const m = await mission();
  const op = { '--operation-id': 'default-0001' };
  const first = await m.launch(op);
  const item = first.results[0]!;
  assert.match(first.coordinatorKey!, KEY);
  assert.ok(first.coordinatorNotice);
  assert.equal(item.status, 'launched');
  assert.equal(item.coordination?.orchestrationId, first.orchestrationId);
  assert.equal(item.coordinationWarning, undefined);
  assert.deepEqual(item.requestCoordination, {
    coordinated: true,
    orchestrationId: first.orchestrationId,
    state: 'open'
  });
  assert.ok(!JSON.stringify(first.results).includes('coord_'), 'the key is only at the top level');

  // A lost response: the retry finds the same coordinator and gets a live key.
  const retry = await m.launch(op);
  assert.equal(retry.orchestrationId, first.orchestrationId);
  assert.match(retry.coordinatorKey!, KEY);
  assert.notEqual(retry.coordinatorKey, first.coordinatorKey);
  assert.equal(retry.results[0]!.leaseRenewed, true);
  assert.equal(await m.coordinators(), 1);
  await assert.rejects(m.send(first.coordinatorKey!, item.request.id, 'stale'), {
    code: 'invalid_key'
  });

  // The coordinator can message the worker, and the worker can ask back.
  const key = retry.coordinatorKey!;
  await m.send(key, item.request.id, 'hello');
  const worker = await m.call<Worker>('attach', { '--execution-request-id': item.request.id });
  assert.equal(worker.coordination?.mode, 'active');
  const inbox = await m.call<Mail>('inbox', { '--session-key': worker.sessionKey });
  assert.equal(inbox.messages[0]!.body, 'New instruction');

  // Once the key is in use a replay never rotates it away from its holder.
  const used = await m.launch(op);
  assert.equal(used.orchestrationId, first.orchestrationId);
  assert.equal(used.coordinatorKey, undefined);
  assert.ok(used.coordinatorNotice);
  await m.send(key, item.request.id, 'still-works');

  // A later keyless launch never takes over, and leaves no empty coordinator.
  const other = await m.launch();
  assert.equal(other.orchestrationId, undefined);
  assert.equal(other.coordinatorKey, undefined);
  assert.equal(other.results[0]!.coordination, undefined);
  assert.match(other.results[0]!.coordinationWarning!, /^other_coordinator: /);
  assert.equal(await m.coordinators(), 1);

  // A launch that creates nothing leaves nothing behind either.
  const rejected = await mission();
  const refused = await rejected.call<Batch>('launch-objectives', {
    '--objectives-json': '[{"objectiveId":"absent"}]'
  });
  assert.equal(refused.results[0]!.status, 'rejected');
  assert.equal(refused.coordinatorKey, undefined);
  assert.equal(await rejected.coordinators(), 0);

  // A replay after close keeps the original request with its original coordinator.
  await m.call('close-orchestration', { '--coordinator-key': key });
  const closed = await m.launch(op);
  assert.equal(closed.results[0]!.request.id, item.request.id);
  assert.equal(closed.coordinatorKey, undefined);
  assert.equal(closed.results[0]!.requestCoordination?.state, 'closed');
  assert.equal(await m.coordinators(), 1);

  // The single launch behaves the same. Virtual and local targets vary by
  // machine, so seed the delegated request and replay it by active lookup.
  const single = await mission();
  const seeded = await single.launch({ '--coordinate': 'false' });
  const adopter = await single.start('single');
  const adopted = (await runProtocolSubcommand('launch-objective', {
    flags: {
      '--objective-id': single.objectiveId,
      '--coordinator-key': adopter.coordinatorKey
    }
  })) as Item & { id: string };
  assert.equal(adopted.id, seeded.results[0]!.request.id);
  assert.equal(adopted.coordination?.adopted, true);

  // The launched request itself never stores a key.
  const row = await db.get('SELECT * FROM execution_requests WHERE id = ?', [item.request.id]);
  assert.ok(!JSON.stringify(row).includes('coord_'));
}

async function optsOut() {
  const { mission } = await fixture();
  const m = await mission();
  const result = await m.launch({ '--coordinate': 'false' });
  assert.equal(result.results[0]!.status, 'launched');
  assert.equal(result.coordinatorKey, undefined);
  assert.equal(result.orchestrationId, undefined);
  assert.match(
    result.results[0]!.coordinationWarning!,
    /^uncoordinated: you cannot message this worker/
  );
  const uncoordinated = { coordinated: false, orchestrationId: null, state: null };
  assert.deepEqual(result.results[0]!.requestCoordination, uncoordinated);
  assert.deepEqual(await m.status(), uncoordinated);
  assert.equal(await m.coordinators(), 0);
  // A keyless repeat reports the state. It never adopts without a key.
  const again = await m.launch();
  assert.match(again.results[0]!.coordinationWarning!, /^uncoordinated: /);
  assert.equal(await m.coordinators(), 0);

  const c = await m.start('both');
  await assert.rejects(
    m.launch({ '--coordinate': 'false', '--coordinator-key': c.coordinatorKey }),
    { code: 'invalid_input' }
  );
  await assert.rejects(m.launch({ '--coordinate': 'maybe' }), { code: 'invalid_input' });

  // The operator switch turns the default off without blocking the launch.
  const off = await mission();
  process.env.OVERLORD_COORDINATION_DISABLED = 'true';
  try {
    const quiet = await off.launch();
    assert.equal(quiet.results[0]!.status, 'launched');
    assert.equal(quiet.coordinatorKey, undefined);
    assert.match(quiet.results[0]!.coordinationWarning!, /^uncoordinated: /);
  } finally {
    delete process.env.OVERLORD_COORDINATION_DISABLED;
  }
}

/** The tfl:653 incident: launch, worker starts, coordinator opens later. */
async function adoptsRunning() {
  const { mission } = await fixture();
  const m = await mission();
  const op = { '--operation-id': 'incident-0001' };
  const launched = await m.launch({ ...op, '--coordinate': 'false' });
  const requestId = launched.results[0]!.request.id;
  const worker = await m.call<Worker>('attach', { '--execution-request-id': requestId });
  assert.equal(worker.coordination, undefined);
  const c = await m.start('late');
  await assert.rejects(
    m.send(c.coordinatorKey, requestId, 'too-early'),
    (error: { code?: string; message?: string }) =>
      error.code === 'not_found' && /adopt/.test(error.message ?? '')
  );
  const withKey = { ...op, '--coordinator-key': c.coordinatorKey };
  const item = (await m.launch(withKey)).results[0]!;
  assert.equal(item.status, 'already_active');
  assert.equal(item.request.id, requestId);
  assert.equal(item.coordination?.adopted, true);
  assert.equal(item.coordination?.orchestrationId, c.orchestrationId);
  assert.equal(item.coordinationWarning, undefined);
  assert.equal((await m.launch(withKey)).results[0]!.coordination?.adopted, undefined);
  assert.deepEqual(await m.status(), {
    coordinated: true,
    orchestrationId: c.orchestrationId,
    state: 'open'
  });
  await m.status({ '--coordinator-key': c.coordinatorKey });

  // The running worker learns of the mail at its next check-in and can ask back.
  const session = { '--session-key': worker.sessionKey };
  const quiet = await m.call<CheckIn>('heartbeat', session);
  assert.equal(quiet.unreadMessages, 0);
  assert.equal(quiet.unreadInstruction, undefined);
  await m.send(c.coordinatorKey, requestId, 'changed', 'Instructions changed');
  for (const beat of [
    await m.call<CheckIn>('heartbeat', session),
    await m.call<CheckIn>('update', { ...session, '--summary': 'Working' })
  ]) {
    assert.equal(beat.unreadMessages, 1);
    assert.match(beat.unreadInstruction!, /overlord_inbox/);
    assert.ok(!beat.unreadInstruction!.includes('Instructions changed'));
  }
  assert.equal((await m.call<Mail>('inbox', session)).messages[0]!.body, 'Instructions changed');
  await m.call('send-message', {
    ...session,
    '--to': 'orchestrator',
    '--operation-id': 'ask',
    '--kind': 'question',
    '--body': 'Which branch?'
  });
  const questions = await m.call<Mail>('inbox', { '--coordinator-key': c.coordinatorKey });
  assert.equal(questions.messages[0]!.body, 'Which branch?');
  assert.equal(questions.messages[0]!.from, requestId);

  // Another coordinator of the same member cannot take the request over.
  const rival = await m.start('rival');
  const lost = (await m.launch({ '--coordinator-key': rival.coordinatorKey })).results[0]!;
  assert.equal(lost.coordination, undefined);
  assert.equal(lost.coordinationError, 'other_coordinator');
  assert.equal(lost.requestCoordination?.orchestrationId, c.orchestrationId);
  await assert.rejects(m.send(rival.coordinatorKey, requestId, 'rival'), { code: 'not_found' });

  // Delivery seals the adopted run like any coordinated one.
  await m.call('deliver', { ...session, '--summary': 'Done.' });
  await assert.rejects(m.send(c.coordinatorKey, requestId, 'late'), { code: 'request_dead' });

  // Two coordinators racing for one running request: exactly one wins.
  const raced = await mission();
  await raced.launch({ '--coordinate': 'false' });
  const racers = [await raced.start('one'), await raced.start('two')];
  const outcomes = (
    await Promise.all(racers.map(r => raced.launch({ '--coordinator-key': r.coordinatorKey })))
  ).map(result => result.results[0]!);
  assert.equal(outcomes.filter(o => o.coordination?.adopted).length, 1);
  assert.equal(outcomes.filter(o => o.coordinationError === 'other_coordinator').length, 1);

  // Adopted before its worker attaches: attach binds it as for any launch.
  const early = await mission();
  const pending = (await early.launch({ '--coordinate': 'false' })).results[0]!.request.id;
  const e = await early.start('early');
  await early.launch({ '--coordinator-key': e.coordinatorKey });
  await early.send(e.coordinatorKey, pending, 'held');
  const bound = await early.call<Worker>('attach', { '--execution-request-id': pending });
  assert.equal(bound.coordination?.mode, 'active');
}

async function refusesAdoption() {
  const { db, mission } = await fixture();
  const { setActiveProfileId, setActiveWorkspaceUser, withRequestContextAsync } =
    await import('./db.ts');
  const refusal = async (m: Awaited<ReturnType<typeof mission>>, key: string) => {
    const item = (await m.launch({ '--coordinator-key': key })).results[0]!;
    assert.equal(item.status, 'already_active');
    assert.equal(item.coordination, undefined);
    assert.ok(item.coordinationWarning!.startsWith(`${item.coordinationError}: `));
    return item.coordinationError;
  };

  // Delivered and lapsed runs, and requests a person launched.
  const done = await mission();
  const op = { '--operation-id': 'delivered-01' };
  const ran = (await done.launch({ ...op, '--coordinate': 'false' })).results[0]!.request.id;
  const worker = await done.call<Worker>('attach', { '--execution-request-id': ran });
  await done.call('deliver', { '--session-key': worker.sessionKey, '--summary': 'Done.' });
  const late = await done.start('late');
  const replay = await done.launch({ ...op, '--coordinator-key': late.coordinatorKey });
  assert.equal(replay.results[0]!.coordinationError, 'request_dead');

  const human = await mission();
  const clicked = (await human.launch({ '--coordinate': 'false' })).results[0]!.request.id;
  await db.run("UPDATE execution_requests SET requested_source = 'webapp' WHERE id = ?", [clicked]);
  const h = await human.start('h');
  assert.equal(await refusal(human, h.coordinatorKey), 'human_launch');

  // The launched session ended without delivering: adopted, and says so.
  const ended = await mission();
  const gone = (await ended.launch({ '--coordinate': 'false' })).results[0]!.request.id;
  const dead = await ended.call<Worker>('attach', { '--execution-request-id': gone });
  await db.run('UPDATE agent_sessions SET ended_at = ? WHERE id = ?', [
    new Date().toISOString(),
    dead.session.id
  ]);
  const g = await ended.start('g');
  const orphan = (await ended.launch({ '--coordinator-key': g.coordinatorKey })).results[0]!;
  assert.equal(orphan.coordination?.adopted, true);
  assert.match(orphan.coordinationWarning!, /^worker_ended: /);
  const successor = await ended.call<Worker>('attach', {
    '--execution-request-id': gone,
    '--mailbox-successor-json': JSON.stringify({ previousSessionId: dead.session.id })
  });
  assert.equal(successor.coordination?.mode, 'active');

  // Another member: no use of the key, no adoption, no coordinator id in status.
  const shared = await mission();
  await shared.launch({ '--coordinate': 'false' });
  const owned = await mission();
  const mine = await owned.launch();
  const member = await seedAuthenticatedOperatorClient({
    client: db,
    workspaceId: shared.workspaceId,
    profileId: 'second',
    workspaceUserId: 'second-member'
  });
  await withRequestContextAsync(async () => {
    setActiveProfileId('second');
    setActiveWorkspaceUser(member);
    const theirs = await shared.start('theirs');
    assert.equal(await refusal(shared, theirs.coordinatorKey), 'not_request_owner');
    await assert.rejects(owned.launch({ '--coordinator-key': mine.coordinatorKey! }), {
      code: 'invalid_key'
    });
    assert.deepEqual(await owned.status(), {
      coordinated: true,
      orchestrationId: null,
      state: null
    });
  });
  // Not an active member of the workspace: nothing at all.
  await db.run("UPDATE workspace_users SET status = 'disabled' WHERE id = ?", [member]);
  await withRequestContextAsync(async () => {
    setActiveProfileId('second');
    setActiveWorkspaceUser(member);
    await assert.rejects(shared.start('outsider'));
    await assert.rejects(shared.launch({ '--coordinator-key': mine.coordinatorKey! }));
  });
  assert.equal((await shared.status()).coordinated, false);
}

for (const adapter of conformanceAdapters())
  describe('Launch coordination [' + adapter + ']', () => {
    for (const [name, run] of [
      [
        'gives a keyless agent launch a coordinator that can message the worker',
        coordinatesByDefault
      ],
      ['launches uncoordinated with a warning after an opt-out', optsOut],
      ['adopts a running uncoordinated request and connects both directions', adoptsRunning],
      ['refuses adoption without authority over the request', refusesAdoption]
    ] as const)
      it(name, async () => {
        const handle = await open(adapter);
        try {
          await run();
        } finally {
          await handle.cleanup();
        }
      });
  });
