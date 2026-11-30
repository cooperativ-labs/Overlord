import { PERMISSIONS } from '@overlord/auth';
import {
  type AgentSessionInputDto,
  type AgentSessionInputListResponse,
  type JsonValue,
  missionDisplayIdFromObjectiveRef
} from '@overlord/contract';
import express, { type Request, type RequestHandler, type Response, Router } from 'express';

import {
  type AgentSessionChannelState,
  type AgentSessionInputRow,
  describeDeliveryOutcome,
  listSessionInputs
} from '../packages/core/service/agent-session/index.ts';
import { LIVE_CHANNEL_STATES } from '../packages/core/service/agent-session/request-delivery.ts';
import {
  type ResolvedObjectiveRef,
  resolveObjectiveRef,
  type ServiceContext
} from '../packages/core/service/context.ts';
import { ServiceError } from '../packages/core/service/errors.ts';

import { queryString } from './http/query.ts';
import { deferMalformedBody } from './http/request-validation.ts';
import { asyncRoute } from './http/route-handler.ts';
import { buildWebappServiceContextForWorkspace, requireDatabaseClient } from './db.ts';
import { requireMissionPermission } from './rbac.ts';
import { callerWorkspaceMemberships } from './repository.ts';

/**
 * Agent-session route plumbing: the human session-input reader, the route prefixes and the
 * shared helpers the sibling routers use. The adapter family lives in
 * `agent-session-channel-routes.ts` and the human request inbox in `agent-request-routes.ts`.
 */

/**
 * Resolve a mission-scoped session read: find the mission (UUID or display id) through
 * `requireMissionPermission`, authorize `session:read` in the mission's own workspace, and
 * resolve the optional objective inside that mission. The mission and objective readers
 * share this so they keep the sanctioned resolver's lookup boundary, project-scope
 * predicate and ambiguity rule. Every miss is 404 `mission_not_found`.
 */
export async function requireSessionReadMissionScope(
  client: ReturnType<typeof requireDatabaseClient>,
  missionRef: string,
  objectiveRef: string | null
): Promise<{ ctx: ServiceContext; missionId: string; objective: ResolvedObjectiveRef | null }> {
  const scope = await requireMissionPermission({
    missionRef,
    permission: PERMISSIONS.SESSION_READ,
    db: client,
    notFoundCode: 'mission_not_found'
  });
  const ctx = await buildWebappServiceContextForWorkspace(
    scope.workspaceId,
    client,
    scope.workspaceUserId
  );
  const objective = objectiveRef
    ? await resolveObjectiveRef({ ctx, ref: objectiveRef, missionId: scope.missionId })
    : null;
  return { ctx, missionId: scope.missionId, objective };
}

/**
 * Every error, `ServiceError` included, is forwarded to the app's error handler
 * so this surface renders the same envelope (including `details`) as every other
 * route.
 */
export function handle<R extends Request = Request>(
  fn: (req: R, res: Response) => Promise<unknown>
): RequestHandler {
  return asyncRoute(async (req, res) => {
    const payload = await fn(req as R, res);
    if (!res.headersSent) res.json(payload ?? { ok: true });
  });
}

function inputDto(input: AgentSessionInputRow): AgentSessionInputDto {
  return {
    id: input.id,
    channelId: input.channel_id,
    missionId: input.mission_id,
    objectiveId: input.objective_id,
    sessionId: input.session_id,
    kind: input.kind,
    body: input.body,
    status: input.status,
    deliveryOutcome: input.delivery_outcome,
    /** Honest UI label — Cursor turn-boundary must read "Queued (turn boundary)". */
    deliveryLabel: describeDeliveryOutcome({
      status: input.status,
      deliveryOutcome: input.delivery_outcome
    }),
    attemptCount: input.attempt_count,
    lastErrorCode: input.last_error_code,
    emittedAt: input.emitted_at,
    acknowledgedAt: input.acknowledged_at,
    createdAt: input.created_at,
    revision: input.revision
  };
}

/**
 * Human session-input surface: enqueue, list, and cancel follow-up instructions.
 *
 * Mounted behind ordinary API authentication. A channel credential cannot reach these
 * routes, and a human token cannot claim or emit on the adapter family — the same
 * separation Phase 2 established for requests.
 */
