import { ANNOUNCEMENT_PAGE_LIMIT, ANNOUNCEMENT_TEXT_LIMITS as LIMITS } from '@overlord/contract';

import type { ServiceContext } from '../context.js';

import {
  ANNOUNCEMENT_COLUMNS,
  ANNOUNCEMENT_FROM,
  type AnnouncementCallerRef,
  type AnnouncementRow,
  type CallerBoard,
  resolveAnnouncementCaller,
  resolveCallerBoard
} from './board.js';
import { loadClaims } from './claims.js';
import { normalizeTargetBranch, optionalText, requiredText } from './input.js';
import {
  readView,
  REPLY_COLUMNS,
  REPLY_FROM,
  type ReplyRow,
  toReplyView,
  toView
} from './presentation.js';
import {
  ANNOUNCEMENT_RESPONSE_SHAPE_VERSION,
  type AnnouncementThreadView,
  type AnnouncementView
} from './views.js';

type ListAnnouncementsResult = {
  responseShapeVersion: typeof ANNOUNCEMENT_RESPONSE_SHAPE_VERSION;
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
    Math.max(input.limit ?? ANNOUNCEMENT_PAGE_LIMIT.default, ANNOUNCEMENT_PAGE_LIMIT.min),
    ANNOUNCEMENT_PAGE_LIMIT.max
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
      responseShapeVersion: ANNOUNCEMENT_RESPONSE_SHAPE_VERSION,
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
  responseShapeVersion: typeof ANNOUNCEMENT_RESPONSE_SHAPE_VERSION;
  announcement: AnnouncementView;
  thread: AnnouncementThreadView;
}> {
  const announcementId = requiredText(input.announcementId, 'announcementId', 100);
  const limit = Math.min(
    Math.max(input.limit ?? ANNOUNCEMENT_PAGE_LIMIT.default, ANNOUNCEMENT_PAGE_LIMIT.min),
    ANNOUNCEMENT_PAGE_LIMIT.max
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
      responseShapeVersion: ANNOUNCEMENT_RESPONSE_SHAPE_VERSION,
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
