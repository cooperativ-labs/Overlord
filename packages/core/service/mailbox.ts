import { PERMISSIONS } from '@overlord/auth';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { workspaceActorHasPermission } from './actor-permissions.js';
import type { ServiceContext } from './context.js';
import { authorizeCoordinator, CoordinationError } from './orchestrations.js';
import { hashSessionKey, newId, nowIso, toIsoOrNull } from './util.js';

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
    const request = await threadRequest(tx, missionId, who, requestId);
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
        `SELECT sender, needs_reply, answered_at FROM orchestration_messages
         WHERE orchestration_id = ? AND request_id = ? AND id = ?`,
        [who.orchestrationId, requestId, input.inReplyTo]
      );
      if (!parent || (input.kind === 'answer' && (parent.sender === from || !parent.needs_reply)))
        throw new CoordinationError('invalid_reply', 400);
      if (input.kind === 'answer' && parent.answered_at)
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
    return receipt(message);
  });
}

type MessageRow = {
  id: string;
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
  undeliverable_at: string | null;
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
    answeredAt: toIsoOrNull(row.answered_at) ?? undefined,
    answerMessageId: row.answer_message_id ?? undefined,
    undeliverableAt: toIsoOrNull(row.undeliverable_at) ?? undefined,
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
        `SELECT m.*, CAST(m.sequence AS TEXT) AS wire_sequence, NULL AS undeliverable_at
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
      `SELECT m.*, CAST(m.sequence AS TEXT) AS wire_sequence, ${undeliverable} AS undeliverable_at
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
