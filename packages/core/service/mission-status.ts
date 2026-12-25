import { formatObjectiveDisplayId, UPDATE_EVENT_TYPES } from '@overlord/database';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { requestDelivery } from './agent-session/request-delivery.js';
import { type AgentRequestRow, REQUEST_COLUMNS, requestOptions } from './agent-session/requests.js';
import { readMissionCapacity } from './agent-orchestration.js';
import { resolveMissionId, type ServiceContext } from './context.js';
import { launchRequestSql } from './current-objective-attempt.js';
import { ServiceError } from './errors.js';
import { LAUNCHABLE_OBJECTIVE_STATES } from './execution-requests.js';
import {
  mailboxActivity,
  mailboxCursor,
  mailboxParticipant,
  mailboxTransaction,
  readMailboxCursor
} from './mailbox.js';
import { isManualAgentKey } from './manual-agent.js';
import { getMissionSummary } from './missions.js';
import { requestCoordination } from './orchestrations.js';
import { readInterruption } from './session-interruption.js';
import { sqlPlaceholders } from './util.js';

const cursorLifetime = 86_400_000;

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

function decodeCursor(cursor: string, scope: string) {
  if (cursor.length <= 512 && /^[A-Za-z0-9_-]+$/.test(cursor)) {
    try {
      const [version, owner, expires, hash] = JSON.parse(
        Buffer.from(cursor, 'base64url').toString()
      );
      if (
        version === 1 &&
        owner === scope &&
        Number.isSafeInteger(expires) &&
        expires <= Date.now() + cursorLifetime &&
        typeof hash === 'string' &&
        /^[\w-]{43}$/.test(hash)
      ) {
        return { expires, hash };
      }
    } catch {
      /* Malformed tokens use the same recovery path as a scope mismatch. */
    }
  }
  throw new ServiceError(
    'Invalid mission status cursor. Read mission-status again.',
    'invalid_cursor'
  );
}

type Controls = {
  answer: boolean;
  retryQueue: boolean;
};

type Delivery = Awaited<ReturnType<typeof requestDelivery>>;

function pendingDecision(
  request: AgentRequestRow,
  delivery: Delivery,
  controls: Controls,
  path: string
) {
  const { id, kind, summary, revision } = request;
  const question = kind === 'question' || kind === 'choice';
  const deliverable = delivery.mode !== 'read_only';
  const terminal =
    !question &&
    (delivery.mode === 'latch' ||
      delivery.reason === 'no_latch_session' ||
      delivery.reason === 'target_offline');
  const options = question ? requestOptions(request) : [];
  const allowsFreeText = request.allows_free_text === 1;
  const expectedInput = allowsFreeText || options.length > 0;
  const canAnswer = question && deliverable && controls.answer && expectedInput;
  let reason: string;
  if (terminal) reason = 'native_only';
  else if (delivery.reason) reason = delivery.reason;
  else if (!question) reason = 'human_decision_required';
  else if (!controls.answer) reason = 'session_attach_required';
  else reason = expectedInput ? 'answer_required' : 'no_answer_options';
  return {
    id,
    kind,
    summary,
    windowExpiresAt: request.window_expires_at,
    reason,
    actor: !question ? 'session_owner' : delivery.reason === 'target_offline' ? 'runner' : 'human',
    actions: canAnswer
      ? [
          {
            action: 'resolve_request',
            method: 'POST',
            path: `/api/agent-requests/${encodeURIComponent(id)}/resolve`,
            expectedRevision: revision,
            allowsFreeText,
            options: options.map(({ optionId, label }) => ({ optionId, label }))
          }
        ]
      : [],
    humanRoute: {
      surface: terminal || delivery.reason === 'no_latch_session' ? 'worker_terminal' : 'mission',
      path,
      requestId: id
    }
  };
}

