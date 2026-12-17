import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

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
  });
