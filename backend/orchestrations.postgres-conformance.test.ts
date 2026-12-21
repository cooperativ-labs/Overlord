import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { listenForTest } from './http/test-app-fixture.ts';
import {
  bindWebappDatabaseClient,
  bootstrapIntegrationTestDb,
  type ConformanceAdapter,
  conformanceAdapters,
  createConformanceDatabase,
  seedAuthenticatedOperatorClient
} from './test-helpers.ts';
process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-32-chars-min';
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:4328';
const adapters = conformanceAdapters();

/** SQLite keeps the suite's file-backed integration bootstrap; Postgres binds a conformance schema. */
async function open(adapter: ConformanceAdapter): Promise<{ cleanup: () => Promise<void> }> {
  if (adapter === 'sqlite') {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ovld-orchestration-'));
    await bootstrapIntegrationTestDb({ sqlitePath: path.join(dir, 'Overlord.sqlite') });
    return { cleanup: async () => {} };
  }
  const handle = await createConformanceDatabase(adapter, 'ovld_coord_test');
  await bindWebappDatabaseClient({ client: handle.db });
  return handle;
}

type Coordinator = { orchestrationId: string; coordinatorKey: string; generation: number };
type Worker = {
  sessionKey: string;
  session: { id: string };
  coordination?: { mode: string; threadId: string };
};
type Item = {
  executionRequestId: string;
  status: string;
  reason?: string;
  leaseRenewed?: boolean;
  coordination?: { orchestrationId: string; requestStatus: string };
};

async function exercise() {
  const { createProject, createMission, deleteMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { ownerAction } = await import('../packages/core/service/orchestrations.ts');
  const { redactSecrets } = await import('../packages/core/service/agent-session/pure/redact.ts');
  const {
    requireDatabaseClient,
    buildWebappServiceContext,
    setActiveWorkspaceUser,
    setActiveProfileId,
    withRequestContextAsync
  } = await import('./db.ts');
  const db = requireDatabaseClient();
  const ctx = buildWebappServiceContext();
  const project = await createProject({ name: 'Coordinated launches' });
  const mission = await createMission({ projectId: project.id, firstObjective: 'Delegate' });
  const objectiveId = mission.objectives[0]!.id;
  const call = <T>(command: string, flags: Record<string, string>) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': mission.id, ...flags }
    }) as Promise<T>;
  const start = (id: string) => call<Coordinator>('open-orchestration', { '--operation-id': id });
  const owner = (c: Coordinator, kind: 'reissue' | 'revoke') =>
    db.transaction(tx =>
      ownerAction({ ...ctx, db: tx }, mission.id, c.orchestrationId, {
        kind,
        generation: c.generation
      })
    );
  const close = (c: Coordinator) =>
    call('close-orchestration', { '--coordinator-key': c.coordinatorKey });
  const batch = async (c: Coordinator, id = 'batch_001') =>
    (
      await call<{ results: Item[] }>('launch-objectives', {
        '--operation-id': id,
        '--coordinator-key': c.coordinatorKey,
        '--objectives-json': JSON.stringify([
          { objectiveId, agent: 'codex', executor: { kind: 'inline' } },
          { objectiveId: 'absent' }
        ])
      })
    ).results;
  const [lost, a] = (await Promise.all([start('a'), start('a')])).sort(
    (x, y) => x.generation - y.generation
  ) as [Coordinator, Coordinator];
  assert.equal(lost.orchestrationId, a.orchestrationId);
  assert.equal(a.generation, 2);
  assert.notEqual(a.coordinatorKey, lost.coordinatorKey);
  assert.equal(redactSecrets(a.coordinatorKey).text, '[redacted]');
  await assert.rejects(batch(lost), { code: 'invalid_key' });
  await assert.rejects(
    call('open-orchestration', {
      '--operation-id': 'a',
      '--notifications-json': '{"questions":true,"completion":false}'
    }),
    { code: 'operation_conflict' }
  );
  const b = await start('b');
  const [first, second] = await Promise.all([batch(a), batch(b)]);
  const [win, lose, coordinator] =
    first[0]!.status === 'launched' ? ([first, second, a] as const) : ([second, first, b] as const);
  const requestId = win[0]!.executionRequestId;
  assert.equal(win[0]!.coordination?.orchestrationId, coordinator.orchestrationId);
  assert.equal(win[1]!.status, 'rejected');
  assert.equal(lose[0]!.status, 'already_active');
  assert.equal(lose[0]!.coordination, undefined);
  assert.equal(lose[0]!.leaseRenewed, false);
  assert.equal((await batch(coordinator))[0]!.coordination?.requestStatus, 'delegated');
  await assert.rejects(start('a'), { code: 'owner_reissue_required' });
  // Better Auth binds once at import. Exercise real HTTP on the last adapter
  // (SQLite in the normal backend suite, PostgreSQL in conformance).
  let rotated: Coordinator;
  if (db.dialect !== adapters.at(-1))
    rotated = (await owner(coordinator, 'reissue')) as Coordinator;
  else {
    if (db.dialect === 'postgres') {
      const schema = await db.get<{ name: string }>('SELECT current_schema() AS name');
      process.env.DATABASE_URL = process.env.TEST_DATABASE_URL!;
      process.env.OVERLORD_PG_SCHEMA = schema!.name;
    }
    const { createUserToken } = await import('./repository.ts');
    const { app } = await import('./app.ts');
    const server = await listenForTest(app);
    try {
      const browser = randomUUID();
      const stamp = new Date().toISOString();
      await db.run(
        `INSERT INTO "session" (id, token, "expiresAt", "createdAt", "updatedAt", "userId")
       VALUES (?, ?, ?, ?, ?, ?)`,
        [
          randomUUID(),
          browser,
          new Date(Date.now() + 3600000).toISOString(),
          stamp,
          stamp,
          'operator-user'
        ]
      );
      const read = (credential: string) =>
        fetch(server.baseUrl + '/api/missions/' + mission.id + '/orchestrations', {
          headers: { authorization: 'Bearer ' + credential }
        });
      const ownerRead = await read(browser);
      assert.equal(ownerRead.status, 200);
      assert.match(ownerRead.headers.get('cache-control') ?? '', /no-store/);
      const ownerBody = (await ownerRead.json()) as {
        coordinated: boolean;
        orchestrations: { orchestrationId: string }[];
      };
      assert.equal(ownerBody.coordinated, true);
      assert.ok(
        ownerBody.orchestrations.some(o => o.orchestrationId === coordinator.orchestrationId)
      );
      const api = (credential: string, op: string, body: object) =>
        fetch(
          server.baseUrl +
            '/api/missions/' +
            mission.id +
            '/orchestrations/' +
            coordinator.orchestrationId +
            '/' +
            op,
          {
            method: 'POST',
            headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
            body: JSON.stringify(body)
          }
        );
      const token = (await createUserToken({ label: 'Owner recovery test' })).secret;
      const tokenRead = await read(token);
      assert.equal(tokenRead.status, 200);
      assert.deepEqual(await tokenRead.json(), { coordinated: true, orchestrations: [] });
      // Needs attention and escalation lookup over HTTP (ADR 0178, ADR 0184).
      const question = (await call('send-message', {
        '--coordinator-key': coordinator.coordinatorKey,
        '--to': requestId,
        '--operation-id': 'http-attention',
        '--kind': 'question',
        '--body': 'http-attention-secret'
      })) as { messageId: string };
      const get = (credential: string, suffix: string) =>
        fetch(server.baseUrl + '/api/missions/' + mission.id + suffix, {
          headers: { authorization: 'Bearer ' + credential }
        });
      const attention = await get(browser, '/attention?limit=1');
      assert.equal(attention.status, 200);
      assert.match(attention.headers.get('cache-control') ?? '', /no-store/);
      const attentionBody = (await attention.json()) as {
        items: { attention: string; message: { messageId: string; body: string } }[];
        nextCursor: string | null;
        totalCount: number;
      };
      assert.equal(attentionBody.totalCount, 1);
      assert.equal(attentionBody.nextCursor, null);
      assert.equal(attentionBody.items[0]!.message.messageId, question.messageId);
      assert.equal(attentionBody.items[0]!.attention, 'awaiting_reply');
      const tokenAttention = await get(token, '/attention');
      assert.equal(tokenAttention.status, 200);
      assert.match(tokenAttention.headers.get('cache-control') ?? '', /no-store/);
      assert.deepEqual(await tokenAttention.json(), {
        items: [],
        nextCursor: null,
        totalCount: 0
      });
      assert.equal((await get(browser, '/attention?limit=0')).status, 400);
      assert.equal((await get(browser, '/attention?limit=abc')).status, 400);
      assert.equal((await get(browser, '/attention?cursor=bogus')).status, 400);
      assert.equal((await get(token, '/escalations/unknown-request')).status, 404);
      assert.equal((await get(browser, '/escalations/unknown-request')).status, 404);
      // A real escalation, on its own mission so the worker links stay untouched.
      const second = await createMission({ projectId: project.id, firstObjective: 'Escalate' });
      const callSecond = <T>(command: string, flags: Record<string, string>) =>
        runProtocolSubcommand(command, {
          flags: { '--mission-id': second.id, ...flags }
        }) as Promise<T>;
      const secondCoordinator = await callSecond<Coordinator>('open-orchestration', {
        '--operation-id': 'http-escalation-open'
      });
      const launched = await callSecond<{ results: Item[] }>('launch-objectives', {
        '--operation-id': 'http-escalation-launch',
        '--coordinator-key': secondCoordinator.coordinatorKey,
        '--objectives-json': JSON.stringify([
          { objectiveId: second.objectives[0]!.id, agent: 'codex', executor: { kind: 'inline' } }
        ])
      });
      const worker = await callSecond<Worker>('attach', {
        '--execution-request-id': launched.results[0]!.executionRequestId
      });
      const workerKey = { '--session-key': worker.sessionKey };
      const asked = await callSecond<{ messageId: string }>('send-message', {
        ...workerKey,
        '--to': 'orchestrator',
        '--operation-id': 'http-escalation',
        '--kind': 'question',
        '--blocking': 'true',
        '--body': 'http-escalation-secret'
      });
      await db.run('UPDATE orchestration_messages SET stored_at = ? WHERE id = ?', [
        new Date(Date.now() - 16 * 60_000).toISOString(),
        asked.messageId
      ]);
      await callSecond('ask', { ...workerKey, '--blocking-message-id': asked.messageId });
      const escalated = await db.get<{ id: string }>(
        'SELECT id FROM agent_requests WHERE mission_id = ? ORDER BY created_at DESC, id DESC',
        [second.id]
      );
      const escalationPath = '/api/missions/' + second.id + '/escalations/' + escalated!.id;
      const getSecond = (credential: string) =>
        fetch(server.baseUrl + escalationPath, {
          headers: { authorization: 'Bearer ' + credential }
        });
      const ownerEscalation = await getSecond(browser);
      assert.equal(ownerEscalation.status, 200);
      assert.match(ownerEscalation.headers.get('cache-control') ?? '', /no-store/);
      assert.equal(
        ((await ownerEscalation.json()) as { message: { messageId: string } }).message.messageId,
        asked.messageId
      );
      const tokenEscalation = await getSecond(token);
      assert.equal(tokenEscalation.status, 404);
      assert.match(tokenEscalation.headers.get('cache-control') ?? '', /no-store/);
      assert.equal((await api(token, 'reissue', { generation: 2 })).status, 403);
      assert.equal((await api(token, 'revoke', {})).status, 403);
      const response = await api(browser, 'reissue', { generation: coordinator.generation });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('cache-control') ?? '', /no-store/);
      rotated = (await response.json()) as Coordinator;
      assert.equal(rotated.generation, coordinator.generation + 1);
    } finally {
      await server.close();
    }
  }
  await assert.rejects(owner(coordinator, 'reissue'), { code: 'stale_generation' });
  await assert.rejects(batch(coordinator), { code: 'invalid_key' });
  const attach = (extra: Record<string, string> = {}) =>
    call<Worker>('attach', { '--execution-request-id': requestId, ...extra });
  // Unpinned discovery must establish the same association as an exact attach.
  const original = await call<Worker>('attach', { '--objective-id': objectiveId });
  await assert.rejects(batch({ ...rotated, coordinatorKey: original.sessionKey }), {
    code: 'invalid_key'
  });
  const child = await call<Coordinator>('open-orchestration', {
    '--session-key': original.sessionKey,
    '--operation-id': 'child'
  });
  await assert.rejects(
    call('open-orchestration', {
      '--session-key': child.coordinatorKey,
      '--operation-id': 'forged'
    }),
    { code: 'not_found' }
  );
  await close(child);
  assert.equal(original.coordination?.threadId, requestId);
  assert.equal((await batch(rotated))[0]!.coordination?.requestStatus, 'launched');
  const replace = (previousSessionId: string, replaceLive = false) =>
    attach({ '--mailbox-successor-json': JSON.stringify({ previousSessionId, replaceLive }) });
  await assert.rejects(replace(original.session.id), { code: 'execution_request_already_linked' });
  const replacement = await replace(original.session.id, true);
  await assert.rejects(replace(original.session.id, true), { code: 'stale_binding' });
  assert.equal(replacement.coordination?.mode, 'active');
  assert.equal((await attach({ '--session-key': original.sessionKey })).coordination, undefined);
  assert.equal(
    (await attach({ '--session-key': replacement.sessionKey })).coordination?.mode,
    'active'
  );
  const row = await db.get<{
    launched_session_id: string;
    mailbox_session_id: string;
    metadata_json: string;
  }>('SELECT * FROM execution_requests WHERE id = ?', [requestId]);
  assert.equal(row?.launched_session_id, original.session.id);
  assert.equal(row?.mailbox_session_id, replacement.session.id);
  assert.ok(!JSON.stringify(row).includes('coord_'));
  await db.run('UPDATE agent_sessions SET ended_at = ? WHERE id = ?', [
    new Date().toISOString(),
    replacement.session.id
  ]);
  const final = await replace(replacement.session.id);
  assert.equal(final.coordination?.mode, 'active');
  await call('deliver', {
    '--session-key': final.sessionKey,
    '--summary': 'Delegated work complete.'
  });
  const follow = await call<Worker>('resume-follow-up', {
    '--objective-id': objectiveId,
    '--history-execution-request-id': requestId
  });
  assert.equal(follow.coordination?.mode, 'history');
  assert.deepEqual(await close(rotated), await close(rotated));
  await assert.rejects(batch(rotated), { code: 'orchestration_closed' });
  assert.deepEqual(await owner(rotated, 'revoke'), await owner(rotated, 'revoke'));
  await assert.rejects(close(rotated), { code: 'orchestration_revoked' });
  assert.equal((await attach({ '--session-key': follow.sessionKey })).coordination, undefined);
  await deleteMission(mission.id);
  assert.equal(
    await db.get('SELECT id FROM orchestrations WHERE mission_id = ?', [mission.id]),
    undefined
  );

  const next = await createMission({ projectId: project.id, firstObjective: 'Foreign member' });
  const fresh = (await runProtocolSubcommand('open-orchestration', {
    flags: { '--mission-id': next.id, '--operation-id': 'next' }
  })) as Coordinator;
  const launch = () =>
    runProtocolSubcommand('launch-objectives', {
      flags: {
        '--mission-id': next.id,
        '--operation-id': 'another_1',
        '--coordinator-key': fresh.coordinatorKey,
        '--objectives-json': JSON.stringify([
          { objectiveId: next.objectives[0]!.id, agent: 'codex', executor: { kind: 'inline' } }
        ])
      }
    }) as Promise<{ results: Item[] }>;
  const id = (await launch()).results[0]!.executionRequestId;
  await db.run('UPDATE execution_requests SET delegation_expires_at = ? WHERE id = ?', [
    '2020-01-01T00:00:00.000Z',
    id
  ]);
  assert.equal((await launch()).results[0]!.reason, 'delegation_expired');
  const otherMember = await seedAuthenticatedOperatorClient({
    client: db,
    workspaceId: next.workspaceId,
    profileId: 'second',
    workspaceUserId: 'second-member'
  });
  const relaunch = (await runProtocolSubcommand('launch-objectives', {
    flags: {
      '--mission-id': next.id,
      '--coordinator-key': fresh.coordinatorKey,
      '--objectives-json': JSON.stringify([
        { objectiveId: next.objectives[0]!.id, agent: 'codex', executor: { kind: 'inline' } }
      ])
    }
  })) as { results: Item[] };
  const real = relaunch.results[0]!.executionRequestId;
  assert.ok(real && real !== id);
  const foreignSession = await withRequestContextAsync(async () => {
    setActiveProfileId('second');
    setActiveWorkspaceUser(otherMember);
    await assert.rejects(launch(), { code: 'invalid_key' });
    const stranger = (await runProtocolSubcommand('attach', {
      flags: { '--mission-id': next.id, '--execution-request-id': real }
    })) as Worker;
    assert.equal(stranger.coordination, undefined);
    await assert.rejects(
      db.transaction(tx =>
        ownerAction(
          { ...ctx, actorWorkspaceUserId: otherMember, db: tx },
          next.id,
          fresh.orchestrationId,
          { kind: 'revoke' }
        )
      ),
      { code: 'not_found' }
    );
    return stranger.session.id;
  });
  await assert.rejects(
    runProtocolSubcommand('attach', {
      flags: {
        '--mission-id': next.id,
        '--execution-request-id': real,
        '--mailbox-successor-json': JSON.stringify({
          previousSessionId: foreignSession,
          replaceLive: true
        })
      }
    }),
    { code: 'execution_request_already_linked' }
  );
  assert.equal(
    (
      await db.get<{ mailbox_session_id: string | null }>(
        'SELECT mailbox_session_id FROM execution_requests WHERE id = ?',
        [real]
      )
    )?.mailbox_session_id,
    null
  );
  const { cascadeDeleteAccount } = await import('./account-deletion.ts');
  await cascadeDeleteAccount('operator-user');
  const retired = await db.get<{
    owner_id: string | null;
    profile_id: string | null;
    key_hash: string | null;
    revoked_at: string;
  }>('SELECT * FROM orchestrations WHERE id = ?', [fresh.orchestrationId]);
  assert.ok(retired?.revoked_at);
  assert.equal(retired.owner_id, null);
  assert.equal(retired.profile_id, null);
  assert.equal(retired.key_hash, null);
}
type Message = {
  messageId: string;
  body: string;
  sequence: string;
  fetchedAt?: string;
  answeredAt?: string;
  acknowledgedAt?: string;
  undeliverableAt?: string;
  completion?: { outcome: string; deliveryId: string; objectiveId: string };
};
type Inbox = { messages: Message[]; nextCursor: string; outstandingCount: number };
type Thread = { messages: Message[]; nextCursor: string | null };
type Receipt = { messageId: string; threadId: string; storedAt: string };
type Status = {
  cursor: string;
  status: string;
  coordination?: { unreadMessages: number; latestInboxSequence: string };
};

