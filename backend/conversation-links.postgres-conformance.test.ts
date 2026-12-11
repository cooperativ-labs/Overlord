import { missionDetailDtoSchema } from '@overlord/contract/api';
import {
  createSqliteClient,
  migrateDatabase,
  migratePostgres,
  openDatabase
} from '@overlord/database';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { mintControlPlaneLaunchChannel } from '../packages/core/service/agent-session/launch-channels.ts';
import { createServiceContext } from '../packages/core/service/context.ts';
import {
  listMissionConversationLinks,
  recordAttachedCodexConversation
} from '../packages/core/service/conversation-links.ts';
import { createProject } from '../packages/core/service/projects.ts';
import { generateSessionKey } from '../packages/core/service/util.ts';

import { listenForTest } from './http/test-app-fixture.ts';
import {
  bindWebappDatabaseClient,
  conformanceAdapters,
  createConformanceDatabase,
  seedAuthenticatedOperatorClient
} from './test-helpers.ts';

process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-32-chars-min';
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:4328';
process.env.OVERLORD_MCP_ENABLED = 'true';

const version = '20261204110000';
const stamp = new Date().toISOString();
const thread = 'codex://threads/01234567-89ab-4cde-8f01-23456789abcd';
const otherThread = 'codex://threads/abcdef01-2345-4678-9abc-def012345678';
const fingerprint = 'a'.repeat(32);
const threadId = (url: string) => url.slice('codex://threads/'.length);

