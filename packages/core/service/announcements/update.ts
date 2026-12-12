import { ANNOUNCEMENT_TEXT_LIMITS as LIMITS } from '@overlord/contract';
import type { DatabaseClient } from '@overlord/database';

import type { ServiceContext } from '../context.js';
import { ServiceError } from '../errors.js';
import { nowIso } from '../util.js';

import {
  type AnnouncementCallerRef,
  loadAuthorizedAnnouncement,
  resolveAnnouncementCaller
} from './board.js';
import { claimConflictError, insertClaims, loadClaims, writeClaimGuarded } from './claims.js';
import {
  invalid,
  optionalText,
  parseClaimArrays,
  parseClaimUpdates,
  requiredText
} from './input.js';
import { readView } from './presentation.js';
import {
  ANNOUNCEMENT_RESPONSE_SHAPE_VERSION,
  type AnnouncementClaimConflict,
  type AnnouncementView
} from './views.js';

export type UpdateAnnouncementInput = AnnouncementCallerRef & {
  announcementId: unknown;
  expectedRevision: unknown;
  rule?: unknown;
  expectedChange?: unknown;
  /** A string sets it; null clears it; undefined leaves it. */
  expectedDecision?: unknown;
  versionClaims?: unknown;
  adrClaims?: unknown;
  claimUpdates?: unknown;
  close?: boolean;
  closeNote?: unknown;
};

/**
 * `announcement-update`: the author objective (from any of its live sessions)
 * edits its announcement at `expectedRevision`. Claim ends are applied first,
 * then revisions, then additions, so a value can move between claims in one
 * update. Claim IDs survive revisions. Closing releases every remaining active
 * claim and keeps the post and its claims readable.
 */
