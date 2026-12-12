import { PERMISSIONS } from '@overlord/auth';
import type { Request, RequestHandler, Response } from 'express';

import {
  type ResolvedObjectiveRef,
  resolveObjectiveRef,
  type ServiceContext
} from '../packages/core/service/context.ts';
import { ServiceError } from '../packages/core/service/errors.ts';

import { asyncRoute } from './http/route-handler.ts';
import { buildWebappServiceContextForWorkspace, requireDatabaseClient } from './db.ts';
import { requireMissionPermission } from './rbac.ts';

/**
 * Agent-session route prefixes and shared helpers. The adapter family lives in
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

export const AGENT_SESSION_CHANNEL_ROUTE_PREFIX = '/api/agent-session-channels/v1';
export const AGENT_REQUEST_HUMAN_ROUTE_PREFIX = '/api/agent-requests';
const OWN_JSON_BODY_PREFIXES = [
  AGENT_SESSION_CHANNEL_ROUTE_PREFIX,
  AGENT_REQUEST_HUMAN_ROUTE_PREFIX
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

export function sessionControlsGone(): never {
  throw new ServiceError(
    'There are no active controls for this operation. Permission and question prompts remain with the native agent harness.',
    'session_controls_gone',
    410
  );
}
