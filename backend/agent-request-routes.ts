import { type Permission, PERMISSIONS } from '@overlord/auth';
import {
  type AgentRequestDto,
  type AgentRequestListResponse,
  type HumanAgentRequestDto,
  type JsonValue,
  missionDisplayIdFromObjectiveRef
} from '@overlord/contract';
import express, { Router } from 'express';

import {
  type AgentRequestRow,
  ANSWER_DELIVERY_DEADLINE_MS,
  answerDeliveryOutcomeFromResult,
  answerOperationId,
  answerTextFromResolution,
  beginAnswerRedelivery,
  getRequest,
  readRequestDismissals,
  recordAnswerDeliveryOutcome,
  REQUEST_COLUMNS,
  requestOptions,
  resolveRequest,
  setRequestDismissal
} from '../packages/core/service/agent-session/index.ts';
import {
  answerRoute,
  type ControlPlaneChannel,
  controlPlaneChannelFor,
  LIVE_CHANNEL_STATES,
  mayAnswerControlPlaneRequest,
  requestDelivery,
  ROUTE_FAILURE_MESSAGES
} from '../packages/core/service/agent-session/request-delivery.ts';
import { type ServiceContext } from '../packages/core/service/context.ts';
import { ServiceError } from '../packages/core/service/errors.ts';
import { asRecord, parseMetadataJson } from '../packages/core/service/execution-requests.ts';
import { resolveDefaultLocalTargetProvider } from '../packages/core/service/local-target/default-registry.ts';
import { cancelQueuedLocalTargetMutation } from '../packages/core/service/local-target-mutations.ts';
import { sqlPlaceholders } from '../packages/core/service/util.ts';

import { queryString } from './http/query.ts';
import { deferMalformedBody } from './http/request-validation.ts';
import {
  type AgentRequestPageQuery,
  decodeAgentRequestCursor,
  encodeAgentRequestCursor,
  parseAgentRequestPageQuery,
  timestampIso
} from './agent-request-paging.ts';
import {
  handle,
  requireSessionReadMissionScope,
  sessionControlsGone
} from './agent-session-routes.ts';
import { buildWebappServiceContextForWorkspace, requireDatabaseClient } from './db.ts';
import { requireWorkspacePermission } from './rbac.ts';
import { callerWorkspaceMemberships } from './repository.ts';

export function requestDto(request: AgentRequestRow): AgentRequestDto {
  return {
    id: request.id,
    channelId: request.channel_id,
    missionId: request.mission_id,
    objectiveId: request.objective_id,
    kind: request.kind,
    summary: request.summary,
    options: requestOptions(request),
    allowsFreeText: request.allows_free_text === 1,
    status: request.status,
    resolution: request.resolution_json ? (JSON.parse(request.resolution_json) as JsonValue) : null,
    revision: request.revision,
    windowExpiresAt: request.window_expires_at,
    releasedReason: request.released_reason,
    applicationState: request.application_state,
    resolvedAt: request.resolved_at,
    createdAt: request.created_at,
    ...escalationReferenceOf(request)
  };
}

/** ADR 0184: the server-generated reference of a worker escalation, when this request is one. */
function escalationReferenceOf(request: AgentRequestRow): { escalationReference?: string } {
  const reference = parseMetadataJson(request.details_json).escalationReference;
  return typeof reference === 'string' && /^Q[1-9]\d*$/.test(reference)
    ? { escalationReference: reference }
    : {};
}

/**
 * How long a resolve or redelivery call waits for the runner before answering "still sending".
 * An object so a test can shorten the wait; production never writes it.
 */
export const answerDeliveryTiming = { waitMs: 25_000 };

/**
 * How long the runner may hold an answer for a busy session, as a part of the route's wait.
 *
 * A runner does one job at a time, so this wait also delays every other answer queued on the same
 * target. It must leave those answers time to be claimed before their own route wait withdraws
 * them, including the roughly five-second gap between polls of a Local runner.
 */
function answerIdleWaitMs(waitMs: number): number {
  return Math.trunc(waitMs * 0.4);
}

type RequestDismissals = Awaited<ReturnType<typeof readRequestDismissals>>;

/**
 * The calling member's dismissal of the request's current revision (ADR 0063). Always present on
 * human reads: `dismissed` false with null fields when the caller has not dismissed it.
 */