async function exerciseMailbox() {
  const { createProject, updateMission, deleteMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { ownerAction } = await import('../packages/core/service/orchestrations.ts');
  const { buildWebappServiceContext, requireDatabaseClient } = await import('./db.ts');
  const project = await createProject({ name: 'Mailbox origin' });
  const destination = await createProject({ name: 'Mailbox destination' });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify(
        ['First worker', 'Second worker', 'Expired worker'].map(instructions => ({ instructions }))
      )
    }
  })) as { mission: { id: string }; objectives: { id: string }[] };
  const missionId = created.mission.id;
  await updateMission(missionId, { allowParallelObjectives: true });
  const call = <T>(command: string, flags: Record<string, string> = {}) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': missionId, ...flags }
    }) as Promise<T>;
  const coordinator = await call<Coordinator>('open-orchestration', {
    '--operation-id': 'mailbox'
  });
  const key = { '--coordinator-key': coordinator.coordinatorKey };
  const unrelated = await call<Coordinator>('open-orchestration', {
    '--operation-id': 'unrelated'
  });
  const launch = async (ids: string[]) =>
    (
      await call<{ results: Item[] }>('launch-objectives', {
        ...key,
        '--objectives-json': JSON.stringify(
          ids.map(objectiveId => ({ objectiveId, agent: 'codex', executor: { kind: 'inline' } }))
        )
      })
    ).results.map(item => item.executionRequestId);
  const [first, second, expired] = await launch(created.objectives.map(objective => objective.id));
  const send = (
    actor: Record<string, string>,
    to: string,
    operationId: string,
    body: string,
    extra: Record<string, string> = {}
  ) =>
    call<Receipt>('send-message', {
      ...actor,
      '--to': to,
      '--operation-id': operationId,
      '--body': body,
      '--kind': 'note',
      ...extra
    });
  const inbox = (actor: Record<string, string>, extra: Record<string, string> = {}) =>
    call<Inbox>('inbox', { ...actor, ...extra });
  const thread = (actor: Record<string, string>, id: string) =>
    call<Thread>('thread', { ...actor, '--thread-id': id });
  const ack = (actor: Record<string, string>, ids: string[]) =>
    call<{ acknowledgements: { messageId: string; acknowledgedAt: string }[] }>('ack', {
      ...actor,
      '--message-ids-json': JSON.stringify(ids)
    });
  const attach = (requestId: string, predecessor?: string) =>
    call<Worker>('attach', {
      '--execution-request-id': requestId,
      ...(predecessor
        ? {
            '--mailbox-successor-json': JSON.stringify({
              previousSessionId: predecessor,
              replaceLive: true
            })
          }
        : {})
    });

  const db = requireDatabaseClient();
  const ordinary = await call<Status>('mission-status');
  const privateStatus = await call<Status>('mission-status', key);
  assert.deepEqual(privateStatus.coordination, { unreadMessages: 0, latestInboxSequence: '0' });
  assert.equal(ordinary.coordination, undefined);
  await assert.rejects(call('mission-status', { ...key, '--cursor': ordinary.cursor }), {
    code: 'invalid_cursor'
  });
  await assert.rejects(call('mission-status', { '--cursor': privateStatus.cursor }), {
    code: 'invalid_cursor'
  });

  const body = '  private-mailbox-🧪\n/approve\u0000  ';
  const held = await send(key, first!, 'held', body, { '--kind': 'question' });
  assert.deepEqual(await send(key, first!, 'held', body, { '--kind': 'question' }), held);
  await assert.rejects(send(key, first!, 'held', body), { code: 'operation_conflict' });
  await assert.rejects(send(key, first!, 'large', '🧪'.repeat(2049)), { code: 'body_too_large' });
  const lost = await send(key, expired!, 'will-expire', 'Pinned to original reservation');
  await db.run('UPDATE execution_requests SET delegation_expires_at = ? WHERE id = ?', [
    '2020-01-01T00:00:00.000Z',
    expired
  ]);
  await assert.rejects(send(key, expired!, 'too-late', 'Late'), { code: 'request_expired' });
  assert.equal((await thread(key, expired!)).messages[0]?.messageId, lost.messageId);
  assert.ok((await thread(key, expired!)).messages[0]?.undeliverableAt);
  const [relaunch] = await launch([created.objectives[2]!.id]);
  assert.notEqual(relaunch, expired);
  const fresh = await attach(relaunch!);
  assert.deepEqual((await inbox({ '--session-key': fresh.sessionKey })).messages, []);

  const original = await attach(first!);
  const b = await attach(second!);
  const firstKey = { '--session-key': original.sessionKey };
  const bKey = { '--session-key': b.sessionKey };
  const received = await inbox(firstKey);
  assert.equal(received.messages[0]?.body, body);
  assert.ok(received.messages[0]?.fetchedAt);
  assert.deepEqual((await inbox(firstKey, { '--cursor': received.nextCursor })).messages, []);
  await assert.rejects(inbox(bKey, { '--cursor': received.nextCursor }), {
    code: 'invalid_cursor'
  });
  await assert.rejects(thread(bKey, first!), { code: 'not_found' });
  await assert.rejects(thread({ '--coordinator-key': unrelated.coordinatorKey }, first!), {
    code: 'not_found'
  });
  await assert.rejects(ack(firstKey, [held.messageId, lost.messageId]), { code: 'not_found' });

  const replacement = await attach(first!, original.session.id);
  const aKey = { '--session-key': replacement.sessionKey };
  await assert.rejects(inbox(firstKey), { code: 'mailbox_replaced' });
  await assert.rejects(inbox(aKey, { '--cursor': received.nextCursor }), {
    code: 'invalid_cursor'
  });
  assert.deepEqual((await inbox(aKey)).messages, received.messages);
  const acknowledged = await ack(aKey, [held.messageId]);
  assert.deepEqual(await ack(aKey, [held.messageId]), acknowledged);
  assert.equal((await thread(aKey, first!)).messages[0]?.answeredAt, undefined);
  const reply = { '--kind': 'answer', '--in-reply-to': held.messageId };
  await assert.rejects(send(bKey, 'orchestrator', 'cross', 'Cross-thread answer', reply), {
    code: 'invalid_reply'
  });

  const baseline = await inbox(key);
  const writes = [
    send(aKey, 'orchestrator', 'answer', 'First answer', reply),
    ...Array.from({ length: 12 }, (_, index) =>
      send(index % 2 ? aKey : bKey, 'orchestrator', 'concurrent-' + index, 'Message ' + index)
    )
  ];
  let cursor = baseline.nextCursor;
  const messages: Message[] = [];
  while (messages.length < writes.length) {
    const page = await inbox(key, { '--cursor': cursor, '--limit': '1', '--wait-ms': '1000' });
    assert.equal(page.messages.length, 1);
    cursor = page.nextCursor;
    messages.push(...page.messages);
  }
  const sent = await Promise.all(writes);
  assert.deepEqual(
    messages.map(message => message.messageId).sort(),
    sent.map(receipt => receipt.messageId).sort()
  );
  assert.ok(
    messages.every(
      (message, index) => !index || BigInt(message.sequence) > BigInt(messages[index - 1]!.sequence)
    )
  );
  assert.deepEqual(await send(aKey, 'orchestrator', 'answer', 'First answer', reply), sent[0]);
  await assert.rejects(send(aKey, 'orchestrator', 'answer-again', 'Second answer', reply), {
    code: 'already_settled'
  });
  assert.ok((await thread(aKey, first!)).messages[0]?.answeredAt);
  const changed = await call<Status>('mission-status', {
    ...key,
    '--cursor': privateStatus.cursor
  });
  assert.equal(changed.status, 'changed');
  assert.equal(changed.coordination?.unreadMessages, 13);
  assert.equal(changed.coordination?.latestInboxSequence, messages.at(-1)?.sequence);
  assert.ok(!JSON.stringify(changed).includes('First answer'));
  assert.equal((await call<Status>('mission-status')).coordination, undefined);
  await ack(
    key,
    messages.map(message => message.messageId)
  );
  assert.equal((await inbox(key)).outstandingCount, 0);

  await updateMission(missionId, { projectId: destination.id });
  assert.equal((await thread(key, first!)).messages[0]?.body, body);
  const waiting = assert.rejects(inbox(aKey, { '--wait-ms': '1500' }), {
    code: 'orchestration_revoked'
  });
  await delay(100);
  await db.transaction(tx =>
    ownerAction(
      { ...buildWebappServiceContext(), db: tx },
      missionId,
      coordinator.orchestrationId,
      { kind: 'revoke' }
    )
  );
  await waiting;
  await deleteMission(missionId);
  assert.equal(
    await db.get('SELECT id FROM orchestration_messages WHERE mission_id = ?', [missionId]),
    undefined
  );
}

type CheckIn = { unreadMessages?: number };
type Attached = Worker & {
  agentInstructions: string;
  coordination?: { mode: string; threadId: string; unreadMessages?: number };
};

