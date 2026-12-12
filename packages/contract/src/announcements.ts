/** Announcement board input limits shared by core validation, MCP and CLI help. */
export const ANNOUNCEMENT_TEXT_LIMITS = {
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

export const ANNOUNCEMENT_MAX_CLAIMS_PER_KIND = 20;
export const ANNOUNCEMENT_MAX_CLAIM_UPDATES = 40;
export const ANNOUNCEMENT_PAGE_LIMIT = { min: 1, max: 200, default: 50 } as const;

export const ANNOUNCEMENT_STATES = ['active', 'closed'] as const;
export type AnnouncementState = (typeof ANNOUNCEMENT_STATES)[number];

export const ANNOUNCEMENT_CLAIM_KINDS = ['version', 'adr'] as const;
export type AnnouncementClaimKind = (typeof ANNOUNCEMENT_CLAIM_KINDS)[number];

export const ANNOUNCEMENT_CLAIM_STATUSES = [
  'active',
  'withdrawn',
  'fulfilled',
  'released',
  'retired'
] as const;
export type AnnouncementClaimStatus = (typeof ANNOUNCEMENT_CLAIM_STATUSES)[number];

export const ANNOUNCEMENT_RETIREMENT_REASONS = ['stale', 'number_occupied'] as const;
export type AnnouncementRetirementReason = (typeof ANNOUNCEMENT_RETIREMENT_REASONS)[number];

export const ANNOUNCEMENT_VERSION_CONVENTIONS = ['semver_per_change', 'repository_rule'] as const;
export type AnnouncementVersionConvention = (typeof ANNOUNCEMENT_VERSION_CONVENTIONS)[number];

export const ANNOUNCEMENT_CLAIM_UPDATE_ACTIONS = ['revise', 'withdraw', 'fulfill'] as const;
export type AnnouncementClaimUpdateAction = (typeof ANNOUNCEMENT_CLAIM_UPDATE_ACTIONS)[number];
