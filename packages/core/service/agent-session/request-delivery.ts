import type { AgentRequestDeliveryDto } from '@overlord/contract';

import type { ServiceContext } from '../context.js';
import { resolveLatchSessionForAgentSession } from '../latch-provider-session.js';
import { getProjectExecutionTargetSelection } from '../project-execution-target.js';

import {
  type AnswerDeliveryStage,
  answerOperationId,
  readAnswerDelivery
} from './answer-delivery.js';
import { CONTROL_PLANE_LAUNCH_KIND } from './launch-channels.js';
import { type AgentRequestRow, APPLICATION_STATES } from './requests.js';

type AnswerRoute =
  | {
      ok: true;
      latch: NonNullable<Awaited<ReturnType<typeof resolveLatchSessionForAgentSession>>>;
      target: Awaited<
        ReturnType<typeof getProjectExecutionTargetSelection>
      >['eligibleTargets'][number];
    }
  | {
      ok: false;
      reason: 'no_latch_session' | 'latch_session_exited' | 'target_offline';
      sessionState: string | null;
    };

/**
 * Where an answer for this request would go right now: the Latch session recorded for the
 * agent session that asked, on a reachable execution target. `exited` is a confirmed end
 * (ADR 0064) and never receives an answer. `lost` is only missing contact, so it is still
 * routable when its target is reachable: Latch then gives the definitive answer.
 */
export async function answerRoute(
  ctx: ServiceContext,
  request: AgentRequestRow
): Promise<AnswerRoute> {
  if (!request.session_id || !request.project_id) {
    return { ok: false, reason: 'no_latch_session', sessionState: null };
  }
  const latch = await resolveLatchSessionForAgentSession({ ctx, sessionId: request.session_id });
  if (!latch) return { ok: false, reason: 'no_latch_session', sessionState: null };
  if (['exited', 'unavailable'].includes(latch.lastObservedState)) {
    return { ok: false, reason: 'latch_session_exited', sessionState: latch.lastObservedState };
  }
  const selection = await getProjectExecutionTargetSelection({
    ctx,
    projectId: request.project_id
  });
  const target = selection.eligibleTargets.find(
    candidate => candidate.executionTargetId === latch.targetId
  );
  if (!target?.reachable) {
    return { ok: false, reason: 'target_offline', sessionState: latch.lastObservedState };
  }
  return { ok: true, latch, target };
}

export const ROUTE_FAILURE_MESSAGES: Record<Exclude<AnswerRoute, { ok: true }>['reason'], string> =
  {
    no_latch_session: 'This question has no terminal session that can receive an answer.',
    latch_session_exited:
      'The terminal session has ended, so it cannot receive an answer. Restart the objective to continue.',
    target_offline:
      'The execution machine is offline. Bring its runner back online, then send the answer again.'
  };

/** The stage of a recorded answer's delivery (ADR 0065). Null when no answer is recorded. */
async function answerDeliveryStage(
  ctx: ServiceContext,
  request: AgentRequestRow,
  attempt: number
): Promise<AnswerDeliveryStage | null> {
  if (request.status !== 'resolved') return null;
  if (request.kind !== 'question' && request.kind !== 'choice') return null;
  switch (request.application_state) {
    case 'applied':
      return 'confirmed';
    case 'unknown':
      return 'unconfirmed';
    case 'not_applied':
      return 'failed';
    case 'emitted': {
      const job = await ctx.db.get<{ status: string }>(
        `SELECT status FROM execution_requests
          WHERE workspace_id = ? AND idempotency_key = ? AND deleted_at IS NULL`,
        [ctx.workspace.id, answerOperationId(request.id, attempt)]
      );
      if (!job) return 'recorded';
      return job.status === 'queued' ? 'queued' : 'dispatched';
    }
    default:
      return null;
  }
}

export type ControlPlaneChannel = {
  id: string;
  state: string;
  createdByWorkspaceUserId: string | null;
};

export const LIVE_CHANNEL_STATES = new Set(['preparing', 'online', 'degraded']);

/**
 * The control-plane session channel a request came from, or null for every other request
 * (ADR 0094). A control-plane channel (`launch_kind = 'control_plane'`, today only Codex
 * app-server mode) is driven by a supervisor that holds a waiter lease on each card and applies
 * the answer itself, so its requests are answered here and never typed into a terminal.
 */
