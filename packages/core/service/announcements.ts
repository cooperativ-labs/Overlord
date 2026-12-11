import { type DatabaseClient, formatObjectiveDisplayId } from '@overlord/database';
import { createHash } from 'node:crypto';

import {
  requireProjectInScope,
  resolveMissionId,
  resolveObjectiveRef,
  type ServiceContext
} from './context.js';
import { isUniqueViolation } from './delivery-finalization.js';
import { ServiceError } from './errors.js';
import { hashSessionKey, newId, nowIso, toIsoOrNull } from './util.js';
import { ensureProjectResourceWorkspaceResource } from './workspace-resources.js';

/**
 * Agent announcement board (coo:1478, ADR 0134; contract/protocol.md
 * "Announcement board").
 *
 * A board is one workspace resource and one intended target branch. Attached
 * objectives post announcements describing a contract rule they will change,
 * the expected change and an optional expected decision, with optional version
 * and ADR claims. A claim reserves one value in a numbering sequence named by
 * a repository-relative path (plus an optional field of a version file). Only
 * one active claim may hold the same kind, path, field and value on a board.
 *
 * Every operation is bound to a live attached session: the author is the
 * session's objective, never a caller-supplied identity. A caller reaches a
 * board only through a live project resource of its own project that links the
 * board's workspace resource; anything else answers the same 404 as an unknown
 * announcement. Board access shows other objectives' display IDs and titles
 * only; opening their details still needs that project's own permissions.
 *
 * Any objective with board access may retire another objective's active claim
 * with `announcement-flag-claim` and decisive target-commit evidence (ADR 0135).
 * Retirement ends only that reservation: the announcement, its other claims and
 * its thread stay open, and nothing is concluded about delivery or merge.
 *
 * Each announcement has one append-only thread (`announcement-reply`, ADR 0136).
 * A reply is attributed to the session's objective and may point at a claim and
 * at an earlier reply of the same thread. Replies wake no one and carry no
 * unread or acknowledgment state.
 */

export const ANNOUNCEMENT_RESPONSE_SHAPE_VERSION = 1;
export const ANNOUNCEMENT_LIST_DEFAULT_LIMIT = 50;
export const ANNOUNCEMENT_LIST_MAX_LIMIT = 200;
export const ANNOUNCEMENT_MAX_CLAIMS_PER_KIND = 20;
export const ANNOUNCEMENT_MAX_CLAIM_UPDATES = 40;
export const ANNOUNCEMENT_REPLY_DEFAULT_LIMIT = 50;
export const ANNOUNCEMENT_REPLY_MAX_LIMIT = 200;

export const ANNOUNCEMENT_STATES = ['active', 'closed'] as const;
export type AnnouncementState = (typeof ANNOUNCEMENT_STATES)[number];

/**
 * Claim lifecycle. `active` holds the value. The owner ends a claim as
 * `withdrawn` or `fulfilled`; closing the announcement `released` the rest.
 * `retired` is written only by `announcement-flag-claim` (a peer's decisive
 * target-commit observation).
 */
export const ANNOUNCEMENT_CLAIM_STATUSES = [
  'active',
  'withdrawn',
  'fulfilled',
  'released',
  'retired'
] as const;
export type AnnouncementClaimStatus = (typeof ANNOUNCEMENT_CLAIM_STATUSES)[number];
export type AnnouncementClaimKind = 'version' | 'adr';

const LIMITS = {
  targetBranch: 255,
  rule: 500,
  expectedChange: 4000,
  expectedDecision: 4000,
  closeNote: 1000,
  path: 1000,
  field: 200,
  version: 100,
  impact: 40,
  title: 300,
  clientRequestId: 200,
  resourceKey: 200,
  repositoryRule: 2000,
  replyBody: 4000
} as const;

// ---- views ------------------------------------------------------------------

export type AnnouncementInstructionStyle = 'cli' | 'mcp';

export type AnnouncementClaimView = {
  claimId: string;
  kind: AnnouncementClaimKind;
  /** Repository-relative version file (version) or ADR directory (adr). */
  path: string;
  /** Version claims only: the field of a version file holding several versions. */
  field: string | null;
  /** Version claims only: the expected version, exactly as the repository writes it. */
  version: string | null;
  /** Version claims only: the bump classification, when the repository uses one. */
  impact: string | null;
  /** ADR claims only. */
  number: number | null;
  title: string | null;
  expectedDecision: string | null;
  status: AnnouncementClaimStatus;
  revision: number;
  replacesClaimId: string | null;
  createdAt: string;
  updatedAt: string;
  statusChangedAt: string | null;
  /** Set exactly when `status` is `retired`: the peer observation that retired the claim. */
  retirement: AnnouncementClaimRetirementView | null;
};

export const ANNOUNCEMENT_RETIREMENT_REASONS = ['stale', 'number_occupied'] as const;
export type AnnouncementRetirementReason = (typeof ANNOUNCEMENT_RETIREMENT_REASONS)[number];
export const ANNOUNCEMENT_VERSION_CONVENTIONS = ['semver_per_change', 'repository_rule'] as const;
export type AnnouncementVersionConvention = (typeof ANNOUNCEMENT_VERSION_CONVENTIONS)[number];