async function exerciseCheckIns() {
  const { createProject, updateMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { processDueQuestion, COORDINATION_QUESTION_DUE_JOB_TYPE } =
    await import('../packages/core/service/mailbox.ts');
  const { requireDatabaseClient } = await import('./db.ts');
  const db = requireDatabaseClient();
  const project = await createProject({ name: 'Check-ins' });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify(
        ['Escalating worker', 'Answered worker', 'Uncoordinated'].map(instructions => ({
          instructions
        }))
      )
    }
  })) as { mission: { id: string }; objectives: { id: string }[] };
  const missionId = created.mission.id;
  await updateMission(missionId, { allowParallelObjectives: true });
  const call = <T>(command: string, flags: Record<string, string> = {}) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': missionId, ...flags }
    }) as Promise<T>;
  const coordinator = await call<Coordinator>('open-orchestration', { '--operation-id': 'check' });
  const key = { '--coordinator-key': coordinator.coordinatorKey };
  const [first, second] = (
    await call<{ results: Item[] }>('launch-objectives', {
      ...key,
      '--objectives-json': JSON.stringify(
        created.objectives
          .slice(0, 2)
          .map(({ id }) => ({ objectiveId: id, agent: 'codex', executor: { kind: 'inline' } }))
      )
    })
  ).results.map(item => item.executionRequestId);
  const a = await call<Attached>('attach', { '--execution-request-id': first! });
  const b = await call<Attached>('attach', { '--execution-request-id': second! });
  const aKey = { '--session-key': a.sessionKey };
  const bKey = { '--session-key': b.sessionKey };
  const plain = await call<Attached>('attach', { '--objective-id': created.objectives[2]!.id });
  const send = (
    actor: Record<string, string>,
    to: string,
    operationId: string,
    extra: Record<string, string> = {}
  ) =>
    call<Receipt>('send-message', {
      ...actor,
      '--to': to,
      '--operation-id': operationId,
      '--body': 'secret-question-text ' + operationId,
      '--kind': 'note',
      ...extra
    });
  const blocking = { '--kind': 'question', '--blocking': 'true' };
  const thread = (actor: Record<string, string>, id: string) =>
    call<Omit<Thread, 'messages'> & { messages: (Message & { escalatedAt?: string })[] }>(
      'thread',
      {
        ...actor,
        '--thread-id': id
      }
    );
  const backdate = (id: string) =>
    db.run('UPDATE orchestration_messages SET stored_at = ? WHERE id = ?', [
      new Date(Date.now() - 16 * 60_000).toISOString(),
      id
    ]);
  const escalate = (actor: Record<string, string>, id: string, extra = {}) =>
    call<{ eventId: string }>('ask', { ...actor, '--blocking-message-id': id, ...extra });

  // Step 1: a busy worker sees unread counts during ordinary check-ins.
  assert.equal(a.coordination?.unreadMessages, 0);
  assert.match(a.agentInstructions, /## Coordinator mailbox/);
  assert.equal(plain.coordination, undefined);
  assert.doesNotMatch(plain.agentInstructions, /## Coordinator mailbox/);
  await send(key, first!, 'note-1');
  assert.equal((await call<CheckIn>('heartbeat', aKey)).unreadMessages, 1);
  assert.equal(
    (await call<CheckIn>('update', { ...aKey, '--summary': 'Working' })).unreadMessages,
    1
  );
  assert.equal(
    (await call<Attached>('attach', { ...aKey, '--execution-request-id': first! })).coordination
      ?.unreadMessages,
    1
  );
  assert.equal((await call<CheckIn>('heartbeat', bKey)).unreadMessages, 0);
  assert.equal(
    (await call<CheckIn>('heartbeat', { '--session-key': plain.sessionKey })).unreadMessages,
    undefined
  );

  // Step 4: a blocking question reaches the human once, after 15 minutes.
  const question = await send(aKey, 'orchestrator', 'blocked-a', blocking);
  const job = await db.get<{ run_after: string }>(
    `SELECT run_after FROM worker_jobs WHERE type = ? AND CAST(payload_json AS TEXT) LIKE ?`,
    [COORDINATION_QUESTION_DUE_JOB_TYPE, '%' + question.messageId + '%']
  );
  assert.equal(Date.parse(String(job?.run_after)) - Date.parse(question.storedAt), 16 * 60_000);
  await assert.rejects(escalate(aKey, question.messageId), { code: 'escalation_not_due' });
  await assert.rejects(escalate(bKey, question.messageId), { code: 'not_found' });
  await backdate(question.messageId);
  await assert.rejects(escalate(aKey, question.messageId, { '--question': 'Copied text' }), {
    code: 'invalid_input'
  });
  const asked = await escalate(aKey, question.messageId);
  assert.deepEqual(await escalate(aKey, question.messageId), asked);
  const requests = await db.all<{ id: string; summary: string; revision: number }>(
    'SELECT id, summary, revision FROM agent_requests WHERE mission_id = ?',
    [missionId]
  );
  assert.equal(requests.length, 1);
  assert.doesNotMatch(requests[0]!.summary, /secret-question-text/);
  const event = await db.get<{ summary: string }>(
    'SELECT summary FROM mission_events WHERE id = ?',
    [asked.eventId]
  );
  assert.doesNotMatch(String(event?.summary), /secret-question-text/);

  // Step 5: a late coordinator answer sees the question settled; only the
  // human resolution stamps the answer time.
  const escalated = (await thread(key, first!)).messages.find(
    message => message.messageId === question.messageId
  );
  assert.ok(escalated?.escalatedAt);
  assert.equal(escalated?.answeredAt, undefined);
  await assert.rejects(
    send(key, first!, 'late', { '--kind': 'answer', '--in-reply-to': question.messageId }),
    { code: 'already_settled' }
  );
  assert.equal(await processDueQuestion(db, question.messageId), 'skipped');
  const { resolveRequest } = await import('../packages/core/service/agent-session/requests.ts');
  const { buildWebappServiceContext } = await import('./db.ts');
  const human = await resolveRequest({
    ctx: buildWebappServiceContext(),
    requestId: requests[0]!.id,
    resolution: { text: 'Human answer' },
    expectedRevision: requests[0]!.revision
  });
  assert.equal(human.resolved, true);
  assert.ok(
    (await thread(aKey, first!)).messages.find(m => m.messageId === question.messageId)?.answeredAt
  );

  // A coordinator answer first settles the question before escalation.
  const answered = await send(bKey, 'orchestrator', 'blocked-b', blocking);
  await send(key, second!, 'reply-b', { '--kind': 'answer', '--in-reply-to': answered.messageId });
  await backdate(answered.messageId);
  await assert.rejects(escalate(bKey, answered.messageId), { code: 'already_settled' });
  assert.equal(await processDueQuestion(db, answered.messageId), 'skipped');

  // An idle worker: one content-free owner notice, never a decision.
  const idle = await send(bKey, 'orchestrator', 'blocked-idle', blocking);
  assert.equal(await processDueQuestion(db, idle.messageId), 'skipped');
  await backdate(idle.messageId);
  const notices = () =>
    db.get<{ count: number | string }>(
      `SELECT COUNT(*) AS count FROM notifications WHERE mission_id = ? AND type = 'agent_question'`,
      [missionId]
    );
  const before = Number((await notices())?.count);
  assert.equal(await processDueQuestion(db, idle.messageId), 'notified');
  assert.equal(await processDueQuestion(db, idle.messageId), 'skipped');
  assert.equal(Number((await notices())?.count), before + 1);
  assert.equal(
    (await db.all('SELECT id FROM agent_requests WHERE mission_id = ?', [missionId])).length,
    1
  );

  // Step 6: delivery warns about an unanswered coordinator question but succeeds.
  await send(key, second!, 'ask-b', { '--kind': 'question' });
  const delivered = await call<{
    deliveryId: string;
    coordinationWarning?: { code: string; count: number };
  }>('deliver', { ...bKey, '--summary': 'Done with an open question' });
  assert.ok(delivered.deliveryId);
  assert.deepEqual(delivered.coordinationWarning, { code: 'unanswered', count: 1 });
  const quiet = await call<{ coordinationWarning?: unknown }>('deliver', {
    ...aKey,
    '--summary': 'Done'
  });
  assert.equal(quiet.coordinationWarning, undefined);
}

type OwnerView = {
  coordinated: boolean;
  orchestrations: {
    orchestrationId: string;
    generation: number;
    state: string;
    revokedAt: string | null;
    threads: {
      threadId: string;
      objectiveId: string;
      unansweredCount: number;
      omittedCount: number;
      messages: {
        messageId: string;
        author: string;
        authorKind: string;
        body: string;
        unanswered: boolean;
        fetchedAt: string | null;
        answeredAt: string | null;
      }[];
    }[];
  }[];
};

async function exerciseOwnerView() {
  const { createProject, updateMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { readOwnerCoordination } = await import('../packages/core/service/mailbox.ts');
  const { ownerAction } = await import('../packages/core/service/orchestrations.ts');
  const { buildWebappServiceContext, requireDatabaseClient } = await import('./db.ts');
  const db = requireDatabaseClient();
  const ownerCtx = buildWebappServiceContext();
  const project = await createProject({ name: 'Owner view' });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify(
        ['Viewed worker', 'Quiet worker'].map(instructions => ({ instructions }))
      )
    }
  })) as { mission: { id: string; workspaceId?: string }; objectives: { id: string }[] };
  const missionId = created.mission.id;
  await updateMission(missionId, { allowParallelObjectives: true });
  const call = <T>(command: string, flags: Record<string, string> = {}) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': missionId, ...flags }
    }) as Promise<T>;
  const view = (ctx: typeof ownerCtx) =>
    db.transaction(tx =>
      readOwnerCoordination({ ...ctx, db: tx }, missionId)
    ) as Promise<OwnerView>;

  // Before any coordinated launch nobody sees a coordinated run.
  assert.deepEqual(await view(ownerCtx), { coordinated: false, orchestrations: [] });
  const coordinator = await call<Coordinator>('open-orchestration', { '--operation-id': 'view' });
  const key = { '--coordinator-key': coordinator.coordinatorKey };
  const [first] = (
    await call<{ results: Item[] }>('launch-objectives', {
      ...key,
      '--objectives-json': JSON.stringify(
        created.objectives.map(({ id }) => ({
          objectiveId: id,
          agent: 'codex',
          executor: { kind: 'inline' }
        }))
      )
    })
  ).results.map(item => item.executionRequestId);
  const worker = await call<Worker>('attach', { '--execution-request-id': first! });
  const workerKey = { '--session-key': worker.sessionKey };
  const body = '<b>Approve</b> & merge? /approve owner-view-secret';
  const asked = await call<Receipt>('send-message', {
    ...key,
    '--to': first!,
    '--operation-id': 'coordinator-question',
    '--kind': 'question',
    '--body': body
  });
  const blocked = await call<Receipt>('send-message', {
    ...workerKey,
    '--to': 'orchestrator',
    '--operation-id': 'worker-question',
    '--kind': 'question',
    '--blocking': 'true',
    '--body': 'Which schema should I use? owner-view-secret'
  });

  // Step 1-2: the owner reads every thread, labelled as agent text, with its
  // unanswered marks, and reading stamps no receipt.
  const own = await view(ownerCtx);
  assert.equal(own.coordinated, true);
  assert.equal(own.orchestrations.length, 1);
  const [orchestration] = own.orchestrations;
  assert.equal(orchestration!.orchestrationId, coordinator.orchestrationId);
  assert.equal(orchestration!.state, 'open');
  assert.equal(orchestration!.generation, coordinator.generation);
  assert.equal(orchestration!.threads.length, 2);
  const thread = orchestration!.threads.find(item => item.threadId === first)!;
  assert.equal(thread.objectiveId, created.objectives[0]!.id);
  assert.equal(thread.unansweredCount, 2);
  assert.deepEqual(
    thread.messages.map(message => [message.author, message.authorKind, message.unanswered]),
    [
      ['coordinator', 'agent', true],
      ['worker', 'agent', true]
    ]
  );
  assert.equal(thread.messages[0]!.body, body);
  assert.equal(thread.messages[0]!.fetchedAt, null);
  assert.equal(
    (
      await db.get<{ fetched_at: string | null }>(
        'SELECT fetched_at FROM orchestration_messages WHERE id = ?',
        [blocked.messageId]
      )
    )?.fetched_at,
    null
  );
  await call('inbox', workerKey);
  await call('send-message', {
    ...key,
    '--to': first!,
    '--operation-id': 'coordinator-answer',
    '--kind': 'answer',
    '--in-reply-to': blocked.messageId,
    '--body': 'Use the new one.'
  });
  const after = (await view(ownerCtx)).orchestrations[0]!.threads.find(
    item => item.threadId === first
  )!;
  const byId = new Map(after.messages.map(message => [message.messageId, message]));
  assert.ok(byId.get(asked.messageId)?.fetchedAt);
  assert.ok(byId.get(blocked.messageId)?.answeredAt);
  assert.equal(byId.get(blocked.messageId)?.unanswered, false);
  assert.equal(after.unansweredCount, 1);

  // Step 4: another member, a non-owner admin and a token see only the flag.
  const workspaceId = ownerCtx.workspace.id;
  const member = await seedAuthenticatedOperatorClient({
    client: db,
    workspaceId,
    profileId: 'view-member',
    workspaceUserId: 'view-member-user'
  });
  await db.run(`UPDATE role_assignments SET role_key = 'MEMBER' WHERE workspace_user_id = ?`, [
    member
  ]);
  const admin = await seedAuthenticatedOperatorClient({
    client: db,
    workspaceId,
    profileId: 'view-admin',
    workspaceUserId: 'view-admin-user'
  });
  const flagOnly = { coordinated: true, orchestrations: [] };
  for (const ctx of [
    { ...ownerCtx, actorWorkspaceUserId: member },
    { ...ownerCtx, actorWorkspaceUserId: admin },
    { ...ownerCtx, actorTokenId: 'owner-token' },
    { ...ownerCtx, source: 'protocol' as const },
    { ...ownerCtx, actorWorkspaceUserId: null }
  ]) {
    const seen = await view(ctx);
    assert.deepEqual(seen, flagOnly);
    assert.doesNotMatch(JSON.stringify(seen), /owner-view-secret/);
  }
  await assert.rejects(
    db.transaction(tx =>
      ownerAction(
        { ...ownerCtx, actorWorkspaceUserId: admin, db: tx },
        missionId,
        coordinator.orchestrationId,
        { kind: 'revoke' }
      )
    ),
    { code: 'not_found' }
  );

  // Step 3: owner reissue rotates the key; revocation shuts out the
  // coordinator and its worker but keeps the owner's read-only history.
  const reissued = (await db.transaction(tx =>
    ownerAction({ ...ownerCtx, db: tx }, missionId, coordinator.orchestrationId, {
      kind: 'reissue',
      generation: coordinator.generation
    })
  )) as Coordinator;
  await assert.rejects(call('thread', { ...key, '--thread-id': first! }), { code: 'invalid_key' });
  const newKey = { '--coordinator-key': reissued.coordinatorKey };
  assert.equal(
    (await call<Thread>('thread', { ...newKey, '--thread-id': first! })).messages.length,
    3
  );
  assert.equal((await view(ownerCtx)).orchestrations[0]!.generation, reissued.generation);
  await db.transaction(tx =>
    ownerAction({ ...ownerCtx, db: tx }, missionId, coordinator.orchestrationId, {
      kind: 'revoke'
    })
  );
  await assert.rejects(call('thread', { ...newKey, '--thread-id': first! }), {
    code: 'orchestration_revoked'
  });
  await assert.rejects(call('inbox', workerKey), { code: 'orchestration_revoked' });
  await assert.rejects(
    db.transaction(tx =>
      ownerAction({ ...ownerCtx, db: tx }, missionId, coordinator.orchestrationId, {
        kind: 'reissue',
        generation: reissued.generation
      })
    ),
    { code: 'orchestration_revoked' }
  );
  const revoked = (await view(ownerCtx)).orchestrations[0]!;
  assert.equal(revoked.state, 'revoked');
  assert.ok(revoked.revokedAt);
  assert.equal(revoked.threads.find(item => item.threadId === first)!.messages.length, 3);
  assert.deepEqual(await view({ ...ownerCtx, actorWorkspaceUserId: member }), flagOnly);
}

