import { ANNOUNCEMENT_TEXT_LIMITS as LIMITS } from '@overlord/contract';

import type { ServiceContext } from '../context.js';
import { isUniqueViolation } from '../db-errors.js';
import { newId, nowIso } from '../util.js';

import {
  type AnnouncementCallerRef,
  resolveAnnouncementCaller,
  resolveCallerBoard
} from './board.js';
import { claimConflictError, insertClaims } from './claims.js';
import { replayOrConflict, requestDigest, RequestReplay } from './idempotency.js';
import { normalizeTargetBranch, optionalText, parseClaimArrays, requiredText } from './input.js';
import { readView } from './presentation.js';
import { ANNOUNCEMENT_RESPONSE_SHAPE_VERSION, type AnnouncementView } from './views.js';

export type PostAnnouncementInput = AnnouncementCallerRef & {
  resourceKey?: string | null;
  targetBranch: unknown;
  rule: unknown;
  expectedChange: unknown;
  expectedDecision?: unknown;
  versionClaims?: unknown;
  adrClaims?: unknown;
  clientRequestId?: unknown;
};

type PostAnnouncementResult = {
  responseShapeVersion: typeof ANNOUNCEMENT_RESPONSE_SHAPE_VERSION;
  /** True when a retry with the same clientRequestId returned the original post. */
  replayed: boolean;
  announcement: AnnouncementView;
};

/**
 * `announcement-post`: create an announcement and every requested claim in one
 * transaction. Any claimed value already held on the board fails the whole
 * post with 409 `announcement_claim_conflict` naming each holder. A retry with
 * the same `clientRequestId` and body returns the original post.
 */
export async function postAnnouncement(
  ctx: ServiceContext,
  input: PostAnnouncementInput
): Promise<PostAnnouncementResult> {
  const targetBranch = normalizeTargetBranch(input.targetBranch);
  const resourceKey = optionalText(input.resourceKey, 'resourceKey', LIMITS.resourceKey);
  const rule = requiredText(input.rule, 'rule', LIMITS.rule);
  const expectedChange = requiredText(
    input.expectedChange,
    'expectedChange',
    LIMITS.expectedChange
  );
  const expectedDecision = optionalText(
    input.expectedDecision,
    'expectedDecision',
    LIMITS.expectedDecision
  );
  const clientRequestId = optionalText(
    input.clientRequestId,
    'clientRequestId',
    LIMITS.clientRequestId
  );
  const claims = parseClaimArrays({
    versionClaims: input.versionClaims,
    adrClaims: input.adrClaims,
    allowReplacement: false
  });

  const run = () =>
    ctx.db.transaction(async tx => {
      const txCtx = { ...ctx, db: tx };
      const caller = await resolveAnnouncementCaller(txCtx, input);
      const board = await resolveCallerBoard(txCtx, caller, { resourceKey, targetBranch });
      const digest = requestDigest({
        workspaceResourceId: board.workspaceResourceId,
        targetBranch,
        rule,
        expectedChange,
        expectedDecision,
        claims
      });
      if (clientRequestId) {
        const replayId = await replayOrConflict(tx, {
          objectiveId: caller.objectiveId,
          clientRequestId,
          digest
        });
        if (replayId) {
          return {
            responseShapeVersion: ANNOUNCEMENT_RESPONSE_SHAPE_VERSION,
            replayed: true,
            announcement: await readView(txCtx, caller, replayId)
          };
        }
      }

      const announcementId = newId();
      const now = nowIso();
      try {
        await tx.transaction(inner =>
          inner
            .run(
              `INSERT INTO announcements
                 (id, workspace_id, workspace_resource_id, target_branch, author_objective_id,
                  author_session_id, updated_by_session_id, rule, expected_change, expected_decision,
                  state, client_request_id, request_digest, created_at, updated_at, revision)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, 1)`,
              [
                announcementId,
                ctx.workspace.id,
                board.workspaceResourceId,
                targetBranch,
                caller.objectiveId,
                caller.sessionId,
                caller.sessionId,
                rule,
                expectedChange,
                expectedDecision,
                clientRequestId,
                clientRequestId ? digest : null,
                now,
                now
              ]
            )
            .then(() => undefined)
        );
      } catch (error) {
        if (!clientRequestId || !isUniqueViolation(error)) throw error;
        // A concurrent retry with the same request ID committed first.
        const replayId = await replayOrConflict(tx, {
          objectiveId: caller.objectiveId,
          clientRequestId,
          digest
        });
        if (!replayId) throw error;
        throw new RequestReplay(replayId);
      }

      const conflicts = await insertClaims(tx, {
        workspaceId: ctx.workspace.id,
        announcementId,
        board,
        claims,
        sessionId: caller.sessionId,
        now
      });
      if (conflicts.length > 0) throw claimConflictError(conflicts);
      return {
        responseShapeVersion: ANNOUNCEMENT_RESPONSE_SHAPE_VERSION,
        replayed: false,
        announcement: await readView(txCtx, caller, announcementId)
      };
    });

  try {
    return await run();
  } catch (error) {
    if (!(error instanceof RequestReplay)) throw error;
    // The losing transaction rolled back; read the winner's post on its own.
    return ctx.db.transaction(async tx => {
      const txCtx = { ...ctx, db: tx };
      const caller = await resolveAnnouncementCaller(txCtx, input);
      return {
        responseShapeVersion: ANNOUNCEMENT_RESPONSE_SHAPE_VERSION,
        replayed: true,
        announcement: await readView(txCtx, caller, error.announcementId)
      };
    });
  }
}
