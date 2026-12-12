import { resolveMissionId, resolveObjectiveRef, type ServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import { listObjectives } from './missions.js';
import { hashSessionKey } from './util.js';

/**
 * Which tool vocabulary protocol guidance is written in (plan coo:1294 D7). A
 * caller on MCP has Overlord tools and payload fields, not `ovld` commands and
 * flags, so it must never be told to run a CLI command it does not have.
 */
export type InstructionStyle = 'cli' | 'mcp';

export function instructionStyleFor(connectionMethod: string | null | undefined): InstructionStyle {
  return connectionMethod === 'mcp' ? 'mcp' : 'cli';
}

export function followUpRecoveryInstruction({
  style,
  missionDisplayId,
  objectiveDisplayId
}: {
  style: InstructionStyle;
  missionDisplayId: string;
  objectiveDisplayId: string;
}): string {
  if (style === 'mcp') {
    return 'If the user asks for more work on this objective, ask them to start follow-up work from Overlord.';
  }
  return `If the user asks for more work on this objective, first run \`ovld protocol resume-follow-up --mission-id ${missionDisplayId} --objective-id ${objectiveDisplayId} --summary "<what you will do>"\`, use the session key it returns, and deliver again when done.`;
}

export type SessionRow = {
  id: string;
  mission_id: string;
  objective_id: string;
  phase: string;
  delivery_state: string;
  ended_at: string | null;
  external_session_id: string | null;
  connection_method: string | null;
};

export type SessionKeyRow = SessionRow & {
  project_id: string;
  model_identifier: string | null;
};

export function invalidSessionError(message = 'Invalid or expired session key'): ServiceError {
  return new ServiceError(message, 'invalid_session', 401);
}

/**
 * The session behind a session key, with no checks, for callers whose answer to
 * a missing or ended session is not a plain refusal. Everyone else uses
 * `resolveSessionByKey`.
 */
export async function findSessionByKey(
  ctx: ServiceContext,
  sessionKey: string,
  { includeEnded = false }: { includeEnded?: boolean } = {}
): Promise<SessionKeyRow | undefined> {
  const endedFilter = includeEnded ? '' : 'AND ended_at IS NULL';
  return ctx.db.get<SessionKeyRow>(
    `SELECT id, mission_id, objective_id, project_id, phase, delivery_state, ended_at,
            external_session_id, connection_method, model_identifier
       FROM agent_sessions
      WHERE workspace_id = ? AND session_key_hash = ? AND deleted_at IS NULL ${endedFilter}
      ORDER BY started_at DESC LIMIT 1`,
    [ctx.workspace.id, hashSessionKey(sessionKey)]
  );
}

/** Resolved without mission scope, so another mission's objective reads as a mismatch. */
async function namesObjective(
  ctx: ServiceContext,
  objectiveRef: string,
  objectiveId: string
): Promise<boolean> {
  try {
    return (await resolveObjectiveRef({ ctx, ref: objectiveRef })).id === objectiveId;
  } catch (error) {
    if (error instanceof ServiceError && error.code === 'objective_not_found') return false;
    throw error;
  }
}

/**
 * The follow-up recovery guidance for a key whose session ended at delivery, or
 * null when it does not apply: the request names another mission or objective,
 * the caller cannot reach the mission, or the objective is no longer complete.
 */
async function endedAtDeliveryGuidance(
  ctx: ServiceContext,
  session: SessionKeyRow,
  {
    missionId,
    objectiveId,
    connectionMethod
  }: { missionId?: string | null; objectiveId?: string | null; connectionMethod?: string | null }
): Promise<string | null> {
  if (!session.ended_at || session.delivery_state !== 'delivered') return null;
  let mission: Awaited<ReturnType<typeof resolveMissionId>>;
  try {
    mission = await resolveMissionId(ctx, missionId || session.mission_id);
    if (mission.id !== session.mission_id) return null;
    if (objectiveId && !(await namesObjective(ctx, objectiveId, session.objective_id))) return null;
  } catch (error) {
    // A bad reference must not turn a dead key into a different refusal.
    if (error instanceof ServiceError) return null;
    throw error;
  }
  const objective = (await listObjectives({ ctx, missionId: mission.id })).find(
    candidate => candidate.id === session.objective_id
  );
  if (objective?.state !== 'complete') return null;
  return `This protocol session ended at delivery. ${followUpRecoveryInstruction({
    style: instructionStyleFor(connectionMethod ?? session.connection_method),
    missionDisplayId: mission.displayId,
    objectiveDisplayId: objective.displayId
  })}`;
}

/**
 * The one session-key check (contract/protocol.md): the key names a session
 * that is live, or may have ended (`includeEnded`), and any mission or
 * objective reference the caller sent names the session's own. A live-only
 * lookup of a key that ended at delivery answers with the recovery guidance.
 */
export async function resolveSessionByKey(
  ctx: ServiceContext,
  sessionKey: string,
  {
    includeEnded = false,
    missionId,
    objectiveId,
    connectionMethod,
    missionMismatchMessage = 'Session key does not match mission'
  }: {
    includeEnded?: boolean;
    missionId?: string | null;
    objectiveId?: string | null;
    /** Overrides the session's stored connection method for the guidance wording. */
    connectionMethod?: string | null;
    missionMismatchMessage?: string;
  } = {}
): Promise<SessionKeyRow> {
  const session = await findSessionByKey(ctx, sessionKey, { includeEnded: true });
  if (!session || (!includeEnded && session.ended_at)) {
    const guidance = session
      ? await endedAtDeliveryGuidance(ctx, session, { missionId, objectiveId, connectionMethod })
      : null;
    throw invalidSessionError(guidance ?? undefined);
  }
  if (missionId && (await resolveMissionId(ctx, missionId)).id !== session.mission_id) {
    throw invalidSessionError(missionMismatchMessage);
  }
  if (objectiveId && !(await namesObjective(ctx, objectiveId, session.objective_id))) {
    throw invalidSessionError('Objective does not match session');
  }
  return session;
}