/**
 * ADR 0184: two escalations from one worker session carry distinct, stable
 * references on the human request and the private question, settle
 * independently and are readable directly by the current owner only.
 */
async function exerciseEscalationReferences() {
  const { createProject, updateMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { readOwnerCoordination, readOwnerEscalation, readOwnerEscalations } =
    await import('../packages/core/service/mailbox.ts');
  const { getRequest, resolveRequest } =
    await import('../packages/core/service/agent-session/requests.ts');
  const { requestDto } = await import('./agent-request-routes.ts');
  const { buildWebappServiceContext, requireDatabaseClient } = await import('./db.ts');
  const db = requireDatabaseClient();
  const ownerCtx = buildWebappServiceContext();
  const project = await createProject({ name: 'Escalation references' });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify([{ instructions: 'Twice blocked worker' }])
    }
  })) as { mission: { id: string }; objectives: { id: string }[] };
  const missionId = created.mission.id;
  await updateMission(missionId, { allowParallelObjectives: true });
  const call = <T>(command: string, flags: Record<string, string> = {}) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': missionId, ...flags }
    }) as Promise<T>;
  const coordinator = await call<Coordinator>('open-orchestration', { '--operation-id': 'refs' });
  const key = { '--coordinator-key': coordinator.coordinatorKey };
  const [requestId] = (
    await call<{ results: Item[] }>('launch-objectives', {
      ...key,
      '--objectives-json': JSON.stringify([
        { objectiveId: created.objectives[0]!.id, agent: 'codex', executor: { kind: 'inline' } }
      ])
    })
  ).results.map(item => item.executionRequestId);
  const worker = await call<Attached>('attach', { '--execution-request-id': requestId! });
  const workerKey = { '--session-key': worker.sessionKey };
  const ask = (operationId: string, body: string) =>
    call<Receipt>('send-message', {
      ...workerKey,
      '--to': 'orchestrator',
      '--operation-id': operationId,
      '--kind': 'question',
      '--blocking': 'true',
      '--body': body
    });
  const backdate = (id: string) =>
    db.run('UPDATE orchestration_messages SET stored_at = ? WHERE id = ?', [
      new Date(Date.now() - 16 * 60_000).toISOString(),
      id
    ]);
  const escalate = (id: string) =>
    call<{ eventId: string }>('ask', { ...workerKey, '--blocking-message-id': id });

  const first = await ask('schema', 'Which schema? <b>ref-secret-one</b>');
  const second = await ask('port', 'Which port? ref-secret-two');
  await backdate(first.messageId);
  await backdate(second.messageId);
  const firstAsk = await escalate(first.messageId);
  const secondAsk = await escalate(second.messageId);
  assert.notEqual(firstAsk.eventId, secondAsk.eventId);
  // Retries replay the original ask and keep the reference.
  assert.deepEqual(await escalate(second.messageId), secondAsk);
  assert.deepEqual(await escalate(first.messageId), firstAsk);

  const requests = await db.all<{ id: string; summary: string; details_json: string }>(
    'SELECT id, summary, details_json FROM agent_requests WHERE mission_id = ? ORDER BY created_at, id',
    [missionId]
  );
  assert.equal(requests.length, 2);
  const linked = await db.all<{
    id: string;
    escalation_request_id: string;
    escalation_number: number;
  }>(
    `SELECT id, escalation_request_id, escalation_number FROM orchestration_messages
     WHERE mission_id = ? AND escalation_number IS NOT NULL ORDER BY escalation_number`,
    [missionId]
  );
  assert.deepEqual(
    linked.map(row => [row.id, Number(row.escalation_number)]),
    [
      [first.messageId, 1],
      [second.messageId, 2]
    ]
  );
  const requestFor = (reference: string, messageId: string) => {
    const requestRowId = linked.find(row => row.id === messageId)!.escalation_request_id;
    const row = requests.find(item => item.id === requestRowId)!;
    assert.match(row.summary, new RegExp(`blocking question ${reference}\\.`));
    assert.doesNotMatch(row.summary, /ref-secret/);
    return row.id;
  };
  const q1 = requestFor('Q1', first.messageId);
  const q2 = requestFor('Q2', second.messageId);
  assert.notEqual(
    requests.find(row => row.id === q1)!.summary,
    requests.find(row => row.id === q2)!.summary
  );
  const dtoOf = async (id: string) =>
    requestDto((await getRequest({ ctx: ownerCtx, requestId: id }))!);
  assert.equal((await dtoOf(q1)).escalationReference, 'Q1');
  assert.equal((await dtoOf(q2)).escalationReference, 'Q2');
  for (const eventId of [firstAsk.eventId, secondAsk.eventId]) {
    const event = await db.get<{ summary: string; payload_json: string }>(
      'SELECT summary, payload_json FROM mission_events WHERE id = ?',
      [eventId]
    );
    assert.doesNotMatch(String(event?.summary) + String(event?.payload_json), /ref-secret/);
  }
  const notifications = await db.all<Record<string, unknown>>(
    'SELECT * FROM notifications WHERE mission_id = ?',
    [missionId]
  );
  assert.doesNotMatch(JSON.stringify(notifications), /ref-secret/);

  // The owner reads each question directly, outside the newest-200 window.
  const previousLimit = process.env.OVERLORD_MAILBOX_SENDS_PER_MINUTE;
  process.env.OVERLORD_MAILBOX_SENDS_PER_MINUTE = '1000';
  try {
    for (let index = 0; index < 200; index += 1)
      await call<Receipt>('send-message', {
        ...key,
        '--to': requestId!,
        '--operation-id': `filler-${index}`,
        '--kind': 'note',
        '--body': `Filler ${index}`
      });
  } finally {
    if (previousLimit === undefined) delete process.env.OVERLORD_MAILBOX_SENDS_PER_MINUTE;
    else process.env.OVERLORD_MAILBOX_SENDS_PER_MINUTE = previousLimit;
  }
  const lookup = (ctx: typeof ownerCtx, id: string) =>
    db.transaction(tx => readOwnerEscalation({ ...ctx, db: tx }, missionId, id));
  const list = (ctx: typeof ownerCtx) =>
    db.transaction(tx => readOwnerEscalations({ ...ctx, db: tx }, missionId));
  const window = (await db.transaction(tx =>
    readOwnerCoordination({ ...ownerCtx, db: tx }, missionId)
  )) as OwnerView;
  const windowed = window.orchestrations[0]!.threads[0]!;
  assert.ok(windowed.messages.every(message => message.messageId !== first.messageId));
  const one = await lookup(ownerCtx, q1);
  assert.equal(one?.reference, 'Q1');
  assert.equal(one?.agentRequestId, q1);
  assert.equal(one?.threadId, requestId);
  assert.equal(one?.objectiveId, created.objectives[0]!.id);
  assert.equal(one?.message.messageId, first.messageId);
  assert.equal(one?.message.body, 'Which schema? <b>ref-secret-one</b>');
  assert.equal(one?.message.escalationReference, 'Q1');
  assert.equal(one?.message.escalationRequestId, q1);
  assert.equal(one?.message.answeredAt, null);
  assert.equal((await lookup(ownerCtx, q2))?.message.messageId, second.messageId);
  assert.deepEqual(
    (await list(ownerCtx)).map(item => [item.reference, item.agentRequestId]),
    [
      ['Q1', q1],
      ['Q2', q2]
    ]
  );
  assert.equal(await lookup(ownerCtx, 'unknown-request'), null);
  // Reading stamps no receipt.
  assert.equal(
    (
      await db.get<{ fetched_at: string | null }>(
        'SELECT fetched_at FROM orchestration_messages WHERE id = ?',
        [first.messageId]
      )
    )?.fetched_at,
    null
  );

  // Answer in reverse order: each human answer settles only its own question.
  const answer = async (id: string, text: string) => {
    const row = await getRequest({ ctx: ownerCtx, requestId: id });
    const result = await resolveRequest({
      ctx: buildWebappServiceContext(),
      requestId: id,
      resolution: { text },
      expectedRevision: row!.revision
    });
    assert.equal(result.resolved, true);
  };
  await answer(q2, 'Use 8080');
  assert.ok((await lookup(ownerCtx, q2))?.message.answeredAt);
  assert.equal((await lookup(ownerCtx, q2))?.message.unanswered, false);
  assert.equal((await lookup(ownerCtx, q1))?.message.answeredAt, null);
  assert.equal((await lookup(ownerCtx, q1))?.message.unanswered, true);
  await answer(q1, 'Use the new schema');
  assert.ok((await lookup(ownerCtx, q1))?.message.answeredAt);
  const settled = await call<Thread>('thread', {
    ...workerKey,
    '--thread-id': requestId!,
    '--limit': '10'
  });
  assert.ok(settled.messages.find(m => m.messageId === first.messageId)?.answeredAt);
  assert.ok(settled.messages.find(m => m.messageId === second.messageId)?.answeredAt);
  // References survive settlement and retries.
  assert.deepEqual(await escalate(first.messageId), firstAsk);
  assert.deepEqual(
    (await list(ownerCtx)).map(item => item.reference),
    ['Q1', 'Q2']
  );
  assert.equal((await dtoOf(q1)).escalationReference, 'Q1');

  // Other members, admins, tokens and agents learn nothing.
  const workspaceId = ownerCtx.workspace.id;
  const member = await seedAuthenticatedOperatorClient({
    client: db,
    workspaceId,
    profileId: 'refs-member',
    workspaceUserId: 'refs-member-user'
  });
  await db.run(`UPDATE role_assignments SET role_key = 'MEMBER' WHERE workspace_user_id = ?`, [
    member
  ]);
  const admin = await seedAuthenticatedOperatorClient({
    client: db,
    workspaceId,
    profileId: 'refs-admin',
    workspaceUserId: 'refs-admin-user'
  });
  for (const ctx of [
    { ...ownerCtx, actorWorkspaceUserId: member },
    { ...ownerCtx, actorWorkspaceUserId: admin },
    { ...ownerCtx, actorTokenId: 'owner-token' },
    { ...ownerCtx, allowedProjectIds: [project.id] },
    { ...ownerCtx, source: 'protocol' as const },
    { ...ownerCtx, actorWorkspaceUserId: null }
  ]) {
    assert.equal(await lookup(ctx, q1), null);
    assert.equal(await lookup(ctx, q2), null);
    assert.deepEqual(await list(ctx), []);
  }
  // Current ownership is checked on every lookup.
  const ownerId = ownerCtx.actorWorkspaceUserId!;
  await db.run(`UPDATE workspace_users SET status = 'disabled' WHERE id = ?`, [ownerId]);
  try {
    assert.equal(await lookup(ownerCtx, q1), null);
  } finally {
    await db.run(`UPDATE workspace_users SET status = 'active' WHERE id = ?`, [ownerId]);
  }
  assert.equal((await lookup(ownerCtx, q1))?.reference, 'Q1');
}

/** ADR 0179: the operator off switch stops new coordination and keeps threads readable. */
async function exerciseOffSwitch() {
  const { createProject, updateMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { readOwnerCoordination } = await import('../packages/core/service/mailbox.ts');
  const { requireDatabaseClient, buildWebappServiceContext } = await import('./db.ts');
  const db = requireDatabaseClient();
  const project = await createProject({ name: 'Off switch' });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify(
        ['Coordinated', 'Refused coordinated', 'Uncoordinated'].map(instructions => ({
          instructions
        }))
      )
    }
  })) as { mission: { id: string }; objectives: { id: string }[] };
  const missionId = created.mission.id;
  await updateMission(missionId, { allowParallelObjectives: true });
  const [one, two, three] = created.objectives.map(objective => objective.id);
  const call = <T>(command: string, flags: Record<string, string> = {}) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': missionId, ...flags }
    }) as Promise<T>;
  const coordinator = await call<Coordinator>('open-orchestration', { '--operation-id': 'off' });
  const key = { '--coordinator-key': coordinator.coordinatorKey };
  const launch = (objectiveId: string, extra: Record<string, string> = key) =>
    call<{ results: Item[] }>('launch-objectives', {
      ...extra,
      '--objectives-json': JSON.stringify([
        { objectiveId, agent: 'codex', executor: { kind: 'inline' } }
      ])
    });
  const requestId = (await launch(one!)).results[0]!.executionRequestId;
  const worker = await call<Attached>('attach', { '--execution-request-id': requestId });
  const workerKey = { '--session-key': worker.sessionKey };
  const send = (actor: Record<string, string>, to: string, operationId: string) =>
    call<Receipt>('send-message', {
      ...actor,
      '--to': to,
      '--operation-id': operationId,
      '--kind': 'question',
      '--body': 'off switch body ' + operationId
    });
  const stored = await send(workerKey, 'orchestrator', 'before');
  const previous = process.env.OVERLORD_COORDINATION_DISABLED;
  process.env.OVERLORD_COORDINATION_DISABLED = 'true';
  try {
    const disabled = { code: 'coordination_disabled', status: 503 };
    await assert.rejects(call('open-orchestration', { '--operation-id': 'off-2' }), disabled);
    await assert.rejects(launch(two!), disabled);
    assert.equal(
      await db.get('SELECT id FROM execution_requests WHERE objective_id = ?', [two]),
      undefined
    );
    await assert.rejects(send(workerKey, 'orchestrator', 'after'), disabled);
    await assert.rejects(send(key, requestId, 'reply'), disabled);
    // An identical retry of a stored send still returns its original receipt.
    assert.equal((await send(workerKey, 'orchestrator', 'before')).messageId, stored.messageId);
    const inbox = await call<{ messages: Message[]; outstandingCount: number }>('inbox', key);
    assert.deepEqual(
      inbox.messages.map(message => message.messageId),
      [stored.messageId]
    );
    await call('ack', { ...key, '--message-ids-json': JSON.stringify([stored.messageId]) });
    const thread = await call<{ messages: Message[] }>('thread', {
      ...workerKey,
      '--thread-id': requestId
    });
    assert.equal(thread.messages.length, 1);
    const plain = (await launch(three!, {})).results[0]!;
    assert.equal(plain.status, 'launched');
    assert.equal(plain.coordination, undefined);
    const owner = (await db.transaction(tx =>
      readOwnerCoordination({ ...buildWebappServiceContext(), db: tx }, missionId)
    )) as OwnerView;
    assert.equal(owner.orchestrations[0]!.threads[0]!.messages.length, 1);
    assert.ok((await call<{ closedAt: string }>('close-orchestration', key)).closedAt);
  } finally {
    if (previous === undefined) delete process.env.OVERLORD_COORDINATION_DISABLED;
    else process.env.OVERLORD_COORDINATION_DISABLED = previous;
  }
}

