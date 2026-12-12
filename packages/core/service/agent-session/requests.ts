import type { AgentRequestKind, AgentRequestOption, AgentRequestStatus } from '@overlord/contract';
import { vocabulary } from '@overlord/contract';

import { recordChange } from '../change-feed.js';
import type { ServiceContext } from '../context.js';
import { ServiceError } from '../errors.js';
import { enqueueLiveActivityRefreshForMission } from '../live-activity-jobs.js';
import { parseMetadataJson } from '../records.js';
import { newId, nowIso } from '../util.js';
import { enqueueWebhookEvent } from '../webhook-events.js';

import { sizeDecisionWindow } from './pure/window.js';
import type { AgentSessionChannelRow } from './channels.js';
import { addSeconds } from './credential.js';

// REST DTOs generated from contract/api/openapi.yaml (ADR 0006).
export type { AgentRequestKind, AgentRequestOption, AgentRequestStatus } from '@overlord/contract';

/**
 * Answerable requests — permissions, blocking questions, structured choices, retries.
 *
 * One model, not one table per native hook. A permission is a *kind* of request; giving it its
 * own subsystem would mean writing the release, expiry, CAS, and lease logic twice and having
 * them diverge on the third bug.
 *
 * ## The waiter lease, and why it lands in Phase 0B
 *
 * The dangerous state in this whole feature is a request that is answerable in the web app
 * while the terminal prompt is *already showing*. Both surfaces then accept an answer for the
 * same decision, and whichever loses the race has told a human something false.
 *
 * The adapter is what normally prevents this: it releases the request to the terminal, then
 * draws the native prompt. But the adapter is a local process, and local processes get killed.
 * `kill -9` between "hold the decision" and "release it" leaves an open request with nobody
 * waiting on it, and no amount of adapter-side care fixes that — the code that would do the
 * fixing is the code that just died.
 *
 * So the authority is server-side and time-bounded: a blocking waiter holds a short lease that
 * it renews by long poll. When the lease expires without renewal, the server releases the
 * request itself. That is why this lands *before* any answerable-request UI rather than
 * alongside it. Shipping the card first and the lease later would mean shipping exactly the
 * failure this design is built to prevent, and calling it a follow-up.
 */

/** How long a waiter holds its lease before the server assumes the process is gone. */
export const WAITER_LEASE_SECONDS = 20;

export const MAX_REQUEST_SUMMARY_LENGTH = 2000;
export const MAX_REQUEST_OPTIONS = 12;

export const AGENT_REQUEST_KINDS = vocabulary<AgentRequestKind>()([
  'question',
  'permission',
  'choice',
  'retry'
]);
export const RELEASE_REASONS = [
  'timeout',
  'local_activity',
  'policy',
  'interrupt',
  'channel_ended'
] as const;
export type ReleaseReason = (typeof RELEASE_REASONS)[number];

export const APPLICATION_STATES = ['emitted', 'applied', 'not_applied', 'unknown'] as const;
export type ApplicationState = (typeof APPLICATION_STATES)[number];

export type AgentRequestRow = {
  id: string;
  workspace_id: string;
  project_id: string | null;
  mission_id: string | null;
  objective_id: string | null;
  channel_id: string;
  session_id: string | null;
  kind: AgentRequestKind;
  native_request_id: string | null;
  native_call_id: string | null;
  summary: string;
  details_json: string;
  options_json: string;
  allows_free_text: number;
  status: AgentRequestStatus;
  resolution_json: string | null;
  resolved_by_workspace_user_id: string | null;
  resolved_at: string | null;
  expires_at: string | null;
  window_expires_at: string | null;
  window_basis: string | null;
  first_viewed_at: string | null;
  released_reason: string | null;
  waiter_lease_id: string | null;
  waiter_lease_expires_at: string | null;
  application_state: string;
  application_observed_at: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
};

export const REQUEST_COLUMNS = `
  id, workspace_id, project_id, mission_id, objective_id, channel_id, session_id,
  kind, native_request_id, native_call_id, summary, details_json, options_json,
  allows_free_text, status, resolution_json, resolved_by_workspace_user_id, resolved_at,
  expires_at, window_expires_at, window_basis, first_viewed_at, released_reason,
  waiter_lease_id, waiter_lease_expires_at, application_state, application_observed_at,
  created_at, updated_at, revision
`;