export type AnnouncementClaimRetirementView = {
  /** `stale` for a version claim, `number_occupied` for an ADR claim. */
  reason: AnnouncementRetirementReason;
  /** The target-branch commit the reporter observed. */
  targetCommit: string;
  /** The claim revision the report was made against. */
  claimRevision: number;
  evidence: {
    /** Version: the version file. ADR: the committed ADR with the claimed number. */
    path: string;
    field: string | null;
    observedVersion: string | null;
    convention: AnnouncementVersionConvention | null;
    repositoryRule: string | null;
  };
  reportedBy: {
    objectiveId: string;
    objectiveDisplayId: string;
    objectiveTitle: string | null;
    missionDisplayId: string;
    sessionId: string;
  };
  retiredAt: string;
};

export type AnnouncementAuthorView = {
  objectiveId: string;
  objectiveDisplayId: string;
  objectiveTitle: string | null;
  missionDisplayId: string;
  /** The session that posted the announcement. Replacement sessions of the same objective may edit it. */
  sessionId: string;
};

export type AnnouncementView = {
  announcementId: string;
  revision: number;
  state: AnnouncementState;
  board: { workspaceResourceId: string; targetBranch: string; resourceKey: string };
  rule: string;
  expectedChange: string;
  expectedDecision: string | null;
  author: AnnouncementAuthorView;
  /** True when the caller's objective is the author and may update the announcement. */
  isOwn: boolean;
  claims: AnnouncementClaimView[];
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  closeNote: string | null;
  /** Replies in the thread; read them with `actions.show`. */
  replyCount: number;
  /** `reply` is null once the announcement is closed. */
  actions: { show: string; update: string | null; reply: string | null };
};

export type AnnouncementReplyView = {
  replyId: string;
  announcementId: string;
  /** 1-based place in the thread; replies are listed in this order. */
  position: number;
  body: string;
  /** The claim of this announcement the reply is about, if any. */
  claimId: string | null;
  /** The earlier reply this one answers; null addresses the announcement. */
  replyingToReplyId: string | null;
  /** The objective that wrote the reply, and the session it wrote from. */
  author: AnnouncementAuthorView;
  /** True when the caller's objective wrote the reply. */
  isOwn: boolean;
  createdAt: string;
  /** Answers exactly this reply; null once the announcement is closed. */
  actions: { reply: string | null };
};

export type AnnouncementThreadView = {
  replies: AnnouncementReplyView[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
};

export type AnnouncementClaimConflict = {
  kind: AnnouncementClaimKind;
  path: string;
  field: string | null;
  value: string;
  announcementId: string;
  claimId: string;
  objectiveDisplayId: string;
  objectiveTitle: string | null;
};

// ---- input normalization ----------------------------------------------------

function invalid(message: string, details?: unknown): ServiceError {
  return new ServiceError(message, 'invalid_input', 400, details);
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;

function requiredText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') throw invalid(`${label} is required`);
  const text = value.trim();
  if (!text) throw invalid(`${label} is required`);
  if (text.length > max) throw invalid(`${label} must be at most ${max} characters`);
  if (CONTROL_CHARS.test(text)) throw invalid(`${label} must not contain control characters`);
  return text;
}

function optionalText(value: unknown, label: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return requiredText(value, label, max);
}

/** The intended merge target, e.g. `main`. A leading `refs/heads/` is dropped. */
export function normalizeTargetBranch(value: unknown): string {
  const raw = requiredText(value, 'targetBranch', LIMITS.targetBranch + 'refs/heads/'.length);
  const branch = raw.startsWith('refs/heads/') ? raw.slice('refs/heads/'.length) : raw;
  if (!branch || branch.length > LIMITS.targetBranch || ANY_CONTROL_OR_SPACE.test(branch)) {
    throw invalid('targetBranch must be a branch name without spaces');
  }
  return branch;
}

/**
 * A repository-relative path naming a numbering sequence: a version file or an
 * ADR directory. Backslashes become slashes; `./`, repeated and trailing
 * slashes are dropped, so `docs/decisions/` and `./docs/decisions` are the same
 * sequence. Absolute paths and `..` segments are refused.
 */
export function normalizeRepositoryPath(value: unknown, label: string): string {
  const raw = requiredText(value, label, LIMITS.path);
  const segments = raw
    .replace(/\\/g, '/')
    .split('/')
    .filter(segment => segment !== '' && segment !== '.');
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
    throw invalid(`${label} must be relative to the repository root`);
  }
  if (segments.length === 0) throw invalid(`${label} is required`);
  if (segments.some(segment => segment === '..')) {
    throw invalid(`${label} must not contain .. segments`);
  }
  return segments.join('/');
}

function normalizeAdrNumber(value: unknown): string {
  const text =
    typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d{1,9}$/.test(text)) throw invalid('ADR claim number must be a non-negative integer');
  return String(Number(text));
}

type ClaimInput =
  | {
      kind: 'version';
      path: string;
      field: string | null;
      value: string;
      impact: string | null;
      replacesClaimId: string | null;
    }
  | {
      kind: 'adr';
      path: string;
      value: string;
      title: string;
      expectedDecision: string;
      replacesClaimId: string | null;
    };

const VERSION_CLAIM_KEYS = new Set(['path', 'field', 'version', 'impact', 'replacesClaimId']);
const ADR_CLAIM_KEYS = new Set(['path', 'number', 'title', 'expectedDecision', 'replacesClaimId']);