async function exerciseClaudeWake(adapter: ConformanceAdapter) {
  const { createProject } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { requireDatabaseClient, buildWebappServiceContext } = await import('./db.ts');
  const { dispatchClaudeWakes } = await import('../packages/core/service/claude-cloud-wake.ts');
  const { CLAUDE_WAKE, CLAUDE_WAKE_TOPIC } =
    await import('../packages/core/service/claude-cloud-wake-policy.ts');
  const { claimNextExecutionRequest } =
    await import('../packages/core/service/execution-requests.ts');
  const { ensureCallerDeviceTarget, ensureClientDeviceTarget } =
    await import('../packages/core/service/execution-targets.ts');
  const { completeLocalTargetMutationRequest, parseLocalTargetMutation } =
    await import('../packages/core/service/local-target-mutations.ts');
  const { readOwnerCoordination } = await import('../packages/core/service/mailbox.ts');
  const db = requireDatabaseClient();
  const ownerCtx = buildWebappServiceContext();
  const clientDevice = {
    deviceFingerprint: 'test-native-mac',
    deviceLabel: 'Test Mac',
    devicePlatform: 'darwin'
  };
  const ctx = { ...ownerCtx, clientDevice, source: 'runner' as const };
  const target =
    adapter === 'sqlite'
      ? await ensureCallerDeviceTarget({ ctx })
      : await ensureClientDeviceTarget({ ctx, ...clientDevice });
  await db.run("UPDATE devices SET platform = 'darwin' WHERE id = ?", [target.deviceId]);
  const project = await createProject({ name: 'Claude wake test' });
  const result = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify(
        ['Coordinator', 'Worker'].map(instructions => ({ instructions }))
      )
    }
  })) as { mission: { id: string }; objectives: { id: string }[] };
  const missionId = result.mission.id;
  const call = <T>(command: string, flags: Record<string, string>) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': missionId, ...flags }
    }) as Promise<T>;
  const source = await call<Worker>('attach', {
    '--objective-id': result.objectives[0]!.id,
    '--agent': 'claude',
    '--external-session-id': 'session_mockCloudConversation01'
  });
  const coordinator = await call<Coordinator>('open-orchestration', {
    '--session-key': source.sessionKey,
    '--operation-id': 'wake',
    '--notifications-json': '{"questions":true}'
  });
  const key = { '--coordinator-key': coordinator.coordinatorKey };
  const launch = await call<{ results: Item[] }>('launch-objectives', {
    ...key,
    '--objectives-json': JSON.stringify([
      { objectiveId: result.objectives[1]!.id, agent: 'codex', executor: { kind: 'inline' } }
    ])
  });
  const worker = await call<Worker>('attach', {
    '--execution-request-id': launch.results[0]!.executionRequestId
  });
  const send = (id: string) =>
    call<Receipt>('send-message', {
      '--session-key': worker.sessionKey,
      '--to': 'orchestrator',
      '--operation-id': id,
      '--kind': 'question',
      '--body': 'private-mailbox-marker'
    });
  const first = await send('first');
  assert.deepEqual(await send('first'), first);
  const second = await send('second');
  const future = new Date(Date.now() + 6_000).toISOString();
  await dispatchClaudeWakes(db, future);
  const claim = (supported: boolean) =>
    claimNextExecutionRequest({
      ctx,
      clientDevice,
      runner: {
        runnerInstanceId: 'claude-wake-test',
        capabilities: { [CLAUDE_WAKE]: supported }
      }
    });
  assert.equal(await claim(false), null);
  const complete = async (id: string, value: unknown) =>
    completeLocalTargetMutationRequest({
      ctx,
      requestId: id,
      result: {
        ok: true,
        value,
        target: {
          executionTargetId: target.executionTargetId,
          deviceLabel: null,
          transport: 'in_process'
        }
      }
    });
  const probe = await claim(true);
  assert.equal(probe?.missionId, null);
  assert.equal(parseLocalTargetMutation(probe!.metadata)?.input.operation, 'account');
  const account = 'a'.repeat(64);
  await complete(probe!.id, { outcome: 'account', account });
  const next = new Date(Date.now() + 10_000).toISOString();
  await dispatchClaudeWakes(db, next);
  await dispatchClaudeWakes(db, next);
  const job = await claim(true);
  assert.equal(job?.missionId, null);
  const mutation = parseLocalTargetMutation(job!.metadata);
  assert.equal(mutation?.input.operation, 'alert');
  assert.equal(mutation?.input.account, account);
  assert.ok([first.messageId, second.messageId].includes(String(mutation?.input.wakeId)));
  assert.doesNotMatch(JSON.stringify(job), /private-mailbox-marker/);
  assert.equal(await claim(true), null);
  await complete(job!.id, { outcome: 'uncertain' });
  const receiptTime = new Date(Date.now() + 20_000).toISOString();
  await dispatchClaudeWakes(db, receiptTime);
  await dispatchClaudeWakes(db, receiptTime);
  const status = await db.all<{ status: string; last_error: string }>(
    'SELECT status,last_error FROM outbox_messages WHERE topic = ? ORDER BY id',
    [CLAUDE_WAKE_TOPIC]
  );
  assert.equal(status.length, 2);
  assert.ok(status.every(row => row.status === 'failed' && row.last_error === 'uncertain'));
  assert.equal(await claim(true), null);
  const view = await readOwnerCoordination(ownerCtx, missionId);
  assert.equal(view.orchestrations[0]!.threads[0]!.messages[0]!.wakeStatus, 'uncertain');
  const inbox = await call<{ messages: Message[] }>('inbox', key);
  assert.equal(inbox.messages.length, 2);

  const lost = await send('lost-result');
  await dispatchClaudeWakes(db, receiptTime);
  assert.ok(await claim(true));
  const recoveredAt = new Date(Date.now() + 90_000).toISOString();
  await dispatchClaudeWakes(db, recoveredAt);
  await dispatchClaudeWakes(db, recoveredAt);
  const recovered = await db.get('SELECT status,last_error FROM outbox_messages WHERE id = ?', [
    lost.messageId
  ]);
  assert.deepEqual(recovered, { status: 'failed', last_error: 'uncertain' });
  assert.equal(await claim(true), null);

  const { markExecutionLaunching } = await import('../packages/core/service/execution-requests.ts');
  const workerId = launch.results[0]!.executionRequestId;
  await db.run(
    'UPDATE execution_requests SET launched_session_id=?,execution_target_id=?,claimed_by_execution_target_id=?,metadata_json=? WHERE id=?',
    [
      worker.session.id,
      target.executionTargetId,
      target.executionTargetId,
      JSON.stringify({
        providerSession: {
          provider: 'latch',
          providerSessionId: 'ses_worker',
          agentSessionId: worker.session.id
        }
      }),
      workerId
    ]
  );
  await db.run("UPDATE agent_sessions SET agent_identifier='codex' WHERE id=?", [
    worker.session.id
  ]);
  const askWorker = (op: string) =>
    call<Receipt>('send-message', {
      ...key,
      '--to': workerId,
      '--operation-id': op,
      '--kind': 'question',
      '--body': 'private-mailbox-marker'
    });
  const liveClaim = () =>
    claimNextExecutionRequest({
      ctx,
      clientDevice,
      runner: {
        runnerInstanceId: 'claude-wake-test',
        capabilities: { [CLAUDE_WAKE]: true, wakeLatch: true }
      }
    });
  const question = await askWorker('worker-question');
  await dispatchClaudeWakes(db, receiptTime);
  assert.equal(await claim(true), null);
  const live = await liveClaim();
  assert.equal(live?.missionId, null);
  assert.equal(parseLocalTargetMutation(live!.metadata)?.input.operation, 'latch');
  assert.doesNotMatch(JSON.stringify(live), /private-mailbox-marker/);
  await markExecutionLaunching({ ctx, requestId: live!.id });
  await complete(live!.id, { outcome: 'sent', held: true });
  await dispatchClaudeWakes(db, recoveredAt);
  const owner = await readOwnerCoordination(ownerCtx, missionId);
  const held = owner.orchestrations[0]!.threads[0]!.messages.find(
    m => m.messageId === question.messageId
  );
  assert.equal(held?.held, true);
  assert.equal(held?.wakeStatus, 'sent');
  await db.run('UPDATE orchestrations SET claude_cloud_conversation=NULL WHERE id=?', [
    coordinator.orchestrationId
  ]);
  await db.run('UPDATE agent_sessions SET metadata_json=? WHERE id=?', [
    JSON.stringify({ wakeTarget: target.executionTargetId }),
    source.session.id
  ]);
  const reverse = await send('reverse');
  await dispatchClaudeWakes(db, receiptTime);
  const manual = await liveClaim();
  assert.ok(manual);
  const route = parseLocalTargetMutation(manual.metadata)?.input.route as {
    connector: string;
    registration: string;
  };
  assert.equal(route.connector, 'claude');
  assert.match(route.registration, /^[a-f0-9]{64}$/);
  await markExecutionLaunching({ ctx, requestId: manual.id });
  await complete(manual.id, { outcome: 'polling' });
  await dispatchClaudeWakes(db, recoveredAt);
  const polling = await readOwnerCoordination(ownerCtx, missionId);
  assert.equal(
    polling.orchestrations[0]!.threads[0]!.messages.find(m => m.messageId === reverse.messageId)
      ?.pollingOnly,
    true
  );
  await askWorker('replace');
  await dispatchClaudeWakes(db, receiptTime);
  const stale = await liveClaim();
  assert.ok(stale);
  await db.run('UPDATE execution_requests SET mailbox_generation=mailbox_generation+1 WHERE id=?', [
    workerId
  ]);
  await assert.rejects(markExecutionLaunching({ ctx, requestId: stale.id }), {
    code: 'execution_request_conflict'
  });
  await complete(stale.id, { outcome: 'refused' });
  await dispatchClaudeWakes(db, recoveredAt);
  await send('revoke');
  await dispatchClaudeWakes(db, receiptTime);
  const revoked = await liveClaim();
  assert.ok(revoked);
  await db.run('UPDATE orchestrations SET revoked_at=? WHERE id=?', [
    new Date().toISOString(),
    coordinator.orchestrationId
  ]);
  await assert.rejects(markExecutionLaunching({ ctx, requestId: revoked.id }), {
    code: 'execution_request_conflict'
  });
  await complete(revoked.id, { outcome: 'refused' });
  await dispatchClaudeWakes(db, recoveredAt);
  await db.run('UPDATE orchestrations SET revoked_at=NULL WHERE id=?', [
    coordinator.orchestrationId
  ]);
  const prior = process.env.OVERLORD_CLAUDE_WAKE_DISABLED;
  process.env.OVERLORD_CLAUDE_WAKE_DISABLED = 'true';
  try {
    const off = await send('disabled');
    assert.equal(
      await db.get('SELECT id FROM outbox_messages WHERE id = ?', [off.messageId]),
      undefined
    );
  } finally {
    if (prior === undefined) delete process.env.OVERLORD_CLAUDE_WAKE_DISABLED;
    else process.env.OVERLORD_CLAUDE_WAKE_DISABLED = prior;
  }
  const codexThread = randomUUID();
  await db.run(
    "UPDATE agent_sessions SET agent_identifier='codex',external_session_id=? WHERE id=?",
    [codexThread, source.session.id]
  );
  const deliverFlags = {
    '--session-key': worker.sessionKey,
    '--operation-id': 'codex-delivery',
    '--summary': 'Finished the test objective'
  };
  const delivery = await call<{ deliveryId: string }>('deliver', deliverFlags);
  const replay = await call<{ deliveryId: string; replayed?: boolean }>('deliver', deliverFlags);
  assert.equal(replay.deliveryId, delivery.deliveryId);
  assert.equal(replay.replayed, true);
  const completionInbox = await call<Inbox>('inbox', key);
  assert.deepEqual(
    completionInbox.messages.flatMap(message => message.completion?.deliveryId ?? []),
    [delivery.deliveryId]
  );
  const completion = await readOwnerCoordination(ownerCtx, missionId);
  assert.equal(completion.orchestrations[0]!.threads[0]!.completionWakeStatus, 'pending');
  await dispatchClaudeWakes(db, new Date(Date.now() + 6000).toISOString());
  const deliveryAlert = await liveClaim();
  assert.ok(deliveryAlert);
  const input = parseLocalTargetMutation(deliveryAlert.metadata)!.input;
  assert.equal(input.operation, 'latch');
  assert.equal(input.delivered, true);
  assert.equal(input.wakeId, delivery.deliveryId);
  assert.deepEqual(input.route, {
    sessionId: source.session.id,
    generation: coordinator.generation,
    targetId: target.executionTargetId,
    connector: 'codex',
    codexThreadId: codexThread,
    missionId,
    registration: (input.route as { registration: string }).registration
  });
  assert.match((input.route as { registration: string }).registration, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(input), /Finished the test objective/);
  await db.run('UPDATE agent_sessions SET external_session_id=? WHERE id=?', [
    randomUUID(),
    source.session.id
  ]);
  await assert.rejects(markExecutionLaunching({ ctx, requestId: deliveryAlert.id }), {
    code: 'execution_request_conflict'
  });
}