function boundedSummary(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new ServiceError('Request summary is required', 'invalid_request', 400);
  return trimmed.length <= MAX_REQUEST_SUMMARY_LENGTH
    ? trimmed
    : `${trimmed.slice(0, MAX_REQUEST_SUMMARY_LENGTH - 1)}…`;
}

/**
 * Options carry stable ids, and a client returns only an id.
 *
 * Never expose an option kind the effective adapter cannot apply. A greyed-out control is a
 * design problem; a control that appears to work and silently does nothing is a trust problem.
 */
function boundedOptions(options: AgentRequestOption[] | null | undefined): AgentRequestOption[] {
  if (!options) return [];
  if (options.length > MAX_REQUEST_OPTIONS) {
    throw new ServiceError(
      `A request may carry at most ${MAX_REQUEST_OPTIONS} options`,
      'invalid_request',
      400
    );
  }
  return options.map(option => ({
    optionId: String(option.optionId).slice(0, 64),
    label: String(option.label).slice(0, 200),
    kind: String(option.kind).slice(0, 64)
  }));
}

function isProtocolQuestion(kind: AgentRequestKind, details: Record<string, unknown>): boolean {
  return (kind === 'question' || kind === 'choice') && typeof details.missionEventId === 'string';
}

/** Give each protocol answer its own ID, including asks from agents that omit IDs. */
function protocolQuestionOptions(options: AgentRequestOption[]): AgentRequestOption[] {
  const counts = new Map<string, number>();
  const ids = options.map(option => option.optionId.trim());
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return options.map((option, index) => {
    const id = ids[index]!;
    if (id && id !== 'undefined' && id !== 'null' && counts.get(id) === 1) {
      return { ...option, optionId: id };
    }

    // Replace every occurrence of an ambiguous ID so a stale click cannot select the first.
    let optionId = `option-${index + 1}`;
    while (counts.has(optionId)) optionId += '-';
    counts.set(optionId, 1);
    return { ...option, optionId };
  });
}

export function requestOptions(request: AgentRequestRow): AgentRequestOption[] {
  let options: AgentRequestOption[];
  try {
    const parsed = JSON.parse(request.options_json) as unknown;
    options = Array.isArray(parsed)
      ? parsed.filter(
          (option): option is AgentRequestOption =>
            option !== null &&
            typeof option === 'object' &&
            typeof (option as { optionId?: unknown }).optionId === 'string' &&
            typeof (option as { label?: unknown }).label === 'string' &&
            typeof (option as { kind?: unknown }).kind === 'string'
        )
      : [];
  } catch {
    return [];
  }

  if (!isProtocolQuestion(request.kind, parseMetadataJson(request.details_json))) return options;

  // Keep the original label mapping for already recorded answers, including their redelivery.
  // A newly resolved legacy request uses a generated ID if its original ID was ambiguous.
  if (request.status === 'resolved' && request.resolution_json) {
    const recordedId = parseMetadataJson(request.resolution_json).optionId;
    if (
      typeof recordedId === 'string' &&
      options.some(option => option.optionId === recordedId.trim())
    ) {
      return options;
    }
  }
  return protocolQuestionOptions(options);
}

export async function getRequest({
  ctx,
  requestId
}: {
  ctx: ServiceContext;
  requestId: string;
}): Promise<AgentRequestRow> {
  const row = await ctx.db.get<AgentRequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM agent_requests
       WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [requestId, ctx.workspace.id]
  );
  if (!row) throw new ServiceError('Request not found', 'request_not_found', 404);
  return row;
}

/**
 * Size the remote decision window from presence.
 *
 * A user sitting in the terminal should wait about as long as it takes to notice the agent
 * paused — seconds, not minutes. A user who walked away is the reason this feature exists at
 * all, and for them a longer window is the difference between answering from a phone and
 * coming back to a stalled agent.
 *
 * The window is always clamped below the harness's own hook timeout, so the harness never
 * aborts the hook before Overlord releases it. That ordering is not a tuning preference: if the
 * harness times out first, the adapter's release never runs and the terminal and the web app
 * both believe they own the decision.
 */