function asObject(value: unknown, label: string, allowed: Set<string>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid(`${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(key => !allowed.has(key));
  if (unknownKeys.length > 0) {
    throw invalid(`${label} has unknown fields: ${unknownKeys.join(', ')}`, {
      allowedFields: [...allowed]
    });
  }
  return record;
}

function replacesClaimIdInput(value: unknown, allowReplacement: boolean): string | null {
  if (value === undefined || value === null) return null;
  if (!allowReplacement) throw invalid('replacesClaimId is accepted only by announcement-update');
  return requiredText(value, 'replacesClaimId', 100);
}

export function parseVersionClaimInput(
  value: unknown,
  { allowReplacement = false }: { allowReplacement?: boolean } = {}
): ClaimInput {
  const record = asObject(value, 'version claim', VERSION_CLAIM_KEYS);
  return {
    kind: 'version',
    path: normalizeRepositoryPath(record.path, 'version claim path'),
    field: optionalText(record.field, 'version claim field', LIMITS.field),
    value: requiredText(record.version, 'version claim version', LIMITS.version),
    impact: optionalText(record.impact, 'version claim impact', LIMITS.impact),
    replacesClaimId: replacesClaimIdInput(record.replacesClaimId, allowReplacement)
  };
}

export function parseAdrClaimInput(
  value: unknown,
  { allowReplacement = false }: { allowReplacement?: boolean } = {}
): ClaimInput {
  const record = asObject(value, 'ADR claim', ADR_CLAIM_KEYS);
  return {
    kind: 'adr',
    path: normalizeRepositoryPath(record.path, 'ADR claim path'),
    value: normalizeAdrNumber(record.number),
    title: requiredText(record.title, 'ADR claim title', LIMITS.title),
    expectedDecision: requiredText(
      record.expectedDecision,
      'ADR claim expectedDecision',
      LIMITS.expectedDecision
    ),
    replacesClaimId: replacesClaimIdInput(record.replacesClaimId, allowReplacement)
  };
}

function parseClaimArrays({
  versionClaims,
  adrClaims,
  allowReplacement
}: {
  versionClaims: unknown;
  adrClaims: unknown;
  allowReplacement: boolean;
}): ClaimInput[] {
  const read = (input: unknown, label: string): unknown[] => {
    if (input === undefined || input === null) return [];
    if (!Array.isArray(input)) throw invalid(`${label} must be an array`);
    if (input.length > ANNOUNCEMENT_MAX_CLAIMS_PER_KIND) {
      throw invalid(`${label} accepts at most ${ANNOUNCEMENT_MAX_CLAIMS_PER_KIND} entries`);
    }
    return input;
  };
  const claims = [
    ...read(versionClaims, 'versionClaims').map(item =>
      parseVersionClaimInput(item, { allowReplacement })
    ),
    ...read(adrClaims, 'adrClaims').map(item => parseAdrClaimInput(item, { allowReplacement }))
  ];
  const values = new Set<string>();
  const sequences = new Set<string>();
  for (const claim of claims) {
    const valueKey = claimValueKey(claim);
    if (values.has(valueKey)) {
      throw invalid(`The request claims ${describeClaim(claim)} twice`);
    }
    values.add(valueKey);
    if (claim.kind === 'version') {
      const sequence = JSON.stringify([claim.path, claim.field ?? '']);
      if (sequences.has(sequence)) {
        throw invalid(
          `Claim one expected version per version sequence; ${claim.path}${claim.field ? ` (${claim.field})` : ''} appears twice`
        );
      }
      sequences.add(sequence);
    }
  }
  return claims;
}

function claimField(claim: ClaimInput): string | null {
  return claim.kind === 'version' ? claim.field : null;
}

function claimValueKey(claim: {
  kind: string;
  path: string;
  value: string;
  field?: string | null;
}): string {
  return JSON.stringify([claim.kind, claim.path, claim.field ?? '', claim.value]);
}

function describeClaim(claim: {
  kind: string;
  path: string;
  value: string;
  field?: string | null;
}): string {
  return claim.kind === 'adr'
    ? `ADR ${claim.value} in ${claim.path}`
    : `version ${claim.value} in ${claim.path}${claim.field ? ` (${claim.field})` : ''}`;
}

export type ClaimUpdateInput =
  | { claimId: string; action: 'withdraw' | 'fulfill' }
  | {
      claimId: string;
      action: 'revise';
      version?: string;
      impact?: string | null;
      number?: string;
      title?: string;
      expectedDecision?: string;
    };

const CLAIM_UPDATE_KEYS = new Set([
  'claimId',
  'action',
  'version',
  'impact',
  'number',
  'title',
  'expectedDecision'
]);

export function parseClaimUpdates(input: unknown): ClaimUpdateInput[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw invalid('claimUpdates must be an array');
  if (input.length > ANNOUNCEMENT_MAX_CLAIM_UPDATES) {
    throw invalid(`claimUpdates accepts at most ${ANNOUNCEMENT_MAX_CLAIM_UPDATES} entries`);
  }
  const seen = new Set<string>();
  return input.map(item => {
    const record = asObject(item, 'claim update', CLAIM_UPDATE_KEYS);
    const claimId = requiredText(record.claimId, 'claim update claimId', 100);
    if (seen.has(claimId)) throw invalid(`Claim ${claimId} appears twice in claimUpdates`);
    seen.add(claimId);
    const action = record.action;
    if (action === 'withdraw' || action === 'fulfill') {
      const extra = ['version', 'impact', 'number', 'title', 'expectedDecision'].filter(
        key => record[key] !== undefined
      );
      if (extra.length > 0) {
        throw invalid(`A ${action} claim update takes only claimId and action`);
      }
      return { claimId, action };
    }
    if (action !== 'revise') {
      throw invalid('claim update action must be revise, withdraw or fulfill');
    }
    const revise: ClaimUpdateInput = { claimId, action: 'revise' };
    if (record.version !== undefined) {
      revise.version = requiredText(record.version, 'claim update version', LIMITS.version);
    }
    if (record.impact !== undefined) {
      revise.impact = optionalText(record.impact, 'claim update impact', LIMITS.impact);
    }
    if (record.number !== undefined) revise.number = normalizeAdrNumber(record.number);
    if (record.title !== undefined) {
      revise.title = requiredText(record.title, 'claim update title', LIMITS.title);
    }
    if (record.expectedDecision !== undefined) {
      revise.expectedDecision = requiredText(
        record.expectedDecision,
        'claim update expectedDecision',
        LIMITS.expectedDecision
      );
    }
    if (
      revise.version === undefined &&
      revise.impact === undefined &&
      revise.number === undefined &&
      revise.title === undefined &&
      revise.expectedDecision === undefined
    ) {
      throw invalid('A revise claim update needs at least one field to change');
    }
    return revise;
  });
}

// ---- caller and board -------------------------------------------------------

export type AnnouncementCaller = {
  sessionId: string;
  objectiveId: string;
  missionId: string;
  projectId: string;
  objectiveResourceKey: string | null;
  style: AnnouncementInstructionStyle;
};

export type AnnouncementCallerRef = {
  sessionKey: string;
  missionRef?: string | null;
  objectiveRef?: string | null;
  /** Overrides the session's stored connection method for action wording. */
  connectionMethod?: string | null;
};

function styleFor(connectionMethod: string | null | undefined): AnnouncementInstructionStyle {
  return connectionMethod === 'mcp' ? 'mcp' : 'cli';
}

/**
 * The live attached session behind `sessionKey`, with its objective and
 * project. An optional mission or objective reference must name the session's
 * own; the session, never the request, decides who the author is.
 */
export async function resolveAnnouncementCaller(
  ctx: ServiceContext,
  { sessionKey, missionRef, objectiveRef, connectionMethod }: AnnouncementCallerRef
): Promise<AnnouncementCaller> {
  const session = await ctx.db.get<{
    id: string;
    mission_id: string;
    objective_id: string;
    project_id: string;
    connection_method: string | null;
  }>(
    `SELECT id, mission_id, objective_id, project_id, connection_method
       FROM agent_sessions
      WHERE workspace_id = ? AND session_key_hash = ? AND deleted_at IS NULL AND ended_at IS NULL
      ORDER BY started_at DESC LIMIT 1`,
    [ctx.workspace.id, hashSessionKey(sessionKey)]
  );
  if (!session) {
    throw new ServiceError(
      'The announcement board requires a live attached session',
      'invalid_session',
      401
    );
  }
  requireProjectInScope(ctx, session.project_id);
  if (missionRef) {
    const mission = await resolveMissionId(ctx, missionRef);
    if (mission.id !== session.mission_id) {
      throw new ServiceError('Session key does not match mission', 'invalid_session', 401);
    }
  }
  if (objectiveRef) {
    // Resolve without scoping to the session's mission, so naming another
    // objective is reported as a session mismatch rather than a bad reference.
    const objective = await resolveObjectiveRef({ ctx, ref: objectiveRef }).catch(
      (error: unknown) => {
        if (error instanceof ServiceError && error.code === 'objective_not_found') return null;
        throw error;
      }
    );
    if (!objective || objective.id !== session.objective_id) {
      throw new ServiceError('Objective does not match session', 'invalid_session', 401);
    }
  }
  const objective = await ctx.db.get<{ resource_key: string | null }>(
    `SELECT resource_key FROM objectives WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [session.objective_id, ctx.workspace.id]
  );
  if (!objective) throw new ServiceError('Objective not found', 'objective_not_found', 404);
  return {
    sessionId: session.id,
    objectiveId: session.objective_id,
    missionId: session.mission_id,
    projectId: session.project_id,
    objectiveResourceKey: objective.resource_key?.trim() || null,
    style: styleFor(connectionMethod ?? session.connection_method)
  };
}

