import { PERMISSIONS } from '@overlord/auth';
import type { RequestCoordination } from '@overlord/contract';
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
  constructor(code: string, status = 409, message = code.replaceAll('_', ' ')) {
    super(message, code, status);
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

type CoordinatorOptions = {
  sessionKey?: string;
  notifications: { questions: boolean; completion?: boolean };
};

/** Resolve a live session owned by the caller in the launch mission. */
export async function findLaunchInitiatingSession(
  ctx: ServiceContext,
  missionId: string,
  sessionKey: string,
  lockSession = false
) {
  return ctx.db.get<{
    id: string;
    agent_identifier: string;
    external_session_id: string | null;
  }>(
    `SELECT id, agent_identifier, external_session_id FROM agent_sessions
      WHERE session_key_hash = ? AND workspace_id = ? AND mission_id = ?
      AND created_by_workspace_user_id = ? AND ended_at IS NULL AND deleted_at IS NULL${lockSession ? lock(ctx) : ''}`,
    [hashSessionKey(sessionKey), ctx.workspace.id, missionId, ctx.actorWorkspaceUserId]
  );
}

export async function openOrchestration(
  ctx: ServiceContext,
  missionId: string,
  input: CoordinatorOptions & { operationId: string }
) {
  const profile = await principal(ctx, missionId);
  assertCoordinationEnabled();
  let originId: string | null = null;
  let cloudConversation = null;
  if (input.sessionKey !== undefined) {
    const origin = await findLaunchInitiatingSession(ctx, missionId, input.sessionKey, true);
    if (!origin) throw new CoordinationError('not_found', 404);
    originId = origin.id;
    if (
      ['claude', 'claude-code'].includes(origin.agent_identifier) &&
      isClaudeCloudConversation(origin.external_session_id)
    )
      cloudConversation = origin.external_session_id;
  }
  const scope = [ctx.workspace.id, ctx.actorWorkspaceUserId, missionId, input.operationId];
  const { questions, completion } = input.notifications;
  const notifications = { questions, completion: completion ?? originId !== null };
  const digestFor = (enabled: boolean) =>
    hashSessionKey(JSON.stringify([originId, questions, enabled]));
  const digest = digestFor(notifications.completion);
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
      JSON.stringify(notifications),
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
  // Earlier opens normalized omission to false. Never change a stored preference on replay.
  if (
    row.input_digest !== digest &&
    !(completion === undefined && row.input_digest === digestFor(false))
  )
    throw new CoordinationError('operation_conflict');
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

/** Reserved prefix of launch-opened operation ids; `open-orchestration` refuses the colon. */
const LAUNCH_OPERATION_PREFIX = 'launch:';

export type LaunchCoordinator = {
  orchestrationId: string;
  /** Absent when a replay finds the key already in use: the caller holds it. */
  coordinatorKey?: string;
};

/**
 * Coordinator for an agent launch sent without a key (ADR 0186). Always the
 * launch's own: a stored key is only a digest, and another open coordinator of
 * this member may belong to another conversation, so neither can be handed out.
 * The launch operation id makes a retry find the same coordinator; its key
 * rotates only while nobody has used it. Call inside a transaction.
 */
export async function openLaunchCoordinator(
  ctx: ServiceContext,
  missionId: string,
  launchOperationId: string | undefined,
  options: CoordinatorOptions
): Promise<LaunchCoordinator> {
  const open = async (operationId: string) => {
    const { orchestrationId, coordinatorKey } = await openOrchestration(ctx, missionId, {
      operationId,
      ...options
    });
    return { orchestrationId, coordinatorKey };
  };
  const operationId = LAUNCH_OPERATION_PREFIX + (launchOperationId ?? newId());
  try {
    return await open(operationId);
  } catch (error) {
    if (!(error instanceof CoordinationError)) throw error;
    if (error.code === 'owner_reissue_required') {
      const row = await ctx.db.get<{ id: string }>(
        `SELECT id FROM orchestrations WHERE workspace_id = ? AND owner_id = ?
         AND mission_id = ? AND operation_id = ?`,
        [ctx.workspace.id, ctx.actorWorkspaceUserId, missionId, operationId]
      );
      return { orchestrationId: row!.id };
    }
    // The earlier coordinator is over. New requests need a live one.
    if (error.code === 'orchestration_closed' || error.code === 'orchestration_revoked')
      return open(`${operationId}:${newId()}`);
    throw error;
  }
}

/** Removes a launch-opened coordinator that no request joined and nobody used. */
export async function discardUnusedLaunchCoordinator(ctx: ServiceContext, orchestrationId: string) {
  await ctx.db.run(
    `DELETE FROM orchestrations WHERE id = ? AND workspace_id = ? AND owner_id = ?
      AND first_used_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM execution_requests r WHERE r.orchestration_id = orchestrations.id)`,
    [orchestrationId, ctx.workspace.id, ctx.actorWorkspaceUserId]
  );
}

/**
 * Rechecks and locks a launch-opened coordinator inside one launch transaction.
 * It does not count as a key use, so a lost launch response stays recoverable.
 */
export async function lockLaunchCoordinator(
  ctx: ServiceContext,
  missionId: string,
  orchestrationId: string
) {
  const profile = await principal(ctx, missionId);
  const row = await ctx.db.get<Row>(
    `SELECT * FROM orchestrations WHERE id = ? AND workspace_id = ? AND owner_id = ?
    AND mission_id = ? AND profile_id = ?${lock(ctx)}`,
    [orchestrationId, ctx.workspace.id, ctx.actorWorkspaceUserId, missionId, profile]
  );
  if (!row) throw new CoordinationError('not_found', 404);
  checkState(row);
}

export type { RequestCoordination };

export function requestCoordination(
  ctx: ServiceContext,
  row: {
    orchestration_id: string | null;
    owner_id: string | null;
    closed_at: string | null;
    revoked_at: string | null;
  }
): RequestCoordination {
  const own = row.orchestration_id !== null && row.owner_id === ctx.actorWorkspaceUserId;
  return {
    coordinated: row.orchestration_id !== null,
    orchestrationId: own ? row.orchestration_id : null,
    state: !own ? null : row.revoked_at ? 'revoked' : row.closed_at ? 'closed' : 'open'
  };
}

export async function readRequestCoordination(ctx: ServiceContext, requestId: string) {
  const row = await ctx.db.get<Parameters<typeof requestCoordination>[1]>(
    `SELECT r.orchestration_id, o.owner_id, o.closed_at, o.revoked_at
     FROM execution_requests r LEFT JOIN orchestrations o ON o.id = r.orchestration_id
     WHERE r.id = ? AND r.workspace_id = ?`,
    [requestId, ctx.workspace.id]
  );
  return requestCoordination(
    ctx,
    row ?? { orchestration_id: null, owner_id: null, closed_at: null, revoked_at: null }
  );
}

export type AdoptionRefusal =
  | 'other_coordinator'
  | 'not_request_owner'
  | 'human_launch'
  | 'request_dead'
  | 'request_expired';

/**
 * Links an active, uncoordinated agent launch to a coordinator (ADR 0186). The
 * caller holds the mission, the objective and the coordinator locks and has
 * checked the key. Mail requires requester, worker and owner to be one member,
 * so another member's request is refused. An attached worker becomes the first
 * mailbox holder at once; otherwise its attach binds it as for any launch.
 */
export async function adoptExecutionRequest(
  ctx: ServiceContext,
  scope: { missionId: string; objectiveId: string; requestId: string; orchestrationId: string }
): Promise<{ adopted: true; workerEnded: boolean } | { adopted: false; refusal: AdoptionRefusal }> {
  const { db } = ctx;
  const refuse = (refusal: AdoptionRefusal) => ({ adopted: false as const, refusal });
  const request = await db.get<{
    orchestration_id: string | null;
    requested_by_workspace_user_id: string | null;
    requested_source: string;
    status: string;
    delegation_expires_at: string | null;
    launched_session_id: string | null;
  }>(
    `SELECT orchestration_id, requested_by_workspace_user_id, requested_source, status,
      delegation_expires_at, launched_session_id
     FROM execution_requests
     WHERE id = ? AND workspace_id = ? AND mission_id = ? AND objective_id = ?
       AND deleted_at IS NULL${lock(ctx)}`,
    [scope.requestId, ctx.workspace.id, scope.missionId, scope.objectiveId]
  );
  if (!request) return refuse('request_dead');
  if (request.orchestration_id) return refuse('other_coordinator');
  if (request.requested_by_workspace_user_id !== ctx.actorWorkspaceUserId)
    return refuse('not_request_owner');
  if (request.requested_source !== 'agent') return refuse('human_launch');
  if (
    request.status === 'delegated' &&
    request.delegation_expires_at &&
    Date.parse(toIsoOrNull(request.delegation_expires_at)!) <= Date.now()
  )
    return refuse('request_expired');
  // Read after the request lock, so a concurrent attach has committed its link.
  // A request stays `launched` after delivery; the session and objective tell.
  const run = await db.get<{
    objective_state: string;
    session_id: string | null;
    ended_at: string | null;
    delivery_state: string | null;
    created_by_workspace_user_id: string | null;
  }>(
    `SELECT o.state AS objective_state, s.id AS session_id, s.ended_at, s.delivery_state,
      s.created_by_workspace_user_id
     FROM objectives o LEFT JOIN agent_sessions s ON s.id = ? AND s.workspace_id = o.workspace_id
       AND s.mission_id = o.mission_id AND s.objective_id = o.id AND s.deleted_at IS NULL
     WHERE o.id = ? AND o.workspace_id = ?`,
    [request.launched_session_id, scope.objectiveId, ctx.workspace.id]
  );
  if (!run || run.objective_state === 'complete' || run.delivery_state === 'delivered')
    return refuse('request_dead');
  const holder =
    run.session_id && !run.ended_at && run.created_by_workspace_user_id === ctx.actorWorkspaceUserId
      ? run.session_id
      : null;
  await db.run(
    `UPDATE execution_requests SET orchestration_id = ?, mailbox_session_id = ?,
      mailbox_generation = ? WHERE id = ?`,
    [scope.orchestrationId, holder, holder ? 1 : null, scope.requestId]
  );
  if (holder)
    await db.run('UPDATE agent_sessions SET execution_request_id = ? WHERE id = ?', [
      scope.requestId,
      holder
    ]);
  return { adopted: true, workerEnded: request.launched_session_id !== null && !holder };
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
