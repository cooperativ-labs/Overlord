import { isCodexLocalThreadUrl, type MissionConversationLinkDto } from '@overlord/contract';
import type { DatabaseClient } from '@overlord/database';

import { authenticateChannelCredential } from './agent-session/channels.js';
import { insertEntityChange } from './change-feed.js';
import { ServiceError } from './errors.js';
import { newId, nowIso } from './util.js';

const KIND = 'codex_local_thread';

function unavailable(): ServiceError {
  return new ServiceError(
    'Conversation capture is unavailable for this session',
    'conversation_capture_unavailable',
    404
  );
}

/**
 * Internal capture entry point for the Codex supervisor. The caller must supply
 * the observed root thread and device on this launch. A channel alias,
 * a generic external session ID, and a model-supplied URL are not root-thread evidence.
 */
export async function recordAttachedCodexConversation({
  db,
  channelCredential,
  sessionId,
  threadId,
  deviceFingerprint
}: {
  db: DatabaseClient;
  channelCredential: string;
  sessionId: string;
  threadId: string;
  deviceFingerprint: string;
}): Promise<{ id: string }> {
  const url = `codex://threads/${threadId}`;
  if (!isCodexLocalThreadUrl(url)) {
    throw new ServiceError(
      'Unsupported conversation reference',
      'invalid_conversation_reference',
      400
    );
  }

  return db.transaction(async tx => {
    if (tx.dialect === 'sqlite') {
      // Reserve the writer before taking an authorization snapshot. A deferred
      // read transaction cannot upgrade after another process commits.
      await tx.run('UPDATE agent_session_conversation_links SET id = id WHERE 0');
    }
    const channel = await authenticateChannelCredential({
      db: tx,
      rawToken: channelCredential,
      lock: true
    });
    if (
      !channel ||
      channel.session_id !== sessionId ||
      channel.launch_kind !== 'control_plane' ||
      channel.adapter_key !== 'codex-app-server' ||
      channel.agent_identifier !== 'codex'
    ) {
      throw unavailable();
    }

    // Attach binds the channel and execution request to the same resolved session.
    // Only the runner's recorded local device claim can verify the launch target.
    const scope = await tx.get<{
      workspace_id: string;
      project_id: string;
      mission_id: string;
      objective_id: string;
      owner_id: string;
      target_id: string;
    }>(
      `SELECT s.workspace_id, s.project_id, s.mission_id, s.objective_id,
              wu.id AS owner_id, t.id AS target_id
         FROM agent_sessions s
         JOIN agent_session_channels c
           ON c.session_id = s.id AND c.workspace_id = s.workspace_id AND c.project_id = s.project_id
          AND c.mission_id = s.mission_id AND c.objective_id = s.objective_id
          AND c.created_by_workspace_user_id = s.created_by_workspace_user_id
         JOIN workspaces w ON w.id = s.workspace_id AND w.deleted_at IS NULL
         JOIN projects p ON p.id = s.project_id AND p.workspace_id = w.id AND p.deleted_at IS NULL
         JOIN missions m ON m.id = s.mission_id AND m.project_id = p.id AND m.workspace_id = w.id
          AND m.deleted_at IS NULL
         JOIN objectives o ON o.id = s.objective_id AND o.mission_id = m.id AND o.project_id = p.id
          AND o.workspace_id = w.id AND o.deleted_at IS NULL
         JOIN workspace_users wu ON wu.id = s.created_by_workspace_user_id AND wu.workspace_id = w.id
          AND wu.status = 'active' AND wu.deleted_at IS NULL
         JOIN execution_requests e ON e.id = c.execution_request_id AND e.workspace_id = w.id
          AND e.project_id = p.id AND e.mission_id = m.id AND e.objective_id = o.id
          AND e.launched_session_id = s.id AND e.status IN ('launching', 'launched')
          AND e.deleted_at IS NULL
         JOIN execution_targets t ON t.id = c.execution_target_id AND t.workspace_id = w.id
          AND t.type = 'local' AND t.status = 'active' AND t.deleted_at IS NULL
          AND t.id = e.claimed_by_execution_target_id
         JOIN devices d ON d.id = t.device_id AND d.workspace_id = w.id
          AND d.id = e.claimed_by_device_id AND d.deleted_at IS NULL AND d.status = 'active'
        WHERE s.id = ? AND c.id = ? AND s.deleted_at IS NULL AND s.ended_at IS NULL
          AND s.external_session_id = ? AND c.native_session_id = ? AND d.fingerprint = ?
        ${tx.dialect === 'postgres' ? 'FOR SHARE OF s, w, p, m, o, wu, e, t, d' : ''}`,
      [sessionId, channel.id, threadId, threadId, deviceFingerprint]
    );
    if (!scope) throw unavailable();

    const id = newId();
    const { changes } = await tx.run(
      `INSERT INTO agent_session_conversation_links
         (id, workspace_id, session_id, owner_workspace_user_id, execution_target_id, kind, url, captured_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (session_id, kind) DO NOTHING`,
      [id, scope.workspace_id, sessionId, scope.owner_id, scope.target_id, KIND, url, nowIso()]
    );
    if (changes === 0) {
      const existing = await tx.get<{ id: string }>(
        `SELECT id FROM agent_session_conversation_links
          WHERE session_id = ? AND workspace_id = ? AND owner_workspace_user_id = ?
            AND execution_target_id = ? AND kind = ? AND url = ?`,
        [sessionId, scope.workspace_id, scope.owner_id, scope.target_id, KIND, url]
      );
      if (!existing) {
        throw new ServiceError(
          'Conversation reference conflicts with the captured thread',
          'conversation_reference_conflict',
          409
        );
      }
      return existing;
    }

    await insertEntityChange(tx, {
      workspaceId: scope.workspace_id,
      projectId: scope.project_id,
      missionId: scope.mission_id,
      objectiveId: scope.objective_id,
      actorWorkspaceUserId: scope.owner_id,
      entityType: 'agent_session',
      entityId: sessionId,
      operation: 'update',
      changedFields: ['conversation_links'],
      source: 'protocol'
    });
    return { id };
  });
}

