// ---- Compact mission-card reads -------------------------------------------
//
// Read-only compact mission cards for the MCP render tools: the single and
// batch card reads and the project mission list (ADRs 0130, 0161, 0162).
// Spread into the dispatch table in backend/protocol.ts.

import { PERMISSIONS } from '@overlord/auth';
import {
  type MissionCard,
  type MissionCardBatch,
  PROJECT_MISSION_SECTION_ORDER
} from '@overlord/contract/mcp-render';

import {
  resolveMissionId,
  resolveProjectId,
  type ServiceContext
} from '../../packages/core/service/context.ts';
import { ServiceError } from '../../packages/core/service/errors.ts';
import {
  readMissionCards,
  readMissionCardsView,
  readProjectMissions
} from '../../packages/core/service/mission-cards.ts';
import { ApiError } from '../errors.ts';
import { requireProjectPermission } from '../rbac.ts';
import { callerWorkspaceMemberships } from '../repository.ts';

import { deriveProtocolWorkspaceId, readProtocolAddress } from './addressing.ts';
import { authorizeProtocolWorkspace, ctxCan } from './context.ts';
import {
  hasFlag,
  integerFlag,
  missionRefFlag,
  parseJsonArrayInput,
  type ProtocolRequestBody,
  requireFlag,
  requireFlagValue,
  strFlag,
  type SubcommandTable
} from './flags.ts';
import { readRankedProtocolSearch } from './search.ts';

const MISSION_CARD_BATCH_MAX = 25;

function missionCardRefs(body: ProtocolRequestBody): string[] {
  const raw = parseJsonArrayInput<unknown>(
    body,
    '--mission-ids-json',
    '--mission-ids-file',
    'missionIds'
  );
  if (
    raw === undefined ||
    raw.length === 0 ||
    raw.length > MISSION_CARD_BATCH_MAX ||
    !raw.every(ref => typeof ref === 'string' && ref.trim() !== '')
  ) {
    throw new ApiError(
      400,
      `--mission-ids-json must be a JSON array of 1 to ${MISSION_CARD_BATCH_MAX} mission ids`,
      undefined,
      'invalid_input'
    );
  }
  return [...new Set((raw as string[]).map(ref => ref.trim()))];
}

/**
 * Compact cards for several mission references in one read (ADR 0161). Each reference is
 * resolved and authorized like a `mission-card` read, so one that cannot be read is
 * reported in `missing`; the cards themselves are read once per owning workspace.
 */
async function readMissionCardBatch(refs: string[]): Promise<MissionCardBatch> {
  const workspaceIds = (await callerWorkspaceMemberships()).map(scope => scope.workspaceId);
  const found = new Map<string, { ctx: ServiceContext; missionId: string }>();
  const reasons = new Map<string, string>();

  for (const ref of refs) {
    try {
      const workspaceId = await deriveProtocolWorkspaceId(
        readProtocolAddress({ flags: { '--mission-id': ref } }),
        workspaceIds
      );
      if (!workspaceId) {
        reasons.set(ref, `Mission not found: ${ref}`);
        continue;
      }
      const ctx = await authorizeProtocolWorkspace(workspaceId, PERMISSIONS.MISSION_READ);
      const mission = await resolveMissionId(ctx, ref);
      await requireProjectPermission({
        projectId: mission.projectId,
        permission: PERMISSIONS.OBJECTIVE_READ
      });
      found.set(ref, { ctx, missionId: mission.id });
    } catch (error) {
      // A refusal or a missing row belongs to this reference; anything else fails the read.
      if (!(error instanceof ApiError || error instanceof ServiceError) || error.status >= 500) {
        throw error;
      }
      reasons.set(ref, error.message);
    }
  }

  const byWorkspace = new Map<string, { ctx: ServiceContext; missionIds: string[] }>();
  for (const { ctx, missionId } of found.values()) {
    const group = byWorkspace.get(ctx.workspace.id) ?? { ctx, missionIds: [] };
    group.missionIds.push(missionId);
    byWorkspace.set(ctx.workspace.id, group);
  }
  const cards = new Map<string, MissionCard>();
  for (const { ctx, missionIds } of byWorkspace.values()) {
    const requests = await ctxCan(ctx, PERMISSIONS.SESSION_READ);
    const read = await readMissionCards(ctx, missionIds, { requests });
    for (const card of read) cards.set(card.id, card);
  }

  const batch: MissionCardBatch = { kind: 'mission_card_batch', cards: [], missing: [] };
  for (const ref of refs) {
    const card = cards.get(found.get(ref)?.missionId ?? '');
    if (card) batch.cards.push(card);
    else batch.missing.push({ ref, reason: reasons.get(ref) ?? 'Not found.' });
  }
  return batch;
}

