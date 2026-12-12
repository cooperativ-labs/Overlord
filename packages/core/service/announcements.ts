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

export type { AnnouncementCallerRef } from './announcements/board.js';
export { normalizeRepositoryPath } from './announcements/input.js';
export { postAnnouncement, type PostAnnouncementInput } from './announcements/post.js';
export { listAnnouncements, showAnnouncement } from './announcements/read.js';
export {
  replyToAnnouncement,
  type ReplyToAnnouncementInput,
  type ReplyToAnnouncementResult
} from './announcements/reply.js';
export {
  flagAnnouncementClaim,
  type FlagAnnouncementClaimInput,
  type FlagAnnouncementClaimResult
} from './announcements/retirement.js';
export { updateAnnouncement, type UpdateAnnouncementInput } from './announcements/update.js';
export type {
  AnnouncementAuthorView,
  AnnouncementClaimRetirementView,
  AnnouncementClaimView,
  AnnouncementInstructionStyle,
  AnnouncementReplyView,
  AnnouncementView
} from './announcements/views.js';
export type {
  AnnouncementClaimKind,
  AnnouncementClaimStatus,
  AnnouncementRetirementReason,
  AnnouncementState,
  AnnouncementVersionConvention
} from '@overlord/contract';