/**
 * ADR 0180 amendment: a coordinator attached through hosted MCP records its Claude cloud
 * conversation with `externalSessionId` and gets the same binding as the CLI path.
 */
async function exerciseHostedClaudeWake(adapter: ConformanceAdapter) {
  const { createProject } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { dispatchMcpRequest } = await import('../mcp/server.ts');
  const {
    requireDatabaseClient,
    buildWebappServiceContext,
    setActiveWorkspaceUser,
    setActiveProfileId,
    withRequestContextAsync
  } = await import('./db.ts');
  const { dispatchClaudeWakes } = await import('../packages/core/service/claude-cloud-wake.ts');
  const { CLAUDE_WAKE, CLAUDE_WAKE_TOPIC } =
    await import('../packages/core/service/claude-cloud-wake-policy.ts');
  const { claimNextExecutionRequest } =
    await import('../packages/core/service/execution-requests.ts');
  const { ensureCallerDeviceTarget, ensureClientDeviceTarget } =
    await import('../packages/core/service/execution-targets.ts');
  const { completeLocalTargetMutationRequest, parseLocalTargetMutation } =
    await import('../packages/core/service/local-target-mutations.ts');
  const db = requireDatabaseClient();
  const ownerCtx = buildWebappServiceContext();
  const clientDevice = {
    deviceFingerprint: 'test-native-mac',
    deviceLabel: 'Test Mac',
    devicePlatform: 'darwin'
  };
  const ctx = { ...ownerCtx, clientDevice, source: 'runner' as const };
  const target =
    adapter === 'sqlite'
      ? await ensureCallerDeviceTarget({ ctx })
      : await ensureClientDeviceTarget({ ctx, ...clientDevice });
  await db.run("UPDATE devices SET platform = 'darwin' WHERE id = ?", [target.deviceId]);
  // The SQLite suite shares one database across cases: retire earlier cases' wake work.
  await db.run('DELETE FROM outbox_messages WHERE topic = ?', [CLAUDE_WAKE_TOPIC]);
  await db.run("UPDATE execution_requests SET status = 'cancelled' WHERE status = 'queued'");
  const project = await createProject({ name: 'Hosted Claude wake test' });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify(
        ['Coordinator', 'Worker', 'Other member', 'Early', 'Late', 'Quiet', 'Offline'].map(
          instructions => ({ instructions })
        )
      )
    }
  })) as { mission: { id: string; workspaceId?: string }; objectives: { id: string }[] };
  const missionId = created.mission.id;
  let rpcId = 0;
  const mcp = async <T>(name: string, args: Record<string, unknown>) => {
    const rpc = (await dispatchMcpRequest({
      jsonrpc: '2.0',
      id: ++rpcId,
      method: 'tools/call',
      params: { name, arguments: { missionId, ...args } }
    })) as {
      result: { isError?: boolean; content: { text: string }[]; structuredContent: T };
    };
    return rpc.result;
  };
  const conversation = 'session_mockHostedConversation01';
  const attached = await mcp<Worker>('overlord_attach_session', {
    objectiveId: created.objectives[0]!.id,
    agent: 'claude',
    externalSessionId: conversation
  });
  assert.ok(!attached.isError, attached.content[0]?.text);
  const source = attached.structuredContent;
  assert.deepEqual(
    await db.get(
      'SELECT agent_identifier, connection_method, external_session_id FROM agent_sessions WHERE id = ?',
      [source.session.id]
    ),
    { agent_identifier: 'claude', connection_method: 'mcp', external_session_id: conversation }
  );
  const notifications = { questions: true, completion: true };

  // Another member cannot open a coordinator on the owner's hosted session, and the
  // owner cannot adopt another member's hosted session that names a cloud conversation.
  const { workspace_id: workspaceId } = (await db.get<{ workspace_id: string }>(
    'SELECT workspace_id FROM missions WHERE id = ?',
    [missionId]
  ))!;
  const otherMember = await seedAuthenticatedOperatorClient({
    client: db,
    workspaceId,
    profileId: 'hosted-second',
    workspaceUserId: 'hosted-second-member'
  });
  const foreignKey = await withRequestContextAsync(async () => {
    setActiveProfileId('hosted-second');
    setActiveWorkspaceUser(otherMember);
    const refused = await mcp('overlord_open_orchestration', {
      operationId: 'stolen',
      sessionKey: source.sessionKey,
      notifications
    });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0]!.text, /not found/);
    const own = await mcp<Worker>('overlord_attach_session', {
      objectiveId: created.objectives[2]!.id,
      agent: 'claude',
      externalSessionId: 'session_mockForeignConversation1'
    });
    assert.ok(!own.isError, own.content[0]?.text);
    return own.structuredContent.sessionKey;
  });
  const adopted = await mcp('overlord_open_orchestration', {
    operationId: 'adopted',
    sessionKey: foreignKey,
    notifications
  });
  assert.equal(adopted.isError, true);
  assert.match(adopted.content[0]!.text, /not found/);
  assert.equal(
    await db.get('SELECT id FROM orchestrations WHERE mission_id = ?', [missionId]),
    undefined
  );

  const opened = await mcp<Coordinator>('overlord_open_orchestration', {
    operationId: 'hosted-wake',
    sessionKey: source.sessionKey,
    notifications
  });
  assert.ok(!opened.isError, opened.content[0]?.text);
  const coordinator = opened.structuredContent;
  assert.deepEqual(
    await db.get(
      'SELECT origin_session_id, claude_cloud_conversation, claude_wake_account FROM orchestrations WHERE id = ?',
      [coordinator.orchestrationId]
    ),
    {
      origin_session_id: source.session.id,
      claude_cloud_conversation: conversation,
      claude_wake_account: null
    }
  );
  const launched = await mcp<{ results: Item[] }>('overlord_launch_objectives', {
    operationId: 'hosted-batch',
    coordinatorKey: coordinator.coordinatorKey,
    objectives: [
      { objectiveId: created.objectives[1]!.id, agent: 'codex', executor: { kind: 'inline' } }
    ]
  });
  assert.ok(!launched.isError, launched.content[0]?.text);
  const worker = (await runProtocolSubcommand('attach', {
    flags: {
      '--mission-id': missionId,
      '--execution-request-id': launched.structuredContent.results[0]!.executionRequestId
    }
  })) as Worker;
  const ask = (operationId: string) =>
    runProtocolSubcommand('send-message', {
      flags: {
        '--mission-id': missionId,
        '--session-key': worker.sessionKey,
        '--to': 'orchestrator',
        '--operation-id': operationId,
        '--kind': 'question',
        '--body': 'private-mailbox-marker'
      }
    }) as Promise<Receipt>;
  const question = await ask('hosted-question');
  const claim = () =>
    claimNextExecutionRequest({
      ctx,
      clientDevice,
      runner: { runnerInstanceId: 'hosted-claude-wake', capabilities: { [CLAUDE_WAKE]: true } }
    });
  const complete = (id: string, value: unknown) =>
    completeLocalTargetMutationRequest({
      ctx,
      requestId: id,
      result: {
        ok: true,
        value,
        target: {
          executionTargetId: target.executionTargetId,
          deviceLabel: null,
          transport: 'in_process'
        }
      }
    });
  await dispatchClaudeWakes(db, new Date(Date.now() + 6_000).toISOString());
  const probe = await claim();
  assert.equal(parseLocalTargetMutation(probe!.metadata)?.input.operation, 'account');
  const account = 'c'.repeat(64);
  await complete(probe!.id, { outcome: 'account', account });
  const next = new Date(Date.now() + 10_000).toISOString();
  await dispatchClaudeWakes(db, next);
  await dispatchClaudeWakes(db, next);

  const job = await claim();
  const alert = parseLocalTargetMutation(job!.metadata)?.input;
  assert.equal(alert?.operation, 'alert');
  assert.equal(alert?.conversation, conversation);
  assert.equal(alert?.account, account);
  assert.equal(alert?.wakeId, question.messageId);
  assert.doesNotMatch(JSON.stringify(job), /private-mailbox-marker/);

  // The Mac reports a changed account: the alert fails and nothing is sent again.
  await complete(job!.id, { outcome: 'account_changed' });
  const later = new Date(Date.now() + 20_000).toISOString();
  await dispatchClaudeWakes(db, later);
  await dispatchClaudeWakes(db, later);
  const wakeRow = (id: string) =>
    db.get('SELECT status, last_error FROM outbox_messages WHERE id = ? AND topic = ?', [
      id,
      CLAUDE_WAKE_TOPIC
    ]);
  assert.deepEqual(await wakeRow(question.messageId), {
    status: 'failed',
    last_error: 'account_changed'
  });
  assert.equal(await claim(), null);

  // An alert queued for the first recorded account is refused at claim once the
  // bound account no longer matches it, so it never reaches the Mac.
  const again = await ask('hosted-again');
  const latest = new Date(Date.now() + 30_000).toISOString();
  await dispatchClaudeWakes(db, latest);
  await dispatchClaudeWakes(db, latest);
  const pending = await db.get<{ payload_json: string | { jobId: string } }>(
    'SELECT payload_json FROM outbox_messages WHERE id = ?',
    [again.messageId]
  );
  const payload =
    typeof pending!.payload_json === 'string'
      ? (JSON.parse(pending!.payload_json) as { jobId: string })
      : pending!.payload_json;
  assert.ok(payload.jobId);
  await db.run('UPDATE orchestrations SET claude_wake_account = ? WHERE id = ?', [
    'd'.repeat(64),
    coordinator.orchestrationId
  ]);
  assert.equal(await claim(), null);
  assert.deepEqual(
    await db.get('SELECT status FROM execution_requests WHERE id = ?', [payload.jobId]),
    { status: 'failed' }
  );
  const settled = new Date(Date.now() + 40_000).toISOString();
  await dispatchClaudeWakes(db, settled);
  assert.equal((await wakeRow(again.messageId))?.status, 'failed');
  assert.equal(await claim(), null);
  // An automatic coordinator gets the same verified origin. A sibling still
  // running cannot hold up the first completion, even on Delivery replay.
  const { updateMission } = await import('./repository.ts');
  await updateMission(missionId, { allowParallelObjectives: true });
  const launch = async (indices: number[], options: Record<string, unknown>) => {
    const response = await mcp<Coordinator & { results: Item[] }>('overlord_launch_objectives', {
      operationId: 'auto-wake-' + indices[0],
      ...options,
      objectives: indices.map(index => ({
        objectiveId: created.objectives[index]!.id,
        agent: 'codex',
        executor: { kind: 'inline' }
      }))
    });
    assert.ok(!response.isError, response.content[0]?.text);
    const batch = response.structuredContent;
    const workers: Worker[] = [];
    for (const result of batch.results) {
      assert.equal(result.status, 'launched');
      workers.push(
        (await runProtocolSubcommand('attach', {
          flags: {
            '--mission-id': missionId,
            '--execution-request-id': result.executionRequestId
          }
        })) as Worker
      );
    }
    const deliver = (index: number) =>
      runProtocolSubcommand('deliver', {
        flags: {
          '--mission-id': missionId,
          '--session-key': workers[index]!.sessionKey,
          '--operation-id': 'worker-delivery-' + indices[index],
          '--summary': 'private-result'
        }
      }) as Promise<{ deliveryId: string; replayed?: boolean }>;
    const inbox = async () =>
      (
        (await runProtocolSubcommand('inbox', {
          flags: {
            '--mission-id': missionId,
            '--coordinator-key': batch.coordinatorKey
          }
        })) as Inbox
      ).messages.map(m => m.completion?.deliveryId);
    return { deliver, inbox };
  };
  const auto = await launch([3, 4], { sessionKey: source.sessionKey });
  const early = await auto.deliver(0);
  assert.equal((await auto.deliver(0)).replayed, true);
  assert.deepEqual(await auto.inbox(), [early.deliveryId]);
  const dispatch = (seconds: number) =>
    dispatchClaudeWakes(db, new Date(Date.now() + seconds * 1000).toISOString());
  await dispatch(6);
  const check = await claim();
  assert.equal(parseLocalTargetMutation(check!.metadata)?.input.operation, 'account');
  await complete(check!.id, { outcome: 'account', account });
  await dispatch(10);
  await dispatch(10);
  const notice = await claim();
  const wake = parseLocalTargetMutation(notice!.metadata)!.input;
  assert.equal(wake.operation, 'alert');
  assert.equal(wake.conversation, conversation);
  assert.equal(wake.wakeId, early.deliveryId);
  assert.equal(wake.delivered, true);
  assert.doesNotMatch(JSON.stringify(wake), /private-result/);
  await complete(notice!.id, { outcome: 'uncertain' });
  await dispatch(20);
  assert.equal(await claim(), null);
  const late = await auto.deliver(1);
  assert.deepEqual(await auto.inbox(), [early.deliveryId, late.deliveryId]);
  for (const quiet of [
    await launch([5], { sessionKey: source.sessionKey, notifications: { completion: false } }),
    await launch([6], {})
  ]) {
    const receipt = await quiet.deliver(0);
    assert.equal(await wakeRow(receipt.deliveryId), undefined);
    assert.deepEqual(await quiet.inbox(), [receipt.deliveryId]);
  }
}

/**
 * A displaced worker A still delivers its successor B's run (ADR 0175). The
 * warning, the seal and the completion alert use one locked run, whichever
 * session delivers and however sends, retries and deliveries interleave.
 */