type CallerBoard = { workspaceResourceId: string; resourceKey: string; targetBranch: string };

/**
 * The board a caller posts to or lists: one of its project's live resources
 * (the explicit key, else the objective's bound resource, else the project's
 * only resource) and the target branch. Several resources and no selection is
 * a question for the agent, never a guess.
 */
async function resolveCallerBoard(
  ctx: ServiceContext,
  caller: AnnouncementCaller,
  { resourceKey, targetBranch }: { resourceKey: string | null; targetBranch: string }
): Promise<CallerBoard> {
  const resources = await ctx.db.all<{
    id: string;
    resource_key: string;
    workspace_resource_id: string | null;
  }>(
    `SELECT id, resource_key, workspace_resource_id
       FROM project_resources
      WHERE project_id = ? AND workspace_id = ? AND deleted_at IS NULL
      ORDER BY is_primary DESC, created_at ASC, id ASC`,
    [caller.projectId, ctx.workspace.id]
  );
  const resourceKeys = resources.map(resource => resource.resource_key);
  const selectedKey =
    resourceKey ??
    caller.objectiveResourceKey ??
    (resources.length === 1 ? resources[0]!.resource_key : null);
  if (!selectedKey) {
    if (resources.length === 0) {
      throw new ServiceError(
        'This project has no linked resources, so it has no announcement board',
        'announcement_resource_not_found',
        404,
        { resourceKeys }
      );
    }
    throw new ServiceError(
      'This project links several resources; pass resourceKey to choose the board',
      'announcement_resource_selection_required',
      400,
      { resourceKeys }
    );
  }
  const resource = resources.find(candidate => candidate.resource_key === selectedKey);
  if (!resource) {
    throw new ServiceError(
      `This project has no resource "${selectedKey}"`,
      'announcement_resource_not_found',
      404,
      { resourceKeys }
    );
  }
  const workspaceResourceId =
    resource.workspace_resource_id ??
    (await ensureProjectResourceWorkspaceResource(ctx.db, {
      workspaceId: ctx.workspace.id,
      projectResourceId: resource.id
    }));
  return { workspaceResourceId, resourceKey: resource.resource_key, targetBranch };
}

