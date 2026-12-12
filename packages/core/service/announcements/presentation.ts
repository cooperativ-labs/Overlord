import type { ServiceContext } from '../context.js';
import { toIsoOrNull } from '../util.js';

import { AUTHOR_COLUMNS, type AuthorRow, toAuthorView } from './author.js';
import {
  type AnnouncementCaller,
  type AnnouncementRow,
  loadAuthorizedAnnouncement
} from './board.js';
import { type ClaimRow, loadClaims, toClaimView } from './claims.js';
import type {
  AnnouncementInstructionStyle,
  AnnouncementReplyView,
  AnnouncementView
} from './views.js';

/** Announcements and replies as one caller sees them, with the actions open to it. */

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

export function actionsFor(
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

export function toView(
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
    author: toAuthorView(row, {
      objectiveId: row.author_objective_id,
      sessionId: row.author_session_id
    }),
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

export async function readView(
  ctx: ServiceContext,
  caller: AnnouncementCaller,
  announcementId: string,
  { activeClaimsOnly = false }: { activeClaimsOnly?: boolean } = {}
): Promise<AnnouncementView> {
  const { row, resourceKey } = await loadAuthorizedAnnouncement(ctx, caller, announcementId);
  const claims = await loadClaims(ctx.db, [row.id], { activeOnly: activeClaimsOnly });
  return toView(row, claims.get(row.id) ?? [], { caller, resourceKey });
}

export type ReplyRow = AuthorRow & {
  id: string;
  announcement_id: string;
  position: number;
  body: string;
  claim_id: string | null;
  replying_to_reply_id: string | null;
  author_objective_id: string;
  author_session_id: string;
  created_at: unknown;
};

export const REPLY_COLUMNS = `
  r.id, r.announcement_id, r.position, r.body, r.claim_id, r.replying_to_reply_id,
  r.author_objective_id, r.author_session_id, r.created_at,
  ${AUTHOR_COLUMNS}`;

export const REPLY_FROM = `
  FROM announcement_replies r
  JOIN objectives o ON o.id = r.author_objective_id
  JOIN missions m ON m.id = o.mission_id`;

export function toReplyView(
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
    author: toAuthorView(row, {
      objectiveId: row.author_objective_id,
      sessionId: row.author_session_id
    }),
    isOwn: row.author_objective_id === caller.objectiveId,
    createdAt: toIsoOrNull(row.created_at)!,
    actions: {
      reply: active ? replyActionFor(caller.style, row.announcement_id, row.id) : null
    }
  };
}
