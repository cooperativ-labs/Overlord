import type { AnnouncementState } from '@overlord/contract';

import { selectAnnouncementResource } from '../announcement-board-selection.js';
import { requireProjectInScope, type ServiceContext } from '../context.js';
import { ServiceError } from '../errors.js';
import { resolveSessionByKey } from '../session-lookup.js';

import { AUTHOR_COLUMNS, type AuthorRow } from './author.js';
import type { AnnouncementInstructionStyle } from './views.js';

/** Who is calling, which board they mean, and which announcements they may reach. */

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
  const session = await resolveSessionByKey(ctx, sessionKey, {
    missionId: missionRef,
    objectiveId: objectiveRef,
    connectionMethod
  });
  requireProjectInScope(ctx, session.project_id);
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

export type CallerBoard = {
  workspaceResourceId: string;
  resourceKey: string;
  targetBranch: string;
};

/**
 * The board a caller posts to or lists: one of its project's live resources
 * (the explicit key, else the objective's bound resource, else the project's
 * only resource) and the target branch. Several resources and no selection is
 * a question for the agent, never a guess.
 */
export async function resolveCallerBoard(
  ctx: ServiceContext,
  caller: AnnouncementCaller,
  { resourceKey, targetBranch }: { resourceKey: string | null; targetBranch: string }
): Promise<CallerBoard> {
  const resources = await ctx.db.all<{
    resource_key: string;
    workspace_resource_id: string | null;
  }>(
    `SELECT resource_key, workspace_resource_id
       FROM project_resources
      WHERE project_id = ? AND workspace_id = ? AND deleted_at IS NULL
      ORDER BY is_primary DESC, created_at ASC, id ASC`,
    [caller.projectId, ctx.workspace.id]
  );
  const resourceKeys = resources.map(resource => resource.resource_key);
  const selection = selectAnnouncementResource(
    resourceKeys,
    caller.objectiveResourceKey,
    resourceKey
  );
  if (selection.kind === 'empty') {
    throw new ServiceError(
      'This project has no linked resources, so it has no announcement board',
      'announcement_resource_not_found',
      404,
      { resourceKeys }
    );
  }
  if (selection.kind === 'required') {
    throw new ServiceError(
      'This project links several resources; pass resourceKey to choose the board',
      'announcement_resource_selection_required',
      400,
      { resourceKeys }
    );
  }
  if (selection.kind === 'unknown') {
    throw new ServiceError(
      `This project has no resource "${selection.key}"`,
      'announcement_resource_not_found',
      404,
      { resourceKeys }
    );
  }
  const resource = resources.find(candidate => candidate.resource_key === selection.key);
  if (!resource?.workspace_resource_id) {
    throw new ServiceError(
      `Project resource "${selection.key}" is missing its workspace resource identity`,
      'workspace_resource_identity_missing',
      500
    );
  }
  return {
    workspaceResourceId: resource.workspace_resource_id,
    resourceKey: selection.key,
    targetBranch
  };
}

export type AnnouncementRow = AuthorRow & {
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
  reply_count: number | string;
};

export const ANNOUNCEMENT_COLUMNS = `
  a.id, a.workspace_resource_id, a.target_branch, a.author_objective_id, a.author_session_id,
  a.rule, a.expected_change, a.expected_decision, a.state, a.close_note, a.closed_at,
  a.client_request_id, a.request_digest, a.created_at, a.updated_at, a.revision,
  ${AUTHOR_COLUMNS},
  (SELECT count(*) FROM announcement_replies r WHERE r.announcement_id = a.id) AS reply_count`;

export const ANNOUNCEMENT_FROM = `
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
export async function loadAuthorizedAnnouncement(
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