function recordedAnswer(
  request: AgentRequestRow,
  delivery: Delivery,
  controls: Controls,
  path: string
) {
  const { stage, state, attempt, failureCode, confirmationRequired, observedAt } = delivery;
  return {
    requestId: request.id,
    resolvedAt: request.resolved_at,
    stage,
    state,
    attempt,
    failureCode,
    failureMessage: delivery.failureMessage?.slice(0, 500) ?? null,
    observedAt,
    actions:
      delivery.canRedeliver && controls.answer && !confirmationRequired
        ? [
            {
              action: 'redeliver_answer',
              method: 'POST',
              path: `/api/agent-requests/${encodeURIComponent(request.id)}/redeliver`,
              expectedAttempt: attempt
            }
          ]
        : [],
    humanRoute:
      stage === 'failed' || stage === 'unconfirmed'
        ? { surface: 'mission', path, requestId: request.id }
        : null
  };
}

/**
 * The worker's open interruption (ADR 0192): set while an Interrupt alert is the session's latest
 * event, cleared by any later activity such as a follow-up, an update or a delivery.
 */
function workerInterruption(row: {
  worker_event_type: string | null;
  worker_event_payload: string | null;
  worker_event_at: string | null;
}) {
  if (row.worker_event_type !== 'alert') return null;
  const interruption = readInterruption(row.worker_event_payload);
  if (!interruption) return null;
  return {
    by: interruption.by,
    source: interruption.source,
    reason: interruption.reason,
    via: interruption.via,
    at: row.worker_event_at
  };
}