function dismissalDto(
  request: AgentRequestRow,
  dismissals: RequestDismissals
): Pick<HumanAgentRequestDto, 'dismissed' | 'dismissedAt'> {
  const dismissal = dismissals.get(request.id);
  return {
    dismissed: dismissal !== undefined,
    dismissedAt: dismissal?.dismissedAt ?? null
  };
}

async function humanRequestDto(
  ctx: ServiceContext,
  request: AgentRequestRow,
  dismissals?: RequestDismissals
): Promise<HumanAgentRequestDto> {
  const callerDismissals =
    dismissals ??
    (await readRequestDismissals({
      db: ctx.db,
      workspaceUserIds: ctx.actorWorkspaceUserId ? [ctx.actorWorkspaceUserId] : [],
      requests: [request]
    }));
  return {
    ...requestDto(request),
    ...dismissalDto(request, callerDismissals),
    delivery: await requestDelivery(ctx, request)
  };
}

async function humanRequestDtos(
  ctx: ServiceContext,
  requests: Array<AgentRequestRow>
): Promise<HumanAgentRequestDto[]> {
  const dismissals = await readRequestDismissals({
    db: ctx.db,
    workspaceUserIds: ctx.actorWorkspaceUserId ? [ctx.actorWorkspaceUserId] : [],
    requests
  });
  return await Promise.all(requests.map(request => humanRequestDto(ctx, request, dismissals)));
}

function validateQuestionResolution({
  request,
  resolution
}: {
  request: AgentRequestRow;
  resolution: Record<string, unknown>;
}): { text: string; optionId: string | null } {
  const text = typeof resolution.text === 'string' ? resolution.text.trim() : '';
  const optionId = typeof resolution.optionId === 'string' ? resolution.optionId.trim() : '';
  if (text && request.allows_free_text !== 1) {
    throw new ServiceError(
      'This request does not allow free-text answers',
      'invalid_resolution',
      400
    );
  }
  if (optionId && !requestOptions(request).some(option => option.optionId === optionId)) {
    throw new ServiceError('Unknown request option', 'invalid_resolution', 400);
  }
  if (!text && !optionId) {
    throw new ServiceError('An answer text or optionId is required', 'invalid_resolution', 400);
  }
  return { text, optionId: optionId || null };
}

/**
 * The option an approval answer names: exactly `{ optionId }` (web, mobile) or `{ decision }`
 * (`ovld requests resolve --decision allow|deny`), and it must be one of the request's own
 * options. Nothing else is accepted, so no client can attach a standing grant or free text.
 */
function permissionOptionId(request: AgentRequestRow, resolution: Record<string, unknown>): string {
  const keys = Object.keys(resolution);
  const value = keys.length === 1 ? resolution[keys[0]!] : undefined;
  const optionId =
    (keys[0] === 'optionId' || keys[0] === 'decision') && typeof value === 'string'
      ? value.trim()
      : '';
  if (!optionId || !requestOptions(request).some(option => option.optionId === optionId)) {
    throw new ServiceError(
      'An approval is answered with one of its options only',
      'invalid_resolution',
      400
    );
  }
  return optionId;
}

/**
 * Record a person's answer to a control-plane request (ADR 0094). Nothing is sent from here: the
 * supervisor holding the card's waiter lease reads the resolution and answers the harness.
 */
async function resolveControlPlaneRequest({
  ctx,
  request,
  channel,
  body
}: {
  ctx: ServiceContext;
  request: AgentRequestRow;
  channel: ControlPlaneChannel;
  body: unknown;
}): Promise<Record<string, unknown>> {
  if (!['question', 'choice', 'permission'].includes(request.kind)) sessionControlsGone();
  if (!mayAnswerControlPlaneRequest(ctx, request, channel)) {
    throw new ServiceError(
      'Only the member who launched this session can answer its approvals',
      'not_session_owner',
      403
    );
  }
  if (request.status === 'open' && !LIVE_CHANNEL_STATES.has(channel.state)) {
    throw new ServiceError(
      'This session has ended, so it cannot receive an answer',
      'request_not_deliverable',
      409
    );
  }
  const record = asRecord(body);
  if (typeof record.expectedRevision !== 'number') {
    throw new ServiceError('expectedRevision is required', 'agent_request_conflict', 409);
  }
  let resolution = record.resolution ? asRecord(record.resolution) : {};
  if (request.kind === 'permission') {
    resolution = { optionId: permissionOptionId(request, resolution) };
  } else {
    validateQuestionResolution({ request, resolution });
  }
  const result = await resolveRequest({
    ctx,
    requestId: request.id,
    resolution,
    expectedRevision: record.expectedRevision
  });
  return {
    resolved: result.resolved,
    request: await humanRequestDto(ctx, await getRequest({ ctx, requestId: request.id }))
  };
}

