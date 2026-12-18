import type { DatabaseClient } from '@overlord/database';
import { createHash } from 'node:crypto';

import { providerSessionFromMetadata } from './latch-launch.ts';

export type LiveRoute = {
  sessionId: string;
  generation: number;
  workerId?: string;
  targetId: string;
  connector: 'claude' | 'codex';
  providerSessionId?: string;
  registration?: string;
};

// Pin the destination at enqueue. Reconstruct it at dispatch, claim and send.
// A successor never inherits the preceding conversation's queued alert.
export async function liveRoute(
  db: DatabaseClient,
  workspace: string,
  id: string,
  workerId?: string
): Promise<LiveRoute | null> {
  const row = await db.get<{
    id: string;
    generation: number;
    agent_identifier: string;
    session_key_hash: string;
    claimed: string | null;
    target: string | null;
    launch: string | null;
    metadata_json: string;
  }>(
    `SELECT s.id,s.agent_identifier,s.session_key_hash,s.metadata_json,
    ${workerId ? 'r.mailbox_generation' : 'o.generation'} AS generation,
    l.claimed_by_execution_target_id AS claimed,l.metadata_json AS launch, COALESCE(l.claimed_by_execution_target_id,l.execution_target_id,c.execution_target_id) AS target
    FROM orchestrations o
    ${workerId ? 'JOIN execution_requests r ON r.orchestration_id=o.id AND r.workspace_id=o.workspace_id AND r.mission_id=o.mission_id AND r.requested_by_workspace_user_id=o.owner_id AND r.id=? AND r.deleted_at IS NULL AND r.mailbox_completed_at IS NULL' : ''}
    JOIN agent_sessions s ON s.id=${workerId ? 'r.mailbox_session_id' : 'o.origin_session_id'}
      AND s.workspace_id=o.workspace_id AND s.mission_id=o.mission_id AND s.created_by_workspace_user_id=o.owner_id
      AND s.ended_at IS NULL AND s.deleted_at IS NULL
    JOIN objectives obj ON obj.id=s.objective_id AND obj.workspace_id=o.workspace_id AND obj.deleted_at IS NULL
    LEFT JOIN execution_requests l ON l.launched_session_id=s.id AND l.workspace_id=s.workspace_id AND l.mission_id=o.mission_id AND l.requested_by_workspace_user_id=o.owner_id AND l.deleted_at IS NULL
    LEFT JOIN agent_session_channels c ON c.session_id=s.id AND c.workspace_id=s.workspace_id
    WHERE o.id=? AND o.workspace_id=? AND o.revoked_at IS NULL AND o.closed_at IS NULL
      AND COALESCE(c.adapter_key,'') <> 'codex-app-server'
      ${workerId ? '' : 'AND o.claude_cloud_conversation IS NULL'}
    ORDER BY l.created_at DESC LIMIT 1`,
    [...(workerId ? [workerId] : []), id, workspace]
  );
  if (!row) return null;
  const connector = row.agent_identifier === 'claude-code' ? 'claude' : row.agent_identifier;
  if (connector !== 'codex' && connector !== 'claude') return null;
  const provider = providerSessionFromMetadata(row.launch ? JSON.parse(row.launch) : {});
  const targetId =
    row.target ?? provider?.executionTargetId ?? JSON.parse(row.metadata_json).wakeTarget;
  if (!targetId || typeof targetId !== 'string') return null;
  if (
    provider &&
    (provider.endedAt ||
      provider.endRequestedAt ||
      (provider.agentSessionId && provider.agentSessionId !== row.id) ||
      (provider.executionTargetId && provider.executionTargetId !== targetId))
  )
    return null;
  const route = {
    sessionId: row.id,
    generation: row.generation,
    ...(workerId ? { workerId } : {}),
    targetId,
    connector
  } as LiveRoute;
  if (provider && row.claimed === targetId && provider.agentSessionId === row.id)
    route.providerSessionId = provider.providerSessionId;
  else
    route.registration = createHash('sha256')
      .update('latch-wake:' + row.session_key_hash)
      .digest('hex');
  return route;
}