const MISSION_CARD_QUERY_FLAGS = [
  '--query',
  '--project-id',
  '--workspace-id',
  '--status',
  '--limit'
];

async function readMissionCardsCommand(body: ProtocolRequestBody) {
  const queryFlags = MISSION_CARD_QUERY_FLAGS.filter(flag => hasFlag(body, flag));
  if (!hasFlag(body, '--view')) {
    if (queryFlags.length > 0) {
      throw new ApiError(400, 'Query flags require --view cards', undefined, 'invalid_input');
    }
    return readMissionCardBatch(missionCardRefs(body));
  }
  if (strFlag(body, '--view') !== 'cards') {
    throw new ApiError(400, '--view must be cards', undefined, 'invalid_input');
  }
  const hasRefs = hasFlag(body, '--mission-ids-json') || hasFlag(body, '--mission-ids-file');
  if (hasRefs) {
    if (queryFlags.length > 0) {
      throw new ApiError(
        400,
        'Pass mission IDs or query flags, not both',
        undefined,
        'invalid_input'
      );
    }
    return readMissionCardsView({ refs: missionCardRefs(body) }, readMissionCardBatch);
  }

  const query = requireFlagValue(strFlag(body, '--query')?.trim(), '--query');
  if (hasFlag(body, '--limit')) requireFlag(body, '--limit');
  const limit = integerFlag(body, '--limit', { min: 1, max: MISSION_CARD_BATCH_MAX }) ?? 10;
  return readMissionCardsView(
    {
      query,
      limit,
      search: () =>
        readRankedProtocolSearch({
          flags: { ...body.flags, '--query': query, '--limit': String(limit) }
        })
    },
    readMissionCardBatch
  );
}

export const missionCardSubcommands: SubcommandTable = {
  // Compact card reads for the MCP render tools (ADR 0130). Read-only; requests
  // (open questions and choices) are counted only for a caller with session:read.
  'mission-cards': {
    // References may span workspaces; each is authorized in its own (ADR 0161).
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    dispatchGate: 'handler',
    handler: (_ctx, body) => readMissionCardsCommand(body)
  },

  'mission-card': {
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    handler: async (ctx, body) => {
      const mission = await resolveMissionId(ctx, missionRefFlag(body));
      await requireProjectPermission({
        projectId: mission.projectId,
        permission: PERMISSIONS.OBJECTIVE_READ
      });
      const requests = await ctxCan(ctx, PERMISSIONS.SESSION_READ);
      const [card] = await readMissionCards(ctx, [mission.id], { requests });
      if (!card) throw new ApiError(404, 'Mission not found');
      return { kind: 'mission_card', card };
    }
  },

  'project-missions': {
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    handler: async (ctx, body) => {
      const projectId = await resolveProjectId(
        ctx,
        requireFlagValue(readProtocolAddress(body).projectRef, '--project-id')
      );
      await requireProjectPermission({ projectId, permission: PERMISSIONS.PROJECT_READ });
      await requireProjectPermission({ projectId, permission: PERMISSIONS.OBJECTIVE_READ });
      const section = strFlag(body, '--section');
      const sectionKey = PROJECT_MISSION_SECTION_ORDER.find(key => key === section);
      if (section !== undefined && sectionKey === undefined) {
        throw new ApiError(400, '--section must be review, execute or next');
      }
      if (section === undefined && hasFlag(body, '--offset')) {
        throw new ApiError(400, '--offset requires --section');
      }
      const offset = integerFlag(body, '--offset', { min: 0 });
      const limit = integerFlag(body, '--limit', { min: 1, max: 100 });
      const requests = await ctxCan(ctx, PERMISSIONS.SESSION_READ);
      return readProjectMissions(
        ctx,
        projectId,
        { requests },
        {
          ...(sectionKey !== undefined ? { section: sectionKey } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {})
        }
      );
    }
  }
};