/**
 * Send one delivery attempt of a recorded answer through the execution target's runner and
 * record what became of it (ADR 0065).
 *
 * The call waits a bounded time. A job no runner has taken by then is withdrawn, which makes
 * "the machine did not pick it up" a definitive failure instead of an answer that arrives
 * whenever the runner next wakes. A job a runner already holds is left alone: its report
 * arrives through the queue's completion hook and reaches open clients as an entity change.
 */
async function deliverQuestionAnswer({
  ctx,
  request,
  attempt,
  previousAttempt = null
}: {
  ctx: ServiceContext;
  request: AgentRequestRow;
  attempt: number;
  /** An earlier attempt left unconfirmed; the runner checks its Latch receipt before sending. */
  previousAttempt?: number | null;
}): Promise<void> {
  const route = await answerRoute(ctx, request);
  if (!route.ok || !request.project_id) {
    const reason = route.ok ? 'no_latch_session' : route.reason;
    await recordAnswerDeliveryOutcome({
      ctx,
      requestId: request.id,
      attempt,
      outcome: {
        state: 'not_applied',
        failureCode: reason === 'latch_session_exited' ? 'session_ended' : 'not_dispatched',
        failureMessage: ROUTE_FAILURE_MESSAGES[reason]
      }
    });
    return;
  }
  const waitForIdleMs = answerIdleWaitMs(answerDeliveryTiming.waitMs);
  const provider = resolveDefaultLocalTargetProvider({
    target: {
      executionTargetId: route.target.executionTargetId,
      type: route.target.type,
      deviceLabel: route.target.deviceLabel,
      reachable: route.target.reachable
    },
    options: {
      callerExecutionTargetId: null,
      runnerQueue: {
        ctx,
        projectId: request.project_id,
        missionId: request.mission_id,
        // The provider adds `waitForIdleMs` to this, so the whole wait stays `waitMs`.
        writeTimeoutMs: answerDeliveryTiming.waitMs - waitForIdleMs
      }
    }
  });
  const result = await provider.sendLatchMessage({
    providerSessionId: route.latch.providerSessionId,
    operationId: answerOperationId(request.id, attempt),
    text: answerTextFromResolution(request),
    waitForIdleMs,
    notAfter: new Date(Date.now() + ANSWER_DELIVERY_DEADLINE_MS).toISOString(),
    ...(previousAttempt === null
      ? {}
      : { previousOperationId: answerOperationId(request.id, previousAttempt) })
  });
  const outcome = answerDeliveryOutcomeFromResult(result);
  if (outcome) {
    await recordAnswerDeliveryOutcome({ ctx, requestId: request.id, attempt, outcome });
    return;
  }
  const details =
    !result.ok && result.details && typeof result.details === 'object'
      ? (result.details as Record<string, unknown>)
      : {};
  if (typeof details.executionRequestId === 'string') {
    await cancelQueuedLocalTargetMutation({ ctx, requestId: details.executionRequestId });
  }
}

/**
 * Resolve a mission the caller can actually see, then return that mission's requests.
 *
 * The mission is looked up across the caller's memberships rather than their currently-active
 * workspace: a mission can live in a secondary workspace, and authorizing against the active
 * one would check the wrong tenant. `session:read` is then required in the mission's own
 * workspace before a single row is read.
 */
