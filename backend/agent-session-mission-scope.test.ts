import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { listenForTest, routerTestApp, type TestServer } from './http/test-app-fixture.ts';
import { setupSecondaryWorkspaceFixture } from './secondary-workspace-fixture.ts';

/**
 * Mission-scoped agent-session readers against a mission in a secondary workspace
 * (refactor review 2026-11-29, F1).
 *
 * `GET /api/agent-requests?missionId|objectiveId` and `GET /api/agent-session-inputs`
 * resolve the addressed mission across the caller's memberships and authorize in the
 * mission's own workspace, never the active one. These tests pin the wire behaviour of
 * that resolution: a UUID, a mission display id and an objective display id each reach
 * workspace B while A is active; a workspace the caller left reads as 404
 * `mission_not_found`; and the input reader answers an empty list to a caller with no
 * memberships at all.
 */

const fixture = await setupSecondaryWorkspaceFixture({ namePrefix: 'Agent Session Scope' });
const dbModule = await import('./db.ts');
const client = dbModule.requireDatabaseClient();
const { createAgentRequestHumanRouter } = await import('./agent-request-routes.ts');
const { createAgentSessionInputHumanRouter } = await import('./agent-session-routes.ts');
const { createSessionChannel } = await import('../packages/core/service/agent-session/channels.ts');
const { createRequest } = await import('../packages/core/service/agent-session/requests.ts');

let server: TestServer;
let baseUrl = '';
let objectiveDisplayId = '';
let channelId = '';
let requestId = '';

before(async () => {
  const app = routerTestApp(
    app => {
      app.use('/api/agent-requests', createAgentRequestHumanRouter());
      app.use('/api/agent-session-inputs', createAgentSessionInputHumanRouter());
    },
    { json: false }
  );
  server = await listenForTest(app);
  baseUrl = server.baseUrl;

  const objective = await client.get<{ display_key: string }>(
    `SELECT display_key FROM objectives WHERE id = ?`,
    [fixture.objectiveId]
  );
  assert.ok(objective);
  objectiveDisplayId = `${fixture.mission.displayId}.${objective.display_key}`;

  // Seed a channel and a request in workspace B. Every read below runs with A active, so a
  // 200 that carries these rows proves the read resolved B.
  const profileId = await dbModule.resolveActiveProfileId(client);
  assert.ok(profileId);
  const workspaceUserId = await dbModule.findActiveMembershipId(
    fixture.secondary.id,
    profileId,
    client
  );
  assert.ok(workspaceUserId);
  const ctx = await dbModule.buildWebappServiceContextForWorkspace(
    fixture.secondary.id,
    client,
    workspaceUserId
  );
  assert.equal(ctx.workspace.id, fixture.secondary.id);
  {
    const channel = await createSessionChannel({
      ctx,
      missionId: fixture.mission.id,
      objectiveId: fixture.objectiveId,
      projectId: fixture.project.id,
      adapterKey: 'claude'
    });
    channelId = channel.channel.id;
    const request = await createRequest({
      ctx,
      channel: channel.channel,
      kind: 'permission',
      summary: 'Secondary workspace request'
    });
    requestId = request.id;
  }
});

after(async () => {
  await server.close();
  await client.close();
});

