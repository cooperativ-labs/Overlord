import {
  ANNOUNCEMENT_RETIREMENT_REASONS,
  ANNOUNCEMENT_TEXT_LIMITS as LIMITS,
  ANNOUNCEMENT_VERSION_CONVENTIONS,
  type AnnouncementRetirementReason,
  type AnnouncementVersionConvention
} from '@overlord/contract';

import type { ServiceContext } from '../context.js';
import { ServiceError } from '../errors.js';
import { compareSemanticVersions } from '../semver.js';
import { newId, nowIso } from '../util.js';

import {
  type AnnouncementCallerRef,
  loadAuthorizedAnnouncement,
  resolveAnnouncementCaller
} from './board.js';
import { CLAIM_COLUMNS, type ClaimRow, loadClaims, toClaimView } from './claims.js';
import { invalid, normalizeRepositoryPath, optionalText, requiredText } from './input.js';
import { actionsFor } from './presentation.js';
import { ANNOUNCEMENT_RESPONSE_SHAPE_VERSION, type AnnouncementClaimView } from './views.js';

/** Peer retirement of another objective's claim (announcement-flag-claim, ADR 0135). */

/** A full commit ID (SHA-1 or SHA-256 hex), lower-cased. */
function normalizeTargetCommit(value: unknown): string {
  const text = requiredText(value, 'targetCommit', 64).toLowerCase();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(text)) {
    throw invalid('targetCommit must be the full 40- or 64-character commit ID you observed');
  }
  return text;
}

function evidenceMismatch(message: string, details?: unknown): ServiceError {
  return new ServiceError(message, 'announcement_flag_evidence_mismatch', 400, details);
}

function notDecisive(message: string, details?: unknown): ServiceError {
  return new ServiceError(
    `${message} Nothing was retired. If you still think the reservation is unusable, reply in ` +
      "the announcement's thread with what you observed and leave the claim active.",
    'announcement_flag_not_decisive',
    400,
    details
  );
}

export type FlagAnnouncementClaimInput = AnnouncementCallerRef & {
  claimId: unknown;
  /** The claim revision the reporter read. */
  expectedRevision: unknown;
  targetCommit: unknown;
  reason: unknown;
  /** Version: the version file. ADR: the committed ADR's repository-relative path. */
  evidencePath: unknown;
  evidenceField?: unknown;
  observedVersion?: unknown;
  convention?: unknown;
  repositoryRule?: unknown;
};

export type FlagAnnouncementClaimResult = {
  responseShapeVersion: typeof ANNOUNCEMENT_RESPONSE_SHAPE_VERSION;
  /** True when the claim was already retired: the recorded retirement is returned unchanged. */
  replayed: boolean;
  announcementId: string;
  claim: AnnouncementClaimView;
  actions: { show: string };
};

type ParsedFlag = {
  claimId: string;
  expectedRevision: number;
  targetCommit: string;
  reason: AnnouncementRetirementReason;
  evidencePath: string;
  evidenceField: string | null;
  observedVersion: string | null;
  convention: AnnouncementVersionConvention | null;
  repositoryRule: string | null;
};

function parseFlagInput(input: FlagAnnouncementClaimInput): ParsedFlag {
  const expectedRevision = input.expectedRevision;
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 1
  ) {
    throw invalid('expectedRevision must be the positive claim revision you read');
  }
  const reason = input.reason;
  if (!ANNOUNCEMENT_RETIREMENT_REASONS.includes(reason as AnnouncementRetirementReason)) {
    throw invalid(`reason must be one of ${ANNOUNCEMENT_RETIREMENT_REASONS.join(', ')}`);
  }
  const convention = optionalText(input.convention, 'convention', 40);
  if (
    convention !== null &&
    !ANNOUNCEMENT_VERSION_CONVENTIONS.includes(convention as AnnouncementVersionConvention)
  ) {
    throw invalid(`convention must be one of ${ANNOUNCEMENT_VERSION_CONVENTIONS.join(', ')}`);
  }
  return {
    claimId: requiredText(input.claimId, 'claimId', 100),
    expectedRevision,
    targetCommit: normalizeTargetCommit(input.targetCommit),
    reason: reason as AnnouncementRetirementReason,
    evidencePath: normalizeRepositoryPath(input.evidencePath, 'evidencePath'),
    evidenceField: optionalText(input.evidenceField, 'evidenceField', LIMITS.field),
    observedVersion: optionalText(input.observedVersion, 'observedVersion', LIMITS.version),
    convention: convention as AnnouncementVersionConvention | null,
    repositoryRule: optionalText(input.repositoryRule, 'repositoryRule', LIMITS.repositoryRule)
  };
}

