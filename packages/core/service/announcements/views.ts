import type {
  AnnouncementClaimKind,
  AnnouncementClaimStatus,
  AnnouncementRetirementReason,
  AnnouncementState,
  AnnouncementVersionConvention
} from '@overlord/contract';

/** Response shapes of the announcement commands (contract/protocol.md "Announcement board"). */

export const ANNOUNCEMENT_RESPONSE_SHAPE_VERSION = 1 as const;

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
  /** The objective that reported it, and the session it reported from. */
  reportedBy: AnnouncementAuthorView;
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