type AnnouncementRow = {
  id: string;
  workspace_resource_id: string;
  target_branch: string;
  author_objective_id: string;
  author_session_id: string;
  rule: string;
  expected_change: string;
  expected_decision: string | null;
  state: AnnouncementState;
  close_note: string | null;
  closed_at: unknown;
  client_request_id: string | null;
  request_digest: string | null;
  created_at: unknown;
  updated_at: unknown;
  revision: number;
  objective_display_key: string;
  objective_title: string | null;
  mission_display_id: string;
  reply_count: number | string;
};

const ANNOUNCEMENT_COLUMNS = `
  a.id, a.workspace_resource_id, a.target_branch, a.author_objective_id, a.author_session_id,
  a.rule, a.expected_change, a.expected_decision, a.state, a.close_note, a.closed_at,
  a.client_request_id, a.request_digest, a.created_at, a.updated_at, a.revision,
  o.display_key AS objective_display_key, o.title AS objective_title,
  m.display_id AS mission_display_id,
  (SELECT count(*) FROM announcement_replies r WHERE r.announcement_id = a.id) AS reply_count`;

const ANNOUNCEMENT_FROM = `
  FROM announcements a
  JOIN objectives o ON o.id = a.author_objective_id
  JOIN missions m ON m.id = o.mission_id`;

/** The caller project's key for a board's resource, or null without access. */
async function callerResourceKeyFor(
  ctx: ServiceContext,
  caller: AnnouncementCaller,
  workspaceResourceId: string
): Promise<string | null> {
  const row = await ctx.db.get<{ resource_key: string }>(
    `SELECT resource_key FROM project_resources
      WHERE project_id = ? AND workspace_id = ? AND workspace_resource_id = ? AND deleted_at IS NULL
      ORDER BY is_primary DESC, created_at ASC, id ASC
      LIMIT 1`,
    [caller.projectId, ctx.workspace.id, workspaceResourceId]
  );
  return row?.resource_key ?? null;
}

function announcementNotFound(): ServiceError {
  // One answer for unknown, foreign-workspace and unlinked-board posts.
  return new ServiceError('Announcement not found', 'announcement_not_found', 404);
}

/** Load an announcement the caller's project can reach, with the caller's key for its board. */
async function loadAuthorizedAnnouncement(
  ctx: ServiceContext,
  caller: AnnouncementCaller,
  announcementId: string
): Promise<{ row: AnnouncementRow; resourceKey: string }> {
  const row = await ctx.db.get<AnnouncementRow>(
    `SELECT ${ANNOUNCEMENT_COLUMNS} ${ANNOUNCEMENT_FROM}
      WHERE a.id = ? AND a.workspace_id = ?`,
    [announcementId, ctx.workspace.id]
  );
  if (!row) throw announcementNotFound();
  const resourceKey = await callerResourceKeyFor(ctx, caller, row.workspace_resource_id);
  if (!resourceKey) throw announcementNotFound();
  return { row, resourceKey };
}

