import { ANNOUNCEMENT_TEXT_LIMITS as LIMITS } from '@overlord/contract';

import type { ServiceContext } from '../context.js';
import { isUniqueViolation } from '../db-errors.js';
import { ServiceError } from '../errors.js';
import { newId, nowIso } from '../util.js';

import {
  type AnnouncementCallerRef,
  loadAuthorizedAnnouncement,
  resolveAnnouncementCaller
} from './board.js';
import { replayedReplyId, requestDigest } from './idempotency.js';
import { optionalText, requiredText } from './input.js';
import {
  actionsFor,
  REPLY_COLUMNS,
  REPLY_FROM,
  type ReplyRow,
  toReplyView
} from './presentation.js';
import { ANNOUNCEMENT_RESPONSE_SHAPE_VERSION, type AnnouncementReplyView } from './views.js';

/** Thread replies (announcement-reply, ADR 0136). */

export type ReplyToAnnouncementInput = AnnouncementCallerRef & {
  announcementId: unknown;
  body: unknown;
  claimId?: unknown;
  replyingToReplyId?: unknown;
  clientRequestId?: unknown;
};

export type ReplyToAnnouncementResult = {
  responseShapeVersion: typeof ANNOUNCEMENT_RESPONSE_SHAPE_VERSION;
  /** True when a retry with the same clientRequestId returned the original reply. */
  replayed: boolean;
  announcementId: string;
  reply: AnnouncementReplyView;
  actions: { show: string };
};

/**
 * `announcement-reply`: any objective with access to the board appends a reply
 * to an active announcement. `claimId` and `replyingToReplyId`, when given,
 * must belong to that announcement. A retry with the same `clientRequestId` and
 * content, from any session of the objective, returns the original reply, also
 * after the announcement has closed. The announcement's revision is untouched,
 * so a reply never invalidates its owner's pending update.
 */
export async function replyToAnnouncement(
  ctx: ServiceContext,
  input: ReplyToAnnouncementInput
): Promise<ReplyToAnnouncementResult> {
  const announcementId = requiredText(input.announcementId, 'announcementId', 100);
  const body = requiredText(input.body, 'body', LIMITS.replyBody);
  const claimId = optionalText(input.claimId, 'claimId', 100);
  const replyingToReplyId = optionalText(input.replyingToReplyId, 'replyingToReplyId', 100);
  const clientRequestId = optionalText(
    input.clientRequestId,
    'clientRequestId',
    LIMITS.clientRequestId
  );
  const digest = requestDigest({ announcementId, body, claimId, replyingToReplyId });

  return ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const caller = await resolveAnnouncementCaller(txCtx, input);
    await loadAuthorizedAnnouncement(txCtx, caller, announcementId);
    // Serialize with other replies (position, retries) and with a close: the
    // owner's update takes the same row lock with its revision compare-and-set.
    await tx.run(`UPDATE announcements SET revision = revision WHERE id = ?`, [announcementId]);
    const { row } = await loadAuthorizedAnnouncement(txCtx, caller, announcementId);

    const respond = async (
      replyId: string,
      replayed: boolean
    ): Promise<ReplyToAnnouncementResult> => {
      const reply = await tx.get<ReplyRow>(`SELECT ${REPLY_COLUMNS} ${REPLY_FROM} WHERE r.id = ?`, [
        replyId
      ]);
      return {
        responseShapeVersion: ANNOUNCEMENT_RESPONSE_SHAPE_VERSION,
        replayed,
        announcementId: row.id,
        reply: toReplyView(reply!, { caller, active: row.state === 'active' }),
        actions: {
          show: actionsFor(caller.style, {
            announcementId: row.id,
            revision: Number(row.revision),
            own: false,
            active: false
          }).show
        }
      };
    };
    const request = clientRequestId
      ? { objectiveId: caller.objectiveId, clientRequestId, digest }
      : null;
    if (request) {
      const replayId = await replayedReplyId(tx, request);
      if (replayId) return respond(replayId, true);
    }
    if (row.state !== 'active') {
      throw new ServiceError('The announcement is closed', 'announcement_closed', 409);
    }
    if (claimId) {
      const claim = await tx.get(
        `SELECT id FROM announcement_claims WHERE id = ? AND announcement_id = ?`,
        [claimId, row.id]
      );
      if (!claim) {
        throw new ServiceError(
          `Claim ${claimId} is not part of this announcement`,
          'announcement_claim_not_found',
          404
        );
      }
    }
    if (replyingToReplyId) {
      const parent = await tx.get(
        `SELECT id FROM announcement_replies WHERE id = ? AND announcement_id = ?`,
        [replyingToReplyId, row.id]
      );
      if (!parent) {
        throw new ServiceError(
          `Reply ${replyingToReplyId} is not part of this announcement`,
          'announcement_reply_not_found',
          404
        );
      }
    }

    const replyId = newId();
    try {
      await tx.transaction(inner =>
        inner
          .run(
            `INSERT INTO announcement_replies
               (id, workspace_id, announcement_id, position, author_objective_id,
                author_session_id, body, claim_id, replying_to_reply_id, client_request_id,
                request_digest, created_at)
             SELECT ?, ?, ?, coalesce(max(position), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?
               FROM announcement_replies WHERE announcement_id = ?`,
            [
              replyId,
              ctx.workspace.id,
              row.id,
              caller.objectiveId,
              caller.sessionId,
              body,
              claimId,
              replyingToReplyId,
              clientRequestId,
              clientRequestId ? digest : null,
              nowIso(),
              row.id
            ]
          )
          .then(() => undefined)
      );
    } catch (error) {
      if (!request || !isUniqueViolation(error)) throw error;
      // Retries in one thread serialize on the row lock, so a concurrent use of
      // this request ID was in another thread: a different reply.
      const replayId = await replayedReplyId(tx, request);
      if (!replayId) throw error;
      return respond(replayId, true);
    }
    return respond(replyId, false);
  });
}