async function exerciseSuccessionDelivery() {
  const { createProject, updateMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { requireDatabaseClient } = await import('./db.ts');
  const { CLAUDE_WAKE_TOPIC } =
    await import('../packages/core/service/claude-cloud-wake-policy.ts');
  const db = requireDatabaseClient();
  const project = await createProject({ name: 'Succession delivery' });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify(
        ['Coordinator', 'Replaced worker', 'Raced worker', 'Bystander'].map(instructions => ({
          instructions
        }))
      )
    }
  })) as { mission: { id: string }; objectives: { id: string }[] };
  const missionId = created.mission.id;
  const [coordinatorObjective, sequentialObjective, racedObjective, bystanderObjective] =
    created.objectives.map(objective => objective.id);
  await updateMission(missionId, { allowParallelObjectives: true });
  const call = <T>(command: string, flags: Record<string, string> = {}) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': missionId, ...flags }
    }) as Promise<T>;
  const source = await call<Worker>('attach', {
    '--objective-id': coordinatorObjective!,
    '--agent': 'claude',
    '--external-session-id': 'session_mockSuccessionConversation'
  });
  // The old default and explicit false share a digest. A retry omitting
  // completion may rotate the unused key, but must never enable alerts.
  const legacy = { '--session-key': source.sessionKey, '--operation-id': 'legacy' };
  const quiet = await call<Coordinator>('open-orchestration', {
    ...legacy,
    '--notifications-json': '{"questions":false,"completion":false}'
  });
  const replayed = await call<Coordinator>('open-orchestration', legacy);
  assert.equal(replayed.orchestrationId, quiet.orchestrationId);
  const stored = await db.get<{ notifications_json: string }>(
    'SELECT notifications_json FROM orchestrations WHERE id = ?',
    [quiet.orchestrationId]
  );
  assert.equal(JSON.parse(stored!.notifications_json).completion, false);
  await assert.rejects(
    call('open-orchestration', {
      ...legacy,
      '--notifications-json': '{"completion":true}'
    }),
    { code: 'operation_conflict' }
  );
  const coordinator = await call<Coordinator>('open-orchestration', {
    '--session-key': source.sessionKey,
    '--operation-id': 'succession'
  });
  const key = { '--coordinator-key': coordinator.coordinatorKey };
  const [sequential, raced] = (
    await call<{ results: Item[] }>('launch-objectives', {
      ...key,
      '--objectives-json': JSON.stringify(
        [sequentialObjective, racedObjective].map(objectiveId => ({
          objectiveId,
          agent: 'codex',
          executor: { kind: 'inline' }
        }))
      )
    })
  ).results.map(item => item.executionRequestId);
  /** Attaches A, then replaces it with live successor B (same member, explicit consent). */
  const replaced = async (requestId: string) => {
    const a = await call<Worker>('attach', { '--execution-request-id': requestId });
    const b = await call<Worker>('attach', {
      '--execution-request-id': requestId,
      '--mailbox-successor-json': JSON.stringify({
        previousSessionId: a.session.id,
        replaceLive: true
      })
    });
    await assert.rejects(call('inbox', { '--session-key': a.sessionKey }), {
      code: 'mailbox_replaced'
    });
    return {
      a,
      b,
      aKey: { '--session-key': a.sessionKey },
      bKey: { '--session-key': b.sessionKey }
    };
  };
  const ask = (requestId: string, operationId: string) =>
    call<Receipt>('send-message', {
      ...key,
      '--to': requestId,
      '--operation-id': operationId,
      '--body': 'secret-succession-question ' + operationId,
      '--kind': 'question'
    });
  const run = async (requestId: string) =>
    (await db.get<{ mailbox_completed_at: string | null; mailbox_session_id: string | null }>(
      'SELECT mailbox_completed_at, mailbox_session_id FROM execution_requests WHERE id = ?',
      [requestId]
    ))!;
  const alerts = async (deliveryIds: string[]) =>
    (
      await db.all<{ id: string }>(
        `SELECT id FROM outbox_messages WHERE topic = ? AND id IN (${deliveryIds.map(() => '?').join(',')})`,
        [CLAUDE_WAKE_TOPIC, ...deliveryIds]
      )
    ).map(alert => alert.id);
  type Delivered = {
    deliveryId: string;
    replayed?: true;
    coordinationWarning?: { code: string; count: number };
  };

  // 1. Live replacement A -> B, a question to B, then delivery by displaced A.
  const one = await replaced(sequential!);
  const first = await ask(sequential!, 'q1');
  assert.equal((await call<Inbox>('inbox', one.bKey)).messages[0]?.messageId, first.messageId);
  // An unrelated session learns nothing and seals nothing.
  const bystander = await call<Worker>('attach', { '--objective-id': bystanderObjective! });
  const unrelated = await call<Delivered>('deliver', {
    '--session-key': bystander.sessionKey,
    '--summary': 'Bystander done'
  });
  assert.equal(unrelated.coordinationWarning, undefined);
  assert.equal((await run(sequential!)).mailbox_completed_at, null);
  const deliverA = () =>
    call<Delivered>('deliver', {
      ...one.aKey,
      '--operation-id': 'deliver-a',
      '--summary': 'Displaced worker delivered'
    });
  const byA = await deliverA();
  assert.deepEqual(byA.coordinationWarning, { code: 'unanswered', count: 1 });
  // The warning is in the stored receipt: a retry replays it unchanged.
  const replay = await deliverA();
  assert.equal(replay.replayed, true);
  assert.equal(replay.deliveryId, byA.deliveryId);
  assert.deepEqual(replay.coordinationWarning, byA.coordinationWarning);
  // One seal: B's later delivery neither warns nor alerts again, and the
  // holder never moves back to A. History stays readable to the coordinator.
  const sealed = await run(sequential!);
  assert.ok(sealed.mailbox_completed_at);
  assert.equal(sealed.mailbox_session_id, one.b.session.id);
  const byB = await call<Delivered>('deliver', { ...one.bKey, '--summary': 'Successor done' });
  assert.equal(byB.coordinationWarning, undefined);
  assert.deepEqual(await run(sequential!), sealed);
  assert.deepEqual(await alerts([byA.deliveryId, byB.deliveryId]), [byA.deliveryId]);
  const history = await call<Thread>('thread', { ...key, '--thread-id': sequential! });
  // The question, then one completion from the delivery that sealed the run.
  assert.equal(history.messages[0]!.messageId, first.messageId);
  assert.deepEqual(
    history.messages.map(message => message.completion?.deliveryId),
    [undefined, byA.deliveryId]
  );
  await assert.rejects(ask(sequential!, 'after-seal'), { code: 'request_dead' });
  await assert.rejects(call('inbox', one.aKey), { code: 'invalid_key' });

  // 2. Race a coordinator question, A's delivery with its retry, and B's
  // delivery. The question commits first and is counted, or finds the run
  // sealed; exactly one delivery seals, warns and alerts.
  const two = await replaced(raced!);
  await ask(raced!, 'r1');
  const deliverRacedA = () =>
    call<Delivered>('deliver', {
      ...two.aKey,
      '--operation-id': 'deliver-raced-a',
      '--summary': 'Displaced worker raced'
    });
  const [late, aFirst, aRetry, bResult] = await Promise.allSettled([
    ask(raced!, 'r2'),
    deliverRacedA(),
    deliverRacedA(),
    call<Delivered>('deliver', { ...two.bKey, '--summary': 'Successor raced' })
  ]);
  assert.equal(aFirst.status, 'fulfilled');
  assert.equal(aRetry.status, 'fulfilled');
  assert.equal(bResult.status, 'fulfilled');
  const racedA = (aFirst as PromiseFulfilledResult<Delivered>).value;
  const racedRetry = (aRetry as PromiseFulfilledResult<Delivered>).value;
  const racedB = (bResult as PromiseFulfilledResult<Delivered>).value;
  assert.equal(racedRetry.deliveryId, racedA.deliveryId);
  assert.deepEqual(racedRetry.coordinationWarning, racedA.coordinationWarning);
  if (late.status === 'rejected')
    assert.equal((late.reason as { code: string }).code, 'request_dead');
  const expected = late.status === 'fulfilled' ? 2 : 1;
  const warned = [racedA, racedB].filter(result => result.coordinationWarning);
  assert.equal(warned.length, 1);
  assert.deepEqual(warned[0]!.coordinationWarning, { code: 'unanswered', count: expected });
  assert.deepEqual(await alerts([racedA.deliveryId, racedB.deliveryId]), [warned[0]!.deliveryId]);
  assert.equal((await run(raced!)).mailbox_session_id, two.b.session.id);
  const racedThread = await call<Thread>('thread', { ...key, '--thread-id': raced! });
  assert.equal(racedThread.messages.length, expected + 1);
  assert.deepEqual(
    racedThread.messages.flatMap(message => message.completion?.deliveryId ?? []),
    [warned[0]!.deliveryId]
  );
  const events = await db.all<{ summary: string; payload_json: unknown }>(
    'SELECT summary, payload_json FROM mission_events WHERE mission_id = ?',
    [missionId]
  );
  assert.ok(!JSON.stringify(events).includes('secret-succession-question'));
  // SQLite suites share one database and wake dispatch takes one batch per
  // call: drop this test's pending alerts so a later test never sees them.
  await db.run(
    'DELETE FROM outbox_messages WHERE topic = ? AND CAST(payload_json AS TEXT) LIKE ?',
    [CLAUDE_WAKE_TOPIC, '%' + coordinator.orchestrationId + '%']
  );
}

type AttentionPage = {
  items: {
    attention: string;
    answerable: boolean;
    reference: string | null;
    agentRequestId: string | null;
    agentRequestStatus: string | null;
    ownerNotifiedAt: string | null;
    threadId: string;
    objectiveId: string;
    message: { messageId: string; body: string; unanswered: boolean; answeredAt: string | null };
  }[];
  nextCursor: string | null;
  totalCount: number;
};

/**
 * ADR 0178 amendment: the owner's Needs attention list shows every unresolved
 * question beyond the newest-200 window, in keyset pages, drops settled ones
 * and is empty for everyone else. Reading stamps no receipt.
 */
async function exerciseNeedsAttention() {
  const previousLimit = process.env.OVERLORD_MAILBOX_SENDS_PER_MINUTE;
  process.env.OVERLORD_MAILBOX_SENDS_PER_MINUTE = '1000';
  try {
    await needsAttention();
  } finally {
    if (previousLimit === undefined) delete process.env.OVERLORD_MAILBOX_SENDS_PER_MINUTE;
    else process.env.OVERLORD_MAILBOX_SENDS_PER_MINUTE = previousLimit;
  }
}