type ClaimRow = {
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

const CLAIM_COLUMNS = `id, announcement_id, kind, path, field, value, impact, title,
  expected_decision, replaces_claim_id, status, status_changed_at, created_at, updated_at, revision`;

async function loadClaims(
  db: DatabaseClient,
  announcementIds: string[],
  { activeOnly }: { activeOnly: boolean }
): Promise<Map<string, ClaimRow[]>> {
  const byAnnouncement = new Map<string, ClaimRow[]>();
  if (announcementIds.length === 0) return byAnnouncement;
  const rows = await db.all<ClaimRow>(
    `SELECT ${CLAIM_COLUMNS} FROM announcement_claims
      WHERE announcement_id IN (${announcementIds.map(() => '?').join(', ')})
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

type RetirementRow = {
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
  display_key: string;
  title: string | null;
  mission_display_id: string;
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
            o.display_key, o.title, m.display_id AS mission_display_id
       FROM announcement_claim_retirements r
       JOIN objectives o ON o.id = r.reporter_objective_id
       JOIN missions m ON m.id = o.mission_id
      WHERE r.claim_id IN (${claimIds.map(() => '?').join(', ')})`,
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
      reportedBy: {
        objectiveId: row.reporter_objective_id,
        objectiveDisplayId: formatObjectiveDisplayId({
          missionDisplayId: row.mission_display_id,
          displayKey: row.display_key
        }),
        objectiveTitle: row.title,
        missionDisplayId: row.mission_display_id,
        sessionId: row.reporter_session_id
      },
      retiredAt: toIsoOrNull(row.created_at)!
    });
  }
  return byClaim;
}

