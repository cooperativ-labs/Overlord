import { PERMISSIONS } from '@overlord/auth';
import {
  ACTION_ITEMS_DEFAULT_LIMIT,
  ACTION_ITEMS_FILTERS,
  ACTION_ITEMS_MAX_LIMIT,
  type ActionItem,
  actionItemMatchesFilter,
  type ActionItemsFilter,
  type ActionItemsScope,
  type ActionItemsView,
  compareActionItems,
  isActionItemQuestion
} from '@overlord/contract/mcp-render';

import {
  type ActionItemsScopeFilter,
  readWorkspaceActionItems
} from '../../packages/core/service/action-items.ts';
import {
  resolveMissionId,
  resolveProjectId,
  type ServiceContext
} from '../../packages/core/service/context.ts';
import { LIST_ITEMS_DEFAULT_LIMIT, listOpenItems } from '../../packages/core/service/open-items.ts';
import { buildWebappServiceContextForWorkspace, serviceDatabaseClient } from '../db.ts';
import { ApiError } from '../errors.ts';
import {
  parseResolveItemsEntries,
  parseRestoreItemIds,
  resolveMissionItemsAsPerson,
  restoreMissionItemsAsPerson
} from '../mission-item-resolutions.ts';
import { actorCan, requireWorkspacePermission } from '../rbac.ts';
import { callerMembershipsInActiveOrganization } from '../repository.ts';

import { readProtocolAddress } from './addressing.ts';
import {
  integerFlag,
  parseJsonArrayInput,
  type ProtocolRequestBody,
  strFlag,
  type SubcommandTable
} from './flags.ts';

// ---- Session-less mission item triage -------------------------------------
//
// `list-items` and `resolve-items` let a caller that is not attached to an
// objective — a periodic triage routine, a person at the CLI — read the live
// risks, human actions and suggestions recorded on missions and decide them.
// The session-bound `mission-items`, `project-items` and `close-items` in
// ./session.ts stay the agent-provenance path for work done inside a mission.

// ---- Human Action Items (ADR 0131) ------------------------------------------

type ActionItemsSource = { ctx: ServiceContext; filter: ActionItemsScopeFilter };

function actionItemsFilterFlag(body: ProtocolRequestBody): ActionItemsFilter {
  const value = strFlag(body, '--filter') ?? 'all';
  if (!(ACTION_ITEMS_FILTERS as readonly string[]).includes(value)) {
    throw new ApiError(
      400,
      `--filter must be one of: ${ACTION_ITEMS_FILTERS.join(', ')}`,
      undefined,
      'invalid_input'
    );
  }
  return value as ActionItemsFilter;
}

/**
 * The workspaces an `action-items` read covers, each authorized for `mission:read`: the one
 * workspace of a named project or mission, or every workspace of the caller's active
 * organization that grants it (a hosted MCP connection: only the consented workspaces).
 */
async function actionItemsSources(
  ctx: ServiceContext,
  body: ProtocolRequestBody
): Promise<{ sources: ActionItemsSource[]; scope: ActionItemsScope }> {
  const { missionRef, projectRef } = readProtocolAddress(body);
  if (missionRef || projectRef) {
    await requireWorkspacePermission({
      workspaceId: ctx.workspace.id,
      permission: PERMISSIONS.MISSION_READ
    });
    const mission = missionRef ? await resolveMissionId(ctx, missionRef) : null;
    const projectId = mission ? mission.projectId : await resolveProjectId(ctx, projectRef!);
    if (mission && projectRef && (await resolveProjectId(ctx, projectRef)) !== projectId) {
      throw new ApiError(404, 'Mission not found in that project', undefined, 'mission_not_found');
    }
    const project = await ctx.db.get<{ name: string }>(
      `SELECT name FROM projects WHERE id = ? AND deleted_at IS NULL`,
      [projectId]
    );
    if (!project) throw new ApiError(404, 'Project not found');
    if (mission) {
      const row = await ctx.db.get<{ display_id: string; title: string }>(
        `SELECT display_id, title FROM missions WHERE id = ?`,
        [mission.id]
      );
      return {
        sources: [{ ctx, filter: { missionId: mission.id } }],
        scope: {
          kind: 'mission',
          label: `${row?.display_id ?? ''} ${row?.title ?? ''}`.trim(),
          projectId,
          missionId: mission.id,
          missionDisplayId: row?.display_id ?? ''
        }
      };
    }
    return {
      sources: [{ ctx, filter: { projectId } }],
      scope: { kind: 'project', label: project.name, projectId }
    };
  }

  const client = serviceDatabaseClient();
  const sources: ActionItemsSource[] = [];
  for (const membership of await callerMembershipsInActiveOrganization(client)) {
    let workspaceUserId: string;
    try {
      workspaceUserId = await requireWorkspacePermission({
        workspaceId: membership.workspaceId,
        permission: PERMISSIONS.MISSION_READ,
        db: client
      });
    } catch {
      // A workspace without mission:read is simply out of scope; it never fails the others.
      continue;
    }
    const workspaceCtx = await buildWebappServiceContextForWorkspace(
      membership.workspaceId,
      client,
      workspaceUserId
    );
    sources.push({ ctx: { ...workspaceCtx, source: 'protocol' }, filter: {} });
  }
  return { sources, scope: { kind: 'all', label: 'all projects' } };
}