/** Read after the request passes the normal mission and objective read gates. */
export async function listMissionConversationLinks({
  db,
  workspaceId,
  projectId,
  missionId,
  ownerWorkspaceUserId
}: {
  db: DatabaseClient;
  workspaceId: string;
  projectId: string;
  missionId: string;
  ownerWorkspaceUserId: string;
}): Promise<Record<string, MissionConversationLinkDto[]>> {
  const rows = await db.all<{
    id: string;
    objective_id: string;
    url: string;
    execution_target_id: string;
    captured_at: string;
  }>(
    `SELECT l.id, s.objective_id, l.url, l.execution_target_id, l.captured_at
       FROM agent_session_conversation_links l
       JOIN agent_sessions s ON s.id = l.session_id AND s.workspace_id = l.workspace_id
        AND s.created_by_workspace_user_id = l.owner_workspace_user_id AND s.deleted_at IS NULL
       JOIN missions m ON m.id = s.mission_id AND m.workspace_id = s.workspace_id
        AND m.project_id = s.project_id AND m.deleted_at IS NULL
       JOIN objectives o ON o.id = s.objective_id AND o.workspace_id = s.workspace_id
        AND o.project_id = s.project_id AND o.mission_id = m.id AND o.deleted_at IS NULL
       JOIN workspace_users wu ON wu.id = l.owner_workspace_user_id AND wu.workspace_id = l.workspace_id
        AND wu.status = 'active' AND wu.deleted_at IS NULL
       JOIN execution_targets t ON t.id = l.execution_target_id AND t.workspace_id = l.workspace_id
        AND t.type = 'local' AND t.deleted_at IS NULL
      WHERE l.workspace_id = ? AND l.owner_workspace_user_id = ?
        AND s.project_id = ? AND s.mission_id = ? AND l.kind = ?
      ORDER BY l.captured_at DESC, l.id DESC`,
    [workspaceId, ownerWorkspaceUserId, projectId, missionId, KIND]
  );
  const byObjective = new Map<string, MissionConversationLinkDto[]>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isCodexLocalThreadUrl(row.url)) continue;
    const key = JSON.stringify([row.objective_id, row.execution_target_id, row.url]);
    if (seen.has(key)) continue;
    seen.add(key);
    const links = byObjective.get(row.objective_id) ?? [];
    links.push({
      id: row.id,
      provider: 'codex',
      kind: KIND,
      url: row.url,
      capturedAt: row.captured_at,
      executionTargetId: row.execution_target_id
    });
    byObjective.set(row.objective_id, links);
  }
  return Object.fromEntries(byObjective);
}
