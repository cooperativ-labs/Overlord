import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  authenticateChannelCredential,
  createSessionChannel,
  ensureProtocolChannelForSession,
  getChannel,
  heartbeatChannel
} from '../packages/core/service/agent-session/channels.ts';
import {
  acquireWaiterLease,
  createRequest,
  getRequest
} from '../packages/core/service/agent-session/requests.ts';
import { createServiceContext } from '../packages/core/service/context.ts';
import { createProject } from '../packages/core/service/projects.ts';
import { attachSession, protocolCreate } from '../packages/core/service/protocol.ts';
import { seedServiceOperator } from '../packages/core/service/test-helpers.ts';

import { AgentSessionSweepWorker } from './agent-session-sweep-worker.ts';
import { conformanceAdapters, createConformanceDatabase } from './test-helpers.ts';

const expiredAt = '2020-01-01T00:00:00.000Z';

for (const adapter of conformanceAdapters()) {
  it(`sweeps dead channels and expired requests once across concurrent workers [${adapter}]`, async t => {
    const { db, cleanup } = await createConformanceDatabase(adapter, 'ovld_session_sweep');
    t.after(cleanup);
    await seedServiceOperator({ db });
    const ctx = await createServiceContext({ db, source: 'protocol' });
    const project = await createProject({ ctx, name: 'Safety sweep', slug: 'safety-sweep' });
    const { mission } = await protocolCreate({
      ctx,
      projectId: project.id,
      objectives: [{ instructions: 'Observe the session' }]
    });
    const { channel, bootstrap } = await createSessionChannel({
      ctx,
      missionId: mission.id,
      projectId: project.id,
      launchKind: 'control_plane',
      adapterKey: 'codex-app-server',
      agentIdentifier: 'codex'
    });
    await heartbeatChannel({ ctx, channelId: channel.id });
    const online = await getChannel({ ctx, channelId: channel.id });
    assert.equal(online.state, 'online');
    const stranded = await createRequest({ ctx, channel, kind: 'permission', summary: 'Stranded' });
    await db.run('UPDATE agent_session_channels SET lease_expires_at = ? WHERE id = ?', [
      expiredAt,
      channel.id
    ]);

    const attached = await attachSession({ ctx, missionId: mission.id });
    const correlation = await ensureProtocolChannelForSession({
      ctx,
      session: {
        id: attached.session.id,
        mission_id: mission.id,
        objective_id: attached.session.objectiveId
      },
      projectId: project.id
    });
    assert.ok(correlation);
    assert.equal(correlation.lease_expires_at, null);
    const window = await createRequest({
      ctx,
      channel: correlation,
      kind: 'choice',
      summary: 'Decision window elapsed',
      windowExpiresAt: expiredAt
    });
    const waiter = await createRequest({
      ctx,
      channel: correlation,
      kind: 'permission',
      summary: 'Waiter lease elapsed'
    });
    await acquireWaiterLease({ ctx, requestId: waiter.id, leaseSeconds: -1 });
    const pending = await createRequest({
      ctx,
      channel: correlation,
      kind: 'question',
      summary: 'Still pending'
    });

    const workers = [new AgentSessionSweepWorker(() => db), new AgentSessionSweepWorker(() => db)];
    await Promise.all(workers.map(worker => worker.pollNow()));
    await workers[0]!.pollNow();

    const lost = await getChannel({ ctx, channelId: channel.id });
    assert.equal(lost.state, 'lost');
    assert.equal(lost.end_reason, 'lease_expired');
    assert.equal(lost.lease_expires_at, null);
    assert.ok(lost.credential_revoked_at);
    assert.equal(lost.revision, online.revision + 1);
    assert.equal(await authenticateChannelCredential({ db, rawToken: bootstrap.token }), null);
    assert.equal((await getChannel({ ctx, channelId: correlation.id })).state, 'online');
    assert.equal((await getRequest({ ctx, requestId: pending.id })).status, 'open');

    for (const [request, reason] of [
      [stranded, 'channel_lost'],
      [window, 'timeout'],
      [waiter, 'timeout']
    ] as const) {
      const released = await getRequest({ ctx, requestId: request.id });
      assert.equal(released.status, 'released_to_terminal');
      assert.equal(released.released_reason, reason);
      assert.equal(released.waiter_lease_id, null);
      assert.equal(released.waiter_lease_expires_at, null);
      assert.equal(released.revision, request.revision + 1);
    }

    for (const [entityType, entityId, revision] of [
      ['agent_session_channel', lost.id, lost.revision],
      ...[stranded, window, waiter].map(request => [
        'agent_request',
        request.id,
        request.revision + 1
      ])
    ]) {
      assert.deepEqual(
        await db.all(
          `SELECT mission_id, actor_workspace_user_id FROM entity_changes
           WHERE entity_type = ? AND entity_id = ? AND entity_revision = ? AND operation = 'update'`,
          [entityType, entityId, revision]
        ),
        [{ mission_id: mission.id, actor_workspace_user_id: null }]
      );
    }
  });
}