/**
 * `action-items`: what needs a person — open human actions and open question or choice
 * requests — across the caller's projects, one project or one mission, in one order
 * (blocking first, then questions and choices, then the rest, newest first). Read-only.
 */
async function readActionItems(
  ctx: ServiceContext,
  body: ProtocolRequestBody
): Promise<ActionItemsView & { responseShapeVersion: 1; capped: boolean }> {
  const filter = actionItemsFilterFlag(body);
  const limit = integerFlag(body, '--limit', {
    min: 1,
    max: ACTION_ITEMS_MAX_LIMIT,
    fallback: ACTION_ITEMS_DEFAULT_LIMIT
  })!;
  const offset = integerFlag(body, '--offset', { min: 0, fallback: 0 })!;
  const { sources, scope } = await actionItemsSources(ctx, body);

  const rows: ActionItem[] = [];
  let requestsIncluded = true;
  let capped = false;
  for (const source of sources) {
    const includeRequests = await actorCan(PERMISSIONS.SESSION_READ, {
      workspaceId: source.ctx.workspace.id,
      workspaceUserId: source.ctx.actorWorkspaceUserId
    });
    if (!includeRequests) requestsIncluded = false;
    const read = await readWorkspaceActionItems(source.ctx, source.filter, { includeRequests });
    rows.push(...read.items);
    capped ||= read.capped;
  }
  rows.sort(compareActionItems);
  const matching = rows.filter(item => actionItemMatchesFilter(item, filter));
  const items = matching.slice(offset, offset + limit);
  const end = offset + items.length;
  return {
    responseShapeVersion: 1,
    kind: 'human_action_items',
    scope,
    filter,
    counts: {
      all: rows.length,
      blocking: rows.filter(item => actionItemMatchesFilter(item, 'blocking')).length,
      questions: rows.filter(isActionItemQuestion).length
    },
    items,
    total: matching.length,
    offset,
    limit,
    nextOffset: end < matching.length ? end : null,
    requestsIncluded,
    capped,
    generatedAt: new Date().toISOString()
  };
}

export const itemSubcommands: SubcommandTable = {
  'action-items': {
    // The handler authorizes mission:read in each workspace it reads (one, or every
    // workspace of the active organization) and reads requests only with session:read.
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    dispatchGate: 'handler',
    handler: (ctx, body) => readActionItems(ctx, body)
  },
  'restore-items': {
    // Each id is authorized on its own mission, as for resolve-items.
    permission: PERMISSIONS.MISSION_UPDATE,
    projectAutomation: 'denied',
    dispatchGate: 'handler',
    handler: async (_ctx, body) => {
      const raw = parseJsonArrayInput<unknown>(
        body,
        '--item-ids-json',
        '--item-ids-file',
        'itemIds'
      );
      if (raw === undefined) {
        throw new ApiError(
          400,
          'restore-items requires --item-ids-json or --item-ids-file',
          undefined,
          'invalid_input'
        );
      }
      return restoreMissionItemsAsPerson(parseRestoreItemIds(raw));
    }
  },
  'list-items': {
    // Dispatch checks mission:read in the workspace the project or mission
    // resolves to; the resolvers narrow a token to its projects.
    permission: PERMISSIONS.MISSION_READ,
    projectAutomation: 'denied',
    handler: (ctx, body) => {
      const { missionRef, projectRef } = readProtocolAddress(body);
      return listOpenItems({
        ctx,
        missionRef,
        projectRef,
        kinds: strFlag(body, '--kind')?.split(','),
        query: strFlag(body, '--query') ?? null,
        limit: integerFlag(body, '--limit', { fallback: LIST_ITEMS_DEFAULT_LIMIT })!,
        offset: integerFlag(body, '--offset', { fallback: 0 })!
      });
    }
  },
  'resolve-items': {
    // Entries may span workspaces; each is authorized on its own mission.
    permission: PERMISSIONS.MISSION_UPDATE,
    projectAutomation: 'denied',
    dispatchGate: 'handler',
    handler: async (_ctx, body) => {
      const raw = parseJsonArrayInput<unknown>(
        body,
        '--close-items-json',
        '--close-items-file',
        'closeItems'
      );
      if (raw === undefined) {
        throw new ApiError(
          400,
          'resolve-items requires --close-items-json or --close-items-file',
          undefined,
          'invalid_input'
        );
      }
      return resolveMissionItemsAsPerson(parseResolveItemsEntries(raw));
    }
  }
};