export function createAgentSessionInputHumanRouter(): Router {
  const router = Router();
  router.use(deferMalformedBody(express.json({ limit: '64kb' })));

  router.get(
    '/',
    handle(async req => {
      const objectiveRef = queryString(req, 'objectiveId', { trim: false, first: false });
      const missionId =
        queryString(req, 'missionId', { trim: false, first: false }) ??
        missionDisplayIdFromObjectiveRef(objectiveRef);
      if (!missionId) {
        throw new ServiceError(
          objectiveRef
            ? 'missionId is required when objectiveId is an objective UUID'
            : 'missionId or an objective display id is required',
          'invalid_input',
          400
        );
      }
      const client = requireDatabaseClient();
      // A caller with no memberships at all sees an empty list rather than a 404.
      if ((await callerWorkspaceMemberships(client)).length === 0) return { inputs: [] };
      const scope = await requireSessionReadMissionScope(client, missionId, objectiveRef);
      const { ctx, objective } = scope;
      const inputs = (
        await listSessionInputs({
          ctx,
          missionId: scope.missionId,
          objectiveId: objective?.id ?? null
        })
      ).filter(input => input.status !== 'queued' && input.status !== 'leased');
      // The most recent channel, live or not. A client gates its controls on this snapshot,
      // so it needs to see an `ended`/`lost` channel too — a UI that only ever hears about
      // live channels has no way to stop offering controls once the session is gone.
      const channel = await client.get<{
        id: string;
        state: AgentSessionChannelState;
        agent_identifier: string | null;
        adapter_key: string | null;
        capabilities_json: string;
        last_heartbeat_at: string | null;
        ended_at: string | null;
        end_reason: string | null;
      }>(
        `SELECT id, state, agent_identifier, adapter_key, capabilities_json,
                last_heartbeat_at, ended_at, end_reason
           FROM agent_session_channels
           WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL
             ${objective ? 'AND objective_id = ?' : ''}
           ORDER BY created_at DESC LIMIT 1`,
        [scope.missionId, ctx.workspace.id, ...(objective ? [objective.id] : [])]
      );
      const isLive =
        channel !== undefined && channel !== null && LIVE_CHANNEL_STATES.has(channel.state);
      const response: AgentSessionInputListResponse = {
        // Retained for existing callers: the id only when the channel can still be addressed.
        liveChannelId: isLive ? channel!.id : null,
        // The effective capability snapshot clients must gate on. No credential, credential
        // prefix, lease, or native session id is projected here.
        liveChannel: channel
          ? {
              id: channel.id,
              state: channel.state,
              agentIdentifier: channel.agent_identifier,
              adapterKey: channel.adapter_key,
              capabilities: JSON.parse(channel.capabilities_json) as JsonValue,
              lastHeartbeatAt: channel.last_heartbeat_at,
              endedAt: channel.ended_at,
              endReason: channel.end_reason
            }
          : null,
        inputs: inputs.map(inputDto)
      };
      return response;
    })
  );

  router.post(
    '/',
    handle(async () => sessionControlsGone())
  );

  return router;
}

export const AGENT_SESSION_CHANNEL_ROUTE_PREFIX = '/api/agent-session-channels/v1';
export const AGENT_REQUEST_HUMAN_ROUTE_PREFIX = '/api/agent-requests';
export const AGENT_SESSION_INPUT_HUMAN_ROUTE_PREFIX = '/api/agent-session-inputs';

const OWN_JSON_BODY_PREFIXES = [
  AGENT_SESSION_CHANNEL_ROUTE_PREFIX,
  AGENT_REQUEST_HUMAN_ROUTE_PREFIX,
  AGENT_SESSION_INPUT_HUMAN_ROUTE_PREFIX
] as const;

/**
 * Whether a path belongs to an agent-session router. Those routers parse their own JSON bodies
 * under tighter limits (32–64 KiB) than the app-level 100 KB parser, so the app-level parser
 * must skip them: body-parser never re-parses a body, so parsing it first makes those limits
 * dead code.
 */
export function agentSessionRoutesOwnJsonBody(path: string): boolean {
  return OWN_JSON_BODY_PREFIXES.some(prefix => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * Prepare a session channel for a manual `ovld launch`.
 *
 * Launch no longer mints Agent Session Exchange credentials. The route stays so
 * older CLIs receive 410 instead of creating a live control surface.
 */
export async function prepareMissionSessionChannel(
  _missionRef: string,
  _body: unknown
): Promise<Record<string, unknown>> {
  sessionControlsGone();
}

export function sessionControlsGone(): never {
  throw new ServiceError(
    'There are no active session-input controls. Permission and question prompts remain with the native agent harness.',
    'session_controls_gone',
    410
  );
}