export async function updateAnnouncement(
  ctx: ServiceContext,
  input: UpdateAnnouncementInput
): Promise<{
  responseShapeVersion: typeof ANNOUNCEMENT_RESPONSE_SHAPE_VERSION;
  announcement: AnnouncementView;
}> {
  const announcementId = requiredText(input.announcementId, 'announcementId', 100);
  const expectedRevision = input.expectedRevision;
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 1
  ) {
    throw invalid('expectedRevision must be a positive integer');
  }
  const rule = input.rule === undefined ? undefined : requiredText(input.rule, 'rule', LIMITS.rule);
  const expectedChange =
    input.expectedChange === undefined
      ? undefined
      : requiredText(input.expectedChange, 'expectedChange', LIMITS.expectedChange);
  const expectedDecision =
    input.expectedDecision === undefined
      ? undefined
      : optionalText(input.expectedDecision, 'expectedDecision', LIMITS.expectedDecision);
  const additions = parseClaimArrays({
    versionClaims: input.versionClaims,
    adrClaims: input.adrClaims,
    allowReplacement: true
  });
  const claimUpdates = parseClaimUpdates(input.claimUpdates);
  const close = input.close === true;
  const closeNote = optionalText(input.closeNote, 'closeNote', LIMITS.closeNote);
  if (closeNote && !close) throw invalid('closeNote is accepted only with close');
  if (
    rule === undefined &&
    expectedChange === undefined &&
    expectedDecision === undefined &&
    additions.length === 0 &&
    claimUpdates.length === 0 &&
    !close
  ) {
    throw invalid('announcement-update needs at least one change');
  }

  return ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const caller = await resolveAnnouncementCaller(txCtx, input);
    const { row } = await loadAuthorizedAnnouncement(txCtx, caller, announcementId);
    if (row.author_objective_id !== caller.objectiveId) {
      throw new ServiceError(
        'Only the objective that posted an announcement can update it; reply in its thread instead',
        'announcement_not_owner',
        403
      );
    }
    if (row.state !== 'active') {
      throw new ServiceError('The announcement is closed', 'announcement_closed', 409);
    }
    const now = nowIso();
    // Compare-and-set first: a concurrent update waits on this row and then
    // fails its own revision check instead of interleaving claim writes.
    const bumped = await tx.run(
      `UPDATE announcements
          SET rule = ?, expected_change = ?, expected_decision = ?, updated_at = ?,
              updated_by_session_id = ?, revision = revision + 1
        WHERE id = ? AND revision = ? AND state = 'active'`,
      [
        rule ?? row.rule,
        expectedChange ?? row.expected_change,
        expectedDecision === undefined ? row.expected_decision : expectedDecision,
        now,
        caller.sessionId,
        row.id,
        expectedRevision
      ]
    );
    if (bumped.changes !== 1) {
      const current = await tx.get<{ revision: number; state: string }>(
        `SELECT revision, state FROM announcements WHERE id = ?`,
        [row.id]
      );
      if (current?.state === 'closed') {
        throw new ServiceError('The announcement is closed', 'announcement_closed', 409);
      }
      throw new ServiceError(
        'The announcement changed since you read it; read it again and retry',
        'announcement_revision_conflict',
        409,
        { currentRevision: Number(current?.revision ?? row.revision) }
      );
    }

    const board = {
      workspaceResourceId: row.workspace_resource_id,
      targetBranch: row.target_branch
    };
    const existing = (await loadClaims(tx, [row.id], { activeOnly: false })).get(row.id) ?? [];
    const byId = new Map(existing.map(claim => [claim.id, claim]));
    const activeAfterEnds = new Set(existing.filter(c => c.status === 'active').map(c => c.id));

    for (const update of claimUpdates) {
      const claim = byId.get(update.claimId);
      if (!claim) {
        throw new ServiceError(
          `Claim ${update.claimId} is not part of this announcement`,
          'announcement_claim_not_found',
          404
        );
      }
      if (claim.status !== 'active') {
        throw new ServiceError(
          `Claim ${claim.id} is ${claim.status}, not active`,
          'announcement_claim_not_active',
          409,
          { claimId: claim.id, status: claim.status }
        );
      }
      if (update.action === 'revise') {
        if (
          claim.kind === 'version' &&
          (update.number !== undefined ||
            update.title !== undefined ||
            update.expectedDecision !== undefined)
        ) {
          throw invalid('A version claim revises only version and impact');
        }
        if (claim.kind === 'adr' && (update.version !== undefined || update.impact !== undefined)) {
          throw invalid('An ADR claim revises only number, title and expectedDecision');
        }
      } else {
        activeAfterEnds.delete(claim.id);
      }
    }

    // 1. Ends.
    for (const update of claimUpdates) {
      if (update.action === 'revise') continue;
      await tx.run(
        `UPDATE announcement_claims
            SET status = ?, status_changed_at = ?, status_changed_by_session_id = ?,
                updated_at = ?, revision = revision + 1
          WHERE id = ? AND status = 'active'`,
        [
          update.action === 'withdraw' ? 'withdrawn' : 'fulfilled',
          now,
          caller.sessionId,
          now,
          update.claimId
        ]
      );
    }

    // 2. Revisions (claim IDs are kept when values change).
    const conflicts: AnnouncementClaimConflict[] = [];
    for (const update of claimUpdates) {
      if (update.action !== 'revise') continue;
      const claim = byId.get(update.claimId)!;
      const value =
        claim.kind === 'version' ? (update.version ?? claim.value) : (update.number ?? claim.value);
      const write = (db: DatabaseClient) =>
        db
          .run(
            `UPDATE announcement_claims
                SET value = ?, impact = ?, title = ?, expected_decision = ?, updated_at = ?,
                    revision = revision + 1
              WHERE id = ? AND status = 'active'`,
            [
              value,
              claim.kind === 'version'
                ? update.impact === undefined
                  ? claim.impact
                  : update.impact
                : null,
              claim.kind === 'adr' ? (update.title ?? claim.title) : null,
              claim.kind === 'adr' ? (update.expectedDecision ?? claim.expected_decision) : null,
              now,
              claim.id
            ]
          )
          .then(() => undefined);
      if (value === claim.value) {
        await write(tx);
        continue;
      }
      const conflict = await writeClaimGuarded(
        tx,
        board,
        { kind: claim.kind, path: claim.path, field: claim.field, value },
        write
      );
      if (conflict) conflicts.push(conflict);
    }

    // 3. Additions.
    for (const claim of additions) {
      if (claim.replacesClaimId) {
        const replaced = byId.get(claim.replacesClaimId);
        if (!replaced) {
          throw new ServiceError(
            `Claim ${claim.replacesClaimId} is not part of this announcement`,
            'announcement_claim_not_found',
            404
          );
        }
        if (activeAfterEnds.has(replaced.id)) {
          throw new ServiceError(
            `Claim ${replaced.id} is still active; revise it instead of replacing it`,
            'announcement_claim_still_active',
            409,
            { claimId: replaced.id }
          );
        }
        if (replaced.kind !== claim.kind) {
          throw invalid('A replacement claim must be of the same kind as the claim it replaces');
        }
      }
      if (claim.kind === 'version') {
        const sameSequence = existing.find(
          other =>
            activeAfterEnds.has(other.id) &&
            other.kind === 'version' &&
            other.path === claim.path &&
            (other.field ?? '') === (claim.field ?? '')
        );
        if (sameSequence) {
          throw new ServiceError(
            `This announcement already claims a version in ${claim.path}${claim.field ? ` (${claim.field})` : ''}; revise claim ${sameSequence.id} instead`,
            'announcement_claim_sequence_taken',
            409,
            { claimId: sameSequence.id }
          );
        }
      }
    }
    conflicts.push(
      ...(await insertClaims(tx, {
        workspaceId: ctx.workspace.id,
        announcementId: row.id,
        board,
        claims: additions,
        sessionId: caller.sessionId,
        now
      }))
    );
    if (conflicts.length > 0) throw claimConflictError(conflicts);

    if (close) {
      await tx.run(
        `UPDATE announcement_claims
            SET status = 'released', status_changed_at = ?, status_changed_by_session_id = ?,
                updated_at = ?, revision = revision + 1
          WHERE announcement_id = ? AND status = 'active'`,
        [now, caller.sessionId, now, row.id]
      );
      await tx.run(
        `UPDATE announcements
            SET state = 'closed', closed_at = ?, closed_by_session_id = ?, close_note = ?
          WHERE id = ?`,
        [now, caller.sessionId, closeNote, row.id]
      );
    }

    return {
      responseShapeVersion: ANNOUNCEMENT_RESPONSE_SHAPE_VERSION,
      announcement: await readView(txCtx, caller, row.id)
    };
  });
}