for (const adapter of conformanceAdapters()) {
  test(`private attached conversation persistence [${adapter}]`, async t => {
    const scratch = mkdtempSync(
      path.join(process.env.OVERLORD_TMPDIR ?? tmpdir(), 'conversation-links-')
    );
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const sqlitePath = path.join(scratch, 'overlord.sqlite');
    const sqlite = adapter === 'sqlite' ? openDatabase({ databasePath: sqlitePath }) : null;
    const postgres =
      adapter === 'postgres'
        ? await createConformanceDatabase(adapter, 'ovld_conv', { stopBeforeVersion: version })
        : null;
    if (sqlite) migrateDatabase(sqlite, { stopBeforeVersion: version });
    const db = postgres?.db ?? createSqliteClient(sqlite!);
    t.after(() => (postgres ? postgres.cleanup() : db.close()));
    const owner = await seedAuthenticatedOperatorClient({ client: db });
    const ctx = await createServiceContext({ db, source: 'protocol' });
    const workspaceId = ctx.workspace.id;
    const project = await createProject({ ctx, name: 'Conversation project' });
    // Seed with the historical schema before today's services access newer columns.
    const mission = { id: randomUUID(), displayId: `${ctx.workspace.slug}:1` };
    const first = { id: randomUUID(), displayKey: 'frst' };
    const sibling = { id: randomUUID(), displayKey: 'scnd' };
    const legacySessionId = randomUUID();
    const { prefix, hash } = generateSessionKey();
    await db.transaction(async tx => {
      const status = await tx.get<{ id: string }>(
        `SELECT id FROM project_statuses WHERE project_id = ? AND type = 'execute'
          ORDER BY position LIMIT 1`,
        [project.id]
      );
      assert.ok(status);
      await tx.run(
        `INSERT INTO missions
           (id, workspace_id, project_id, display_id, sequence_number, title,
            status_id, status_type, created_by_workspace_user_id, assigned_workspace_user_id,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 'Private conversation history', ?, 'execute', ?, ?, ?, ?)`,
        [
          mission.id,
          workspaceId,
          project.id,
          mission.displayId,
          status.id,
          owner,
          owner,
          stamp,
          stamp
        ]
      );
      await tx.run(
        `INSERT INTO objectives
           (id, workspace_id, project_id, mission_id, position, display_key, instruction_text,
            state, started_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, 'First chat', 'executing', ?, ?, ?),
                (?, ?, ?, ?, 1, ?, 'Second chat', 'draft', NULL, ?, ?)`,
        [
          first.id,
          workspaceId,
          project.id,
          mission.id,
          first.displayKey,
          stamp,
          stamp,
          stamp,
          sibling.id,
          workspaceId,
          project.id,
          mission.id,
          sibling.displayKey,
          stamp,
          stamp
        ]
      );
      await tx.run(
        `INSERT INTO agent_sessions
           (id, workspace_id, project_id, mission_id, objective_id, session_key_prefix,
            session_key_hash, agent_identifier, connection_method, phase, delivery_state,
            started_at, last_heartbeat_at, created_by_workspace_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'unknown', 'cli', 'execute', 'not_delivered', ?, ?, ?, ?, ?)`,
        [
          legacySessionId,
          workspaceId,
          project.id,
          mission.id,
          first.id,
          prefix,
          hash,
          stamp,
          stamp,
          owner,
          stamp,
          stamp
        ]
      );
    });
    if (sqlite) {
      migrateDatabase(sqlite);
      process.env.OVERLORD_SQLITE_PATH = sqlitePath;
    } else {
      await migratePostgres(db);
    }
    await bindWebappDatabaseClient({ client: db });
    const { currentMaxSeq, setActiveProfileId, withRequestContextAsync } = await import('./db.ts');
    const { createUserToken, getMissionDetail, updateMission } = await import('./repository.ts');
    const { runProtocolSubcommand } = await import('./protocol.ts');
    const { readChangesAfter } = await import('./realtime.ts');
    const attach = (objectiveId: string, extra: Record<string, string> = {}) =>
      runProtocolSubcommand('attach', {
        flags: { '--mission-id': mission.id, '--objective-id': objectiveId, ...extra }
      }) as Promise<{ session: { id: string }; sessionKey: string }>;

    assert.ok(await db.get('SELECT version FROM schema_migrations WHERE version = ?', [version]));
    assert.deepEqual(
      await db.get('SELECT objective_id, phase, ended_at FROM agent_sessions WHERE id = ?', [
        legacySessionId
      ]),
      { objective_id: first.id, phase: 'execute', ended_at: null }
    );
    assert.equal((await db.all('SELECT id FROM agent_session_conversation_links')).length, 0);
    const detail = () => getMissionDetail(mission.id, { includeConversationLinks: true });
    assert.equal((await detail()).conversationLinksByObjective, undefined);
    assert.ok(missionDetailDtoSchema.safeParse(await detail()).success);

    const teamAdmin = await seedAuthenticatedOperatorClient({
      client: db,
      workspaceId,
      profileId: 'other-admin-profile',
      workspaceUserId: 'other-admin'
    });
    await seedAuthenticatedOperatorClient({
      client: db,
      organizationId: 'other-org',
      workspaceId: 'other-workspace',
      profileId: 'outsider-profile',
      workspaceUserId: 'outsider'
    });
    const device = randomUUID();
    const target = randomUUID();
    await db.run(
      `INSERT INTO devices (id, workspace_id, fingerprint, label, status, created_at, updated_at)
       VALUES (?, ?, ?, 'Desktop', 'active', ?, ?)`,
      [device, workspaceId, fingerprint, stamp, stamp]
    );
    await db.run(
      `INSERT INTO execution_targets
         (id, workspace_id, device_id, owner_workspace_user_id, type, label, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'local', 'Desktop', 'active', ?, ?)`,
      [target, workspaceId, device, owner, stamp, stamp]
    );

    async function launch(objectiveId: string, channelOwner = owner, url = thread) {
      const requestId = randomUUID();
      await db.run(
        `INSERT INTO execution_requests
           (id, workspace_id, project_id, mission_id, objective_id, execution_target_id,
            claimed_by_execution_target_id, claimed_by_device_id, requested_source, status,
            launch_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual_run', 'launching', 'run', ?, ?)`,
        [
          requestId,
          workspaceId,
          project.id,
          mission.id,
          objectiveId,
          target,
          target,
          device,
          stamp,
          stamp
        ]
      );
      const channel = await mintControlPlaneLaunchChannel({
        ctx: { ...ctx, actorWorkspaceUserId: channelOwner },
        objectiveId,
        adapterKey: 'codex-app-server',
        executionRequestId: requestId,
        executionTargetId: target
      });
      const attached = await attach(objectiveId, {
        '--session-channel-id': channel.channelId,
        '--execution-request-id': requestId,
        '--external-session-id': threadId(url),
        '--agent': 'codex'
      });
      return {
        db,
        channelCredential: channel.token,
        sessionId: attached.session.id,
        requestId,
        channelId: channel.channelId
      };
    }

    const a = await launch(first.id);
    const b = await launch(sibling.id, owner, otherThread);
    const c = await launch(first.id);
    const wrongOwner = await launch(first.id, teamAdmin);
    const capture = (binding: typeof a, url = thread, deviceFingerprint = fingerprint) =>
      recordAttachedCodexConversation({
        ...binding,
        threadId: url.startsWith('codex://threads/') ? threadId(url) : url,
        deviceFingerprint
      });
    const unavailable = { code: 'conversation_capture_unavailable' };
    for (const bad of [
      'https://chatgpt.com/c/private-fixture',
      thread + '?action=open',
      thread + '#x',
      thread + '\n',
      thread.replace('threads', 'threads:443'),
      thread.replace('threads', 'user@threads'),
      thread.replace('/012345', '/%3012345'),
      thread.replace('codex:', 'CODEX:'),
      thread.replace('01234567', '0123456A'),
      'codex://threads/' + 'a'.repeat(4096)
    ]) {
      await assert.rejects(capture(a, bad), { code: 'invalid_conversation_reference' });
    }
    await assert.rejects(capture({ ...a, sessionId: b.sessionId }), unavailable);
    await assert.rejects(capture({ ...a, sessionId: legacySessionId }), unavailable);
    await assert.rejects(capture(wrongOwner), unavailable);
    await assert.rejects(capture(a, thread, 'b'.repeat(32)), unavailable);
    await assert.rejects(capture({ ...a, channelCredential: 'out_test_automation' }), unavailable);
    await db.run('UPDATE agent_session_channels SET workspace_id = ? WHERE id = ?', [
      'other-workspace',
      a.channelId
    ]);
    await assert.rejects(capture(a), unavailable);
    await db.run('UPDATE agent_session_channels SET workspace_id = ? WHERE id = ?', [
      workspaceId,
      a.channelId
    ]);
    await db.run('UPDATE agent_session_channels SET objective_id = ? WHERE id = ?', [
      sibling.id,
      a.channelId
    ]);
    await assert.rejects(capture(a), unavailable);
    await db.run('UPDATE agent_session_channels SET objective_id = ? WHERE id = ?', [
      first.id,
      a.channelId
    ]);
    await db.run('UPDATE execution_requests SET claimed_by_device_id = NULL WHERE id = ?', [
      a.requestId
    ]);
    await assert.rejects(capture(a), unavailable);
    await db.run('UPDATE execution_requests SET claimed_by_device_id = ? WHERE id = ?', [
      device,
      a.requestId
    ]);
    assert.equal((await db.all('SELECT id FROM agent_session_conversation_links')).length, 0);

    const cursor = await currentMaxSeq();
    const [saved, retry, siblingSaved] = await Promise.all([
      capture(a),
      capture(a),
      capture(b, otherThread)
    ]);
    assert.deepEqual(retry, saved);
    await assert.rejects(capture(a, otherThread), unavailable);
    await db.run('UPDATE agent_sessions SET external_session_id = ? WHERE id = ?', [
      threadId(otherThread),
      a.sessionId
    ]);
    await db.run('UPDATE agent_session_channels SET native_session_id = ? WHERE id = ?', [
      threadId(otherThread),
      a.channelId
    ]);
    await assert.rejects(capture(a, otherThread), { code: 'conversation_reference_conflict' });
    const feed = await readChangesAfter(cursor, [workspaceId]);
    const changes = feed.changes.filter(change =>
      change.changedFields.includes('conversation_links')
    );
    assert.equal(changes.length, 2);
    assert.deepEqual(
      new Map(
        changes.map(change => [
          change.entityId,
          [change.workspaceId, change.projectId, change.missionId, change.objectiveId]
        ])
      ),
      new Map([
        [a.sessionId, [workspaceId, project.id, mission.id, first.id]],
        [b.sessionId, [workspaceId, project.id, mission.id, sibling.id]]
      ])
    );
    assert.ok(changes.every(change => change.entityType === 'agent_session'));
    assert.doesNotMatch(JSON.stringify(feed), /codex:\/\/|osc_/);

    await db.run('UPDATE agent_session_channels SET credential_revoked_at = ? WHERE id = ?', [
      stamp,
      a.channelId
    ]);
    await assert.rejects(capture(a), unavailable);
    await db.run('UPDATE agent_sessions SET ended_at = ? WHERE id = ?', [stamp, b.sessionId]);
    await assert.rejects(capture(b, otherThread), unavailable);
    const duplicate = await capture(c);
    assert.notEqual(duplicate.id, saved.id, 'distinct sessions retain distinct rows');
    assert.equal((await db.all('SELECT id FROM agent_session_conversation_links')).length, 3);

    const visible = (await detail()).conversationLinksByObjective!;
    assert.equal(visible[first.id]?.length, 1);
    assert.equal(visible[first.id]?.[0]?.url, thread);
    assert.equal(visible[first.id]?.[0]?.executionTargetId, target);
    assert.equal(visible[sibling.id]?.[0]?.id, siblingSaved.id);
    assert.equal((await getMissionDetail(mission.id)).conversationLinksByObjective, undefined);
    assert.equal(
      await withRequestContextAsync(async () => {
        setActiveProfileId('other-admin-profile');
        return (await detail()).conversationLinksByObjective;
      }),
      undefined
    );
    await assert.rejects(
      withRequestContextAsync(async () => {
        setActiveProfileId('outsider-profile');
        return detail();
      }),
      { status: 404 }
    );

    if (sqlite) {
      const reopened = createSqliteClient(openDatabase({ databasePath: sqlitePath }));
      try {
        assert.deepEqual(
          await listMissionConversationLinks({
            db: reopened,
            workspaceId,
            projectId: project.id,
            missionId: mission.id,
            ownerWorkspaceUserId: owner
          }),
          visible
        );
      } finally {
        await reopened.close();
      }

      const { app } = await import('./app.ts');
      const server = await listenForTest(app);
      t.after(() => server.close());
      const report = (token: string, sessionId: string, deviceFingerprint = fingerprint) =>
        fetch(`${server.baseUrl}/api/agent-session-channels/v1/heartbeat`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            codexConversation: { threadId: threadId(thread), sessionId, deviceFingerprint }
          })
        });
      assert.equal((await report(a.channelCredential, a.sessionId)).status, 401);
      const humanToken = (await createUserToken({ label: 'Capture route token refusal' })).secret;
      assert.equal((await report(humanToken, c.sessionId)).status, 401);
      const wrongSession = await report(c.channelCredential, b.sessionId);
      assert.equal(wrongSession.status, 200);
      assert.equal((await wrongSession.json()).conversationCaptured, undefined);
      assert.equal(
        (await (await report(c.channelCredential, c.sessionId, 'b'.repeat(32))).json())
          .conversationCaptured,
        undefined
      );
      const receipt = await report(c.channelCredential, c.sessionId);
      assert.equal(receipt.status, 200);
      const receiptBody = await receipt.json();
      assert.equal(receiptBody.conversationCaptured, true);
      assert.doesNotMatch(JSON.stringify(receiptBody), /codex:\/\/|osc_|01234567/);
      const browserSession = async (profileId: string) => {
        const token = randomUUID();
        await db.run(
          `INSERT INTO "session" (id, token, "expiresAt", "createdAt", "updatedAt", "userId")
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            token,
            new Date(Date.now() + 3600000).toISOString(),
            stamp,
            stamp,
            profileId
          ]
        );
        return token;
      };
      const get = (token: string) =>
        fetch(`${server.baseUrl}/api/missions/${mission.id}`, {
          headers: { authorization: `Bearer ${token}` }
        });
      const response = await get(await browserSession('operator-user'));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.deepEqual(
        missionDetailDtoSchema.parse(await response.json()).conversationLinksByObjective,
        visible
      );
      for (const token of [
        await browserSession('other-admin-profile'),
        (await createUserToken({ label: 'Broad test reader' })).secret,
        (
          await createUserToken({
            label: 'Automation test reader',
            scope: 'project_automation',
            projectIds: [project.id]
          })
        ).secret
      ]) {
        const redacted = await get(token);
        assert.equal(redacted.status, 200);
        assert.equal(
          missionDetailDtoSchema.parse(await redacted.json()).conversationLinksByObjective,
          undefined
        );
      }

      await t.test('hosted MCP attaches without a ChatGPT conversation capture', async () => {
        const { secret } = await createUserToken({
          label: 'Hosted MCP test',
          scope: 'mission_lifecycle'
        });
        const headers = { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
        const mcp = async (id: number, method: string, params = {}) => {
          const response = await fetch(`${server.baseUrl}/mcp`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
          });
          assert.equal(response.status, 200);
          const reply = await response.json();
          assert.equal(reply.error, undefined);
          return reply.result;
        };

        const { tools } = await mcp(1, 'tools/list');
        const attachTool = tools.find(
          (tool: { name: string }) => tool.name === 'overlord_attach_session'
        );
        assert.ok(attachTool);
        assert.equal(attachTool._meta, undefined);

        const marker = 'fixture-anonymous-chatgpt-session';
        const candidate = 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001';
        for (const [id, metadata] of [
          [2, {}],
          [3, { _meta: { 'openai/session': marker, redirectUrl: candidate } }]
        ] as const) {
          const result = await mcp(id, 'tools/call', {
            name: 'overlord_attach_session',
            arguments: { objectiveId: `${mission.displayId}.${first.displayKey}` },
            ...metadata
          });
          assert.equal(result.isError, undefined);
          assert.equal(result._meta, undefined);
          assert.equal(result.structuredContent.objective.id, first.id);
          assert.ok(result.structuredContent.sessionKey);
          assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
          const serialized = JSON.stringify(result);
          for (const privateValue of [marker, candidate, thread]) {
            assert.equal(serialized.includes(privateValue), false);
          }
        }
        assert.equal((await db.all('SELECT id FROM agent_session_conversation_links')).length, 3);
      });
    }

    const movedProject = await createProject({ ctx, name: 'Moved conversation project' });
    await updateMission(mission.id, { projectId: movedProject.id });
    assert.deepEqual((await detail()).conversationLinksByObjective, visible);

    await db.run('UPDATE objectives SET deleted_at = ? WHERE id = ?', [stamp, first.id]);
    assert.equal((await detail()).conversationLinksByObjective?.[first.id], undefined);
    await assert.rejects(capture(c), unavailable);
  });
}
