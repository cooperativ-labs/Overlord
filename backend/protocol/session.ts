import { PERMISSIONS } from '@overlord/auth';
import type { CaptureBindingState } from '@overlord/contract';
import { z } from 'zod';

import { readDeliveryReceipt } from '../../packages/core/service/delivery-finalization.ts';
import {
  publishDeliverySummary,
  readDeliverySummaryContext
} from '../../packages/core/service/delivery-summary-publication.ts';
import {
  askQuestion,
  attachSession,
  closeAgentMissionItems,
  connectSession,
  deliverSession,
  heartbeatSession,
  instructionStyleFor,
  readAgentMissionItems,
  readAgentProjectItems,
  recordHookEvent,
  resumeFollowUp,
  syncChanges,
  updateSession
} from '../../packages/core/service/protocol.ts';
import { readReportDraft } from '../../packages/core/service/report-draft.ts';
import { ApiError } from '../errors.ts';

import { readProtocolAddress } from './addressing.ts';
import { type ArtifactInput, parseDeliveryPayloadEnvelope } from './delivery-payload.ts';
import {
  boolFlag,
  connectionMethodFlag,
  externalSessionId,
  integerFlag,
  missionRefFlag,
  objectiveRefFlag,
  parseJsonArrayInput,
  parseJsonObjectInput,
  type ProtocolRequestBody,
  requireFlag,
  resolveInput,
  sessionKeyFlag,
  strFlag,
  type SubcommandTable
} from './flags.ts';

function successor(body: ProtocolRequestBody) {
  const flags = body.flags ?? {};
  if (!('--mailbox-successor-json' in flags || '--mailbox-successor-file' in flags)) return;
  let value: unknown;
  try {
    value = JSON.parse(
      resolveInput(body, '--mailbox-successor-json', '--mailbox-successor-file') ?? ''
    );
  } catch {
    throw new ApiError(400, 'Invalid mailbox successor', undefined, 'invalid_input');
  }
  const parsed = z
    .strictObject({ previousSessionId: z.string().min(1), replaceLive: z.boolean().optional() })
    .safeParse(value);
  if (!parsed.success)
    throw new ApiError(400, 'Invalid mailbox successor', undefined, 'invalid_input');
  return parsed.data;
}

// ---- Session lifecycle protocol subcommands -------------------------------
//
// attach/connect through deliver: the agent-session lifecycle, spread into the
// dispatch table in backend/protocol.ts.

/** Optional `--capture-binding bound|unbound|unknown`, validated by the service. */
function captureBindingFlag(body: Parameters<typeof strFlag>[0]): CaptureBindingState | undefined {
  const value = strFlag(body, '--capture-binding');
  return value === undefined ? undefined : (value as CaptureBindingState);
}

/** Agent-declared shell/script outputs, deletes, and renames (`--declared-paths-json|file`). */
function declaredPathsInput(body: Parameters<typeof strFlag>[0]): unknown[] | undefined {
  return parseJsonArrayInput<unknown>(
    body,
    '--declared-paths-json',
    '--declared-paths-file',
    'declaredPaths'
  );
}

/**
 * `--report-draft-json|--report-draft-file` (ADR 0078): the reportDraft object.
 * On deliver, `--expected-draft-revision <n>` is shorthand for
 * `{ "expectedRevision": n }` with no final operations.
 */
export function reportDraftInput(
  body: Parameters<typeof strFlag>[0],
  { allowRevisionShorthand }: { allowRevisionShorthand: boolean }
): Record<string, unknown> | undefined {
  const input = parseJsonObjectInput(
    body,
    '--report-draft-json',
    '--report-draft-file',
    'reportDraft'
  );
  const revision = allowRevisionShorthand ? strFlag(body, '--expected-draft-revision') : undefined;
  if (revision === undefined) return input;
  if (input !== undefined) {
    throw new ApiError(
      400,
      'Use either --expected-draft-revision or --report-draft-json/--report-draft-file, not both',
      undefined,
      'invalid_input'
    );
  }
  return { expectedRevision: integerFlag(body, '--expected-draft-revision', { min: 0 }) };
}