/**
 * Check that the evidence is about this claim (kind, location, value) and
 * decides it. A version claim is stale under per-change SemVer when the
 * committed version in the same file and field is equal to or higher than the
 * claimed one; any other convention needs the repository rule that makes the
 * claimed value unusable. An ADR claim is retired by a committed ADR with the
 * exact number directly in the claimed directory.
 */
function checkFlagEvidence(claim: ClaimRow, flag: ParsedFlag): void {
  if (claim.kind === 'version') {
    if (flag.reason !== 'stale') {
      throw evidenceMismatch('A version claim is retired with reason stale');
    }
    if (flag.evidencePath !== claim.path) {
      throw evidenceMismatch(
        `The evidence names ${flag.evidencePath}, but the claim is on version file ${claim.path}`,
        { claimPath: claim.path }
      );
    }
    if ((flag.evidenceField ?? null) !== (claim.field ?? null)) {
      throw evidenceMismatch(
        claim.field
          ? `The claim is on field ${claim.field} of ${claim.path}; evidenceField must name it`
          : `The claim is on the whole of ${claim.path}; omit evidenceField`,
        { claimField: claim.field }
      );
    }
    if (!flag.observedVersion) {
      throw invalid('observedVersion is required for a version claim');
    }
    if (!flag.convention) {
      throw invalid(
        `convention is required for a version claim: ${ANNOUNCEMENT_VERSION_CONVENTIONS.join(' or ')}`
      );
    }
    if (flag.convention === 'repository_rule') {
      if (!flag.repositoryRule) {
        throw notDecisive(
          'A version outside per-change SemVer is retired only with the repository rule that ' +
            'makes the claimed value unusable (repositoryRule).'
        );
      }
      return;
    }
    const order = compareSemanticVersions(claim.value, flag.observedVersion);
    if (order === null) {
      throw notDecisive(
        `${claim.value} and ${flag.observedVersion} are not both semantic versions, so ` +
          'per-change SemVer does not decide this claim. Use convention repository_rule with ' +
          'the rule that applies.',
        { claimedVersion: claim.value, observedVersion: flag.observedVersion }
      );
    }
    if (order > 0) {
      throw notDecisive(
        `The committed version ${flag.observedVersion} is lower than the claimed ` +
          `${claim.value}, so the claimed version is still available.`,
        { claimedVersion: claim.value, observedVersion: flag.observedVersion }
      );
    }
    return;
  }

  if (flag.reason !== 'number_occupied') {
    throw evidenceMismatch('An ADR claim is retired with reason number_occupied');
  }
  if (
    flag.evidenceField !== null ||
    flag.observedVersion !== null ||
    flag.convention !== null ||
    flag.repositoryRule !== null
  ) {
    throw evidenceMismatch(
      'An ADR claim takes only evidencePath: the committed ADR with the claimed number'
    );
  }
  const prefix = `${claim.path}/`;
  if (!flag.evidencePath.startsWith(prefix)) {
    throw evidenceMismatch(
      `The committed ADR ${flag.evidencePath} is not in the claimed directory ${claim.path}`,
      { claimPath: claim.path }
    );
  }
  const entry = flag.evidencePath.slice(prefix.length).split('/')[0]!;
  const match = /^(\d+)(?!\d)/.exec(entry);
  if (!match || String(Number(match[1])) !== claim.value) {
    throw evidenceMismatch(
      `The committed ADR ${flag.evidencePath} does not carry the claimed number ${claim.value}`,
      { claimNumber: Number(claim.value) }
    );
  }
}

function claimNotFound(): ServiceError {
  // One answer for unknown, foreign-workspace and unlinked-board claims.
  return new ServiceError('Claim not found', 'announcement_claim_not_found', 404);
}

