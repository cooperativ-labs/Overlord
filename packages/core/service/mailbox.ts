import { PERMISSIONS } from '@overlord/auth';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { emitNotification } from './notifications/notifications.js';
import { workspaceActorHasPermission } from './actor-permissions.js';
import { claudeWakeRequestSql, enqueueClaudeWake } from './claude-cloud-wake.js';
import { CLAUDE_WAKE_TOPIC } from './claude-cloud-wake-policy.js';
import type { ServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import {
  assertCoordinationEnabled,
  authorizeCoordinator,
  CoordinationError
} from './orchestrations.js';
import { hashSessionKey, newId, nowIso, sqlPlaceholders, toIsoOrNull } from './util.js';
import { enqueueWorkerJob } from './worker-jobs.js';

export type MailboxActor = { coordinatorKey: string } | { sessionKey: string };

type Participant = {
  orchestrationId: string;
  endpoint: string;
  sessionId?: string;
  history: boolean;
  closed: boolean;
  scope: unknown[];
  secret: string;
};

const coordinator = 'orchestrator';
const liveStatuses = "('queued','claimed','launching','launched','delegated')";
const cursorLifetime = 86_400_000;

/**
 * Operation ID prefix of the completion Overlord stores for an accepted
 * delivery (ADR 0187). Agents cannot send a colon, so only the server writes
 * such a row and a message's `completion` field cannot be forged.
 */
const COMPLETION_OPERATION_PREFIX = 'delivery:';
const COMPLETION_TITLE_LIMIT = 200;
const COMPLETION_SUMMARY_LIMIT = 1000;
/**
 * Operation ID prefix of the interruption notice Overlord stores when a
 * coordinated worker's turn is interrupted (ADR 0192). Server-written only,
 * like the completion, so a message's `interruption` field cannot be forged.
 */
const INTERRUPTION_OPERATION_PREFIX = 'interrupt:';

/** A blocking worker question may be escalated to the human this long after storage (ADR 0177). */
export const ESCALATION_DELAY_MS = 900_000;
/** The idle-worker owner notice waits this much longer, so a waiting worker escalates first. */
export const IDLE_NOTICE_GRACE_MS = 60_000;
/** Durable job that checks one blocking question once it is due. Payload `{ messageId }`. */
export const COORDINATION_QUESTION_DUE_JOB_TYPE = 'overlord.coordination.question.due.v1';
/** The human-readable form of a per-mission escalation number (ADR 0184). */
export function escalationReference(number: number): string {
  return `Q${number}`;
}

/**
 * Fixed human question naming the escalation reference (ADR 0177, ADR 0184).
 * Message text never crosses into the human flow; the reference is server-generated.
 */
export function escalationQuestion(reference: string): string {
  return `A worker has waited 15 minutes for its coordinator to answer blocking question ${reference}. Answer here to unblock it. Question ${reference} is in the private coordination thread for this objective.`;
}

export async function mailboxTransaction<T>(
  ctx: ServiceContext,
  fn: (tx: ServiceContext) => Promise<T>
): Promise<T> {
  return ctx.db.transaction(async db => {
    // Start the SQLite write transaction before taking a snapshot. The adapter
    // serializes calls on one handle and busy_timeout covers competing handles.
    if (db.dialect === 'sqlite')
      await db.run('UPDATE orchestrations SET mailbox_sequence = mailbox_sequence WHERE 1 = 0');
    return fn({ ...ctx, db });
  });
}

async function worker(ctx: ServiceContext, missionId: string, key: string) {
  const { db, workspace, actorWorkspaceUserId } = ctx;
  if (
    Array.isArray(ctx.allowedProjectIds) ||
    !(await workspaceActorHasPermission(ctx, ctx, PERMISSIONS.SESSION_ATTACH))
  )
    throw new CoordinationError('permission_denied', 403);
  const scope = [workspace.id, missionId, actorWorkspaceUserId, hashSessionKey(key)];
  const sessionSql = `SELECT s.id, s.execution_request_id, s.objective_id
    FROM agent_sessions s
    JOIN workspace_users u ON u.id = s.created_by_workspace_user_id AND u.workspace_id = s.workspace_id
    JOIN missions m ON m.id = s.mission_id AND m.workspace_id = s.workspace_id
    JOIN projects p ON p.id = m.project_id AND p.workspace_id = m.workspace_id
    JOIN workspaces w ON w.id = m.workspace_id
    WHERE s.workspace_id = ? AND s.mission_id = ? AND u.id = ? AND s.session_key_hash = ?
      AND s.ended_at IS NULL AND s.deleted_at IS NULL AND u.status = 'active' AND u.deleted_at IS NULL
      AND m.deleted_at IS NULL AND p.deleted_at IS NULL AND w.deleted_at IS NULL`;
  const session = await db.get<{
    id: string;
    execution_request_id: string | null;
    objective_id: string | null;
  }>(sessionSql + (db.dialect === 'postgres' ? ' FOR SHARE OF m, u' : ''), scope);
  if (!session) throw new CoordinationError('invalid_key', 401);
  if (!session.execution_request_id) throw new CoordinationError('not_found', 404);
  const relationshipSql = `FROM execution_requests r
    JOIN orchestrations o ON o.id = r.orchestration_id AND o.mission_id = r.mission_id
      AND o.workspace_id = r.workspace_id
    JOIN workspace_users u ON u.id = o.owner_id AND u.profile_id = o.profile_id
      AND u.workspace_id = o.workspace_id
    WHERE r.id = ? AND r.workspace_id = ? AND r.mission_id = ? AND r.objective_id = ?
      AND o.owner_id = ? AND r.requested_by_workspace_user_id = u.id`;
  const relationshipScope = [
    session.execution_request_id,
    workspace.id,
    missionId,
    session.objective_id,
    actorWorkspaceUserId
  ];
  const lock = await db.get(
    `SELECT o.id ${relationshipSql}${db.dialect === 'postgres' ? ' FOR UPDATE OF o' : ''}`,
    relationshipScope
  );
  if (!lock) throw new CoordinationError('not_found', 404);
  const row = await db.get<{
    id: string;
    mailbox_session_id: string | null;
    mailbox_generation: number;
    mailbox_completed_at: string | null;
    revoked_at: string | null;
    closed_at: string | null;
  }>(
    `SELECT o.id, o.revoked_at, o.closed_at, r.mailbox_session_id, r.mailbox_generation,
      r.mailbox_completed_at ${relationshipSql}${db.dialect === 'postgres' ? ' FOR UPDATE OF r' : ''}`,
    relationshipScope
  );
  if (!row) throw new CoordinationError('not_found', 404);
  if (!(await db.get(sessionSql, scope))) throw new CoordinationError('invalid_key', 401);
  if (row.revoked_at) throw new CoordinationError('orchestration_revoked', 403);
  if (row.mailbox_session_id !== session.id) throw new CoordinationError('mailbox_replaced', 403);
  return {
    orchestrationId: row.id,
    endpoint: session.execution_request_id,
    sessionId: session.id,
    history: row.mailbox_completed_at !== null,
    closed: row.closed_at !== null,
    binding: [session.id, row.mailbox_generation]
  };
}

export async function mailboxParticipant(
  ctx: ServiceContext,
  missionId: string,
  actor: MailboxActor
): Promise<Participant> {
  const owner =
    'coordinatorKey' in actor
      ? await authorizeCoordinator(ctx, missionId, actor.coordinatorKey, false, true)
      : null;
  const holder = 'sessionKey' in actor ? await worker(ctx, missionId, actor.sessionKey) : null;
  const id = (owner ?? holder)!.orchestrationId;
  const row = await ctx.db.get<{ generation: number; mailbox_cursor_secret: string | null }>(
    'SELECT generation, mailbox_cursor_secret FROM orchestrations WHERE id = ?',
    [id]
  );
  let secret = row!.mailbox_cursor_secret;
  if (!secret) {
    secret = randomBytes(32).toString('base64url');
    await ctx.db.run('UPDATE orchestrations SET mailbox_cursor_secret = ? WHERE id = ?', [
      secret,
      id
    ]);
  }
  return {
    orchestrationId: id,
    endpoint: holder?.endpoint ?? coordinator,
    sessionId: holder?.sessionId,
    history: holder?.history ?? false,
    closed: holder?.closed ?? Boolean(owner?.closedAt),
    scope: [ctx.workspace.id, missionId, id, holder?.binding ?? row!.generation],
    secret
  };
}

export function mailboxCursor(participant: Participant, stream: unknown[], value: string) {
  const data = Buffer.from(JSON.stringify([Date.now() + cursorLifetime, value])).toString(
    'base64url'
  );
  return `${data}.${signature(participant, stream, data).toString('base64url')}`;
}

function signature(participant: Participant, stream: unknown[], data: string) {
  return createHmac('sha256', participant.secret)
    .update(JSON.stringify([participant.scope, participant.endpoint, stream, data]))
    .digest();
}

export function readMailboxCursor(
  participant: Participant,
  stream: unknown[],
  cursor: string
): string {
  if (/^[\w-]{1,256}\.[\w-]{43}$/.test(cursor)) {
    const [data, mac] = cursor.split('.') as [string, string];
    const actual = Buffer.from(mac, 'base64url');
    if (
      actual.length === 32 &&
      actual.toString('base64url') === mac &&
      timingSafeEqual(actual, signature(participant, stream, data))
    ) {
      const [expires, value] = JSON.parse(Buffer.from(data, 'base64url').toString());
      if (expires > Date.now()) return value;
    }
  }
  throw new CoordinationError('invalid_cursor', 400);
}

function requestScope(ctx: ServiceContext, missionId: string, who: Participant, id: string) {
  if (who.endpoint !== coordinator && who.endpoint !== id)
    throw new CoordinationError('not_found', 404);
  return [ctx.workspace.id, missionId, who.orchestrationId, id];
}

async function threadRequest(ctx: ServiceContext, missionId: string, who: Participant, id: string) {
  const row = await ctx.db.get<{
    status: string;
    deleted_at: string | null;
    mailbox_completed_at: string | null;
    delegation_expires_at: string | null;
    objective_deleted_at: string | null;
  }>(
    `SELECT r.status, r.deleted_at, r.mailbox_completed_at, r.delegation_expires_at,
       o.deleted_at AS objective_deleted_at
     FROM execution_requests r JOIN objectives o ON o.id = r.objective_id
       AND o.workspace_id = r.workspace_id AND o.mission_id = r.mission_id
     WHERE r.workspace_id = ? AND r.mission_id = ? AND r.orchestration_id = ? AND r.id = ?
     ${ctx.db.dialect === 'postgres' ? 'FOR UPDATE OF r' : ''}`,
    requestScope(ctx, missionId, who, id)
  );
  if (!row) throw new CoordinationError('not_found', 404);
  return row;
}

type Send = {
  operationId: string;
  to: string;
  kind: string;
  body: string;
  inReplyTo?: string;
  needsReply?: boolean;
  blocking?: boolean;
};

function receipt(row: { id: string; request_id: string; stored_at: string }) {
  return { messageId: row.id, threadId: row.request_id, storedAt: toIsoOrNull(row.stored_at)! };
}

function sendLimit() {
  const configured = Number(process.env.OVERLORD_MAILBOX_SENDS_PER_MINUTE);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 60;
}

export async function sendMailboxMessage(
  ctx: ServiceContext,
  missionId: string,
  actor: MailboxActor,
  input: Send
) {
  const needsReply = input.needsReply ?? input.kind === 'question';
  const blocking = input.blocking ?? false;
  const bytes = Buffer.byteLength(input.body);
  if (bytes > 8192) throw new CoordinationError('body_too_large', 413);
  if (
    !input.body.trim() ||
    !input.kind ||
    Buffer.byteLength(input.kind) > 64 ||
    !/^[\w-]{1,128}$/.test(input.operationId) ||
    !input.to ||
    input.inReplyTo === '' ||
    (input.kind === 'answer' && (needsReply || !input.inReplyTo))
  ) {
    throw new CoordinationError('invalid_input', 400);
  }
  return mailboxTransaction(ctx, async tx => {
    const db = tx.db;
    const who = await mailboxParticipant(tx, missionId, actor);
    if (who.history) throw new CoordinationError('history_only', 403);
    const from = who.endpoint;
    if ((from === coordinator) === (input.to === coordinator))
      throw new CoordinationError('not_found', 404);
    if (blocking && (from === coordinator || input.kind !== 'question' || !needsReply))
      throw new CoordinationError('invalid_input', 400);
    const requestId = from === coordinator ? input.to : from;
    const senderScope = [who.orchestrationId, from];
    const body = Buffer.from(input.body).toString('base64');
    const kind = Buffer.from(input.kind).toString('base64');
    const digest = hashSessionKey(
      JSON.stringify([input.to, kind, body, input.inReplyTo ?? null, needsReply, blocking])
    );
    const prior = await db.get<MessageRow>(
      'SELECT id, request_id, stored_at, payload_digest FROM orchestration_messages WHERE orchestration_id = ? AND sender = ? AND operation_id = ?',
      [...senderScope, input.operationId]
    );
    if (prior) {
      if (prior.payload_digest !== digest) throw new CoordinationError('operation_conflict');
      return receipt(prior);
    }
    // ADR 0179: an identical retry above still returns its stored receipt.
    assertCoordinationEnabled();
    const request = await threadRequest(tx, missionId, who, requestId).catch(error => {
      // Fixed text: it never confirms that the request exists.
      if (from === coordinator && error instanceof CoordinationError && error.code === 'not_found')
        throw new CoordinationError(
          'not_found',
          404,
          'This coordinator has no such execution request. If you launched it without this coordinator, re-send launch-objectives for its objective with this coordinator key to adopt it, then send again.'
        );
      throw error;
    });
    if (who.closed) throw new CoordinationError('orchestration_closed');
    const now = nowIso();
    if (
      request.status === 'expired' ||
      (request.status === 'delegated' &&
        request.delegation_expires_at &&
        Date.parse(request.delegation_expires_at) <= Date.parse(now))
    )
      throw new CoordinationError('request_expired');
    if (
      request.deleted_at ||
      request.objective_deleted_at ||
      request.mailbox_completed_at ||
      !['queued', 'claimed', 'launching', 'launched', 'delegated'].includes(request.status)
    )
      throw new CoordinationError('request_dead');
    if (input.inReplyTo) {
      const parent = await db.get<MessageRow>(
        `SELECT sender, needs_reply, answered_at, escalated_at FROM orchestration_messages
         WHERE orchestration_id = ? AND request_id = ? AND id = ?`,
        [who.orchestrationId, requestId, input.inReplyTo]
      );
      if (!parent || (input.kind === 'answer' && (parent.sender === from || !parent.needs_reply)))
        throw new CoordinationError('invalid_reply', 400);
      // First answer wins. Once escalated, only the human request settles it.
      if (input.kind === 'answer' && (parent.answered_at || parent.escalated_at))
        throw new CoordinationError('already_settled');
    }
    const recent = await db.get<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM orchestration_messages WHERE orchestration_id = ? AND sender = ? AND stored_at > ?',
      [...senderScope, new Date(Date.parse(now) - 60_000).toISOString()]
    );
    if (Number(recent?.count) >= sendLimit()) throw new CoordinationError('rate_limited', 429);
    const counter = await db.get<{ sequence: string }>(
      `UPDATE orchestrations SET mailbox_sequence = mailbox_sequence + 1 WHERE id = ?
       RETURNING CAST(mailbox_sequence AS TEXT) AS sequence`,
      [who.orchestrationId]
    );
    const message = { id: newId(), request_id: requestId, stored_at: now };
    await db.run(
      `INSERT INTO orchestration_messages
       (id,workspace_id,mission_id,orchestration_id,request_id,sequence,sender,sender_session_id,
        recipient,operation_id,payload_digest,kind_base64,body_base64,needs_reply,blocking,in_reply_to,stored_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        message.id,
        ctx.workspace.id,
        missionId,
        who.orchestrationId,
        requestId,
        counter!.sequence,
        from,
        who.sessionId ?? null,
        input.to,
        input.operationId,
        digest,
        kind,
        body,
        Number(needsReply),
        Number(blocking),
        input.inReplyTo ?? null,
        now
      ]
    );
    if (input.kind === 'answer')
      await db.run(
        'UPDATE orchestration_messages SET answered_at = ?, answer_message_id = ? WHERE id = ?',
        [now, message.id, input.inReplyTo]
      );
    if (from !== coordinator && input.to === coordinator && input.kind === 'question' && needsReply)
      await enqueueClaudeWake(
        db,
        ctx.workspace.id,
        who.orchestrationId,
        message.id,
        'questions',
        now
      );
    if (from === coordinator && input.kind === 'question' && needsReply)
      await enqueueClaudeWake(
        db,
        ctx.workspace.id,
        who.orchestrationId,
        message.id,
        'questions',
        now,
        undefined,
        requestId
      );
    if (blocking)
      await enqueueWorkerJob({
        db,
        workspaceId: ctx.workspace.id,
        type: COORDINATION_QUESTION_DUE_JOB_TYPE,
        dedupeBy: { field: 'messageId', value: message.id },
        payload: { messageId: message.id },
        maxAttempts: 5,
        now,
        runAfter: new Date(
          Date.parse(now) + ESCALATION_DELAY_MS + IDLE_NOTICE_GRACE_MS
        ).toISOString()
      });
    return receipt(message);
  });
}

type MessageRow = {
  id: string;
  orchestration_id: string;
  request_id: string;
  wire_sequence: string;
  sender: string;
  recipient: string;
  payload_digest: string;
  kind_base64: string;
  body_base64: string;
  needs_reply: number;
  blocking: number;
  in_reply_to: string | null;
  stored_at: string;
  fetched_at: string | null;
  acknowledged_at: string | null;
  answered_at: string | null;
  answer_message_id: string | null;
  escalated_at: string | null;
  escalation_number: number | string | null;
  escalation_request_id: string | null;
  human_answered_at: string | null;
  undeliverable_at: string | null;
  operation_id: string;
  objective_id: string;
};

// Terminal request state is durable. Project it at read time, including a
// lapsed lease that the runner sweep has not processed yet.
const undeliverable = `CASE WHEN m.recipient = 'orchestrator' OR m.acknowledged_at IS NOT NULL THEN NULL
  WHEN r.mailbox_completed_at IS NOT NULL THEN r.mailbox_completed_at
  WHEN r.deleted_at IS NOT NULL THEN r.deleted_at
  WHEN o.deleted_at IS NOT NULL THEN o.deleted_at
  WHEN r.status IN ('delegated','expired') AND r.delegation_expires_at <= ? THEN r.delegation_expires_at
  WHEN r.status NOT IN ${liveStatuses} THEN r.updated_at END`;
const messagesFrom = `FROM orchestration_messages m JOIN execution_requests r ON r.id = m.request_id
  AND r.workspace_id = m.workspace_id AND r.mission_id = m.mission_id
  AND r.orchestration_id = m.orchestration_id
  JOIN objectives o ON o.id = r.objective_id AND o.workspace_id = r.workspace_id
    AND o.mission_id = r.mission_id`;
const inboxScope = `m.orchestration_id = ? AND m.recipient = ?`;
// Only a human resolution of the escalated request stamps the answer time.
const humanAnswer = `(SELECT q.resolved_at FROM agent_requests q
  WHERE q.id = m.escalation_request_id AND q.workspace_id = m.workspace_id
    AND q.status = 'resolved')`;

function wire(row: MessageRow) {
  return {
    ...receipt(row),
    executionRequestId: row.request_id,
    sequence: row.wire_sequence,
    from: row.sender,
    to: row.recipient,
    kind: Buffer.from(row.kind_base64, 'base64').toString(),
    body: Buffer.from(row.body_base64, 'base64').toString(),
    needsReply: Boolean(row.needs_reply),
    blocking: Boolean(row.blocking),
    inReplyTo: row.in_reply_to ?? undefined,
    fetchedAt: toIsoOrNull(row.fetched_at) ?? undefined,
    acknowledgedAt: toIsoOrNull(row.acknowledged_at) ?? undefined,
    answeredAt: toIsoOrNull(row.answered_at ?? row.human_answered_at) ?? undefined,
    answerMessageId: row.answer_message_id ?? undefined,
    escalatedAt: toIsoOrNull(row.escalated_at) ?? undefined,
    undeliverableAt: toIsoOrNull(row.undeliverable_at) ?? undefined,
    completion: row.operation_id.startsWith(COMPLETION_OPERATION_PREFIX)
      ? {
          outcome: 'delivered' as const,
          deliveryId: row.operation_id.slice(COMPLETION_OPERATION_PREFIX.length),
          objectiveId: row.objective_id
        }
      : undefined,
    interruption: row.operation_id.startsWith(INTERRUPTION_OPERATION_PREFIX)
      ? {
          eventId: row.operation_id.slice(INTERRUPTION_OPERATION_PREFIX.length),
          objectiveId: row.objective_id
        }
      : undefined,
    transport: []
  };
}

async function recordFetch(ctx: ServiceContext, who: Participant, rows: MessageRow[], now: string) {
  if (who.history) return;
  const pending = rows.filter(
    row => row.recipient === who.endpoint && !row.fetched_at && !row.undeliverable_at
  );
  if (!pending.length) return;
  await ctx.db.run(
    `UPDATE orchestration_messages SET fetched_at = ? WHERE id IN (${pending.map(() => '?').join(',')})`,
    [now, ...pending.map(row => row.id)]
  );
  for (const row of pending) row.fetched_at = now;
}

export async function mailboxActivity(ctx: ServiceContext, who: Participant, now = nowIso()) {
  const row = await ctx.db.get<{ unread: string | number; latest: string }>(
    `SELECT COUNT(CASE WHEN m.acknowledged_at IS NULL AND (${undeliverable}) IS NULL THEN 1 END) AS unread,
      CAST(COALESCE(MAX(m.sequence),0) AS TEXT) AS latest ${messagesFrom} WHERE ${inboxScope}`,
    [now, who.orchestrationId, who.endpoint]
  );
  return { unreadMessages: Number(row!.unread), latestInboxSequence: row!.latest };
}

type Page = { cursor?: string; limit: number };

export async function readMailboxInbox(
  ctx: ServiceContext,
  missionId: string,
  actor: MailboxActor,
  { cursor, limit, waitMs }: Page & { waitMs: number }
) {
  const deadline = performance.now() + waitMs;
  const stream = ['inbox'];
  let position = cursor;
  for (;;) {
    const page = await mailboxTransaction(ctx, async tx => {
      const who = await mailboxParticipant(tx, missionId, actor);
      if (who.history) throw new CoordinationError('history_only', 403);
      const after = position === undefined ? '0' : readMailboxCursor(who, stream, position);
      const now = nowIso();
      const rows = await tx.db.all<MessageRow>(
        `SELECT m.*, r.objective_id, CAST(m.sequence AS TEXT) AS wire_sequence, NULL AS undeliverable_at,
         ${humanAnswer} AS human_answered_at
         ${messagesFrom} WHERE ${inboxScope} AND m.acknowledged_at IS NULL AND m.sequence > ?
         AND (${undeliverable}) IS NULL ORDER BY m.sequence LIMIT ?`,
        [who.orchestrationId, who.endpoint, after, now, limit]
      );
      await recordFetch(tx, who, rows, now);
      const activity = await mailboxActivity(tx, who, now);
      return {
        messages: rows.map(wire),
        nextCursor:
          rows.length || position === undefined
            ? mailboxCursor(who, stream, rows.at(-1)?.wire_sequence ?? after)
            : position,
        outstandingCount: activity.unreadMessages
      };
    });
    const remaining = deadline - performance.now();
    if (page.messages.length || remaining <= 0) return page;
    position = page.nextCursor;
    await delay(Math.min(remaining, 250));
  }
}

export async function readMailboxThread(
  ctx: ServiceContext,
  missionId: string,
  actor: MailboxActor,
  threadId: string,
  { cursor, limit }: Page
) {
  return mailboxTransaction(ctx, async tx => {
    const who = await mailboxParticipant(tx, missionId, actor);
    await threadRequest(tx, missionId, who, threadId);
    const stream = ['thread', threadId];
    const after = cursor === undefined ? '0' : readMailboxCursor(who, stream, cursor);
    const now = nowIso();
    const rows = await tx.db.all<MessageRow>(
      `SELECT m.*, r.objective_id, CAST(m.sequence AS TEXT) AS wire_sequence, ${undeliverable} AS undeliverable_at,
       ${humanAnswer} AS human_answered_at
       ${messagesFrom} WHERE m.orchestration_id = ? AND m.request_id = ? AND m.sequence > ?
       ORDER BY m.sequence LIMIT ?`,
      [now, who.orchestrationId, threadId, after, limit + 1]
    );
    const more = rows.length > limit;
    if (more) rows.pop();
    await recordFetch(tx, who, rows, now);
    return {
      messages: rows.map(wire),
      nextCursor: more ? mailboxCursor(who, stream, rows.at(-1)!.wire_sequence) : null
    };
  });
}

export async function acknowledgeMailbox(
  ctx: ServiceContext,
  missionId: string,
  actor: MailboxActor,
  ids: string[]
) {
  return mailboxTransaction(ctx, async tx => {
    const who = await mailboxParticipant(tx, missionId, actor);
    if (who.history) throw new CoordinationError('history_only', 403);
    const now = nowIso();
    const rows = await tx.db.all<Pick<MessageRow, 'id' | 'acknowledged_at' | 'undeliverable_at'>>(
      `SELECT m.id, m.acknowledged_at, ${undeliverable} AS undeliverable_at
       ${messagesFrom} WHERE ${inboxScope} AND m.id IN (${ids.map(() => '?').join(',')}) ORDER BY m.sequence`,
      [now, who.orchestrationId, who.endpoint, ...ids]
    );
    if (rows.length !== ids.length || rows.some(row => row.undeliverable_at))
      throw new CoordinationError('not_found', 404);
    await tx.db.run(
      `UPDATE orchestration_messages SET acknowledged_at = ? WHERE acknowledged_at IS NULL
       AND id IN (${ids.map(() => '?').join(',')})`,
      [now, ...ids]
    );
    const times = new Map(rows.map(row => [row.id, toIsoOrNull(row.acknowledged_at) ?? now]));
    return {
      acknowledgements: ids.map(messageId => ({ messageId, acknowledgedAt: times.get(messageId)! }))
    };
  });
}

/**
 * Outstanding incoming mail for a live worker session that currently holds its
 * request's mailbox (ADR 0177). Undefined when the session is not coordinated,
 * was displaced, the request is sealed or coordination was revoked, so an
 * ordinary check-in never reveals or depends on the mailbox.
 */
export async function workerUnreadMessages(
  ctx: ServiceContext,
  sessionId: string,
  now = nowIso()
): Promise<number | undefined> {
  const binding = await ctx.db.get<{ request_id: string; orchestration_id: string }>(
    `SELECT r.id AS request_id, o.id AS orchestration_id
     FROM agent_sessions s
     JOIN execution_requests r ON r.id = s.execution_request_id AND r.workspace_id = s.workspace_id
       AND r.mission_id = s.mission_id AND r.objective_id = s.objective_id
     JOIN orchestrations o ON o.id = r.orchestration_id AND o.workspace_id = r.workspace_id
       AND o.mission_id = r.mission_id
     WHERE s.id = ? AND s.workspace_id = ? AND s.ended_at IS NULL AND s.deleted_at IS NULL
       AND r.mailbox_session_id = s.id AND r.mailbox_completed_at IS NULL AND r.deleted_at IS NULL
       AND o.revoked_at IS NULL AND o.owner_id = s.created_by_workspace_user_id
       AND r.requested_by_workspace_user_id = o.owner_id`,
    [sessionId, ctx.workspace.id]
  );
  if (!binding) return undefined;
  const row = await ctx.db.get<{ unread: string | number }>(
    `SELECT COUNT(*) AS unread ${messagesFrom}
     WHERE ${inboxScope} AND m.acknowledged_at IS NULL AND (${undeliverable}) IS NULL`,
    [binding.orchestration_id, binding.request_id, now]
  );
  return Number(row?.unread ?? 0);
}

/** The coordinated run a delivery seals, locked for the rest of the delivery transaction. */
export type DeliveredRun = {
  /** Every unsealed request associated with the delivering session, in lock order. */
  requests: { requestId: string; orchestrationId: string }[];
  /** The newest associated request, which receives the completion alert. */
  alert: { requestId: string; orchestrationId: string };
  /**
   * Coordinator questions to these requests that still need a reply (ADR 0177,
   * Q4). Zero unless the delivering session belongs to the coordinator's owner
   * and coordination was not revoked, so an unrelated session learns nothing.
   */
  unanswered: number;
};

/**
 * Resolves and locks the run a delivery seals (ADR 0175, 0177). Delivery
 * matches the original launch session or the session's own request, so a
 * displaced worker still seals its successor's run; the warning, the seal and
 * the completion alert all use this one locked set. Locks follow the
 * established order: the caller holds the mission, then orchestrations, then
 * requests, so a racing send either commits first and is counted or finds the
 * run sealed. Reads no message content and never moves the mailbox holder.
 */
export async function lockDeliveredRun(
  ctx: ServiceContext,
  scope: { missionId: string; objectiveId: string; sessionId: string }
): Promise<DeliveredRun | undefined> {
  const { db } = ctx;
  if (db.dialect === 'sqlite')
    await db.run('UPDATE orchestrations SET mailbox_sequence = mailbox_sequence WHERE 1 = 0');
  const association = `FROM execution_requests r
    WHERE r.workspace_id = ? AND r.mission_id = ? AND r.objective_id = ?
      AND r.orchestration_id IS NOT NULL AND r.mailbox_completed_at IS NULL
      AND (r.launched_session_id = ? OR r.id = (SELECT execution_request_id FROM agent_sessions
        WHERE id = ? AND workspace_id = ?))`;
  const params = [
    ctx.workspace.id,
    scope.missionId,
    scope.objectiveId,
    scope.sessionId,
    scope.sessionId,
    ctx.workspace.id
  ];
  const candidates = await db.all<{ orchestration_id: string }>(
    `SELECT DISTINCT r.orchestration_id ${association}`,
    params
  );
  if (!candidates.length) return undefined;
  const orchestrationIds = candidates.map(row => row.orchestration_id).sort();
  if (db.dialect === 'postgres')
    for (const id of orchestrationIds)
      await db.get('SELECT id FROM orchestrations WHERE id = ? FOR UPDATE', [id]);
  // Re-read under the locks: a competing delivery may have sealed the run.
  const rows = await db.all<{ id: string; orchestration_id: string; created_at: string }>(
    `SELECT r.id, r.orchestration_id, r.created_at ${association}
       AND r.orchestration_id IN (${sqlPlaceholders(orchestrationIds.length)})
     ORDER BY r.id${db.dialect === 'postgres' ? ' FOR UPDATE OF r' : ''}`,
    [...params, ...orchestrationIds]
  );
  if (!rows.length) return undefined;
  const newest = [...rows].sort(
    (a, b) =>
      Date.parse(toIsoOrNull(b.created_at)!) - Date.parse(toIsoOrNull(a.created_at)!) ||
      b.id.localeCompare(a.id)
  )[0]!;
  const requestIds = rows.map(row => row.id);
  const count = await db.get<{ count: string | number }>(
    `SELECT COUNT(*) AS count FROM orchestration_messages m
     JOIN execution_requests r ON r.id = m.request_id AND r.workspace_id = m.workspace_id
       AND r.orchestration_id = m.orchestration_id
     JOIN orchestrations o ON o.id = r.orchestration_id AND o.workspace_id = r.workspace_id
       AND o.mission_id = r.mission_id
     JOIN workspace_users u ON u.id = o.owner_id AND u.workspace_id = o.workspace_id
       AND u.profile_id = o.profile_id
     JOIN agent_sessions s ON s.id = ? AND s.workspace_id = r.workspace_id
       AND s.mission_id = r.mission_id AND s.objective_id = r.objective_id
     WHERE r.id IN (${sqlPlaceholders(requestIds.length)})
       AND o.revoked_at IS NULL AND u.status = 'active' AND u.deleted_at IS NULL
       AND s.created_by_workspace_user_id = o.owner_id
       AND r.requested_by_workspace_user_id = o.owner_id
       AND m.sender = '${coordinator}' AND m.recipient = r.id
       AND m.needs_reply = 1 AND m.answered_at IS NULL`,
    [scope.sessionId, ...requestIds]
  );
  return {
    requests: rows.map(row => ({ requestId: row.id, orchestrationId: row.orchestration_id })),
    alert: { requestId: newest.id, orchestrationId: newest.orchestration_id },
    unanswered: Number(count?.count ?? 0)
  };
}

/**
 * Seals the delivered run and tells its coordinator (ADR 0187). Stores one
 * completion per sealed request, in the delivery's own transaction and under
 * the locks of `lockDeliveredRun`. A delivery retry replays its receipt and a
 * later delivery finds the request sealed, so an execution never gets a second
 * completion. Closed, revoked or switched-off coordination still records it;
 * reading keeps its own checks. The body quotes worker text, so it stays
 * untrusted; `completion` on the wire holds only server facts.
 */
export async function completeDeliveredRun(
  ctx: ServiceContext,
  run: DeliveredRun,
  delivery: {
    id: string;
    missionId: string;
    sessionId: string;
    objectiveDisplayId: string;
    objectiveTitle: string | null;
    summary: string;
    now: string;
  }
): Promise<void> {
  const { db } = ctx;
  const { now } = delivery;
  const title = delivery.objectiveTitle?.trim();
  const body = [
    `Overlord accepted a delivery for ${delivery.objectiveDisplayId}${title ? ` (${excerpt(title, COMPLETION_TITLE_LIMIT)})` : ''}.`,
    `Review the full report with list-deliveries for objective ${delivery.objectiveDisplayId}, delivery ${delivery.id}.`,
    `Worker summary (agent text): ${excerpt(delivery.summary, COMPLETION_SUMMARY_LIMIT)}`
  ].join('\n\n');
  for (const { requestId, orchestrationId } of run.requests) {
    const counter = await db.get<{ sequence: string }>(
      `UPDATE orchestrations SET mailbox_sequence = mailbox_sequence + 1 WHERE id = ?
       RETURNING CAST(mailbox_sequence AS TEXT) AS sequence`,
      [orchestrationId]
    );
    const operationId = COMPLETION_OPERATION_PREFIX + delivery.id;
    await db.run(
      `INSERT INTO orchestration_messages
       (id,workspace_id,mission_id,orchestration_id,request_id,sequence,sender,sender_session_id,
        recipient,operation_id,payload_digest,kind_base64,body_base64,needs_reply,blocking,stored_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?)`,
      [
        newId(),
        ctx.workspace.id,
        delivery.missionId,
        orchestrationId,
        requestId,
        counter!.sequence,
        requestId,
        delivery.sessionId,
        coordinator,
        operationId,
        hashSessionKey(operationId),
        Buffer.from('completion').toString('base64'),
        Buffer.from(body).toString('base64'),
        now
      ]
    );
    await db.run('UPDATE execution_requests SET mailbox_completed_at = ? WHERE id = ?', [
      now,
      requestId
    ]);
  }
}

/**
 * Tells the coordinator that a worker's turn was interrupted (ADR 0192). Stores
 * one server-written `interruption` message from the session's newest unsealed
 * coordinated request, keyed by the interrupt event so a retried hook never
 * writes a second one. A sealed (delivered) run or an uncoordinated session
 * gets none. The body holds only server facts: an interrupt never means the
 * worker delivered, failed or stopped for good. Call inside mailboxTransaction.
 */
export async function noticeInterruption(
  ctx: ServiceContext,
  input: {
    eventId: string;
    missionId: string;
    objectiveId: string;
    sessionId: string;
    objectiveDisplayId: string;
    byLabel: string;
    now: string;
  }
): Promise<{ messageId: string; requestId: string } | undefined> {
  const { db } = ctx;
  const request = await db.get<{ id: string; orchestration_id: string }>(
    `SELECT r.id, r.orchestration_id FROM execution_requests r
     WHERE r.workspace_id = ? AND r.mission_id = ? AND r.objective_id = ?
       AND r.orchestration_id IS NOT NULL AND r.mailbox_completed_at IS NULL
       AND (r.launched_session_id = ? OR r.id = (SELECT execution_request_id FROM agent_sessions
         WHERE id = ? AND workspace_id = ?))
     ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
    [
      ctx.workspace.id,
      input.missionId,
      input.objectiveId,
      input.sessionId,
      input.sessionId,
      ctx.workspace.id
    ]
  );
  if (!request) return undefined;
  const operationId = INTERRUPTION_OPERATION_PREFIX + input.eventId;
  const existing = await db.get<{ id: string }>(
    `SELECT id FROM orchestration_messages
     WHERE orchestration_id = ? AND sender = ? AND operation_id = ?`,
    [request.orchestration_id, request.id, operationId]
  );
  if (existing) return { messageId: existing.id, requestId: request.id };
  const body = [
    `The worker's turn on ${input.objectiveDisplayId} was interrupted by ${input.byLabel}.`,
    'It has not delivered. It may still continue on its own or after a follow-up, so do not treat it as finished or failed.',
    'Check mission-status for its current state before relaunching it.'
  ].join('\n\n');
  const counter = await db.get<{ sequence: string }>(
    `UPDATE orchestrations SET mailbox_sequence = mailbox_sequence + 1 WHERE id = ?
     RETURNING CAST(mailbox_sequence AS TEXT) AS sequence`,
    [request.orchestration_id]
  );
  const messageId = newId();
  await db.run(
    `INSERT INTO orchestration_messages
     (id,workspace_id,mission_id,orchestration_id,request_id,sequence,sender,sender_session_id,
      recipient,operation_id,payload_digest,kind_base64,body_base64,needs_reply,blocking,stored_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?)`,
    [
      messageId,
      ctx.workspace.id,
      input.missionId,
      request.orchestration_id,
      request.id,
      counter!.sequence,
      request.id,
      input.sessionId,
      coordinator,
      operationId,
      hashSessionKey(operationId),
      Buffer.from('interruption').toString('base64'),
      Buffer.from(body).toString('base64'),
      input.now
    ]
  );
  return { messageId, requestId: request.id };
}

/** At most `limit` characters, never splitting a code point. */
function excerpt(text: string, limit: number) {
  const points = [...text];
  return points.length > limit ? `${points.slice(0, limit).join('')}…` : text;
}

/**
 * Validates a worker escalation of its own blocking question under the
 * mailbox lock (ADR 0177). Returns the earlier ask event on retry, otherwise
 * the authorized message to escalate. Call inside mailboxTransaction.
 */
export async function prepareEscalation(
  ctx: ServiceContext,
  missionId: string,
  sessionKey: string,
  messageId: string,
  now = nowIso()
): Promise<{ replayEventId: string } | { messageId: string }> {
  const who = await mailboxParticipant(ctx, missionId, { sessionKey });
  if (who.history) throw new CoordinationError('history_only', 403);
  const row = await ctx.db.get<{
    stored_at: string;
    answered_at: string | null;
    escalated_at: string | null;
    escalation_event_id: string | null;
  }>(
    `SELECT stored_at, answered_at, escalated_at, escalation_event_id FROM orchestration_messages
     WHERE id = ? AND orchestration_id = ? AND request_id = ? AND sender = ?
       AND blocking = 1 AND needs_reply = 1`,
    [messageId, who.orchestrationId, who.endpoint, who.endpoint]
  );
  if (!row) throw new CoordinationError('not_found', 404);
  if (row.escalated_at && row.escalation_event_id)
    return { replayEventId: row.escalation_event_id };
  if (row.answered_at) throw new CoordinationError('already_settled');
  if (Date.parse(toIsoOrNull(row.stored_at)!) + ESCALATION_DELAY_MS > Date.parse(now))
    throw new CoordinationError('escalation_not_due');
  return { messageId };
}

/**
 * Allocates the next per-mission escalation number (ADR 0184). Call inside the
 * escalation's mailbox transaction. On PostgreSQL the mission row lock
 * serializes allocation across orchestrations of the mission; SQLite already
 * serializes writers. A unique index backs the allocation.
 */
export async function allocateEscalationNumber(
  ctx: ServiceContext,
  missionId: string
): Promise<number> {
  if (ctx.db.dialect === 'postgres')
    await ctx.db.get('SELECT id FROM missions WHERE id = ? AND workspace_id = ? FOR UPDATE', [
      missionId,
      ctx.workspace.id
    ]);
  const row = await ctx.db.get<{ last: number | string | null }>(
    `SELECT MAX(escalation_number) AS last FROM orchestration_messages
     WHERE workspace_id = ? AND mission_id = ?`,
    [ctx.workspace.id, missionId]
  );
  return Number(row?.last ?? 0) + 1;
}

/** Records the human request created for an escalation, in the same transaction. */
export async function recordEscalation(
  ctx: ServiceContext,
  messageId: string,
  eventId: string,
  requestId: string | null,
  escalationNumber: number,
  now: string
): Promise<void> {
  await ctx.db.run(
    `UPDATE orchestration_messages SET escalated_at = ?, escalation_event_id = ?,
       escalation_request_id = ?, escalation_number = ? WHERE id = ? AND escalated_at IS NULL`,
    [now, eventId, requestId, escalationNumber, messageId]
  );
}

/**
 * The due-question job (ADR 0177). When a blocking question has neither an
 * answer nor a worker escalation, the worker has gone idle: send its owner one
 * content-free notice. Never creates a decision. Rechecks state under the
 * mailbox lock and records the notice, so retries and duplicates send once.
 */
export async function processDueQuestion(
  db: ServiceContext['db'],
  messageId: string,
  now = nowIso()
): Promise<'notified' | 'skipped'> {
  return db.transaction(async tx => {
    if (tx.dialect === 'sqlite')
      await tx.run('UPDATE orchestrations SET mailbox_sequence = mailbox_sequence WHERE 1 = 0');
    const row = await tx.get<{
      workspace_id: string;
      mission_id: string;
      objective_id: string;
      profile_id: string;
      stored_at: string;
    }>(
      `SELECT m.workspace_id, m.mission_id, r.objective_id, o.profile_id, m.stored_at
       FROM orchestration_messages m
       JOIN orchestrations o ON o.id = m.orchestration_id AND o.workspace_id = m.workspace_id
       JOIN execution_requests r ON r.id = m.request_id AND r.workspace_id = m.workspace_id
       JOIN workspace_users u ON u.id = o.owner_id AND u.workspace_id = o.workspace_id
         AND u.profile_id = o.profile_id
       JOIN missions mi ON mi.id = m.mission_id AND mi.workspace_id = m.workspace_id
       WHERE m.id = ? AND m.blocking = 1 AND m.needs_reply = 1 AND m.sender = r.id
         AND m.answered_at IS NULL AND m.escalated_at IS NULL AND m.owner_notified_at IS NULL
         AND o.revoked_at IS NULL AND o.closed_at IS NULL
         AND r.mailbox_completed_at IS NULL AND r.deleted_at IS NULL
         AND r.status IN ${liveStatuses}
         AND u.status = 'active' AND u.deleted_at IS NULL AND mi.deleted_at IS NULL
       ${tx.dialect === 'postgres' ? 'FOR UPDATE OF m, o' : ''}`,
      [messageId]
    );
    if (!row || Date.parse(toIsoOrNull(row.stored_at)!) + ESCALATION_DELAY_MS > Date.parse(now))
      return 'skipped';
    await tx.run('UPDATE orchestration_messages SET owner_notified_at = ? WHERE id = ?', [
      now,
      messageId
    ]);
    await emitNotification({
      db: tx,
      workspaceId: row.workspace_id,
      missionId: row.mission_id,
      objectiveId: row.objective_id,
      type: 'agent_question',
      recipientProfileId: row.profile_id,
      now
    });
    return 'notified';
  });
}

// Unresolved: needs a reply and has neither an agent answer nor a human
// resolution of its escalated request. The same rule as `unansweredCount`.
const unresolved = `m.needs_reply = 1 AND m.answered_at IS NULL AND ${humanAnswer} IS NULL`;

/** Newest messages returned per thread in the owner view; older ones are counted, not sent. */
export const OWNER_THREAD_MESSAGE_LIMIT = 200;

function ownerWakeStatus(status: string | null, error: string | null) {
  switch (status) {
    case 'processing':
    case 'pending':
      return 'pending';
    case 'failed':
      if (error === 'polling') return undefined;
      if (error === 'uncertain' || error === 'runner_unavailable' || error === 'account_changed')
        return error;
      return 'failed';
    case 'sent':
    case 'cancelled':
      return status;
    default:
      return undefined;
  }
}

type OwnerMessageRow = MessageRow & {
  wire_sequence: string;
  wake_status: string | null;
  wake_error: string | null;
};

/** Message columns of the owner view. Binds `now` and the wake topic twice, in order. */
const ownerMessageColumns = `m.*, CAST(m.sequence AS TEXT) AS wire_sequence, ${undeliverable} AS undeliverable_at,
  ${humanAnswer} AS human_answered_at,
  (SELECT status FROM outbox_messages WHERE id = m.id AND workspace_id = m.workspace_id AND topic = ?) AS wake_status,
  (SELECT last_error FROM outbox_messages WHERE id = m.id AND workspace_id = m.workspace_id AND topic = ?) AS wake_error`;

function ownerMessage(message: OwnerMessageRow) {
  const answeredAt = toIsoOrNull(message.answered_at ?? message.human_answered_at);
  return {
    messageId: message.id,
    sequence: message.wire_sequence,
    author: message.sender === coordinator ? ('coordinator' as const) : ('worker' as const),
    authorKind: 'agent' as const,
    kind: Buffer.from(message.kind_base64, 'base64').toString(),
    body: Buffer.from(message.body_base64, 'base64').toString(),
    needsReply: Boolean(message.needs_reply),
    blocking: Boolean(message.blocking),
    inReplyTo: message.in_reply_to,
    storedAt: toIsoOrNull(message.stored_at)!,
    fetchedAt: toIsoOrNull(message.fetched_at),
    acknowledgedAt: toIsoOrNull(message.acknowledged_at),
    answeredAt,
    escalatedAt: toIsoOrNull(message.escalated_at),
    escalationReference:
      message.escalation_number === null
        ? null
        : escalationReference(Number(message.escalation_number)),
    escalationRequestId: message.escalation_request_id,
    undeliverableAt: toIsoOrNull(message.undeliverable_at),
    ...(message.wake_error === 'held' ? { held: true } : {}),
    ...(message.wake_error === 'polling' || (!message.wake_status && Boolean(message.needs_reply))
      ? { pollingOnly: true }
      : {}),
    wakeStatus: ownerWakeStatus(message.wake_status, message.wake_error),
    unanswered: Boolean(message.needs_reply) && answeredAt === null,
    ...(message.operation_id.startsWith(COMPLETION_OPERATION_PREFIX) ? { completion: true } : {}),
    ...(message.operation_id.startsWith(INTERRUPTION_OPERATION_PREFIX)
      ? { interruption: true }
      : {})
  };
}

/**
 * True when the caller may read owner coordination content at all (ADR 0178):
 * a browser session with no API token or project-scoped grant and a member identity.
 */
function ownerWebCaller(
  ctx: ServiceContext
): ctx is ServiceContext & { actorWorkspaceUserId: string } {
  return (
    ctx.source === 'webapp' &&
    !ctx.actorTokenId &&
    !Array.isArray(ctx.allowedProjectIds) &&
    Boolean(ctx.actorWorkspaceUserId)
  );
}

/** Joins and conditions that limit orchestration `o` to the caller's current ownership. */
const ownedOrchestration = (o: string) => `JOIN workspace_users u ON u.id = ${o}.owner_id
       AND u.workspace_id = ${o}.workspace_id AND u.profile_id = ${o}.profile_id`;
const ownedOrchestrationWhere = (o: string) =>
  `${o}.owner_id = ? AND u.status = 'active' AND u.deleted_at IS NULL`;

/**
 * The human owner's read-only view of a mission's coordination (ADR 0178).
 *
 * Only the orchestration owner, signed in to the web app without a token and
 * still an active member, receives orchestrations, threads and message text.
 * Every other caller with mission visibility, including a workspace admin,
 * receives only whether a coordinated run exists. Reading here never stamps a
 * fetch, acknowledgement or answer: the human is not a mailbox endpoint.
 *
 * Reads are batched by mission, so a refresh costs at most five queries
 * however many threads the caller owns: existence, owned orchestrations,
 * their requests, the newest messages of every thread with its counts, and
 * the latest completion alert of every thread.
 */
export async function readOwnerCoordination(ctx: ServiceContext, missionId: string) {
  const exists = await ctx.db.get<{ id: string }>(
    `SELECT r.id FROM execution_requests r JOIN orchestrations o ON o.id = r.orchestration_id
       AND o.workspace_id = r.workspace_id AND o.mission_id = r.mission_id
     WHERE r.workspace_id = ? AND r.mission_id = ? AND r.deleted_at IS NULL LIMIT 1`,
    [ctx.workspace.id, missionId]
  );
  const coordinated = exists !== undefined;
  if (!ownerWebCaller(ctx)) return { coordinated, orchestrations: [] };
  const owned = await ctx.db.all<{
    id: string;
    generation: number;
    created_at: string;
    last_used_at: string | null;
    closed_at: string | null;
    revoked_at: string | null;
  }>(
    `SELECT o.id, o.generation, o.created_at, o.last_used_at, o.closed_at, o.revoked_at
     FROM orchestrations o ${ownedOrchestration('o')}
     WHERE o.workspace_id = ? AND o.mission_id = ? AND ${ownedOrchestrationWhere('o')}
     ORDER BY o.created_at, o.id`,
    [ctx.workspace.id, missionId, ctx.actorWorkspaceUserId]
  );
  if (!owned.length) return { coordinated, orchestrations: [] };
  const now = nowIso();
  const ownedIds = owned.map(row => row.id);
  const inOwned = `(${sqlPlaceholders(ownedIds.length)})`;
  const requests = await ctx.db.all<{
    id: string;
    orchestration_id: string;
    objective_id: string;
    status: string;
    title: string | null;
    display_key: string | null;
  }>(
    `SELECT r.id, r.orchestration_id, r.objective_id, r.status, o.title, o.display_key
     FROM execution_requests r JOIN objectives o ON o.id = r.objective_id
       AND o.workspace_id = r.workspace_id AND o.mission_id = r.mission_id
     WHERE r.workspace_id = ? AND r.mission_id = ? AND r.orchestration_id IN ${inOwned}
     ORDER BY r.created_at, r.id`,
    [ctx.workspace.id, missionId, ...ownedIds]
  );
  const threadKey = (orchestrationId: string, requestId: string) =>
    `${orchestrationId}\u0000${requestId}`;
  const messagesByThread = new Map<string, OwnerMessageRow[]>();
  const countsByThread = new Map<string, { total: number; unanswered: number }>();
  const completionByRequest = new Map<string, { status: string; last_error: string | null }>();
  if (requests.length) {
    // Numbers every message of the owned threads newest first and counts them
    // over the narrow thread index, then reads full rows (bodies included)
    // only for the newest OWNER_THREAD_MESSAGE_LIMIT of each thread. On
    // PostgreSQL the small request and objective sets are fenced so a cold
    // planner cannot loop index scans per message; SQLite inlines them.
    const fence = ctx.db.dialect === 'postgres' ? 'MATERIALIZED' : '';
    const rows = await ctx.db.all<
      OwnerMessageRow & { thread_total: number | string; thread_unanswered: number | string }
    >(
      `WITH w AS MATERIALIZED (
         SELECT m.id,
           ROW_NUMBER() OVER (PARTITION BY m.orchestration_id, m.request_id ORDER BY m.sequence DESC) AS thread_rank,
           COUNT(*) OVER (PARTITION BY m.orchestration_id, m.request_id) AS thread_total,
           SUM(CASE WHEN ${unresolved} THEN 1 ELSE 0 END)
             OVER (PARTITION BY m.orchestration_id, m.request_id) AS thread_unanswered
         FROM orchestration_messages m
         WHERE m.orchestration_id IN ${inOwned}
       ), owned_requests AS ${fence} (
         SELECT r.* FROM execution_requests r
         WHERE r.workspace_id = ? AND r.mission_id = ? AND r.orchestration_id IN ${inOwned}
       ), mission_objectives AS ${fence} (
         SELECT o.* FROM objectives o WHERE o.workspace_id = ? AND o.mission_id = ?
       )
       SELECT ${ownerMessageColumns}, w.thread_total, w.thread_unanswered
       FROM w JOIN orchestration_messages m ON m.id = w.id
       JOIN owned_requests r ON r.id = m.request_id AND r.workspace_id = m.workspace_id
         AND r.mission_id = m.mission_id AND r.orchestration_id = m.orchestration_id
       JOIN mission_objectives o ON o.id = r.objective_id AND o.workspace_id = r.workspace_id
         AND o.mission_id = r.mission_id
       WHERE w.thread_rank <= ?
       ORDER BY m.orchestration_id, m.request_id, m.sequence`,
      [
        ...ownedIds,
        ctx.workspace.id,
        missionId,
        ...ownedIds,
        ctx.workspace.id,
        missionId,
        now,
        CLAUDE_WAKE_TOPIC,
        CLAUDE_WAKE_TOPIC,
        OWNER_THREAD_MESSAGE_LIMIT
      ]
    );
    for (const row of rows) {
      const key = threadKey(row.orchestration_id, row.request_id);
      let thread = messagesByThread.get(key);
      if (!thread) {
        thread = [];
        messagesByThread.set(key, thread);
        countsByThread.set(key, {
          total: Number(row.thread_total),
          unanswered: Number(row.thread_unanswered)
        });
      }
      thread.push(row);
    }
    // The newest completion alert of each request, as the single-thread read
    // ordered them: latest created first, then id.
    const wakeRequest = claudeWakeRequestSql(ctx.db.dialect);
    const wakes = await ctx.db.all<{
      request_id: string;
      status: string;
      last_error: string | null;
    }>(
      `SELECT request_id, status, last_error FROM (
         SELECT ${wakeRequest} AS request_id, status, last_error,
           ROW_NUMBER() OVER (PARTITION BY ${wakeRequest} ORDER BY created_at DESC, id) AS wake_rank
         FROM outbox_messages
         WHERE workspace_id = ? AND topic = ? AND ${wakeRequest} IN (
           SELECT r.id FROM execution_requests r
           WHERE r.workspace_id = ? AND r.mission_id = ? AND r.orchestration_id IN ${inOwned})
       ) latest WHERE wake_rank = 1`,
      [ctx.workspace.id, CLAUDE_WAKE_TOPIC, ctx.workspace.id, missionId, ...ownedIds]
    );
    for (const wake of wakes) completionByRequest.set(wake.request_id, wake);
  }
  const requestsByOrchestration = new Map<string, typeof requests>();
  for (const request of requests) {
    const list = requestsByOrchestration.get(request.orchestration_id) ?? [];
    list.push(request);
    requestsByOrchestration.set(request.orchestration_id, list);
  }
  const orchestrations = owned.map(row => ({
    orchestrationId: row.id,
    generation: Number(row.generation),
    state: orchestrationState(row),
    createdAt: toIsoOrNull(row.created_at)!,
    lastUsedAt: toIsoOrNull(row.last_used_at),
    closedAt: toIsoOrNull(row.closed_at),
    revokedAt: toIsoOrNull(row.revoked_at),
    threads: (requestsByOrchestration.get(row.id) ?? []).map(request => {
      const key = threadKey(row.id, request.id);
      const messages = (messagesByThread.get(key) ?? []).map(ownerMessage);
      const counts = countsByThread.get(key);
      const completionWake = completionByRequest.get(request.id);
      return {
        threadId: request.id,
        executionRequestId: request.id,
        objectiveId: request.objective_id,
        objectiveTitle: request.title,
        objectiveDisplayKey: request.display_key,
        requestStatus: request.status,
        ...(completionWake?.last_error === 'held' ? { completionHeld: true } : {}),
        completionWakeStatus:
          completionWake && ownerWakeStatus(completionWake.status, completionWake.last_error),
        unansweredCount: counts?.unanswered ?? 0,
        omittedCount: (counts?.total ?? 0) - messages.length,
        messages
      };
    })
  }));
  return { coordinated, orchestrations };
}

function orchestrationState(row: { closed_at: string | null; revoked_at: string | null }) {
  return row.revoked_at
    ? ('revoked' as const)
    : row.closed_at
      ? ('closed' as const)
      : ('open' as const);
}

type OwnerEscalationRow = OwnerMessageRow & {
  orchestration_closed_at: string | null;
  orchestration_revoked_at: string | null;
  objective_id: string;
  objective_title: string | null;
  objective_display_key: string | null;
};

/**
 * The caller's own escalated worker questions in a mission (ADR 0184),
 * oldest reference first. Applies the owner checks of `readOwnerCoordination`
 * on every call and is independent of the owner view's newest-200 thread
 * window. Anyone but the current owner's web session gets an empty list.
 * Pass `agentRequestId` to find the question linked to one human request.
 * Reading stamps no fetch, acknowledgement or answer.
 */
export async function readOwnerEscalations(
  ctx: ServiceContext,
  missionId: string,
  filter: { agentRequestId?: string } = {}
) {
  if (!ownerWebCaller(ctx)) return [];
  const byRequest = filter.agentRequestId !== undefined;
  const rows = await ctx.db.all<OwnerEscalationRow>(
    `SELECT ${ownerMessageColumns}, oc.closed_at AS orchestration_closed_at,
       oc.revoked_at AS orchestration_revoked_at, r.objective_id,
       o.title AS objective_title, o.display_key AS objective_display_key
     ${messagesFrom}
     JOIN orchestrations oc ON oc.id = m.orchestration_id AND oc.workspace_id = m.workspace_id
       AND oc.mission_id = m.mission_id
     ${ownedOrchestration('oc')}
     WHERE m.workspace_id = ? AND m.mission_id = ? AND m.escalation_number IS NOT NULL
       AND ${ownedOrchestrationWhere('oc')}
       ${byRequest ? 'AND m.escalation_request_id = ?' : ''}
     ORDER BY m.escalation_number`,
    [
      nowIso(),
      CLAUDE_WAKE_TOPIC,
      CLAUDE_WAKE_TOPIC,
      ctx.workspace.id,
      missionId,
      ctx.actorWorkspaceUserId,
      ...(byRequest ? [filter.agentRequestId] : [])
    ]
  );
  return rows.map(row => ({
    reference: escalationReference(Number(row.escalation_number)),
    agentRequestId: row.escalation_request_id,
    orchestrationId: row.orchestration_id,
    orchestrationState: orchestrationState({
      closed_at: row.orchestration_closed_at,
      revoked_at: row.orchestration_revoked_at
    }),
    threadId: row.request_id,
    executionRequestId: row.request_id,
    objectiveId: row.objective_id,
    objectiveTitle: row.objective_title,
    objectiveDisplayKey: row.objective_display_key,
    message: ownerMessage(row)
  }));
}

/** Default and largest page of the owner's Needs attention list (ADR 0178 amendment). */
export const OWNER_ATTENTION_PAGE_LIMIT = 20;
export const OWNER_ATTENTION_PAGE_MAX = 50;

/** Why an unresolved question needs the owner (ADR 0178 amendment, Needs attention). */
export type OwnerAttentionKind = 'escalation' | 'idle_notice' | 'awaiting_reply';

type OwnerAttentionRow = OwnerEscalationRow & {
  owner_notified_at: string | null;
  escalation_request_status: string | null;
};

function attentionCursor(messageId: string) {
  return Buffer.from(`a1:${messageId}`).toString('base64url');
}

function attentionCursorMessage(cursor: string) {
  const decoded = /^[A-Za-z0-9_-]{1,256}$/.test(cursor)
    ? Buffer.from(cursor, 'base64url').toString()
    : '';
  if (!decoded.startsWith('a1:') || decoded.length <= 3)
    throw new ServiceError('Invalid cursor', 'invalid_cursor', 400);
  return decoded.slice(3);
}

/**
 * The owner's Needs attention list (ADR 0178 amendment): every unresolved
 * question in the caller's own orchestrations of a mission, oldest first,
 * independent of the newest-200 thread window. Includes escalations linked to
 * their human request, idle-worker notices that created no request, and
 * questions still waiting for an agent reply. A settled question leaves the
 * list and stays in thread history. Keyset pages of at most
 * `OWNER_ATTENTION_PAGE_MAX`. Applies the owner checks of
 * `readOwnerCoordination` on every call; anyone else gets an empty page.
 * Reading stamps no fetch, acknowledgement or answer.
 */
export async function readOwnerAttention(
  ctx: ServiceContext,
  missionId: string,
  page: { cursor?: string | null; limit?: number | null } = {}
) {
  const limit = page.limit ?? OWNER_ATTENTION_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > OWNER_ATTENTION_PAGE_MAX)
    throw new ServiceError(
      `limit must be an integer from 1 to ${OWNER_ATTENTION_PAGE_MAX}`,
      'invalid_input',
      400
    );
  const empty = { items: [], nextCursor: null, totalCount: 0 };
  if (!ownerWebCaller(ctx)) return empty;
  const owned = `${messagesFrom}
     JOIN orchestrations oc ON oc.id = m.orchestration_id AND oc.workspace_id = m.workspace_id
       AND oc.mission_id = m.mission_id
     ${ownedOrchestration('oc')}
     WHERE m.workspace_id = ? AND m.mission_id = ? AND ${ownedOrchestrationWhere('oc')}`;
  const scope = [ctx.workspace.id, missionId, ctx.actorWorkspaceUserId];
  // Non-owners get the same empty page whatever cursor they send.
  const owner = await ctx.db.get<{ id: string }>(
    `SELECT oc.id FROM orchestrations oc ${ownedOrchestration('oc')}
     WHERE oc.workspace_id = ? AND oc.mission_id = ? AND ${ownedOrchestrationWhere('oc')} LIMIT 1`,
    scope
  );
  if (!owner) return empty;
  let after: string | null = null;
  if (page.cursor !== undefined && page.cursor !== null && page.cursor !== '') {
    const messageId = attentionCursorMessage(page.cursor);
    const anchor = await ctx.db.get<{ id: string }>(`SELECT m.id ${owned} AND m.id = ?`, [
      ...scope,
      messageId
    ]);
    if (!anchor) throw new ServiceError('Invalid cursor', 'invalid_cursor', 400);
    after = anchor.id;
  }
  const total = await ctx.db.get<{ count: string | number }>(
    `SELECT COUNT(*) AS count ${owned} AND ${unresolved}`,
    scope
  );
  const totalCount = Number(total?.count ?? 0);
  if (totalCount === 0) return empty;
  const anchorStored = '(SELECT c.stored_at FROM orchestration_messages c WHERE c.id = ?)';
  const rows = await ctx.db.all<OwnerAttentionRow>(
    `SELECT ${ownerMessageColumns}, oc.closed_at AS orchestration_closed_at,
       oc.revoked_at AS orchestration_revoked_at, r.objective_id,
       o.title AS objective_title, o.display_key AS objective_display_key,
       (SELECT q.status FROM agent_requests q WHERE q.id = m.escalation_request_id
         AND q.workspace_id = m.workspace_id) AS escalation_request_status
     ${owned} AND ${unresolved}
       ${after === null ? '' : `AND (m.stored_at > ${anchorStored} OR (m.stored_at = ${anchorStored} AND m.id > ?))`}
     ORDER BY m.stored_at, m.id LIMIT ?`,
    [
      nowIso(),
      CLAUDE_WAKE_TOPIC,
      CLAUDE_WAKE_TOPIC,
      ...scope,
      ...(after === null ? [] : [after, after, after]),
      limit + 1
    ]
  );
  const more = rows.length > limit;
  if (more) rows.pop();
  const items = rows.map(row => {
    const attention: OwnerAttentionKind = row.escalated_at
      ? 'escalation'
      : row.owner_notified_at
        ? 'idle_notice'
        : 'awaiting_reply';
    return {
      attention,
      answerable: attention === 'escalation' && row.escalation_request_status === 'open',
      reference:
        row.escalation_number === null ? null : escalationReference(Number(row.escalation_number)),
      agentRequestId: row.escalation_request_id,
      agentRequestStatus: row.escalation_request_status,
      ownerNotifiedAt: toIsoOrNull(row.owner_notified_at),
      orchestrationId: row.orchestration_id,
      orchestrationState: orchestrationState({
        closed_at: row.orchestration_closed_at,
        revoked_at: row.orchestration_revoked_at
      }),
      threadId: row.request_id,
      executionRequestId: row.request_id,
      objectiveId: row.objective_id,
      objectiveTitle: row.objective_title,
      objectiveDisplayKey: row.objective_display_key,
      message: ownerMessage(row)
    };
  });
  return {
    items,
    nextCursor: more ? attentionCursor(rows.at(-1)!.id) : null,
    totalCount
  };
}

/**
 * The private question linked to one escalated human request (ADR 0184), or
 * null when it does not exist or the caller is not its current owner.
 */
export async function readOwnerEscalation(
  ctx: ServiceContext,
  missionId: string,
  agentRequestId: string
) {
  const [escalation] = await readOwnerEscalations(ctx, missionId, { agentRequestId });
  return escalation ?? null;
}
