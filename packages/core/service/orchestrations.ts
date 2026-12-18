import { PERMISSIONS } from '@overlord/auth';
import { randomBytes, timingSafeEqual } from 'node:crypto';

import { workspaceActorHasPermission } from './actor-permissions.js';
import { isClaudeCloudConversation } from './claude-cloud-wake-policy.js';
import type { ServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import { hashSessionKey, newId, nowIso, toIsoOrNull } from './util.js';

type Row = {
  id: string;
  generation: number;
  key_hash: string;
  input_digest: string;
  first_used_at: string | null;
  reissued_at: string | null;
  closed_at: string | null;
  revoked_at: string | null;
};

export class CoordinationError extends ServiceError {
  constructor(code: string, status = 409) {
    super(code.replaceAll('_', ' '), code, status);
  }
}

/**
 * Operator off switch (ADR 0179). `OVERLORD_COORDINATION_DISABLED=true` (or `1`)
 * refuses new coordination: opening an orchestration, coordinated launches and
 * new mailbox sends. Reads, acknowledgements, close, owner inspection, revoke,
 * escalation and ordinary worker execution keep working.
 */
export function coordinationDisabled() {
  const value = process.env.OVERLORD_COORDINATION_DISABLED?.trim().toLowerCase();
  return value === 'true' || value === '1';
}

export function assertCoordinationEnabled() {
  if (coordinationDisabled()) throw new CoordinationError('coordination_disabled', 503);
}

// All callers hold a transaction and have checked launch authority. Serialize
// against mission deletion and keep the launch lock order (ADR 0175).
async function principal(ctx: ServiceContext, missionId: string) {
  const member = await ctx.db.get<{ profile_id: string }>(
    `SELECT u.profile_id FROM workspace_users u JOIN missions m ON m.workspace_id = u.workspace_id
      JOIN workspaces w ON w.id = u.workspace_id AND w.deleted_at IS NULL
      JOIN projects p ON p.id = m.project_id AND p.workspace_id = m.workspace_id
     WHERE u.id = ? AND u.workspace_id = ? AND u.status = 'active' AND u.deleted_at IS NULL
       AND m.id = ? AND m.deleted_at IS NULL AND p.deleted_at IS NULL
       ${ctx.db.dialect === 'postgres' ? 'FOR SHARE OF m, u' : ''}`,
    [ctx.actorWorkspaceUserId, ctx.workspace.id, missionId]
  );
  if (
    !member ||
    Array.isArray(ctx.allowedProjectIds) ||
    !(await workspaceActorHasPermission(ctx, ctx, PERMISSIONS.EXECUTION_REQUEST_CREATE))
  )
    throw new CoordinationError('permission_denied', 403);
  return member.profile_id;
}

function lock(ctx: ServiceContext) {
  return ctx.db.dialect === 'postgres' ? ' FOR UPDATE' : '';
}

function checkState(row: Row, allowClosed = false) {
  if (row.revoked_at) throw new CoordinationError('orchestration_revoked', 403);
  if (!allowClosed && row.closed_at) throw new CoordinationError('orchestration_closed');
}

function issue(orchestrationId: string, generation: number) {
  return {
    orchestrationId,
    generation,
    coordinatorKey: 'coord_' + randomBytes(32).toString('base64url'),
    capabilities: ['polling']
  };
}

async function rotate(ctx: ServiceContext, row: Row, owner: boolean) {
  const next = issue(row.id, row.generation + 1);
  await ctx.db.run(
    `UPDATE orchestrations SET generation = ?, key_hash = ?, first_used_at = NULL,
    reissued_at = ? WHERE id = ?`,
    [next.generation, hashSessionKey(next.coordinatorKey), owner ? nowIso() : null, row.id]
  );
  return next;
}

export async function openOrchestration(
  ctx: ServiceContext,
  missionId: string,
  input: {
    operationId: string;
    sessionKey?: string;
    notifications: { questions: boolean; completion: boolean };
  }
) {
  const profile = await principal(ctx, missionId);
  assertCoordinationEnabled();
  let originId = null;
  let cloudConversation = null;
  if (input.sessionKey !== undefined) {
    const origin = await ctx.db.get<{
      id: string;
      agent_identifier: string;
      external_session_id: string | null;
    }>(
      `SELECT id, agent_identifier, external_session_id FROM agent_sessions
      WHERE session_key_hash = ? AND workspace_id = ? AND mission_id = ?
      AND created_by_workspace_user_id = ? AND ended_at IS NULL AND deleted_at IS NULL${lock(ctx)}`,
      [hashSessionKey(input.sessionKey), ctx.workspace.id, missionId, ctx.actorWorkspaceUserId]
    );
    if (!origin) throw new CoordinationError('not_found', 404);
    originId = origin.id;
    if (
      ['claude', 'claude-code'].includes(origin.agent_identifier) &&
      isClaudeCloudConversation(origin.external_session_id)
    )
      cloudConversation = origin.external_session_id;
  }
  const scope = [ctx.workspace.id, ctx.actorWorkspaceUserId, missionId, input.operationId];
  const digest = hashSessionKey(
    JSON.stringify([originId, input.notifications.questions, input.notifications.completion])
  );
  const first = issue(newId(), 1);
  const inserted = await ctx.db.run(
    `INSERT INTO orchestrations
    (workspace_id,owner_id,mission_id,operation_id,id,profile_id,origin_session_id,input_digest,notifications_json,key_hash,generation,created_at,claude_cloud_conversation)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?) ON CONFLICT (workspace_id,owner_id,mission_id,operation_id) DO NOTHING`,
    [
      ...scope,
      first.orchestrationId,
      profile,
      originId,
      digest,
      JSON.stringify(input.notifications),
      hashSessionKey(first.coordinatorKey),
      nowIso(),
      cloudConversation
    ]
  );
  if (inserted.changes) return first;
  const row = await ctx.db.get<Row>(
    `SELECT * FROM orchestrations WHERE workspace_id = ? AND owner_id = ?
    AND mission_id = ? AND operation_id = ? AND profile_id = ?${lock(ctx)}`,
    [...scope, profile]
  );
  if (!row) throw new CoordinationError('not_found', 404);
  checkState(row);
  if (row.input_digest !== digest) throw new CoordinationError('operation_conflict');
  if (row.first_used_at || row.reissued_at) throw new CoordinationError('owner_reissue_required');
  return rotate(ctx, row, false);
}

export async function authorizeCoordinator(
  ctx: ServiceContext,
  missionId: string,
  key: string,
  close = false,
  allowClosed = close
) {
  const profile = await principal(ctx, missionId);
  const digest = hashSessionKey(key);
  const row = await ctx.db.get<Row>(
    `SELECT * FROM orchestrations WHERE workspace_id = ? AND owner_id = ?
    AND mission_id = ? AND profile_id = ? AND key_hash = ?${lock(ctx)}`,
    [ctx.workspace.id, ctx.actorWorkspaceUserId, missionId, profile, digest]
  );
  if (
    !row ||
    !/^coord_[\w-]{43}$/.test(key) ||
    !timingSafeEqual(Buffer.from(row.key_hash), Buffer.from(digest))
  )
    throw new CoordinationError('invalid_key', 401);
  checkState(row, allowClosed);
  const now = nowIso();
  await ctx.db.run(
    `UPDATE orchestrations SET first_used_at = COALESCE(first_used_at, ?), last_used_at = ?,
    closed_at = COALESCE(closed_at, ?) WHERE id = ?`,
    [now, now, close ? now : null, row.id]
  );
  return { orchestrationId: row.id, closedAt: toIsoOrNull(row.closed_at) ?? (close ? now : null) };
}

export async function ownerAction(
  ctx: ServiceContext,
  missionId: string,
  orchestrationId: string,
  action: { kind: 'revoke' } | { kind: 'reissue'; generation: number }
) {
  if (ctx.source !== 'webapp' || ctx.actorTokenId)
    throw new CoordinationError('permission_denied', 403);
  const profile = await principal(ctx, missionId);
  const row = await ctx.db.get<Row>(
    `SELECT * FROM orchestrations WHERE workspace_id = ? AND owner_id = ?
    AND mission_id = ? AND profile_id = ? AND id = ?${lock(ctx)}`,
    [ctx.workspace.id, ctx.actorWorkspaceUserId, missionId, profile, orchestrationId]
  );
  if (!row) throw new CoordinationError('not_found', 404);
  if (action.kind === 'revoke') {
    const revokedAt = toIsoOrNull(row.revoked_at) ?? nowIso();
    if (!row.revoked_at)
      await ctx.db.run(
        `UPDATE orchestrations SET revoked_at = ?, claude_cloud_conversation = NULL,
        claude_wake_account = NULL, claude_wake_target_id = NULL WHERE id = ?`,
        [revokedAt, row.id]
      );
    return { orchestrationId, revokedAt };
  }
  checkState(row);
  if (row.generation !== action.generation) throw new CoordinationError('stale_generation');
  return rotate(ctx, row, true);
}
