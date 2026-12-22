import type {
  AnnouncementClaimKind,
  AnnouncementClaimStatus,
  AnnouncementRetirementReason,
  AnnouncementVersionConvention
} from '@overlord/contract';
import type { DatabaseClient } from '@overlord/database';

import { isUniqueViolation } from '../db-errors.js';
import { ServiceError } from '../errors.js';
import { newId, sqlPlaceholders, toIsoOrNull } from '../util.js';

import { AUTHOR_COLUMNS, type AuthorRow, toAuthorView } from './author.js';
import { claimField, type ClaimInput, describeClaim } from './input.js';
import type {
  AnnouncementClaimConflict,
  AnnouncementClaimRetirementView,
  AnnouncementClaimView
} from './views.js';

/** Claim rows: reading them with their retirements, and reserving values on a board. */

export type ClaimRow = {
  id: string;
  announcement_id: string;
  kind: AnnouncementClaimKind;
  path: string;
  field: string | null;
  value: string;
  impact: string | null;
  title: string | null;
  expected_decision: string | null;
  replaces_claim_id: string | null;
  status: AnnouncementClaimStatus;
  status_changed_at: unknown;
  created_at: unknown;
  updated_at: unknown;
  revision: number;
  retirement?: AnnouncementClaimRetirementView | null;
};

export const CLAIM_COLUMNS = `id, announcement_id, kind, path, field, value, impact, title,
  expected_decision, replaces_claim_id, status, status_changed_at, created_at, updated_at, revision`;

export async function loadClaims(
  db: DatabaseClient,
  announcementIds: string[],
  { activeOnly }: { activeOnly: boolean }
): Promise<Map<string, ClaimRow[]>> {
  const byAnnouncement = new Map<string, ClaimRow[]>();
  if (announcementIds.length === 0) return byAnnouncement;
  const rows = await db.all<ClaimRow>(
    `SELECT ${CLAIM_COLUMNS} FROM announcement_claims
      WHERE announcement_id IN (${sqlPlaceholders(announcementIds.length)})
        ${activeOnly ? "AND status = 'active'" : ''}
      ORDER BY announcement_id, position ASC`,
    announcementIds
  );
  const retirements = await loadRetirements(
    db,
    rows.filter(row => row.status === 'retired').map(row => row.id)
  );
  for (const row of rows) {
    row.retirement = retirements.get(row.id) ?? null;
    const list = byAnnouncement.get(row.announcement_id) ?? [];
    list.push(row);
    byAnnouncement.set(row.announcement_id, list);
  }
  return byAnnouncement;
}

type RetirementRow = AuthorRow & {
  claim_id: string;
  claim_revision: number;
  reason: AnnouncementRetirementReason;
  target_commit: string;
  evidence_path: string;
  evidence_field: string | null;
  observed_version: string | null;
  convention: AnnouncementVersionConvention | null;
  repository_rule: string | null;
  reporter_objective_id: string;
  reporter_session_id: string;
  created_at: unknown;
};

async function loadRetirements(
  db: DatabaseClient,
  claimIds: string[]
): Promise<Map<string, AnnouncementClaimRetirementView>> {
  const byClaim = new Map<string, AnnouncementClaimRetirementView>();
  if (claimIds.length === 0) return byClaim;
  const rows = await db.all<RetirementRow>(
    `SELECT r.claim_id, r.claim_revision, r.reason, r.target_commit, r.evidence_path,
            r.evidence_field, r.observed_version, r.convention, r.repository_rule,
            r.reporter_objective_id, r.reporter_session_id, r.created_at,
            ${AUTHOR_COLUMNS}
       FROM announcement_claim_retirements r
       JOIN objectives o ON o.id = r.reporter_objective_id
       JOIN missions m ON m.id = o.mission_id
      WHERE r.claim_id IN (${sqlPlaceholders(claimIds.length)})`,
    claimIds
  );
  for (const row of rows) {
    byClaim.set(row.claim_id, {
      reason: row.reason,
      targetCommit: row.target_commit,
      claimRevision: Number(row.claim_revision),
      evidence: {
        path: row.evidence_path,
        field: row.evidence_field,
        observedVersion: row.observed_version,
        convention: row.convention,
        repositoryRule: row.repository_rule
      },
      reportedBy: toAuthorView(row, {
        objectiveId: row.reporter_objective_id,
        sessionId: row.reporter_session_id
      }),
      retiredAt: toIsoOrNull(row.created_at)!
    });
  }
  return byClaim;
}

export function toClaimView(row: ClaimRow): AnnouncementClaimView {
  const isVersion = row.kind === 'version';
  return {
    claimId: row.id,
    kind: row.kind,
    path: row.path,
    field: isVersion ? row.field : null,
    version: isVersion ? row.value : null,
    impact: isVersion ? row.impact : null,
    number: isVersion ? null : Number(row.value),
    title: row.title,
    expectedDecision: row.expected_decision,
    status: row.status,
    revision: Number(row.revision),
    replacesClaimId: row.replaces_claim_id,
    createdAt: toIsoOrNull(row.created_at)!,
    updatedAt: toIsoOrNull(row.updated_at)!,
    statusChangedAt: toIsoOrNull(row.status_changed_at),
    retirement: row.retirement ?? null
  };
}