export function resolveDecisionWindow({
  now = nowIso(),
  presence,
  harnessTimeoutSeconds,
  projectWindowSeconds
}: {
  now?: string;
  presence: 'active' | 'away' | 'unknown';
  harnessTimeoutSeconds: number | null;
  projectWindowSeconds?: number | null;
}): { windowExpiresAt: string | null; windowBasis: string } {
  const sized = sizeDecisionWindow({ presence, harnessTimeoutSeconds, projectWindowSeconds });
  return { windowExpiresAt: addSeconds(now, sized.seconds), windowBasis: sized.basis };
}

export async function createRequest({
  ctx,
  channel,
  kind,
  summary,
  details = {},
  options = [],
  allowsFreeText = false,
  nativeRequestId = null,
  nativeCallId = null,
  sourceEventId = null,
  windowExpiresAt = null,
  windowBasis = null,
  expiresAt = null
}: {
  ctx: ServiceContext;
  channel: AgentSessionChannelRow;
  kind: AgentRequestKind;
  summary: string;
  details?: Record<string, unknown>;
  options?: AgentRequestOption[];
  allowsFreeText?: boolean;
  nativeRequestId?: string | null;
  nativeCallId?: string | null;
  sourceEventId?: string | null;
  windowExpiresAt?: string | null;
  windowBasis?: string | null;
  expiresAt?: string | null;
}): Promise<AgentRequestRow> {
  // Replaying the same native request must not open a second card for one decision.
  if (nativeRequestId) {
    const existing = await ctx.db.get<AgentRequestRow>(
      `SELECT ${REQUEST_COLUMNS} FROM agent_requests
         WHERE channel_id = ? AND native_request_id = ? AND deleted_at IS NULL`,
      [channel.id, nativeRequestId]
    );
    if (existing) return existing;
  }

  const now = nowIso();
  const id = newId();
  const bounded = boundedOptions(options);
  const storedOptions = isProtocolQuestion(kind, details)
    ? protocolQuestionOptions(bounded)
    : bounded;
  await ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    // Serialize the insert with channel closure. A request accepted just
    // before closure must be visible to the transaction releasing the channel.
    const inserted = await tx.get<
      Pick<AgentRequestRow, 'project_id' | 'mission_id' | 'objective_id'>
    >(
      `INSERT INTO agent_requests (
           id, workspace_id, project_id, mission_id, objective_id, channel_id, session_id,
           source_event_id, kind, native_request_id, native_call_id,
           summary, details_json, formatter_version, options_json, allows_free_text,
           status, expires_at, window_expires_at, window_basis, application_state,
           created_at, updated_at, revision
         )
         SELECT ?, workspace_id, project_id, mission_id, objective_id, id, session_id,
                ?, ?, ?, ?, ?, ?, 1, ?, ?, 'open', ?, ?, ?, 'pending', ?, ?, 1
           FROM agent_session_channels
          WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL
            AND state IN ('preparing', 'online', 'degraded')
          ${tx.dialect === 'postgres' ? 'FOR UPDATE' : ''}
         RETURNING project_id, mission_id, objective_id`,
      [
        id,
        sourceEventId,
        kind,
        nativeRequestId,
        nativeCallId,
        boundedSummary(summary),
        JSON.stringify(details ?? {}),
        JSON.stringify(storedOptions),
        allowsFreeText ? 1 : 0,
        expiresAt,
        windowExpiresAt,
        windowBasis,
        now,
        now,
        channel.id,
        ctx.workspace.id
      ]
    );
    if (!inserted) {
      throw new ServiceError('Session channel is no longer live', 'channel_not_live', 409);
    }
    await recordChange({
      ctx: txCtx,
      entityType: 'agent_request',
      entityId: id,
      operation: 'insert',
      entityRevision: 1,
      projectId: inserted.project_id,
      missionId: inserted.mission_id,
      objectiveId: inserted.objective_id
    });
  });
  return await getRequest({ ctx, requestId: id });
}

/**
 * Acquire or renew the waiter lease for a blocking adapter call.
 *
 * The lease id is minted by the caller's first acquisition and presented on every renewal, so
 * a second process cannot renew a lease it does not hold. A stale waiter that wakes up after
 * its lease expired and the request was released simply fails to renew and defers, which is
 * exactly the behavior wanted: the terminal already owns the decision.
 *
 * This deliberately does not touch `revision`. That counter is the compare-and-set token a
 * human card presents to `resolveRequest`, and the adapter renews this lease roughly every
 * 750ms for the whole life of the prompt. Bumping it here made the counter advance several
 * times per UI refresh, so every remote Allow/Deny lost the CAS and surfaced as a 409. A
 * renewal by the holder changes nothing a decision-maker is deciding about, so it is not a
 * revision.
 */