async function needsAttention() {
  const { createProject, updateMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const {
    readOwnerAttention,
    readOwnerCoordination,
    readOwnerEscalation,
    processDueQuestion,
    COORDINATION_QUESTION_DUE_JOB_TYPE
  } = await import('../packages/core/service/mailbox.ts');
  const { CLAUDE_WAKE_TOPIC } =
    await import('../packages/core/service/claude-cloud-wake-policy.ts');
  const { getRequest, resolveRequest } =
    await import('../packages/core/service/agent-session/requests.ts');
  const { buildWebappServiceContext, requireDatabaseClient } = await import('./db.ts');
  const db = requireDatabaseClient();
  const ownerCtx = buildWebappServiceContext();
  const project = await createProject({ name: 'Needs attention' });
  const created = (await runProtocolSubcommand('create', {
    flags: {
      '--project-id': project.id,
      '--objectives-json': JSON.stringify([{ instructions: 'Long-running worker' }])
    }
  })) as { mission: { id: string }; objectives: { id: string }[] };
  const missionId = created.mission.id;
  await updateMission(missionId, { allowParallelObjectives: true });
  const call = <T>(command: string, flags: Record<string, string> = {}) =>
    runProtocolSubcommand(command, {
      flags: { '--mission-id': missionId, ...flags }
    }) as Promise<T>;
  const coordinator = await call<Coordinator>('open-orchestration', { '--operation-id': 'attn' });
  const key = { '--coordinator-key': coordinator.coordinatorKey };
  const [requestId] = (
    await call<{ results: Item[] }>('launch-objectives', {
      ...key,
      '--objectives-json': JSON.stringify([
        { objectiveId: created.objectives[0]!.id, agent: 'codex', executor: { kind: 'inline' } }
      ])
    })
  ).results.map(item => item.executionRequestId);
  const worker = await call<Attached>('attach', { '--execution-request-id': requestId! });
  const workerKey = { '--session-key': worker.sessionKey };
  const send = (actor: Record<string, string>, to: string, id: string, extra = {}) =>
    call<Receipt>('send-message', {
      ...actor,
      '--to': to,
      '--operation-id': id,
      '--kind': 'question',
      '--body': 'attention-secret ' + id,
      ...extra
    });
  const blocking = { '--blocking': 'true' };
  const backdate = (id: string, minutes: number) =>
    db.run('UPDATE orchestration_messages SET stored_at = ? WHERE id = ?', [
      new Date(Date.now() - minutes * 60_000).toISOString(),
      id
    ]);

  // Five unresolved questions, oldest first: an escalation, an idle notice,
  // two worker questions awaiting the coordinator and one to the worker.
  const escalated = await send(workerKey, 'orchestrator', 'escalated', blocking);
  const idle = await send(workerKey, 'orchestrator', 'idle', blocking);
  const waiting = await send(workerKey, 'orchestrator', 'waiting');
  const later = await send(workerKey, 'orchestrator', 'later');
  const toWorker = await send(key, requestId!, 'to-worker');
  const settledEarly = await send(workerKey, 'orchestrator', 'settled-early');
  await send(key, requestId!, 'settle-early', {
    '--kind': 'answer',
    '--in-reply-to': settledEarly.messageId
  });
  const order = [escalated, idle, waiting, later, toWorker].map(r => r.messageId);
  for (const [index, id] of order.entries()) await backdate(id, 60 - index);
  await backdate(settledEarly.messageId, 61);
  const asked = await call<{ eventId: string }>('ask', {
    ...workerKey,
    '--blocking-message-id': escalated.messageId
  });
  assert.ok(asked.eventId);
  assert.equal(await processDueQuestion(db, idle.messageId), 'notified');
  const humanRequest = await db.get<{ id: string; revision: number }>(
    'SELECT id, revision FROM agent_requests WHERE mission_id = ?',
    [missionId]
  );
  assert.ok(humanRequest);

  // More than 200 newer notes push every question out of the owner's window.
  for (let index = 0; index < 201; index += 1)
    await send(key, requestId!, `filler-${index}`, { '--kind': 'note' });
  const view = (await db.transaction(tx =>
    readOwnerCoordination({ ...ownerCtx, db: tx }, missionId)
  )) as OwnerView;
  const thread = view.orchestrations[0]!.threads[0]!;
  assert.equal(thread.messages.length, 200);
  assert.equal(thread.unansweredCount, 5);
  assert.ok(thread.messages.every(message => !order.includes(message.messageId)));

  const receipts = () =>
    db.all<Record<string, unknown>>(
      `SELECT id, fetched_at, acknowledged_at, answered_at FROM orchestration_messages
       WHERE mission_id = ? ORDER BY id`,
      [missionId]
    );
  const before = await receipts();
  const read = (ctx: typeof ownerCtx, page: { cursor?: string | null; limit?: number } = {}) =>
    db.transaction(
      tx => readOwnerAttention({ ...ctx, db: tx }, missionId, page) as Promise<AttentionPage>
    );
  const all = async (ctx: typeof ownerCtx, limit: number) => {
    const pages: AttentionPage[] = [];
    let cursor: string | null = null;
    do {
      const page: AttentionPage = await read(ctx, { cursor, limit });
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor !== null && pages.length < 20);
    return pages;
  };
  const pages = await all(ownerCtx, 2);
  assert.deepEqual(
    pages.map(page => page.items.length),
    [2, 2, 1]
  );
  assert.ok(pages.every(page => page.totalCount === 5));
  assert.equal(pages.at(-1)!.nextCursor, null);
  const items = pages.flatMap(page => page.items);
  assert.deepEqual(
    items.map(item => item.message.messageId),
    order
  );
  assert.deepEqual(
    items.map(item => item.attention),
    ['escalation', 'idle_notice', 'awaiting_reply', 'awaiting_reply', 'awaiting_reply']
  );
  const [first, second] = items as [AttentionPage['items'][0], AttentionPage['items'][0]];
  assert.equal(first.reference, 'Q1');
  assert.equal(first.agentRequestId, humanRequest!.id);
  assert.equal(first.agentRequestStatus, 'open');
  assert.equal(first.answerable, true);
  assert.equal(first.threadId, requestId);
  assert.equal(first.objectiveId, created.objectives[0]!.id);
  assert.equal(first.message.body, 'attention-secret escalated');
  assert.equal(second.agentRequestId, null);
  assert.equal(second.answerable, false);
  assert.ok(second.ownerNotifiedAt);
  assert.ok(items.slice(1).every(item => !item.answerable && item.reference === null));
  assert.ok(items.every(item => item.message.unanswered));
  assert.equal((await read(ownerCtx)).items.length, 5);
  // Bounded, validated input.
  for (const limit of [0, 51, 1.5])
    await assert.rejects(read(ownerCtx, { limit }), { code: 'invalid_input' });
  for (const cursor of ['nope', Buffer.from('a1:unknown').toString('base64url'), '!!'])
    await assert.rejects(read(ownerCtx, { cursor }), { code: 'invalid_cursor' });
  // Reading stamps no fetch, acknowledgement or answer.
  assert.deepEqual(await receipts(), before);

  // Settling removes a question on refresh; a cursor on it stays usable.
  const cursorAfterIdle = pages[0]!.nextCursor!;
  await send(key, requestId!, 'answer-idle', {
    '--kind': 'answer',
    '--in-reply-to': idle.messageId
  });
  const resumed = await read(ownerCtx, { cursor: cursorAfterIdle, limit: 2 });
  assert.deepEqual(
    resumed.items.map(item => item.message.messageId),
    [waiting.messageId, later.messageId]
  );
  assert.equal(resumed.totalCount, 4);
  const resolved = await resolveRequest({
    ctx: buildWebappServiceContext(),
    requestId: humanRequest!.id,
    resolution: { text: 'Human answer' },
    expectedRevision: (await getRequest({ ctx: ownerCtx, requestId: humanRequest!.id }))!.revision
  });
  assert.equal(resolved.resolved, true);
  await send(workerKey, requestId!, 'answer-worker', {
    '--to': 'orchestrator',
    '--kind': 'answer',
    '--in-reply-to': toWorker.messageId
  });
  const refreshed = (await all(ownerCtx, 2)).flatMap(page => page.items);
  assert.deepEqual(
    refreshed.map(item => item.message.messageId),
    [waiting.messageId, later.messageId]
  );
  assert.equal((await read(ownerCtx)).totalCount, 2);
  // Settled questions stay in history.
  const history = await readOwnerEscalation(ownerCtx, missionId, humanRequest!.id);
  assert.equal(history?.message.messageId, escalated.messageId);
  assert.ok(history?.message.answeredAt);
  const kept = await db.get<{ count: number | string }>(
    'SELECT COUNT(*) AS count FROM orchestration_messages WHERE id IN (?, ?, ?)',
    [escalated.messageId, idle.messageId, toWorker.messageId]
  );
  assert.equal(Number(kept?.count), 3);
  // A worker fetch and acknowledgement still stamp receipts as before.
  const inbox = await call<Inbox>('inbox', { ...workerKey });
  assert.ok(inbox.messages.some(message => message.messageId === toWorker.messageId));
  const fetched = await db.get<{ fetched_at: string | null; acknowledged_at: string | null }>(
    'SELECT fetched_at, acknowledged_at FROM orchestration_messages WHERE id = ?',
    [toWorker.messageId]
  );
  assert.ok(fetched?.fetched_at);
  assert.equal(fetched?.acknowledged_at, null);
  await call('ack', {
    ...workerKey,
    '--message-ids-json': JSON.stringify([toWorker.messageId])
  });
  assert.ok(
    (
      await db.get<{ acknowledged_at: string | null }>(
        'SELECT acknowledged_at FROM orchestration_messages WHERE id = ?',
        [toWorker.messageId]
      )
    )?.acknowledged_at
  );

  // Members, admins, tokens, project grants and agents get an empty page,
  // with or without a valid cursor.
  const workspaceId = ownerCtx.workspace.id;
  const member = await seedAuthenticatedOperatorClient({
    client: db,
    workspaceId,
    profileId: 'attn-member',
    workspaceUserId: 'attn-member-user'
  });
  await db.run(`UPDATE role_assignments SET role_key = 'MEMBER' WHERE workspace_user_id = ?`, [
    member
  ]);
  const admin = await seedAuthenticatedOperatorClient({
    client: db,
    workspaceId,
    profileId: 'attn-admin',
    workspaceUserId: 'attn-admin-user'
  });
  const validCursor = (await read(ownerCtx, { limit: 1 })).nextCursor!;
  assert.ok(validCursor);
  const empty = { items: [], nextCursor: null, totalCount: 0 };
  for (const ctx of [
    { ...ownerCtx, actorWorkspaceUserId: member },
    { ...ownerCtx, actorWorkspaceUserId: admin },
    { ...ownerCtx, actorTokenId: 'owner-token' },
    { ...ownerCtx, allowedProjectIds: [project.id] },
    { ...ownerCtx, source: 'protocol' as const },
    { ...ownerCtx, actorWorkspaceUserId: null }
  ]) {
    assert.deepEqual(await read(ctx), empty);
    assert.deepEqual(await read(ctx, { cursor: validCursor }), empty);
  }
  // Current ownership is checked on every call.
  const ownerId = ownerCtx.actorWorkspaceUserId!;
  await db.run(`UPDATE workspace_users SET status = 'disabled' WHERE id = ?`, [ownerId]);
  try {
    assert.deepEqual(await read(ownerCtx), empty);
  } finally {
    await db.run(`UPDATE workspace_users SET status = 'active' WHERE id = ?`, [ownerId]);
  }
  assert.equal((await read(ownerCtx)).totalCount, 2);
  // No agent text reaches events or notifications.
  const leaked = await db.all<Record<string, unknown>>(
    `SELECT summary, payload_json FROM mission_events WHERE mission_id = ?`,
    [missionId]
  );
  assert.doesNotMatch(JSON.stringify(leaked), /attention-secret/);

  // SQLite suites share one database: drop this test's pending jobs and alerts.
  await db.run('DELETE FROM worker_jobs WHERE type = ? AND CAST(payload_json AS TEXT) LIKE ?', [
    COORDINATION_QUESTION_DUE_JOB_TYPE,
    '%' + missionId + '%'
  ]);
  for (const id of [...order, settledEarly.messageId])
    await db.run('DELETE FROM worker_jobs WHERE type = ? AND CAST(payload_json AS TEXT) LIKE ?', [
      COORDINATION_QUESTION_DUE_JOB_TYPE,
      '%' + id + '%'
    ]);
  await db.run(
    'DELETE FROM outbox_messages WHERE topic = ? AND CAST(payload_json AS TEXT) LIKE ?',
    [CLAUDE_WAKE_TOPIC, '%' + coordinator.orchestrationId + '%']
  );
}

/**
 * The owner view's refresh cost does not grow with the number of threads: one
 * thread and twelve threads read with the same handful of queries.
 */
async function exerciseOwnerViewQueryBudget() {
  const { createProject, updateMission } = await import('./repository.ts');
  const { runProtocolSubcommand } = await import('./protocol.ts');
  const { readOwnerCoordination } = await import('../packages/core/service/mailbox.ts');
  const { buildWebappServiceContext, requireDatabaseClient } = await import('./db.ts');
  const db = requireDatabaseClient();
  const ownerCtx = buildWebappServiceContext();
  const project = await createProject({ name: 'Owner view budget' });
  const measure = async (threads: number) => {
    const created = (await runProtocolSubcommand('create', {
      flags: {
        '--project-id': project.id,
        '--objectives-json': JSON.stringify(
          Array.from({ length: threads }, (_, index) => ({ instructions: 'Worker ' + index }))
        )
      }
    })) as { mission: { id: string }; objectives: { id: string }[] };
    const missionId = created.mission.id;
    await updateMission(missionId, { allowParallelObjectives: true });
    const call = <T>(command: string, flags: Record<string, string> = {}) =>
      runProtocolSubcommand(command, {
        flags: { '--mission-id': missionId, ...flags }
      }) as Promise<T>;
    const coordinator = await call<Coordinator>('open-orchestration', {
      '--operation-id': 'budget'
    });
    const key = { '--coordinator-key': coordinator.coordinatorKey };
    const requestIds: string[] = [];
    for (let index = 0; index < threads; index += 10)
      requestIds.push(
        ...(
          await call<{ results: Item[] }>('launch-objectives', {
            ...key,
            '--objectives-json': JSON.stringify(
              created.objectives.slice(index, index + 10).map(({ id }) => ({
                objectiveId: id,
                agent: 'codex',
                executor: { kind: 'inline' }
              }))
            )
          })
        ).results.map(item => item.executionRequestId)
      );
    for (const [index, requestId] of requestIds.entries())
      await call<Receipt>('send-message', {
        ...key,
        '--to': requestId,
        '--operation-id': 'budget-' + index,
        '--kind': 'question',
        '--body': 'Ready? ' + index
      });
    let queries = 0;
    const view = (await db.transaction(tx => {
      const counted = new Proxy(tx, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (property === 'get' || property === 'all' || property === 'run')
            return (...args: unknown[]) => {
              queries += 1;
              return (value as (...rest: unknown[]) => unknown).apply(target, args);
            };
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      return readOwnerCoordination({ ...ownerCtx, db: counted }, missionId);
    })) as OwnerView;
    const listed = view.orchestrations[0]!.threads;
    assert.deepEqual(
      listed.map(thread => thread.threadId),
      requestIds
    );
    for (const thread of listed) {
      assert.equal(thread.messages.length, 1);
      assert.equal(thread.unansweredCount, 1);
      assert.equal(thread.omittedCount, 0);
    }
    return queries;
  };
  const one = await measure(1);
  const twelve = await measure(12);
  assert.ok(one <= 6, `owner view used ${one} queries`);
  assert.equal(twelve, one);
}

for (const adapter of adapters)
  describe('Coordinator delegation [' + adapter + ']', () => {
    it('handles retries, competition, owner rotation, succession, expiry and member isolation', async () => {
      const handle = await open(adapter);
      try {
        await exercise();
      } finally {
        await handle.cleanup();
      }
    });
    it('orders concurrent worker mail, preserves receipts and rechecks private access', async () => {
      const handle = await open(adapter);
      try {
        await exerciseMailbox();
      } finally {
        await handle.cleanup();
      }
    });
    it('reports unread counts, escalates blocking questions once and warns on delivery', async () => {
      const handle = await open(adapter);
      try {
        await exerciseCheckIns();
      } finally {
        await handle.cleanup();
      }
    });
    it('keeps the delivery warning, seal and alert consistent after worker replacement', async () => {
      const handle = await open(adapter);
      try {
        await exerciseSuccessionDelivery();
      } finally {
        await handle.cleanup();
      }
    });
    it('refuses new coordination behind the off switch and keeps threads readable', async () => {
      const handle = await open(adapter);
      try {
        await exerciseOffSwitch();
      } finally {
        await handle.cleanup();
      }
    });
    it('coalesces Claude wakes and keeps ambiguous alerts in the inbox without retry', async () => {
      const handle = await open(adapter);
      try {
        await exerciseClaudeWake(adapter);
      } finally {
        await handle.cleanup();
      }
    });
    it('binds a hosted MCP coordinator conversation exactly like the CLI', async () => {
      const handle = await open(adapter);
      try {
        await exerciseHostedClaudeWake(adapter);
      } finally {
        await handle.cleanup();
      }
    });
    it('links each escalated human request to its own question by a stable reference', async () => {
      const handle = await open(adapter);
      try {
        await exerciseEscalationReferences();
      } finally {
        await handle.cleanup();
      }
    });
    it('lists every unresolved question for the owner beyond the 200-message window', async () => {
      const handle = await open(adapter);
      try {
        await exerciseNeedsAttention();
      } finally {
        await handle.cleanup();
      }
    });
    it('shows threads only to the owner and keeps history after revocation', async () => {
      const handle = await open(adapter);
      try {
        await exerciseOwnerView();
      } finally {
        await handle.cleanup();
      }
    });
    it('reads the owner view in a bounded number of queries however many threads', async () => {
      const handle = await open(adapter);
      try {
        await exerciseOwnerViewQueryBudget();
      } finally {
        await handle.cleanup();
      }
    });
  });