/**
 * `announcement-flag-claim`: any objective with access to the board retires
 * one active claim with decisive target-commit evidence. In one transaction the
 * claim becomes `retired` and the reason, commit, evidence and reporting
 * objective and session are recorded. The announcement, its other claims and
 * its thread are untouched; the owner may add a replacement claim with a new
 * ID. A claim that is already retired returns the recorded retirement
 * (`replayed: true`); a stale `expectedRevision` is refused.
 */
export async function flagAnnouncementClaim(
  ctx: ServiceContext,
  input: FlagAnnouncementClaimInput
): Promise<FlagAnnouncementClaimResult> {
  const flag = parseFlagInput(input);
  return ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const caller = await resolveAnnouncementCaller(txCtx, input);
    const located = await tx.get<{ announcement_id: string }>(
      `SELECT announcement_id FROM announcement_claims WHERE id = ? AND workspace_id = ?`,
      [flag.claimId, ctx.workspace.id]
    );
    if (!located) throw claimNotFound();
    const { row } = await loadAuthorizedAnnouncement(txCtx, caller, located.announcement_id).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && error.code === 'announcement_not_found') {
          throw claimNotFound();
        }
        throw error;
      }
    );
    // Serialize with owner updates and other flags of this announcement: the
    // owner's update takes the same row lock with its revision compare-and-set.
    await tx.run(`UPDATE announcements SET revision = revision WHERE id = ?`, [row.id]);
    const claim = await tx.get<ClaimRow>(
      `SELECT ${CLAIM_COLUMNS} FROM announcement_claims WHERE id = ?`,
      [flag.claimId]
    );
    if (!claim) throw claimNotFound();

    const respond = async (replayed: boolean): Promise<FlagAnnouncementClaimResult> => {
      const claims = (await loadClaims(tx, [row.id], { activeOnly: false })).get(row.id) ?? [];
      const current = claims.find(candidate => candidate.id === flag.claimId)!;
      return {
        responseShapeVersion: ANNOUNCEMENT_RESPONSE_SHAPE_VERSION,
        replayed,
        announcementId: row.id,
        claim: toClaimView(current),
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

    if (claim.status === 'retired') return respond(true);
    if (claim.status !== 'active') {
      throw new ServiceError(
        `Claim ${claim.id} is ${claim.status}, not active; there is no reservation to retire`,
        'announcement_claim_not_active',
        409,
        { claimId: claim.id, status: claim.status }
      );
    }
    if (Number(claim.revision) !== flag.expectedRevision) {
      throw new ServiceError(
        'The claim changed since you read it; read the announcement again and check the ' +
          'current value before flagging it',
        'announcement_claim_revision_conflict',
        409,
        { claimId: claim.id, currentRevision: Number(claim.revision) }
      );
    }
    checkFlagEvidence(claim, flag);

    const now = nowIso();
    const retired = await tx.run(
      `UPDATE announcement_claims
          SET status = 'retired', status_changed_at = ?, status_changed_by_session_id = ?,
              updated_at = ?, revision = revision + 1
        WHERE id = ? AND status = 'active' AND revision = ?`,
      [now, caller.sessionId, now, claim.id, flag.expectedRevision]
    );
    if (retired.changes !== 1) {
      // Unreachable while the announcement row lock is held; never retire blindly.
      throw new ServiceError(
        'The claim changed since you read it; read the announcement again',
        'announcement_claim_revision_conflict',
        409,
        { claimId: claim.id }
      );
    }
    await tx.run(
      `INSERT INTO announcement_claim_retirements
         (id, workspace_id, announcement_id, claim_id, claim_revision, kind, reason, target_commit,
          evidence_path, evidence_field, observed_version, convention, repository_rule,
          reporter_objective_id, reporter_session_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId(),
        ctx.workspace.id,
        row.id,
        claim.id,
        flag.expectedRevision,
        claim.kind,
        flag.reason,
        flag.targetCommit,
        flag.evidencePath,
        claim.kind === 'version' ? flag.evidenceField : null,
        claim.kind === 'version' ? flag.observedVersion : null,
        claim.kind === 'version' ? flag.convention : null,
        claim.kind === 'version' ? flag.repositoryRule : null,
        caller.objectiveId,
        caller.sessionId,
        now
      ]
    );
    return respond(false);
  });
}