async function snapshot(ctx: ServiceContext, missionId: string, controls: Controls) {
  const mission = await getMissionSummary({ ctx, missionId });
  // Select the latest lifecycle row independently for every objective. A busy worker
  // must never push a quieter sibling out of a mission-wide history limit.
  const rows = await ctx.db.all<{
    id: string;
    display_key: string;
    title: string | null;
    position: number;
    state: string;
    assigned_agent: string | null;
    entry_id: string | null;
    queue_id: string | null;
    queue_name: string;
    queue_paused: number | boolean;
    queue_position: number;
    queue_state: string;
    blocked_reason: string | null;
    waiting_reason: string | null;
    waiting_on_objective_id: string | null;
    request_id: string | null;
    request_status: string;
    request_error: string | null;
    requested_agent: string | null;
    target_id: string | null;
    orchestration_id: string | null;
    orchestration_owner_id: string | null;
    orchestration_closed_at: string | null;
    orchestration_revoked_at: string | null;
    worker_id: string | null;
    agent: string;
    phase: string;
    started_at: string;
    worker_event_type: string | null;
    worker_event_payload: string | null;
    worker_event_at: string | null;
    progress_id: string | null;
    progress_type: string;
    progress_summary: string;
    progress_at: string;
    delivery_id: string | null;
    delivery_summary: string;
    delivered_at: string;
  }>(
    `SELECT o.id, o.display_key, o.title, o.position, o.state, o.assigned_agent,
      qe.id entry_id, q.id queue_id, q.name queue_name, q.paused queue_paused, qe.state queue_state,
      qe.blocked_reason, qe.waiting_reason, qe.waiting_on_objective_id,
      (SELECT COUNT(*) FROM run_queue_entries ahead WHERE ahead.queue_id=q.id AND ahead.deleted_at IS NULL
        AND (ahead.position < qe.position OR (ahead.position=qe.position AND ahead.id <= qe.id))) queue_position,
      r.id request_id, r.status request_status, r.last_error request_error, r.requested_agent, r.execution_target_id target_id,
      r.orchestration_id, c.owner_id orchestration_owner_id, c.closed_at orchestration_closed_at,
      c.revoked_at orchestration_revoked_at,
      s.id worker_id, s.agent_identifier agent, s.phase, s.started_at,
      we.type worker_event_type, we.payload_json worker_event_payload, we.created_at worker_event_at,
      e.id progress_id, e.type progress_type, e.summary progress_summary, e.created_at progress_at,
      d.id delivery_id, d.summary delivery_summary, d.delivered_at
    FROM objectives o
    LEFT JOIN run_queue_entries qe ON qe.objective_id=o.id AND qe.workspace_id=o.workspace_id
      AND qe.mission_id=o.mission_id AND qe.deleted_at IS NULL
    LEFT JOIN run_queues q ON q.id=qe.queue_id AND q.workspace_id=o.workspace_id AND q.deleted_at IS NULL
    LEFT JOIN execution_requests r ON r.id = (SELECT id FROM execution_requests er
      WHERE objective_id=o.id AND workspace_id=o.workspace_id AND mission_id=o.mission_id AND deleted_at IS NULL
        AND ${launchRequestSql('er')} ORDER BY created_at DESC, id DESC LIMIT 1)
    LEFT JOIN orchestrations c ON c.id = r.orchestration_id
    LEFT JOIN agent_sessions s ON s.id = (SELECT id FROM agent_sessions
      WHERE objective_id=o.id AND workspace_id=o.workspace_id AND mission_id=o.mission_id AND ended_at IS NULL AND deleted_at IS NULL ORDER BY started_at DESC, id DESC LIMIT 1)
    LEFT JOIN mission_events we ON we.id = (SELECT id FROM mission_events
      WHERE session_id=s.id AND workspace_id=o.workspace_id ORDER BY created_at DESC, id DESC LIMIT 1)
    LEFT JOIN mission_events e ON e.id = (SELECT id FROM mission_events
      WHERE objective_id=o.id AND workspace_id=o.workspace_id AND mission_id=o.mission_id AND type IN (${sqlPlaceholders(UPDATE_EVENT_TYPES.length)})
      ORDER BY created_at DESC, id DESC LIMIT 1)
    LEFT JOIN deliveries d ON d.id = (SELECT id FROM deliveries
      WHERE objective_id=o.id AND workspace_id=o.workspace_id AND mission_id=o.mission_id AND deleted_at IS NULL ORDER BY delivered_at DESC, id DESC LIMIT 1)
    WHERE o.mission_id=? AND o.workspace_id=? AND o.deleted_at IS NULL ORDER BY o.position, o.id`,
    [...UPDATE_EVENT_TYPES, mission.id, ctx.workspace.id]
  );
  const requests = await ctx.db.all<AgentRequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM agent_requests
     WHERE workspace_id=? AND mission_id=? AND deleted_at IS NULL AND objective_id IS NOT NULL
       AND (status='open' OR (status='resolved' AND (
         session_id IN (SELECT id FROM agent_sessions WHERE workspace_id=? AND mission_id=?
           AND ended_at IS NULL AND deleted_at IS NULL)
         OR id IN (SELECT ranked.id FROM (
           SELECT id, ROW_NUMBER() OVER (
             PARTITION BY objective_id ORDER BY resolved_at DESC, id DESC
           ) AS answer_rank
           FROM agent_requests WHERE workspace_id=? AND mission_id=? AND deleted_at IS NULL
             AND status='resolved'
         ) ranked WHERE ranked.answer_rank=1)
       )))
     ORDER BY created_at, id`,
    [ctx.workspace.id, mission.id, ctx.workspace.id, mission.id, ctx.workspace.id, mission.id]
  );
  const route = `/projects/${encodeURIComponent(mission.projectId)}/missions/${encodeURIComponent(mission.id)}`;
  const decisionsByObjective = new Map<string, ReturnType<typeof pendingDecision>[]>();
  const answersByObjective = new Map<string, ReturnType<typeof recordedAnswer>[]>();
  for (const request of requests) {
    const objectiveId = request.objective_id!;
    const delivery = await requestDelivery(ctx, request);
    if (request.status === 'open') {
      const group = decisionsByObjective.get(objectiveId) ?? [];
      group.push(pendingDecision(request, delivery, controls, route));
      decisionsByObjective.set(objectiveId, group);
    } else if (delivery.stage) {
      const group = answersByObjective.get(objectiveId) ?? [];
      group.push(recordedAnswer(request, delivery, controls, route));
      answersByObjective.set(objectiveId, group);
    }
  }
  // Advisory launch capacity for orchestrating agents (ADR 0170). Computed in
  // this snapshot's transaction from the same checks launch applies, and part
  // of the cursor hash, so a wait wakes when capacity changes.
  const capacity = await readMissionCapacity({
    ctx,
    missionId: mission.id,
    projectId: mission.projectId
  });
  return {
    mission,
    capacity,
    objectives: rows.map(row => {
      const { id, title, state, position } = row;
      const displayId = formatObjectiveDisplayId({
        missionDisplayId: mission.displayId,
        displayKey: row.display_key
      });
      const humanRoute = { surface: 'mission', path: route };
      const blockers = [];
      if (row.queue_id && ['waiting', 'blocked'].includes(row.queue_state)) {
        const reason =
          row.waiting_reason ??
          row.blocked_reason ??
          (row.queue_paused ? 'queue_paused' : 'queue_turn');
        const automatic = !row.queue_paused && row.queue_state === 'waiting';
        const canRetry =
          controls.retryQueue &&
          !row.queue_paused &&
          row.queue_state === 'blocked' &&
          /^(dispatch_failed|request_failed)(:|$)/.test(reason);
        blockers.push({
          kind: 'queue',
          reason,
          actor: automatic ? (reason === 'resource_disconnected' ? 'runner' : 'queue') : 'human',
          actions: canRetry
            ? [
                {
                  action: 'retry_queue_entry',
                  command: 'retry-queue-entry',
                  flags: { '--project-id': mission.projectId, '--entry': row.entry_id },
                  tool: 'overlord_manage_run_queue',
                  arguments: {
                    action: 'retry_entry',
                    projectId: mission.projectId,
                    entry: row.entry_id
                  }
                }
              ]
            : [],
          humanRoute: automatic ? null : humanRoute
        });
      }
      if (
        row.request_id &&
        ['failed', 'expired'].includes(row.request_status) &&
        !row.worker_id &&
        state !== 'complete'
      ) {
        const retry = blockers.find(blocker => blocker.kind === 'queue');
        const automatic = row.waiting_reason === 'retry_pending' && !row.queue_paused;
        const agent = row.assigned_agent ?? row.requested_agent;
        const canRelaunch =
          controls.retryQueue &&
          !row.queue_id &&
          agent &&
          !isManualAgentKey(agent) &&
          LAUNCHABLE_OBJECTIVE_STATES.some(launchable => launchable === state);
        blockers.push({
          kind: 'launch',
          reason: row.request_error?.slice(0, 500) || row.request_status,
          actor: automatic ? 'queue' : 'human',
          actions: canRelaunch
            ? [
                {
                  action: 'launch_objective',
                  command: 'launch-objective',
                  flags: { '--objective-id': id, '--agent': agent },
                  tool: 'overlord_launch_objective',
                  arguments: { objectiveId: id, agent }
                }
              ]
            : (retry?.actions ?? []),
          humanRoute: automatic ? null : humanRoute
        });
      } else if (
        row.request_id &&
        ['queued', 'claimed', 'launching', 'launched', 'delegated'].includes(row.request_status) &&
        !row.worker_id &&
        state !== 'complete'
      ) {
        // `delegated`: the orchestrating agent reserved the objective to run it
        // inline; its subagent has not attached yet (ADR 0171).
        blockers.push({
          kind: 'launch',
          reason:
            row.request_status === 'queued'
              ? 'awaiting_runner'
              : row.request_status === 'launched'
                ? 'awaiting_worker_attach'
                : row.request_status === 'delegated'
                  ? 'awaiting_delegated_attach'
                  : 'awaiting_launch',
          actor:
            row.request_status === 'launched' || row.request_status === 'delegated'
              ? 'worker'
              : 'runner',
          actions: [],
          humanRoute: null
        });
      }
      return {
        id,
        displayId,
        title,
        state,
        position,
        assignedAgent: row.assigned_agent,
        queue: row.queue_id
          ? {
              id: row.queue_id,
              name: row.queue_name,
              paused: Boolean(row.queue_paused),
              position: Number(row.queue_position),
              state: row.queue_state,
              blockedReason: row.blocked_reason,
              waitingReason: row.waiting_reason,
              waitingOnObjectiveId: row.waiting_on_objective_id
            }
          : null,
        executionRequest: row.request_id
          ? {
              id: row.request_id,
              status: row.request_status,
              executionTargetId: row.target_id,
              coordination: requestCoordination(ctx, {
                orchestration_id: row.orchestration_id,
                owner_id: row.orchestration_owner_id,
                closed_at: row.orchestration_closed_at,
                revoked_at: row.orchestration_revoked_at
              })
            }
          : null,
        worker: row.worker_id
          ? {
              sessionId: row.worker_id,
              agent: row.agent,
              phase: row.phase,
              startedAt: row.started_at,
              interruption: workerInterruption(row)
            }
          : null,
        lastProgress: row.progress_id
          ? {
              id: row.progress_id,
              type: row.progress_type,
              summary: row.progress_summary,
              createdAt: row.progress_at
            }
          : null,
        blockers,
        pendingDecisions: decisionsByObjective.get(id) ?? [],
        answerDeliveries: answersByObjective.get(id) ?? [],
        delivery: row.delivery_id
          ? { id: row.delivery_id, summary: row.delivery_summary, deliveredAt: row.delivered_at }
          : null
      };
    })
  };
}

export async function readMissionStatus(
  ctx: ServiceContext,
  missionId: string,
  controls: Controls,
  cursor?: string,
  waitMs = 0,
  coordinatorKey?: string
) {
  const deadline = performance.now() + waitMs;
  if (waitMs && !cursor) throw new ServiceError('Waiting requires a cursor', 'invalid_input');
  let missionRef = missionId;
  for (;;) {
    if (coordinatorKey !== undefined) {
      const result = await mailboxTransaction(ctx, async tx => {
        const addressed = await resolveMissionId(tx, missionRef);
        const who = await mailboxParticipant(tx, addressed.id, { coordinatorKey });
        const stream = ['mission-status'];
        const previous = cursor === undefined ? undefined : readMailboxCursor(who, stream, cursor);
        const view = await snapshot(tx, addressed.id, controls);
        missionRef = view.mission.id;
        const coordination = await mailboxActivity(tx, who);
        const hash = digest({ ...view, coordination });
        if (previous === hash) return null;
        return {
          status: previous ? ('changed' as const) : ('snapshot' as const),
          cursor: mailboxCursor(who, stream, hash),
          ...view,
          coordination
        };
      });
      if (result) return result;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return { status: 'timeout' as const, cursor };
      await delay(Math.min(remaining, 750));
      continue;
    }
    const view = await ctx.db.transaction(async db => {
      if (db.dialect === 'postgres')
        await db.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      return snapshot({ ...ctx, db }, missionRef, controls);
    });
    missionRef = view.mission.id;
    const scope = digest([ctx.workspace.id, view.mission.id]);
    const previous = cursor === undefined ? undefined : decodeCursor(cursor, scope);
    if (previous && previous.expires <= Date.now()) {
      return { status: 'cursor_expired' as const };
    }
    const hash = digest(view);
    if (!previous || previous.hash !== hash) {
      return {
        status: previous ? ('changed' as const) : ('snapshot' as const),
        cursor: Buffer.from(JSON.stringify([1, scope, Date.now() + cursorLifetime, hash])).toString(
          'base64url'
        ),
        ...view
      };
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return { status: 'timeout' as const, cursor };
    await delay(Math.min(remaining, 750));
  }
}