async function missionScopedRequests(
  client: ReturnType<typeof requireDatabaseClient>,
  missionRef: string,
  objectiveRef: string | null = null,
  page: AgentRequestPageQuery | null = null
): Promise<AgentRequestListResponse> {
  const { ctx, missionId, objective } = await requireSessionReadMissionScope(
    client,
    missionRef,
    objectiveRef
  );
  const scopeParams = [missionId, ctx.workspace.id, ...(objective ? [objective.id] : [])];
  if (!page) {
    // Legacy read: unchanged for existing CLI, mobile and web consumers.
    const rows = await client.all<AgentRequestRow>(
      `SELECT ${REQUEST_COLUMNS} FROM agent_requests
        WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL
          ${objective ? 'AND objective_id = ?' : ''}
        ORDER BY created_at DESC LIMIT 200`,
      scopeParams
    );
    return { requests: await humanRequestDtos(ctx, rows) };
  }
  const scope = { missionId, objectiveId: objective?.id ?? null, status: page.status };
  const after = page.cursor ? decodeAgentRequestCursor(page.cursor, scope) : null;
  // Filter before the limit, then keyset-page oldest first on (created_at, id): a request created
  // while a client pages sorts after the cursor and is reached on a later page, not skipped.
  // A JS Date drops PostgreSQL microseconds. Select a separate text key for the opaque
  // cursor so its comparison uses the same precision as the database ordering.
  const cursorTimestamp =
    client.dialect === 'postgres'
      ? `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
      : 'created_at';
  const rows = await client.all<AgentRequestRow & { cursor_created_at: string }>(
    `SELECT ${REQUEST_COLUMNS}, ${cursorTimestamp} AS cursor_created_at FROM agent_requests
      WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL
        ${objective ? 'AND objective_id = ?' : ''}
        ${page.status ? 'AND status = ?' : ''}
        ${after ? 'AND (created_at > ? OR (created_at = ? AND id > ?))' : ''}
      ORDER BY created_at ASC, id ASC LIMIT ?`,
    [
      ...scopeParams,
      ...(page.status ? [page.status] : []),
      ...(after ? [after.t, after.t, after.i] : []),
      page.limit + 1
    ]
  );
  const hasMore = rows.length > page.limit;
  const pageRows = hasMore ? rows.slice(0, page.limit) : rows;
  const last = pageRows.at(-1);
  const nextCursor =
    hasMore && last
      ? encodeAgentRequestCursor({
          v: 1,
          m: scope.missionId,
          o: scope.objectiveId,
          s: scope.status,
          t: timestampIso(last.cursor_created_at),
          i: last.id
        })
      : null;
  return {
    requests: await humanRequestDtos(ctx, pageRows),
    page: { complete: !hasMore, nextCursor, limit: page.limit, status: page.status }
  };
}

/**
 * Resolve a request named by id for a human caller: find its workspace (a soft-deleted row is
 * absent), require `permission` there, and build a service context for that workspace. A caller
 * outside the workspace gets the same 404 as an unknown id.
 */
async function requireAgentRequestScope(
  requestId: string,
  permission: Permission
): Promise<{ ctx: ServiceContext; workspaceUserId: string }> {
  const client = requireDatabaseClient();
  const row = await client.get<{ workspace_id: string }>(
    `SELECT workspace_id FROM agent_requests WHERE id = ? AND deleted_at IS NULL`,
    [requestId]
  );
  if (!row) throw new ServiceError('Request not found', 'request_not_found', 404);
  const workspaceUserId = await requireWorkspacePermission({
    workspaceId: row.workspace_id,
    permission,
    db: client,
    notFoundMessage: 'Request not found'
  });
  const ctx = await buildWebappServiceContextForWorkspace(
    row.workspace_id,
    client,
    workspaceUserId
  );
  return { ctx, workspaceUserId };
}

/**
 * Dismiss (`dismissed` true) or restore the caller's notification for a request (ADR 0063).
 *
 * A per-member view preference: it requires only `session:read`, the permission that lets the
 * caller see the card, and never changes the request, its delivery or who may answer it.
 */
export async function setAgentRequestDismissal(
  requestId: string,
  rawBody: unknown,
  dismissed: boolean
): Promise<{ changed: boolean; request: HumanAgentRequestDto }> {
  const { ctx } = await requireAgentRequestScope(requestId, PERMISSIONS.SESSION_READ);
  const body = asRecord(rawBody);
  if (body.expectedRevision !== undefined && typeof body.expectedRevision !== 'number') {
    throw new ServiceError('expectedRevision must be a number', 'invalid_input', 400);
  }
  const result = await setRequestDismissal({
    ctx,
    requestId,
    dismissed,
    expectedRevision: body.expectedRevision as number | undefined
  });
  return {
    changed: result.changed,
    request: await humanRequestDto(ctx, await getRequest({ ctx, requestId }))
  };
}

/**
 * A person answers an open request (`POST /api/agent-requests/:id/resolve`). The REST route
 * and the protocol `answer-request` subcommand (MCP `overlord_answer_request`, ADR 0131) both
 * answer through here, so authorization (`session:attach` in the request's workspace), the
 * revision compare-and-set, option and free-text validation and answer delivery are one path.
 *
 * Refusals: 404 `request_not_found`; 409 `agent_request_conflict` when `expectedRevision` is
 * missing or stale; 409 `request_not_deliverable` when the answer cannot reach the agent; 400
 * `invalid_resolution` for an unknown option or free text the request does not allow.
 */
export async function answerAgentRequestAsPerson(
  requestId: string,
  rawBody: unknown
): Promise<{ resolved: boolean; request: HumanAgentRequestDto }> {
  const { ctx } = await requireAgentRequestScope(requestId, PERMISSIONS.SESSION_ATTACH);
  const request = await getRequest({ ctx, requestId });
  const controlPlane = await controlPlaneChannelFor(ctx, request);
  if (controlPlane) {
    return (await resolveControlPlaneRequest({
      ctx,
      request,
      channel: controlPlane,
      body: rawBody
    })) as { resolved: boolean; request: HumanAgentRequestDto };
  }
  if (request.kind !== 'question' && request.kind !== 'choice') sessionControlsGone();
  const delivery = await requestDelivery(ctx, request);
  if (delivery.mode !== 'latch') {
    throw new ServiceError(
      'This request cannot be delivered to its agent session',
      'request_not_deliverable',
      409
    );
  }
  const body = asRecord(rawBody);
  if (typeof body.expectedRevision !== 'number') {
    throw new ServiceError('expectedRevision is required', 'agent_request_conflict', 409);
  }
  const resolution = body.resolution ? asRecord(body.resolution) : {};
  validateQuestionResolution({ request, resolution });
  const result = await resolveRequest({
    ctx,
    requestId: request.id,
    resolution,
    expectedRevision: body.expectedRevision
  });
  if (result.resolved) {
    await deliverQuestionAnswer({ ctx, request: result.request, attempt: 1 });
  }
  return {
    resolved: result.resolved,
    request: await humanRequestDto(ctx, await getRequest({ ctx, requestId: request.id }))
  };
}

/** Ordinary-human request inbox. This router is mounted behind normal API authentication. */
export function createAgentRequestHumanRouter(): Router {
  const router = Router();
  router.use(deferMalformedBody(express.json({ limit: '32kb' })));

  router.get(
    '/',
    handle(async req => {
      const client = requireDatabaseClient();
      const objectiveRef = queryString(req, 'objectiveId', { trim: false, first: false });
      const missionRef =
        queryString(req, 'missionId', { trim: false, first: false }) ??
        missionDisplayIdFromObjectiveRef(objectiveRef);
      // A mission-scoped read resolves the mission through `requireMissionPermission` and
      // authorizes against the mission's *own* workspace, the same way every other
      // resource-scoped mission route does. The unfiltered inbox below is a different query
      // with a different authorization shape, so the two do not share a code path.
      const page = parseAgentRequestPageQuery({
        status: queryString(req, 'status', { trim: false, first: false }),
        limit: queryString(req, 'limit', { trim: false, first: false }),
        cursor: queryString(req, 'cursor', { trim: false, first: false })
      });
      if (missionRef) {
        return await missionScopedRequests(client, missionRef, objectiveRef, page);
      }
      if (page) {
        throw new ServiceError(
          'status, limit and cursor require missionId or an objective display id',
          'invalid_input',
          400
        );
      }
      if (objectiveRef) {
        throw new ServiceError(
          'missionId is required when objectiveId is an objective UUID',
          'invalid_input',
          400
        );
      }
      const memberships = await callerWorkspaceMemberships(client);
      const authorized: { workspaceId: string; workspaceUserId: string }[] = [];
      for (const membership of memberships) {
        try {
          const workspaceUserId = await requireWorkspacePermission({
            workspaceId: membership.workspaceId,
            permission: PERMISSIONS.SESSION_READ,
            db: client,
            notFoundMessage: 'Request not found'
          });
          authorized.push({ workspaceId: membership.workspaceId, workspaceUserId });
        } catch {
          // A membership without request-read permission must not make another workspace fail.
        }
      }
      if (authorized.length === 0) return { requests: [] };
      const placeholders = sqlPlaceholders(authorized.length);
      const rows = await client.all<AgentRequestRow>(
        `SELECT ${REQUEST_COLUMNS} FROM agent_requests
          WHERE workspace_id IN (${placeholders}) AND deleted_at IS NULL
          ORDER BY created_at DESC LIMIT 200`,
        authorized.map(entry => entry.workspaceId)
      );
      const dismissals = await readRequestDismissals({
        db: client,
        workspaceUserIds: authorized.map(entry => entry.workspaceUserId),
        requests: rows
      });
      const ctxByWorkspace = new Map<string, ServiceContext>();
      for (const entry of authorized) {
        ctxByWorkspace.set(
          entry.workspaceId,
          await buildWebappServiceContextForWorkspace(
            entry.workspaceId,
            client,
            entry.workspaceUserId
          )
        );
      }
      return {
        requests: await Promise.all(
          rows.map(async request => {
            const ctx = ctxByWorkspace.get(request.workspace_id);
            return ctx
              ? await humanRequestDto(ctx, request, dismissals)
              : { ...requestDto(request), ...dismissalDto(request, dismissals) };
          })
        )
      };
    })
  );

  router.post(
    '/:id/resolve',
    handle(req => answerAgentRequestAsPerson(req.params.id, req.body))
  );

  /**
   * Send a recorded answer again after it failed, or after an unconfirmed delivery the person
   * has checked (ADR 0065). Same permission as resolve. The attempt counter is the
   * compare-and-set token, so two clients pressing "send again" start one attempt.
   */
  router.post(
    '/:id/redeliver',
    handle(async req => {
      const { ctx } = await requireAgentRequestScope(req.params.id, PERMISSIONS.SESSION_ATTACH);
      const body = asRecord(req.body);
      if (
        typeof body.expectedAttempt !== 'number' ||
        !Number.isInteger(body.expectedAttempt) ||
        body.expectedAttempt < 1
      ) {
        throw new ServiceError(
          'expectedAttempt is required',
          'agent_request_delivery_conflict',
          409
        );
      }
      const request = await getRequest({ ctx, requestId: req.params.id });
      if (await controlPlaneChannelFor(ctx, request)) {
        // The supervisor applies a control-plane answer; there is no Latch attempt to repeat.
        throw new ServiceError(
          'This answer is applied by the session supervisor and cannot be sent again',
          'request_not_deliverable',
          409
        );
      }
      if (request.kind !== 'question' && request.kind !== 'choice') sessionControlsGone();
      const wasUnconfirmed = request.application_state === 'unknown';
      // Checked before the attempt starts: an answer that cannot be routed is refused with the
      // reason, and the delivery record keeps the failure the person already saw.
      const route = await answerRoute(ctx, request);
      if (request.status === 'resolved' && !route.ok) {
        throw new ServiceError(
          ROUTE_FAILURE_MESSAGES[route.reason],
          'request_not_deliverable',
          409
        );
      }
      const begun = await beginAnswerRedelivery({
        ctx,
        requestId: request.id,
        expectedAttempt: body.expectedAttempt,
        confirmUnconfirmed: body.confirmUnconfirmed === true
      });
      await deliverQuestionAnswer({
        ctx,
        request: begun.request,
        attempt: begun.attempt,
        previousAttempt: wasUnconfirmed ? begun.previousAttempt : null
      });
      return {
        redelivered: true,
        request: await humanRequestDto(ctx, await getRequest({ ctx, requestId: request.id }))
      };
    })
  );

  router.post(
    '/:id/dismissal',
    handle(req => setAgentRequestDismissal(req.params.id, req.body, true))
  );
  router.delete(
    '/:id/dismissal',
    handle(req => setAgentRequestDismissal(req.params.id, req.body, false))
  );

  return router;
}