async function findActiveHolder(
  db: DatabaseClient,
  board: { workspaceResourceId: string; targetBranch: string },
  claim: { kind: string; path: string; field: string | null; value: string }
): Promise<AnnouncementClaimConflict | null> {
  const row = await db.get<
    AuthorRow & {
      id: string;
      announcement_id: string;
      author_objective_id: string;
      author_session_id: string;
    }
  >(
    `SELECT c.id, c.announcement_id, a.author_objective_id, a.author_session_id,
            ${AUTHOR_COLUMNS}
       FROM announcement_claims c
       JOIN announcements a ON a.id = c.announcement_id
       JOIN objectives o ON o.id = a.author_objective_id
       JOIN missions m ON m.id = o.mission_id
      WHERE c.workspace_resource_id = ? AND c.target_branch = ? AND c.kind = ? AND c.path = ?
        AND coalesce(c.field, '') = ? AND c.value = ? AND c.status = 'active'
      LIMIT 1`,
    [
      board.workspaceResourceId,
      board.targetBranch,
      claim.kind,
      claim.path,
      claim.field ?? '',
      claim.value
    ]
  );
  if (!row) return null;
  const holder = toAuthorView(row, {
    objectiveId: row.author_objective_id,
    sessionId: row.author_session_id
  });
  return {
    kind: claim.kind as AnnouncementClaimKind,
    path: claim.path,
    field: claim.field,
    value: claim.value,
    announcementId: row.announcement_id,
    claimId: row.id,
    objectiveDisplayId: holder.objectiveDisplayId,
    objectiveTitle: holder.objectiveTitle
  };
}

export function claimConflictError(conflicts: AnnouncementClaimConflict[]): ServiceError {
  const first = conflicts[0]!;
  return new ServiceError(
    `${describeClaim(first)} is already claimed by announcement ${first.announcementId} ` +
      `(${first.objectiveDisplayId}). Read it with announcement-show, then claim an available ` +
      'value or post without a claim and reference that announcement.',
    'announcement_claim_conflict',
    409,
    { conflicts }
  );
}

/**
 * Run one claim write in a savepoint. A unique violation means another active
 * claim holds the value (possibly committed concurrently): report its holder
 * instead of failing the whole transaction.
 */
export async function writeClaimGuarded(
  db: DatabaseClient,
  board: { workspaceResourceId: string; targetBranch: string },
  claim: { kind: string; path: string; field: string | null; value: string },
  write: (tx: DatabaseClient) => Promise<void>
): Promise<AnnouncementClaimConflict | null> {
  const holder = await findActiveHolder(db, board, claim);
  if (holder) return holder;
  try {
    await db.transaction(write);
    return null;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const winner = await findActiveHolder(db, board, claim);
    if (winner) return winner;
    throw error;
  }
}

export async function insertClaims(
  db: DatabaseClient,
  {
    workspaceId,
    announcementId,
    board,
    claims,
    sessionId,
    now
  }: {
    workspaceId: string;
    announcementId: string;
    board: { workspaceResourceId: string; targetBranch: string };
    claims: ClaimInput[];
    sessionId: string;
    now: string;
  }
): Promise<AnnouncementClaimConflict[]> {
  const conflicts: AnnouncementClaimConflict[] = [];
  // The announcement row is written or locked (revision CAS) earlier in this
  // transaction, so no concurrent writer appends to it meanwhile.
  const last = await db.get<{ position: number | null }>(
    `SELECT max(position) AS position FROM announcement_claims WHERE announcement_id = ?`,
    [announcementId]
  );
  let position = Number(last?.position ?? 0);
  for (const claim of claims) {
    const field = claimField(claim);
    position += 1;
    const claimPosition = position;
    const conflict = await writeClaimGuarded(
      db,
      board,
      { kind: claim.kind, path: claim.path, field, value: claim.value },
      tx =>
        tx
          .run(
            `INSERT INTO announcement_claims
               (id, workspace_id, announcement_id, position, workspace_resource_id, target_branch,
                kind, path, field, value, impact, title, expected_decision, replaces_claim_id,
                status, created_by_session_id, created_at, updated_at, revision)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, 1)`,
            [
              newId(),
              workspaceId,
              announcementId,
              claimPosition,
              board.workspaceResourceId,
              board.targetBranch,
              claim.kind,
              claim.path,
              field,
              claim.value,
              claim.kind === 'version' ? claim.impact : null,
              claim.kind === 'adr' ? claim.title : null,
              claim.kind === 'adr' ? claim.expectedDecision : null,
              claim.replacesClaimId,
              sessionId,
              now,
              now
            ]
          )
          .then(() => undefined)
    );
    if (conflict) conflicts.push(conflict);
  }
  return conflicts;
}