async function getJson(
  pathname: string,
  params: Record<string, string>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${pathname}?${new URLSearchParams(params).toString()}`);
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

function requestIds(body: Record<string, unknown>): string[] {
  return (body.requests as Array<{ id: string }>).map(request => request.id);
}

function liveChannelId(body: Record<string, unknown>): string | null {
  return (body.liveChannel as { id: string } | null)?.id ?? null;
}

/** Soft-remove the operator's memberships in `workspaceIds`, run `fn`, then restore them. */
async function withoutMemberships(workspaceIds: string[], fn: () => Promise<void>): Promise<void> {
  const placeholders = workspaceIds.map(() => '?').join(', ');
  const rows = await client.all<{ id: string }>(
    `SELECT id FROM workspace_users
      WHERE workspace_id IN (${placeholders}) AND status = 'active' AND deleted_at IS NULL`,
    workspaceIds
  );
  assert.ok(rows.length >= workspaceIds.length);
  const ids = rows.map(row => row.id);
  const idPlaceholders = ids.map(() => '?').join(', ');
  await client.run(
    `UPDATE workspace_users SET status = 'disabled', deleted_at = ? WHERE id IN (${idPlaceholders})`,
    [new Date().toISOString(), ...ids]
  );
  try {
    await fn();
  } finally {
    await client.run(
      `UPDATE workspace_users SET status = 'active', deleted_at = NULL WHERE id IN (${idPlaceholders})`,
      ids
    );
  }
}

describe('mission-scoped agent-request reader in a secondary workspace', () => {
  it('resolves a mission UUID', async () => {
    const { status, body } = await getJson('/api/agent-requests', {
      missionId: fixture.mission.id
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(requestIds(body), [requestId]);
  });

  it('resolves a mission display id', async () => {
    const { status, body } = await getJson('/api/agent-requests', {
      missionId: fixture.mission.displayId
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(requestIds(body), [requestId]);
  });

  it('takes the mission from an objective display id', async () => {
    const { status, body } = await getJson('/api/agent-requests', {
      objectiveId: objectiveDisplayId
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(requestIds(body), [requestId]);
  });

  it('resolves a mission display id on the paged read', async () => {
    const { status, body } = await getJson('/api/agent-requests', {
      missionId: fixture.mission.displayId,
      limit: '10'
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(requestIds(body), [requestId]);
    assert.equal((body.page as { complete: boolean }).complete, true);
  });

  it('answers 404 mission_not_found for a mission in a workspace the caller left', async () => {
    await withoutMemberships([fixture.secondary.id], async () => {
      for (const missionId of [fixture.mission.id, fixture.mission.displayId]) {
        const { status, body } = await getJson('/api/agent-requests', { missionId });
        assert.equal(status, 404, JSON.stringify(body));
        assert.equal(body.error, 'Mission not found');
        assert.equal(body.code, 'mission_not_found');
      }
    });
  });

  it('answers 404 mission_not_found to a caller with no memberships', async () => {
    await withoutMemberships([fixture.workspaceAId, fixture.secondary.id], async () => {
      for (const missionId of [fixture.mission.id, fixture.mission.displayId]) {
        const { status, body } = await getJson('/api/agent-requests', { missionId });
        assert.equal(status, 404, JSON.stringify(body));
        assert.equal(body.code, 'mission_not_found');
      }
    });
  });
});

describe('mission-scoped agent-session input reader in a secondary workspace', () => {
  it('resolves a mission UUID', async () => {
    const { status, body } = await getJson('/api/agent-session-inputs', {
      missionId: fixture.mission.id
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(body.inputs, []);
    assert.equal(liveChannelId(body), channelId);
  });

  it('resolves a mission display id', async () => {
    const { status, body } = await getJson('/api/agent-session-inputs', {
      missionId: fixture.mission.displayId
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(liveChannelId(body), channelId);
  });

  it('takes the mission from an objective display id', async () => {
    const { status, body } = await getJson('/api/agent-session-inputs', {
      objectiveId: objectiveDisplayId
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(liveChannelId(body), channelId);
  });

  it('answers 404 mission_not_found for a mission in a workspace the caller left', async () => {
    await withoutMemberships([fixture.secondary.id], async () => {
      for (const missionId of [fixture.mission.id, fixture.mission.displayId]) {
        const { status, body } = await getJson('/api/agent-session-inputs', { missionId });
        assert.equal(status, 404, JSON.stringify(body));
        assert.equal(body.error, 'Mission not found');
        assert.equal(body.code, 'mission_not_found');
      }
    });
  });

  it('answers 200 with no inputs to a caller with no memberships', async () => {
    await withoutMemberships([fixture.workspaceAId, fixture.secondary.id], async () => {
      for (const missionId of [fixture.mission.id, fixture.mission.displayId]) {
        const { status, body } = await getJson('/api/agent-session-inputs', { missionId });
        assert.equal(status, 200, JSON.stringify(body));
        assert.deepEqual(body, { inputs: [] });
      }
    });
  });
});

describe('mission display id that matches missions in two of the caller workspaces', () => {
  /**
   * Display ids are `<workspace slug>:<n>` and slugs are unique only within an organization,
   * so the caller's memberships can hold two missions with one display id. Both readers answer
   * 409, as every other mission route does, rather than reading an arbitrary one of them.
   */
  async function withDuplicateDisplayId(fn: () => Promise<void>): Promise<void> {
    const { createProject, createMission } = await import('./repository.ts');
    const project = await createProject({
      name: 'Agent Session Scope Collision',
      workspaceId: fixture.workspaceAId
    });
    const duplicate = await createMission({
      projectId: project.id,
      firstObjective: 'Collides with the secondary-workspace display id'
    });
    assert.equal(duplicate.workspaceId, fixture.workspaceAId);
    await client.run(`UPDATE missions SET display_id = ? WHERE id = ?`, [
      fixture.mission.displayId,
      duplicate.id
    ]);
    try {
      await fn();
    } finally {
      await client.run(`UPDATE missions SET deleted_at = ? WHERE id = ?`, [
        new Date().toISOString(),
        duplicate.id
      ]);
    }
  }

  it('answers 409 through both readers, while the mission UUID still resolves', async () => {
    await withDuplicateDisplayId(async () => {
      for (const pathname of ['/api/agent-requests', '/api/agent-session-inputs']) {
        const displayIdParams: Array<Record<string, string>> = [
          { missionId: fixture.mission.displayId },
          { objectiveId: objectiveDisplayId }
        ];
        for (const params of displayIdParams) {
          const { status, body } = await getJson(pathname, params);
          assert.equal(status, 409, `${pathname} ${JSON.stringify(body)}`);
          assert.match(String(body.error), /ambiguous/);
        }
        const { status, body } = await getJson(pathname, { missionId: fixture.mission.id });
        assert.equal(status, 200, `${pathname} ${JSON.stringify(body)}`);
      }
    });
  });
});
