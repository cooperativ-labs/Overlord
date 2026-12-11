import { PERMISSIONS } from '@overlord/auth';

import {
  ANNOUNCEMENT_LIST_DEFAULT_LIMIT,
  ANNOUNCEMENT_LIST_MAX_LIMIT,
  ANNOUNCEMENT_REPLY_DEFAULT_LIMIT,
  ANNOUNCEMENT_REPLY_MAX_LIMIT,
  type AnnouncementCallerRef,
  flagAnnouncementClaim,
  listAnnouncements,
  postAnnouncement,
  replyToAnnouncement,
  showAnnouncement,
  updateAnnouncement
} from '../../packages/core/service/announcements.ts';
import { ApiError } from '../errors.ts';

import { readProtocolAddress } from './addressing.ts';
import {
  boolFlag,
  connectionMethodFlag,
  integerFlag,
  parseJsonArrayInput,
  type ProtocolRequestBody,
  requireFlag,
  resolveInput,
  sessionKeyFlag,
  strFlag,
  type SubcommandTable
} from './flags.ts';

// ---- Announcement board (coo:1478, ADR 0134) --------------------------------
//
// Agent-facing board per workspace resource and target branch. Every command is
// bound to the caller's live attached session (--session-key): the author is the
// session's objective, and the board is reached through the session project's
// link to the workspace resource. `announcement-flag-claim` (ADR 0135) lets any
// objective with board access retire one active claim with decisive
// target-commit evidence. `announcement-reply` (ADR 0136) appends to a post's
// thread, which `announcement-show` pages through.

function callerRef(body: ProtocolRequestBody): AnnouncementCallerRef {
  const address = readProtocolAddress(body);
  return {
    sessionKey: sessionKeyFlag(body),
    missionRef: address.missionRef,
    objectiveRef: address.objectiveRef,
    connectionMethod: connectionMethodFlag(body) ?? null
  };
}

function claimArrays(body: ProtocolRequestBody) {
  return {
    versionClaims: parseJsonArrayInput<unknown>(
      body,
      '--version-claims-json',
      '--version-claims-file',
      'versionClaims'
    ),
    adrClaims: parseJsonArrayInput<unknown>(
      body,
      '--adr-claims-json',
      '--adr-claims-file',
      'adrClaims'
    )
  };
}

/** `--expected-decision` text, or null with `--clear-expected-decision`; undefined leaves it. */
function expectedDecisionInput(body: ProtocolRequestBody): string | null | undefined {
  const value = resolveInput(body, '--expected-decision', '--expected-decision-file');
  if (boolFlag(body, '--clear-expected-decision')) {
    if (value !== undefined) {
      throw new ApiError(
        400,
        'Use either --expected-decision or --clear-expected-decision, not both',
        undefined,
        'invalid_input'
      );
    }
    return null;
  }
  return value;
}

/** `--expected-revision` as a required positive integer. */
function requiredRevision(body: ProtocolRequestBody): number {
  requireFlag(body, '--expected-revision');
  return integerFlag(body, '--expected-revision', { min: 1 })!;
}

export const announcementSubcommands: SubcommandTable = {
  'announcement-list': {
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      listAnnouncements(ctx, {
        ...callerRef(body),
        resourceKey: strFlag(body, '--resource-key') ?? null,
        targetBranch: requireFlag(body, '--target-branch'),
        limit: integerFlag(body, '--limit', {
          min: 1,
          max: ANNOUNCEMENT_LIST_MAX_LIMIT,
          fallback: ANNOUNCEMENT_LIST_DEFAULT_LIMIT
        }),
        offset: integerFlag(body, '--offset', { min: 0, fallback: 0 })
      })
  },
  'announcement-show': {
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      showAnnouncement(ctx, {
        ...callerRef(body),
        announcementId: requireFlag(body, '--announcement-id'),
        limit: integerFlag(body, '--limit', {
          min: 1,
          max: ANNOUNCEMENT_REPLY_MAX_LIMIT,
          fallback: ANNOUNCEMENT_REPLY_DEFAULT_LIMIT
        }),
        offset: integerFlag(body, '--offset', { min: 0, fallback: 0 })
      })
  },
  'announcement-reply': {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      replyToAnnouncement(ctx, {
        ...callerRef(body),
        announcementId: requireFlag(body, '--announcement-id'),
        body: resolveInput(body, '--body', '--body-file'),
        claimId: strFlag(body, '--claim-id') ?? null,
        replyingToReplyId: strFlag(body, '--replying-to-reply-id') ?? null,
        clientRequestId: strFlag(body, '--client-request-id') ?? null
      })
  },
  'announcement-post': {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      postAnnouncement(ctx, {
        ...callerRef(body),
        resourceKey: strFlag(body, '--resource-key') ?? null,
        targetBranch: requireFlag(body, '--target-branch'),
        rule: requireFlag(body, '--rule'),
        expectedChange: resolveInput(body, '--expected-change', '--expected-change-file'),
        expectedDecision: resolveInput(body, '--expected-decision', '--expected-decision-file'),
        clientRequestId: strFlag(body, '--client-request-id') ?? null,
        ...claimArrays(body)
      })
  },
  'announcement-update': {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      updateAnnouncement(ctx, {
        ...callerRef(body),
        announcementId: requireFlag(body, '--announcement-id'),
        expectedRevision: integerFlag(body, '--expected-revision', { min: 1 }) ?? undefined,
        rule: strFlag(body, '--rule'),
        expectedChange: resolveInput(body, '--expected-change', '--expected-change-file'),
        expectedDecision: expectedDecisionInput(body),
        claimUpdates: parseJsonArrayInput<unknown>(
          body,
          '--claim-updates-json',
          '--claim-updates-file',
          'claimUpdates'
        ),
        close: boolFlag(body, '--close'),
        closeNote: strFlag(body, '--close-note') ?? null,
        ...claimArrays(body)
      })
  },
  'announcement-flag-claim': {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      flagAnnouncementClaim(ctx, {
        ...callerRef(body),
        claimId: requireFlag(body, '--claim-id'),
        expectedRevision: requiredRevision(body),
        targetCommit: requireFlag(body, '--target-commit'),
        reason: requireFlag(body, '--reason'),
        evidencePath: requireFlag(body, '--evidence-path'),
        evidenceField: strFlag(body, '--evidence-field'),
        observedVersion: strFlag(body, '--observed-version'),
        convention: strFlag(body, '--convention'),
        repositoryRule: resolveInput(body, '--repository-rule', '--repository-rule-file')
      })
  }
};