export async function acquireWaiterLease({
  ctx,
  requestId,
  leaseId = newId(),
  leaseSeconds = WAITER_LEASE_SECONDS
}: {
  ctx: ServiceContext;
  requestId: string;
  leaseId?: string;
  leaseSeconds?: number;
}): Promise<{ leaseId: string; leaseExpiresAt: string; request: AgentRequestRow }> {
  const now = nowIso();
  const leaseExpiresAt = addSeconds(now, leaseSeconds);
  const updated = await ctx.db.run(
    `UPDATE agent_requests
        SET waiter_lease_id = ?, waiter_lease_expires_at = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ? AND status = 'open' AND deleted_at IS NULL
        AND (
          waiter_lease_id IS NULL
          OR waiter_lease_id = ?
          OR waiter_lease_expires_at IS NULL
          OR waiter_lease_expires_at <= ?
        )`,
    [leaseId, leaseExpiresAt, now, requestId, ctx.workspace.id, leaseId, now]
  );
  if (updated.changes === 0) {
    throw new ServiceError(
      'Request is not open, or another waiter holds its lease',
      'waiter_lease_unavailable',
      409
    );
  }
  return { leaseId, leaseExpiresAt, request: await getRequest({ ctx, requestId }) };
}

const REQUEST_EXPIRED_SQL = '(waiter_lease_expires_at <= ? OR window_expires_at <= ?)';

/**
 * Release an open request to the terminal.
 *
 * This is the only correct way for a decision to stop being remotely answerable while its
 * session is still alive. It is a compare-and-set on `status = 'open'`: if a human resolved the
 * request a millisecond earlier, the CAS fails, the caller re-reads, and it emits the human's
 * decision instead of a contradictory one. Exactly one of the two outcomes reaches the harness.
 */
export async function releaseRequestToTerminal({
  ctx,
  requestId,
  reason
}: {
  ctx: ServiceContext;
  requestId: string;
  reason: ReleaseReason;
}): Promise<{ released: boolean; request: AgentRequestRow }> {
  const existing = await getRequest({ ctx, requestId });
  const released = await releaseOpenRequest({
    ctx,
    existing,
    reason,
    now: nowIso(),
    expiredAt: null
  });
  return { released, request: await getRequest({ ctx, requestId }) };
}

type RequestChangeIdentity = Pick<
  AgentRequestRow,
  'id' | 'revision' | 'project_id' | 'mission_id' | 'objective_id'
>;

async function releaseOpenRequest({
  ctx,
  existing,
  reason,
  now,
  expiredAt
}: {
  ctx: ServiceContext;
  existing: RequestChangeIdentity;
  reason: ReleaseReason;
  now: string;
  expiredAt: string | null;
}): Promise<boolean> {
  return ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    // Waiter renewals do not change revision, so a sweep must also recheck expiry.
    const updated = await tx.run(
      `UPDATE agent_requests
          SET status = 'released_to_terminal', released_reason = ?,
              waiter_lease_id = NULL, waiter_lease_expires_at = NULL,
              updated_at = ?, revision = ?
        WHERE id = ? AND workspace_id = ? AND status = 'open' AND revision = ?
          AND deleted_at IS NULL
          ${expiredAt === null ? '' : `AND ${REQUEST_EXPIRED_SQL}`}`,
      [
        reason,
        now,
        existing.revision + 1,
        existing.id,
        ctx.workspace.id,
        existing.revision,
        ...(expiredAt === null ? [] : [expiredAt, expiredAt])
      ]
    );
    if (updated.changes === 0) return false;
    await recordChange({
      ctx: txCtx,
      entityType: 'agent_request',
      entityId: existing.id,
      operation: 'update',
      entityRevision: existing.revision + 1,
      projectId: existing.project_id,
      missionId: existing.mission_id,
      objectiveId: existing.objective_id,
      changedFields: ['status', 'released_reason']
    });
    return true;
  });
}