function toClaimView(row: ClaimRow): AnnouncementClaimView {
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

function replyActionFor(
  style: AnnouncementInstructionStyle,
  announcementId: string,
  replyingToReplyId?: string
): string {
  if (style === 'mcp') {
    const parent = replyingToReplyId ? `, "replyingToReplyId": "${replyingToReplyId}"` : '';
    return `overlord_announcement_reply { "announcementId": "${announcementId}"${parent} }`;
  }
  const parent = replyingToReplyId ? ` --replying-to-reply-id ${replyingToReplyId}` : '';
  return `ovld protocol announcement-reply --announcement-id ${announcementId}${parent}`;
}

function actionsFor(
  style: AnnouncementInstructionStyle,
  {
    announcementId,
    revision,
    own,
    active
  }: { announcementId: string; revision: number; own: boolean; active: boolean }
): AnnouncementView['actions'] {
  const canUpdate = own && active;
  const reply = active ? replyActionFor(style, announcementId) : null;
  if (style === 'mcp') {
    return {
      show: `overlord_announcement_show { "announcementId": "${announcementId}" }`,
      update: canUpdate
        ? `overlord_announcement_update { "announcementId": "${announcementId}", "expectedRevision": ${revision} }`
        : null,
      reply
    };
  }
  return {
    show: `ovld protocol announcement-show --announcement-id ${announcementId}`,
    update: canUpdate
      ? `ovld protocol announcement-update --announcement-id ${announcementId} --expected-revision ${revision}`
      : null,
    reply
  };
}

function toView(
  row: AnnouncementRow,
  claims: ClaimRow[],
  { caller, resourceKey }: { caller: AnnouncementCaller; resourceKey: string }
): AnnouncementView {
  const revision = Number(row.revision);
  const own = row.author_objective_id === caller.objectiveId;
  return {
    announcementId: row.id,
    revision,
    state: row.state,
    board: {
      workspaceResourceId: row.workspace_resource_id,
      targetBranch: row.target_branch,
      resourceKey
    },
    rule: row.rule,
    expectedChange: row.expected_change,
    expectedDecision: row.expected_decision,
    author: {
      objectiveId: row.author_objective_id,
      objectiveDisplayId: formatObjectiveDisplayId({
        missionDisplayId: row.mission_display_id,
        displayKey: row.objective_display_key
      }),
      objectiveTitle: row.objective_title,
      missionDisplayId: row.mission_display_id,
      sessionId: row.author_session_id
    },
    isOwn: own,
    claims: claims.map(toClaimView),
    createdAt: toIsoOrNull(row.created_at)!,
    updatedAt: toIsoOrNull(row.updated_at)!,
    closedAt: toIsoOrNull(row.closed_at),
    closeNote: row.close_note,
    replyCount: Number(row.reply_count),
    actions: actionsFor(caller.style, {
      announcementId: row.id,
      revision,
      own,
      active: row.state === 'active'
    })
  };
}

async function readView(
  ctx: ServiceContext,
  caller: AnnouncementCaller,
  announcementId: string,
  { activeClaimsOnly = false }: { activeClaimsOnly?: boolean } = {}
): Promise<AnnouncementView> {
  const { row, resourceKey } = await loadAuthorizedAnnouncement(ctx, caller, announcementId);
  const claims = await loadClaims(ctx.db, [row.id], { activeOnly: activeClaimsOnly });
  return toView(row, claims.get(row.id) ?? [], { caller, resourceKey });
}

// ---- claim writes -----------------------------------------------------------

async function findActiveHolder(
  db: DatabaseClient,
  board: { workspaceResourceId: string; targetBranch: string },
  claim: { kind: string; path: string; field: string | null; value: string }
): Promise<AnnouncementClaimConflict | null> {
  const row = await db.get<{
    id: string;
    announcement_id: string;
    display_key: string;
    title: string | null;
    mission_display_id: string;
  }>(
    `SELECT c.id, c.announcement_id, o.display_key, o.title, m.display_id AS mission_display_id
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
  return {
    kind: claim.kind as AnnouncementClaimKind,
    path: claim.path,
    field: claim.field,
    value: claim.value,
    announcementId: row.announcement_id,
    claimId: row.id,
    objectiveDisplayId: formatObjectiveDisplayId({
      missionDisplayId: row.mission_display_id,
      displayKey: row.display_key
    }),
    objectiveTitle: row.title
  };
}

function claimConflictError(conflicts: AnnouncementClaimConflict[]): ServiceError {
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
async function writeClaimGuarded(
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

async function insertClaims(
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

// ---- operations -------------------------------------------------------------

export type ListAnnouncementsResult = {
  responseShapeVersion: 1;
  board: CallerBoard;
  announcements: AnnouncementView[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
};

/** `announcement-list`: active posts of one board, oldest first, with their active claims. */
export async function listAnnouncements(
  ctx: ServiceContext,
  input: AnnouncementCallerRef & {
    resourceKey?: string | null;
    targetBranch: unknown;
    limit?: number;
    offset?: number;
  }
): Promise<ListAnnouncementsResult> {
  const targetBranch = normalizeTargetBranch(input.targetBranch);
  const resourceKey = optionalText(input.resourceKey, 'resourceKey', LIMITS.resourceKey);
  const limit = Math.min(
    Math.max(input.limit ?? ANNOUNCEMENT_LIST_DEFAULT_LIMIT, 1),
    ANNOUNCEMENT_LIST_MAX_LIMIT
  );
  const offset = Math.max(input.offset ?? 0, 0);
  return ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const caller = await resolveAnnouncementCaller(txCtx, input);
    const board = await resolveCallerBoard(txCtx, caller, { resourceKey, targetBranch });
    const totalRow = await tx.get<{ total: number | string }>(
      `SELECT count(*) AS total FROM announcements
        WHERE workspace_id = ? AND workspace_resource_id = ? AND target_branch = ? AND state = 'active'`,
      [ctx.workspace.id, board.workspaceResourceId, board.targetBranch]
    );
    const rows = await tx.all<AnnouncementRow>(
      `SELECT ${ANNOUNCEMENT_COLUMNS} ${ANNOUNCEMENT_FROM}
        WHERE a.workspace_id = ? AND a.workspace_resource_id = ? AND a.target_branch = ?
          AND a.state = 'active'
        ORDER BY a.created_at ASC, a.id ASC
        LIMIT ? OFFSET ?`,
      [ctx.workspace.id, board.workspaceResourceId, board.targetBranch, limit, offset]
    );
    const claims = await loadClaims(
      tx,
      rows.map(row => row.id),
      { activeOnly: true }
    );
    const total = Number(totalRow?.total ?? 0);
    const end = offset + rows.length;
    return {
      responseShapeVersion: 1,
      board,
      announcements: rows.map(row =>
        toView(row, claims.get(row.id) ?? [], { caller, resourceKey: board.resourceKey })
      ),
      total,
      limit,
      offset,
      nextOffset: end < total ? end : null
    };
  });
}

/**
 * `announcement-show`: one reachable post with every claim, active and ended,
 * and one page of its thread, oldest reply first. Closed posts stay readable.
 */
export async function showAnnouncement(
  ctx: ServiceContext,
  input: AnnouncementCallerRef & { announcementId: unknown; limit?: number; offset?: number }
): Promise<{
  responseShapeVersion: 1;
  announcement: AnnouncementView;
  thread: AnnouncementThreadView;
}> {
  const announcementId = requiredText(input.announcementId, 'announcementId', 100);
  const limit = Math.min(
    Math.max(input.limit ?? ANNOUNCEMENT_REPLY_DEFAULT_LIMIT, 1),
    ANNOUNCEMENT_REPLY_MAX_LIMIT
  );
  const offset = Math.max(input.offset ?? 0, 0);
  return ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const caller = await resolveAnnouncementCaller(txCtx, input);
    const announcement = await readView(txCtx, caller, announcementId);
    const rows = await tx.all<ReplyRow>(
      `SELECT ${REPLY_COLUMNS} ${REPLY_FROM}
        WHERE r.announcement_id = ?
        ORDER BY r.position ASC
        LIMIT ? OFFSET ?`,
      [announcement.announcementId, limit, offset]
    );
    const total = announcement.replyCount;
    const end = offset + rows.length;
    return {
      responseShapeVersion: 1,
      announcement,
      thread: {
        replies: rows.map(row =>
          toReplyView(row, { caller, active: announcement.state === 'active' })
        ),
        total,
        limit,
        offset,
        nextOffset: end < total ? end : null
      }
    };
  });
}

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

export type PostAnnouncementResult = {
  responseShapeVersion: 1;
  /** True when a retry with the same clientRequestId returned the original post. */
  replayed: boolean;
  announcement: AnnouncementView;
};

class RequestReplay extends Error {
  constructor(readonly announcementId: string) {
    super('replay');
  }
}

function requestDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function replayOrConflict(
  db: DatabaseClient,
  {
    objectiveId,
    clientRequestId,
    digest
  }: { objectiveId: string; clientRequestId: string; digest: string }
): Promise<string | null> {
  const existing = await db.get<{ id: string; request_digest: string }>(
    `SELECT id, request_digest FROM announcements
      WHERE author_objective_id = ? AND client_request_id = ?`,
    [objectiveId, clientRequestId]
  );
  if (!existing) return null;
  if (existing.request_digest !== digest) {
    throw new ServiceError(
      'clientRequestId was already used for a different announcement by this objective',
      'announcement_request_conflict',
      409,
      { announcementId: existing.id }
    );
  }
  return existing.id;
}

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
            responseShapeVersion: 1 as const,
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
        responseShapeVersion: 1 as const,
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
        responseShapeVersion: 1 as const,
        replayed: true,
        announcement: await readView(txCtx, caller, error.announcementId)
      };
    });
  }
}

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
): Promise<{ responseShapeVersion: 1; announcement: AnnouncementView }> {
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
      responseShapeVersion: 1 as const,
      announcement: await readView(txCtx, caller, row.id)
    };
  });
}

// ---- peer retirement (announcement-flag-claim, ADR 0135) ----------------------

const SEMVER =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * Semantic Versioning 2.0.0 precedence of two version strings (an optional
 * leading `v` is allowed; build metadata is ignored): negative when `a` is
 * lower, zero when equal, positive when higher, and null when either is not a
 * semantic version. Used only to check per-change SemVer retirement evidence;
 * claims themselves stay opaque text.
 */
export function compareSemanticVersions(a: string, b: string): number | null {
  const left = SEMVER.exec(a.trim());
  const right = SEMVER.exec(b.trim());
  if (!left || !right) return null;
  for (let index = 1; index <= 3; index += 1) {
    const x = BigInt(left[index]!);
    const y = BigInt(right[index]!);
    if (x !== y) return x < y ? -1 : 1;
  }
  const leftPre = left[4];
  const rightPre = right[4];
  if (leftPre === undefined || rightPre === undefined) {
    if (leftPre === rightPre) return 0;
    // A version without a prerelease has higher precedence.
    return leftPre === undefined ? 1 : -1;
  }
  const xs = leftPre.split('.');
  const ys = rightPre.split('.');
  for (let index = 0; index < Math.min(xs.length, ys.length); index += 1) {
    const x = xs[index]!;
    const y = ys[index]!;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return xs.length === ys.length ? 0 : xs.length < ys.length ? -1 : 1;
}

/** A full commit ID (SHA-1 or SHA-256 hex), lower-cased. */
export function normalizeTargetCommit(value: unknown): string {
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
  responseShapeVersion: 1;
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
        responseShapeVersion: 1,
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

// ---- thread replies (announcement-reply, ADR 0136) ----------------------------

type ReplyRow = {
  id: string;
  announcement_id: string;
  position: number;
  body: string;
  claim_id: string | null;
  replying_to_reply_id: string | null;
  author_objective_id: string;
  author_session_id: string;
  created_at: unknown;
  objective_display_key: string;
  objective_title: string | null;
  mission_display_id: string;
};

const REPLY_COLUMNS = `
  r.id, r.announcement_id, r.position, r.body, r.claim_id, r.replying_to_reply_id,
  r.author_objective_id, r.author_session_id, r.created_at,
  o.display_key AS objective_display_key, o.title AS objective_title,
  m.display_id AS mission_display_id`;

const REPLY_FROM = `
  FROM announcement_replies r
  JOIN objectives o ON o.id = r.author_objective_id
  JOIN missions m ON m.id = o.mission_id`;

function toReplyView(
  row: ReplyRow,
  { caller, active }: { caller: AnnouncementCaller; active: boolean }
): AnnouncementReplyView {
  return {
    replyId: row.id,
    announcementId: row.announcement_id,
    position: Number(row.position),
    body: row.body,
    claimId: row.claim_id,
    replyingToReplyId: row.replying_to_reply_id,
    author: {
      objectiveId: row.author_objective_id,
      objectiveDisplayId: formatObjectiveDisplayId({
        missionDisplayId: row.mission_display_id,
        displayKey: row.objective_display_key
      }),
      objectiveTitle: row.objective_title,
      missionDisplayId: row.mission_display_id,
      sessionId: row.author_session_id
    },
    isOwn: row.author_objective_id === caller.objectiveId,
    createdAt: toIsoOrNull(row.created_at)!,
    actions: {
      reply: active ? replyActionFor(caller.style, row.announcement_id, row.id) : null
    }
  };
}

/** The reply this objective already wrote under `clientRequestId`, if its body matches. */
async function replayedReplyId(
  db: DatabaseClient,
  {
    objectiveId,
    clientRequestId,
    digest
  }: { objectiveId: string; clientRequestId: string; digest: string }
): Promise<string | null> {
  const existing = await db.get<{ id: string; announcement_id: string; request_digest: string }>(
    `SELECT id, announcement_id, request_digest FROM announcement_replies
      WHERE author_objective_id = ? AND client_request_id = ?`,
    [objectiveId, clientRequestId]
  );
  if (!existing) return null;
  if (existing.request_digest !== digest) {
    throw replyRequestConflict({
      announcementId: existing.announcement_id,
      replyId: existing.id
    });
  }
  return existing.id;
}

function replyRequestConflict(details?: { announcementId: string; replyId: string }): ServiceError {
  return new ServiceError(
    'clientRequestId was already used for a different reply by this objective',
    'announcement_request_conflict',
    409,
    details
  );
}

export type ReplyToAnnouncementInput = AnnouncementCallerRef & {
  announcementId: unknown;
  body: unknown;
  claimId?: unknown;
  replyingToReplyId?: unknown;
  clientRequestId?: unknown;
};

export type ReplyToAnnouncementResult = {
  responseShapeVersion: 1;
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
        responseShapeVersion: 1,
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
