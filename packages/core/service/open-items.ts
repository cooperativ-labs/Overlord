import { MISSION_ITEM_KINDS, type MissionItemKind } from '@overlord/database';

import { resolveMissionId, resolveProjectId, type ServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import { listMissionItems, type MissionItem } from './mission-items.js';
import { sqlPlaceholders } from './util.js';

/**
 * Session-less read of live open items (protocol `list-items`, MCP
 * `overlord_list_items`). An unattended caller — a periodic triage routine, a
 * person's CLI — reads the open risks, human actions and suggestions of one
 * project or one mission without attaching to an objective, then decides them
 * through `resolve-items`.
 *
 * "Open" is exactly {@link listMissionItems}'s definition (status `open`, live
 * source delivery), additionally excluding deleted missions and objectives.
 * Authorization is the dispatcher's: `mission:read` in the workspace the
 * project or mission resolves to, narrowed to a token's projects by the
 * resolvers below.
 */

export const LIST_ITEMS_DEFAULT_LIMIT = 50;
export const LIST_ITEMS_MAX_LIMIT = 200;
export const LIST_ITEMS_QUERY_MAX_LENGTH = 200;

export interface OpenItemView {
  id: string;
  kind: MissionItemKind;
  text: string;
  /** Suggestion `title`/`change`/`location`/`doneWhen`; human action `command`/`verify`/`blocking`. */
  detail: Record<string, unknown>;
  blocking: boolean | null;
  mission: { id: string; displayId: string; title: string };
  objective: { id: string; displayId: string | null };
  deliveryId: string;
  reportedAt: string;
}

export interface ListOpenItemsResult {
  responseShapeVersion: 1;
  projectId: string;
  missionId: string | null;
  kinds: MissionItemKind[];
  query: string | null;
  total: number;
  items: OpenItemView[];
  limit: number;
  offset: number;
  nextOffset: number | null;
  truncated: boolean;
}

function invalid(message: string): ServiceError {
  return new ServiceError(message, 'invalid_input', 400);
}

function parseKinds(kinds: readonly string[] | undefined): MissionItemKind[] {
  if (kinds === undefined) return [...MISSION_ITEM_KINDS];
  const unique = [...new Set(kinds.map(kind => kind.trim()).filter(Boolean))];
  if (unique.length === 0)
    throw invalid('--kind needs at least one of risk,human_action,suggestion');
  for (const kind of unique) {
    if (!(MISSION_ITEM_KINDS as readonly string[]).includes(kind)) {
      throw invalid(`Unknown item kind '${kind}'; use risk, human_action or suggestion`);
    }
  }
  return unique as MissionItemKind[];
}

export async function listOpenItems({
  ctx,
  missionRef,
  projectRef,
  kinds,
  query,
  limit = LIST_ITEMS_DEFAULT_LIMIT,
  offset = 0
}: {
  ctx: ServiceContext;
  missionRef?: string | null;
  projectRef?: string | null;
  kinds?: readonly string[];
  query?: string | null;
  limit?: number;
  offset?: number;
}): Promise<ListOpenItemsResult> {
  if (!missionRef && !projectRef) {
    throw invalid('list-items needs --project-id or --mission-id');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIST_ITEMS_MAX_LIMIT) {
    throw invalid(`--limit must be an integer 1..${LIST_ITEMS_MAX_LIMIT}`);
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw invalid('--offset must be a non-negative integer');
  }
  const trimmedQuery = query?.trim() || null;
  if (trimmedQuery && trimmedQuery.length > LIST_ITEMS_QUERY_MAX_LENGTH) {
    throw invalid(`--query must be at most ${LIST_ITEMS_QUERY_MAX_LENGTH} characters`);
  }
  const kindList = parseKinds(kinds);

  const mission = missionRef ? await resolveMissionId(ctx, missionRef) : null;
  const projectId = mission ? mission.projectId : await resolveProjectId(ctx, projectRef!);
  if (mission && projectRef) {
    const named = await resolveProjectId(ctx, projectRef);
    if (named !== mission.projectId) {
      throw new ServiceError('Mission not found in that project', 'mission_not_found', 404);
    }
  }

  const page = await listMissionItems(ctx.db, {
    ...(mission ? { missionId: mission.id } : { projectId }),
    workspaceId: ctx.workspace.id,
    kinds: kindList,
    query: trimmedQuery ?? undefined,
    liveSourcesOnly: true,
    order: 'blocking',
    limit,
    offset
  });
  const items = await withSources(ctx, page.items);
  return {
    responseShapeVersion: 1,
    projectId,
    missionId: mission?.id ?? null,
    kinds: kindList,
    query: trimmedQuery,
    total: page.total,
    items,
    limit,
    offset,
    nextOffset: page.truncated ? offset + items.length : null,
    truncated: page.truncated
  };
}

function isoString(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

async function withSources(ctx: ServiceContext, items: MissionItem[]): Promise<OpenItemView[]> {
  if (items.length === 0) return [];
  const missionIds = [...new Set(items.map(item => item.missionId))];
  const objectiveIds = [...new Set(items.map(item => item.objectiveId))];
  const missions = await ctx.db.all<{ id: string; display_id: string; title: string }>(
    `SELECT id, display_id, title FROM missions WHERE id IN (${sqlPlaceholders(missionIds.length)})`,
    missionIds
  );
  const objectives = await ctx.db.all<{ id: string; display_key: string | null }>(
    `SELECT id, display_key FROM objectives WHERE id IN (${sqlPlaceholders(objectiveIds.length)})`,
    objectiveIds
  );
  const missionById = new Map(missions.map(row => [row.id, row]));
  const keyById = new Map(objectives.map(row => [row.id, row.display_key]));
  return items.map(item => {
    const mission = missionById.get(item.missionId);
    const key = keyById.get(item.objectiveId);
    return {
      id: item.id,
      kind: item.kind,
      text: item.text,
      detail: item.detail,
      blocking: typeof item.detail.blocking === 'boolean' ? item.detail.blocking : null,
      mission: {
        id: item.missionId,
        displayId: mission?.display_id ?? '',
        title: mission?.title ?? ''
      },
      objective: {
        id: item.objectiveId,
        displayId: mission && key ? `${mission.display_id}.${key}` : null
      },
      deliveryId: item.deliveryId,
      reportedAt: isoString(item.reportedAt)
    };
  });
}