/** A control-plane harness reported that its own TUI resolved the durable native permission. */
export async function markRequestResolvedElsewhere({
  ctx,
  requestId
}: {
  ctx: ServiceContext;
  requestId: string;
}): Promise<{ changed: boolean; request: AgentRequestRow }> {
  return releaseRequestToTerminal({ ctx, requestId, reason: 'local_activity' }).then(
    async result => {
      if (result.released) {
        await ctx.db.run(
          `UPDATE agent_requests SET released_reason = 'resolved_elsewhere' WHERE id = ?`,
          [requestId]
        );
        return { changed: true, request: await getRequest({ ctx, requestId }) };
      }
      return { changed: false, request: result.request };
    }
  );
}

/**
 * Record a human resolution under revision CAS with immutable attribution.
 *
 * The RBAC check, workspace policy ceiling, and project opt-in belong to the caller — this
 * layer will not resolve a request for an actor it cannot name, but it is not where the
 * permission-resolution permission is evaluated. That gate lives on the human REST surface,
 * which lands in Phase 2 along with the UI that needs it.
 */
export async function resolveRequest({
  ctx,
  requestId,
  resolution,
  expectedRevision
}: {
  ctx: ServiceContext;
  requestId: string;
  resolution: Record<string, unknown>;
  expectedRevision?: number;
}): Promise<{ resolved: boolean; request: AgentRequestRow }> {
  if (!ctx.actorWorkspaceUserId) {
    throw new ServiceError(
      'A request resolution requires an identified human actor',
      'resolver_required',
      403
    );
  }
  return await ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const existing = await getRequest({ ctx: txCtx, requestId });
    if (expectedRevision !== undefined && expectedRevision !== existing.revision) {
      throw new ServiceError('Request changed since it was read', 'agent_request_conflict', 409);
    }
    const now = nowIso();
    const isQuestion = existing.kind === 'question' || existing.kind === 'choice';
    const updated = await tx.run(
      `UPDATE agent_requests
          SET status = 'resolved', resolution_json = ?, resolved_by_workspace_user_id = ?,
              resolved_at = ?, waiter_lease_id = NULL, waiter_lease_expires_at = NULL,
              application_state = CASE WHEN kind IN ('question', 'choice') THEN 'emitted' ELSE application_state END,
              application_observed_at = CASE WHEN kind IN ('question', 'choice') THEN NULL ELSE application_observed_at END,
              updated_at = ?, revision = ?
        WHERE id = ? AND status = 'open' AND revision = ?`,
      [
        JSON.stringify(resolution),
        ctx.actorWorkspaceUserId,
        now,
        now,
        existing.revision + 1,
        requestId,
        existing.revision
      ]
    );
    if (updated.changes === 0) {
      // Lost to a release or another resolver. The caller re-reads and reports the truth rather
      // than telling the human their answer took effect.
      return { resolved: false, request: await getRequest({ ctx: txCtx, requestId }) };
    }
    await recordChange({
      ctx: txCtx,
      entityType: 'agent_request',
      entityId: requestId,
      operation: 'update',
      entityRevision: existing.revision + 1,
      projectId: existing.project_id,
      missionId: existing.mission_id,
      objectiveId: existing.objective_id,
      changedFields: [
        'status',
        'resolution_json',
        'resolved_by_workspace_user_id',
        ...(isQuestion ? ['application_state'] : [])
      ]
    });

    if (isQuestion && existing.mission_id && existing.project_id && existing.session_id) {
      const details = parseMetadataJson(existing.details_json);
      const optionId = typeof resolution.optionId === 'string' ? resolution.optionId.trim() : null;
      const options = requestOptions(existing);
      const option = optionId ? options.find(candidate => candidate.optionId === optionId) : null;
      const text = typeof resolution.text === 'string' ? resolution.text.trim() : '';
      const answerEventId = newId();
      await tx.run(
        `INSERT INTO mission_events
             (id, workspace_id, project_id, mission_id, objective_id, session_id,
              type, phase, summary, payload_json, source, actor_workspace_user_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'answer', 'execute', ?, ?, ?, ?, ?)`,
        [
          answerEventId,
          ctx.workspace.id,
          existing.project_id,
          existing.mission_id,
          existing.objective_id,
          existing.session_id,
          (option?.label ?? text) || 'Answer received',
          JSON.stringify({
            agentRequestId: existing.id,
            ...(optionId ? { optionId } : {}),
            ...(typeof details.missionEventId === 'string'
              ? { missionEventId: details.missionEventId }
              : {})
          }),
          ctx.source,
          ctx.actorWorkspaceUserId,
          now
        ]
      );
      await recordChange({
        ctx: txCtx,
        entityType: 'mission_event',
        entityId: answerEventId,
        operation: 'insert',
        projectId: existing.project_id,
        missionId: existing.mission_id,
        objectiveId: existing.objective_id
      });
      await tx.run(
        `UPDATE agent_sessions
            SET phase = 'execute', updated_at = ?, revision = revision + 1
          WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
        [now, existing.session_id, ctx.workspace.id]
      );
      await tx.run(
        `DELETE FROM mission_status_seen WHERE mission_id = ? AND status_id = 'blocking_question'`,
        [existing.mission_id]
      );
      await enqueueWebhookEvent(txCtx, {
        type: 'mission.unblocked',
        projectId: existing.project_id,
        entity: {
          missionId: existing.mission_id,
          objectiveId: existing.objective_id,
          sessionId: existing.session_id
        }
      });
      // Clears the pending ask the Live Activity was leading with.
      await enqueueLiveActivityRefreshForMission({
        db: tx,
        workspaceId: ctx.workspace.id,
        missionId: existing.mission_id,
        now
      });
    }
    return { resolved: true, request: await getRequest({ ctx: txCtx, requestId }) };
  });
}

/**
 * Record whether a resolution actually took effect in the harness.
 *
 * `emitted` means the adapter wrote the decision; `applied` means a later native event proved
 * it. The UI must never infer execution from emission — Cursor's allowlist precedence hazard is
 * a live example of a harness that can accept a decision and then ignore it.
 */
export async function recordRequestApplication({
  ctx,
  requestId,
  applicationState
}: {
  ctx: ServiceContext;
  requestId: string;
  applicationState: ApplicationState;
}): Promise<void> {
  const now = nowIso();
  await ctx.db.run(
    `UPDATE agent_requests
        SET application_state = ?, application_observed_at = ?, updated_at = ?
      WHERE id = ? AND workspace_id = ?`,
    [applicationState, now, now, requestId, ctx.workspace.id]
  );
}

/**
 * Sweep requests whose waiter lease or decision window expired.
 *
 * This is the server-side half of the kill-safety story. A request whose waiter is gone is
 * released to the terminal, not left open, because the harness has almost certainly already
 * drawn its own prompt by the time we notice.
 */
export async function releaseExpiredRequests({
  ctx,
  now = nowIso(),
  limit = 200
}: {
  ctx: ServiceContext;
  now?: string;
  limit?: number;
}): Promise<number> {
  const rows = await ctx.db.all<RequestChangeIdentity>(
    `SELECT id, revision, project_id, mission_id, objective_id FROM agent_requests
       WHERE workspace_id = ? AND status = 'open' AND deleted_at IS NULL
         AND ${REQUEST_EXPIRED_SQL}
       ORDER BY created_at ASC
       LIMIT ?`,
    [ctx.workspace.id, now, now, limit]
  );
  let released = 0;
  for (const existing of rows) {
    if (await releaseOpenRequest({ ctx, existing, reason: 'timeout', now, expiredAt: now })) {
      released += 1;
    }
  }
  return released;
}

/** One member's dismissal of a request's notification (ADR 0063). */
export type AgentRequestDismissal = {
  dismissedRevision: number;
  dismissedAt: string;
};

function dismissalTimestamp(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * Read the caller's dismissals for a set of requests, keyed by request id.
 *
 * Dismissal is per workspace member: one person dismissing a card never hides the question from
 * anyone else. A dismissal applies only to the revision it was made at, so a request whose
 * revision moved on is returned without one and its card appears again. A caller that is not an
 * identified member (no `actorWorkspaceUserId`) has no dismissals.
 */
export async function readRequestDismissals({
  db,
  workspaceUserIds,
  requests
}: {
  db: ServiceContext['db'];
  workspaceUserIds: readonly string[];
  requests: ReadonlyArray<Pick<AgentRequestRow, 'id' | 'revision'>>;
}): Promise<Map<string, AgentRequestDismissal>> {
  const result = new Map<string, AgentRequestDismissal>();
  if (workspaceUserIds.length === 0 || requests.length === 0) return result;
  const revisionById = new Map(requests.map(request => [request.id, request.revision]));
  const ids = [...revisionById.keys()];
  const rows = await db.all<{
    agent_request_id: string;
    dismissed_revision: number;
    dismissed_at: unknown;
  }>(
    `SELECT agent_request_id, dismissed_revision, dismissed_at FROM agent_request_dismissals
      WHERE workspace_user_id IN (${workspaceUserIds.map(() => '?').join(', ')})
        AND agent_request_id IN (${ids.map(() => '?').join(', ')})`,
    [...workspaceUserIds, ...ids]
  );
  for (const row of rows) {
    if (Number(row.dismissed_revision) !== revisionById.get(row.agent_request_id)) continue;
    result.set(row.agent_request_id, {
      dismissedRevision: Number(row.dismissed_revision),
      dismissedAt: dismissalTimestamp(row.dismissed_at)
    });
  }
  return result;
}

/**
 * Dismiss or restore the calling member's notification for a request.
 *
 * This is a view preference, not a decision: it never touches the request row, so status,
 * revision, waiter lease, delivery and answerability are exactly as they were. Only an open
 * request can be dismissed (409 `agent_request_not_open`); restoring is always allowed and is a
 * no-op when nothing is dismissed. Dismissing records the request's current revision; when
 * `expectedRevision` is given and differs, the caller is dismissing something it has not seen
 * and gets 409 `agent_request_conflict`. Both writes are idempotent and append one
 * `agent_request` change only when the stored state changed, so open clients reload requests.
 */
export async function setRequestDismissal({
  ctx,
  requestId,
  dismissed,
  expectedRevision
}: {
  ctx: ServiceContext;
  requestId: string;
  dismissed: boolean;
  expectedRevision?: number;
}): Promise<{
  changed: boolean;
  request: AgentRequestRow;
  dismissal: AgentRequestDismissal | null;
}> {
  const workspaceUserId = ctx.actorWorkspaceUserId;
  if (!workspaceUserId) {
    throw new ServiceError(
      'Dismissing a request requires an identified workspace member',
      'actor_required',
      403
    );
  }
  return await ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const request = await getRequest({ ctx: txCtx, requestId });
    const current = await tx.get<{ dismissed_revision: number }>(
      `SELECT dismissed_revision FROM agent_request_dismissals
        WHERE agent_request_id = ? AND workspace_user_id = ?`,
      [requestId, workspaceUserId]
    );
    let changed = false;
    if (dismissed) {
      if (request.status !== 'open') {
        throw new ServiceError(
          'Only an open request can be dismissed',
          'agent_request_not_open',
          409
        );
      }
      if (expectedRevision !== undefined && expectedRevision !== request.revision) {
        throw new ServiceError('Request changed since it was read', 'agent_request_conflict', 409);
      }
      if (!current || Number(current.dismissed_revision) !== request.revision) {
        await tx.run(
          `INSERT INTO agent_request_dismissals
               (agent_request_id, workspace_user_id, dismissed_revision, dismissed_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (agent_request_id, workspace_user_id)
             DO UPDATE SET dismissed_revision = excluded.dismissed_revision,
                           dismissed_at = excluded.dismissed_at`,
          [requestId, workspaceUserId, request.revision, nowIso()]
        );
        changed = true;
      }
    } else if (current) {
      await tx.run(
        `DELETE FROM agent_request_dismissals
          WHERE agent_request_id = ? AND workspace_user_id = ?`,
        [requestId, workspaceUserId]
      );
      // Removing a dismissal of an older revision changes nothing a client shows.
      changed = Number(current.dismissed_revision) === request.revision;
    }
    if (changed) {
      await recordChange({
        ctx: txCtx,
        entityType: 'agent_request',
        entityId: requestId,
        operation: 'update',
        entityRevision: request.revision,
        projectId: request.project_id,
        missionId: request.mission_id,
        objectiveId: request.objective_id,
        changedFields: ['dismissal']
      });
    }
    const dismissals = await readRequestDismissals({
      db: tx,
      workspaceUserIds: [workspaceUserId],
      requests: [request]
    });
    return { changed, request, dismissal: dismissals.get(requestId) ?? null };
  });
}