export async function controlPlaneChannelFor(
  ctx: ServiceContext,
  request: AgentRequestRow
): Promise<ControlPlaneChannel | null> {
  if (!request.channel_id) return null;
  const channel = await ctx.db.get<{
    id: string;
    state: string;
    launch_kind: string | null;
    created_by_workspace_user_id: string | null;
  }>(
    `SELECT id, state, launch_kind, created_by_workspace_user_id
       FROM agent_session_channels
      WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [request.channel_id, ctx.workspace.id]
  );
  if (!channel || channel.launch_kind !== CONTROL_PLANE_LAUNCH_KIND) return null;
  return {
    id: channel.id,
    state: channel.state,
    createdByWorkspaceUserId: channel.created_by_workspace_user_id
  };
}

/**
 * A permission request (a command or patch approval) runs code on the machine of the member who
 * launched the session. Only that member may answer it from Overlord; `session:attach`, which
 * every workspace member holds by default, is not enough (ADR 0094). Questions and choices keep
 * the workspace-wide rule.
 */
export function mayAnswerControlPlaneRequest(
  ctx: ServiceContext,
  request: AgentRequestRow,
  channel: ControlPlaneChannel
): boolean {
  if (request.kind !== 'permission') return true;
  return (
    channel.createdByWorkspaceUserId !== null &&
    channel.createdByWorkspaceUserId === ctx.actorWorkspaceUserId
  );
}

/**
 * Delivery for a control-plane request. The answer is recorded here and the supervisor reads it
 * back through its channel credential; when it has written the answer to the harness it reports
 * the request's application, which is the only thing that makes the stage `confirmed`.
 */
function controlPlaneDelivery(
  ctx: ServiceContext,
  request: AgentRequestRow,
  channel: ControlPlaneChannel,
  state: AgentRequestDeliveryDto['state']
): AgentRequestDeliveryDto {
  const base = {
    state,
    observedAt: request.application_observed_at,
    stage: controlPlaneStage(request),
    attempt: null,
    failureCode: null,
    failureMessage: null,
    canRedeliver: false,
    confirmationRequired: false,
    sessionState: channel.state
  };
  if (request.status !== 'open') return { mode: 'read_only', reason: 'request_closed', ...base };
  if (!LIVE_CHANNEL_STATES.has(channel.state)) {
    return { mode: 'read_only', reason: 'channel_ended', ...base };
  }
  if (!mayAnswerControlPlaneRequest(ctx, request, channel)) {
    return { mode: 'read_only', reason: 'not_session_owner', ...base };
  }
  return { mode: 'control_plane', reason: null, ...base };
}

function controlPlaneStage(request: AgentRequestRow): AnswerDeliveryStage | null {
  if (request.status !== 'resolved') return null;
  // A supervisor answer always records an observation; a human resolve clears it.
  if (!request.application_observed_at) return 'recorded';
  switch (request.application_state) {
    case 'emitted':
    case 'applied':
      return 'confirmed';
    case 'not_applied':
      return 'failed';
    case 'unknown':
      return 'unconfirmed';
    default:
      return 'recorded';
  }
}

export async function requestDelivery(
  ctx: ServiceContext,
  request: AgentRequestRow
): Promise<AgentRequestDeliveryDto> {
  const state = APPLICATION_STATES.includes(request.application_state as never)
    ? (request.application_state as AgentRequestDeliveryDto['state'])
    : null;
  const controlPlane = await controlPlaneChannelFor(ctx, request);
  if (controlPlane) return controlPlaneDelivery(ctx, request, controlPlane, state);
  const record = readAnswerDelivery(request);
  const stage = await answerDeliveryStage(ctx, request, record.attempt);
  const base = {
    state,
    observedAt: request.application_observed_at,
    stage,
    attempt: stage === null ? null : record.attempt,
    failureCode: stage === 'failed' || stage === 'unconfirmed' ? record.failureCode : null,
    failureMessage: stage === 'failed' || stage === 'unconfirmed' ? record.failureMessage : null,
    canRedeliver: false,
    confirmationRequired: stage === 'unconfirmed',
    sessionState: null as string | null
  };
  if (request.status !== 'open') {
    if (stage !== 'failed' && stage !== 'unconfirmed') {
      return { mode: 'read_only', reason: 'request_closed', ...base };
    }
    // A failed or unconfirmed answer can be sent again only while its session can still
    // receive one; otherwise the client is told why not instead of offering a dead button.
    const route = await answerRoute(ctx, request);
    return {
      mode: 'read_only',
      reason: 'request_closed',
      ...base,
      canRedeliver: route.ok,
      sessionState: route.ok ? route.latch.lastObservedState : route.sessionState,
      ...(route.ok || stage !== 'failed'
        ? {}
        : {
            failureCode:
              route.reason === 'latch_session_exited' ? 'session_ended' : base.failureCode,
            failureMessage:
              route.reason === 'latch_session_exited'
                ? ROUTE_FAILURE_MESSAGES.latch_session_exited
                : base.failureMessage
          })
    };
  }
  const route = await answerRoute(ctx, request);
  if (!route.ok) {
    return { mode: 'read_only', reason: route.reason, ...base, sessionState: route.sessionState };
  }
  return { mode: 'latch', reason: null, ...base, sessionState: route.latch.lastObservedState };
}