export const sessionSubcommands: SubcommandTable = {
  'project-items': {
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      readAgentProjectItems({
        ctx,
        missionId: missionRefFlag(body),
        objectiveId: objectiveRefFlag(body) ?? undefined,
        sessionKey: sessionKeyFlag(body),
        kinds: strFlag(body, '--kind')
          ?.split(',')
          .map(s => s.trim()),
        query: strFlag(body, '--query'),
        paths: strFlag(body, '--path')
          ?.split(',')
          .map(s => s.trim()),
        includeOwnMission: boolFlag(body, '--include-own-mission'),
        limit: integerFlag(body, '--limit', { fallback: 20 })!,
        offset: integerFlag(body, '--offset', { fallback: 0 })!
      })
  },
  'mission-items': {
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      readAgentMissionItems({
        ctx,
        missionId: missionRefFlag(body),
        sessionKey: sessionKeyFlag(body),
        limit: integerFlag(body, '--limit', { fallback: 60 })!,
        offset: integerFlag(body, '--offset', { fallback: 0 })!
      })
  },
  'close-items': {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      closeAgentMissionItems({
        ctx,
        missionId: missionRefFlag(body),
        sessionKey: sessionKeyFlag(body),
        closeItems: parseJsonArrayInput(
          body,
          '--close-items-json',
          '--close-items-file',
          'closeItems'
        )
      })
  },
  // Session lifecycle ------------------------------------------------------
  // Attach resolves the session, objective and launch binding. Conversation capture
  // is a separate scoped adapter heartbeat after that binding and takes no protocol flags.
  attach: {
    permission: PERMISSIONS.SESSION_ATTACH,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      attachSession({
        mailboxSuccessor: successor(body),
        ctx,
        missionId: missionRefFlag(body),
        agentIdentifier: strFlag(body, '--agent') ?? 'unknown',
        modelIdentifier: strFlag(body, '--model') ?? null,
        connectionMethod: connectionMethodFlag(body),
        existingSessionKey: readProtocolAddress(body).sessionKey,
        externalSessionId: externalSessionId(body),
        executionRequestId: readProtocolAddress(body).executionRequestId,
        executionTargetId: strFlag(body, '--execution-target-id') ?? null,
        // The channel id only. Its credential never travels in a protocol flag — it reaches the
        // backend solely as an Authorization header on the adapter route family.
        sessionChannelId: strFlag(body, '--session-channel-id') ?? null,
        objectiveId: objectiveRefFlag(body),
        captureBindingState: captureBindingFlag(body)
      })
  },

  connect: {
    permission: PERMISSIONS.SESSION_ATTACH,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      connectSession({
        ctx,
        missionId: missionRefFlag(body),
        objectiveId: objectiveRefFlag(body),
        agentIdentifier: strFlag(body, '--agent') ?? 'unknown',
        externalSessionId: externalSessionId(body)
      })
  },

  update: {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) => {
      const payloadJson = parseJsonObjectInput(
        body,
        '--payload-json',
        '--payload-file',
        'update payload'
      );
      return updateSession({
        ctx,
        missionId: missionRefFlag(body),
        sessionKey: sessionKeyFlag(body),
        summary: resolveInput(body, '--summary', '--summary-file') ?? '',
        phase: strFlag(body, '--phase') ?? null,
        eventType: strFlag(body, '--event-type') ?? 'update',
        payloadJson,
        externalUrl: strFlag(body, '--external-url') ?? null,
        externalSessionId: externalSessionId(body),
        beginFollowUpWork: boolFlag(body, '--begin-follow-up-work'),
        followUpIntent: strFlag(body, '--follow-up-intent') ?? null,
        declaredPaths: declaredPathsInput(body),
        reportDraft: reportDraftInput(body, { allowRevisionShorthand: false })
      });
    }
  },

  'sync-changes': {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) => {
      const changes =
        parseJsonArrayInput<unknown>(
          body,
          '--changes-json',
          '--changes-file',
          'sync-changes input'
        ) ?? [];
      const capture = parseJsonObjectInput(
        body,
        '--capture-json',
        '--capture-file',
        'sync-changes capture'
      );
      return syncChanges({
        ctx,
        missionId: missionRefFlag(body),
        sessionKey: sessionKeyFlag(body),
        changes,
        ...(capture !== undefined ? { capture } : {})
      });
    }
  },

  heartbeat: {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      heartbeatSession({
        ctx,
        missionId: missionRefFlag(body),
        sessionKey: sessionKeyFlag(body),
        phase: strFlag(body, '--phase') ?? null,
        note: strFlag(body, '--note') ?? null
      })
  },

  ask: {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      askQuestion({
        ctx,
        missionId: missionRefFlag(body),
        sessionKey: sessionKeyFlag(body),
        question: resolveInput(body, '--question', '--question-file') ?? '',
        options:
          parseJsonArrayInput<{
            optionId: string;
            label: string;
            kind: string;
          }>(body, '--options-json', '--options-file', 'ask options') ?? [],
        allowsFreeText: !boolFlag(body, '--no-free-text'),
        blockingMessageId: strFlag(body, '--blocking-message-id')
      })
  },

  deliver: {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) => {
      const envelope = parseDeliveryPayloadEnvelope(body);
      const artifacts = parseJsonArrayInput<ArtifactInput>(
        body,
        '--artifacts',
        '--artifacts-file',
        'artifacts'
      );
      return deliverSession({
        ctx,
        missionId: missionRefFlag(body),
        sessionKey: sessionKeyFlag(body),
        summary: resolveInput(body, '--summary', '--summary-file') ?? envelope.summary ?? '',
        artifacts: artifacts ?? envelope.artifacts ?? [],
        declaredPaths: declaredPathsInput(body) ?? envelope.declaredPaths,
        payloadJson: envelope.payloadJson,
        verificationSummary:
          strFlag(body, '--verification-summary') ?? envelope.verificationSummary ?? null,
        followUpNotes: strFlag(body, '--follow-up-notes') ?? envelope.followUpNotes ?? null,
        missionSummary: envelope.missionSummary,
        operationId: envelope.operationId,
        reportDraft: reportDraftInput(body, { allowRevisionShorthand: true })
      });
    }
  },

  // The caller's own report draft (ADR 0078), with its final inspection while
  // open; --draft-id reads an abandoned or sealed draft of the same objective.
  'report-draft': {
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      readReportDraft({
        ctx,
        missionId: missionRefFlag(body),
        sessionKey: sessionKeyFlag(body),
        draftId: strFlag(body, '--draft-id') ?? null,
        includeWithdrawn: boolFlag(body, '--include-withdrawn')
      })
  },

  // Scoped read of the caller's own finalization receipt (ADR 0075), by
  // delivery id or by operation id; available after the session ended.
  'delivery-receipt': {
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      readDeliveryReceipt({
        ctx,
        missionId: readProtocolAddress(body).missionRef,
        deliveryId: strFlag(body, '--delivery-id') ?? null,
        operationId: strFlag(body, '--operation-id') ?? null,
        operationKind: strFlag(body, '--operation-kind') ?? null
      })
  },

  // Narrow post-delivery narrative surface (ADR 0076): the originating agent
  // reads its delivery's publication opportunity and publishes once. The
  // delivered, ended session is accepted here only; no other ended-session
  // authority is granted.
  'delivery-summary-context': {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      readDeliverySummaryContext({
        ctx,
        missionId: missionRefFlag(body),
        deliveryId: strFlag(body, '--delivery-id') ?? null,
        publicationId: strFlag(body, '--publication-id') ?? null,
        sessionKey: readProtocolAddress(body).sessionKey,
        style: instructionStyleFor(connectionMethodFlag(body))
      })
  },

  'publish-delivery-summary': {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) => {
      const payload =
        parseJsonObjectInput(
          body,
          '--payload-json',
          '--payload-file',
          'publish-delivery-summary payload'
        ) ?? {};
      const { operationId: payloadOperationId, ...narrative } = payload;
      return publishDeliverySummary({
        ctx,
        missionId: missionRefFlag(body),
        deliveryId: strFlag(body, '--delivery-id') ?? null,
        publicationId: strFlag(body, '--publication-id') ?? null,
        sessionKey: readProtocolAddress(body).sessionKey,
        operationId: strFlag(body, '--operation-id') ?? payloadOperationId,
        narrative,
        style: instructionStyleFor(connectionMethodFlag(body))
      });
    }
  },

  'hook-event': {
    permission: PERMISSIONS.EVENT_CREATE,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      recordHookEvent({
        ctx,
        missionId: missionRefFlag(body),
        hookType: requireFlag(body, '--hook-type'),
        prompt: resolveInput(body, '--prompt', '--prompt-file') ?? '',
        sessionKey: readProtocolAddress(body).sessionKey,
        externalSessionId: externalSessionId(body) ?? null,
        turnIndex: strFlag(body, '--turn-index') ?? null,
        interrupt: {
          source: strFlag(body, '--interrupt-source') ?? null,
          reason: strFlag(body, '--interrupt-reason') ?? null,
          via: strFlag(body, '--interrupt-via') ?? null
        }
      })
  },

  'resume-follow-up': {
    permission: PERMISSIONS.SESSION_ATTACH,
    projectAutomation: 'denied',
    handler: (ctx, body) =>
      resumeFollowUp({
        historyExecutionRequestId: strFlag(body, '--history-execution-request-id'),
        ctx,
        missionId: missionRefFlag(body),
        objectiveId: objectiveRefFlag(body),
        agentIdentifier: strFlag(body, '--agent') ?? 'unknown',
        modelIdentifier: strFlag(body, '--model') ?? null,
        connectionMethod: connectionMethodFlag(body),
        externalSessionId: externalSessionId(body),
        summary: resolveInput(body, '--summary', '--summary-file') ?? null,
        executionTargetId: strFlag(body, '--execution-target-id') ?? null
      })
  }
};
