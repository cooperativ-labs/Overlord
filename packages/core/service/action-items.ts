import type { HumanActionCategory } from '@overlord/contract';
import type { ActionItem, ActionItemOption } from '@overlord/contract/mcp-render';

import { requestDelivery } from './agent-session/request-delivery.js';
import { type AgentRequestRow, REQUEST_COLUMNS, requestOptions } from './agent-session/requests.js';
import type { ServiceContext } from './context.js';
import { missionRoute } from './mission-cards.js';
import { sqlPlaceholders } from './util.js';

/**
 * The rows of the Human Action Items view (protocol `action-items`, MCP
 * `overlord_render_human_action_items`, ADR 0131) for ONE workspace: open `human_action`
 * mission items and open `question`/`choice` agent requests. Risks and suggestions are
 * never read. The caller authorizes the workspace and aggregates, sorts and pages across
 * workspaces; this module only reads.
 *
 * "Open" for a human action is {@link listMissionItems}'s definition (status `open`, live
 * source delivery) with a live mission, objective and project. For a request it is status
 * `open` on a live mission.
 */

/** The backend's closed HumanActionCategory set; anything else is shown as `other`. */
const HUMAN_ACTION_CATEGORIES: ReadonlySet<string> = new Set<HumanActionCategory>([
  'environment',
  'database',
  'deployment',
  'codegen',
  'packaging',
  'external_service',
  'other'
]);

/** Upper bound of rows read per kind and workspace; the view reports when it is reached. */
export const ACTION_ITEMS_READ_CAP = 500;

export type ActionItemsScopeFilter = { projectId?: string | null; missionId?: string | null };

export type WorkspaceActionItems = {
  items: ActionItem[];
  /** True when a kind reached {@link ACTION_ITEMS_READ_CAP} and older rows were not read. */
  capped: boolean;
};

function isoString(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function parseDetail(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function category(value: unknown): HumanActionCategory {
  return typeof value === 'string' && HUMAN_ACTION_CATEGORIES.has(value)
    ? (value as HumanActionCategory)
    : 'other';
}

/**
 * The scope's own narrowing, plus the token's: a project-scoped token reads only its
 * projects, whatever scope was asked for (an empty list reads nothing).
 */
function scopeClause(
  column: (name: 'project_id' | 'mission_id') => string,
  scope: ActionItemsScopeFilter,
  allowedProjectIds: readonly string[] | null | undefined
): { sql: string; params: string[] } {
  const parts: string[] = [];
  const params: string[] = [];
  if (allowedProjectIds) {
    if (allowedProjectIds.length === 0) {
      parts.push('1 = 0');
    } else {
      parts.push(`${column('project_id')} IN (${allowedProjectIds.map(() => '?').join(', ')})`);
      params.push(...allowedProjectIds);
    }
  }
  if (scope.projectId) {
    parts.push(`${column('project_id')} = ?`);
    params.push(scope.projectId);
  }
  if (scope.missionId) {
    parts.push(`${column('mission_id')} = ?`);
    params.push(scope.missionId);
  }
  return { sql: parts.map(part => ` AND ${part}`).join(''), params };
}

interface HumanActionRow {
  id: string;
  text: string;
  detail_json: unknown;
  reported_at: unknown;
  revision: number | string;
  mission_id: string;
  objective_id: string;
  project_id: string;
  workspace_id: string;
  mission_display_id: string;
  mission_title: string;
  objective_key: string | null;
  project_name: string;
}

async function readHumanActions(
  ctx: ServiceContext,
  scope: ActionItemsScopeFilter
): Promise<{ items: ActionItem[]; capped: boolean }> {
  const where = scopeClause(name => `mi.${name}`, scope, ctx.allowedProjectIds);
  const rows = await ctx.db.all<HumanActionRow>(
    `SELECT mi.id, mi.text, mi.detail_json, mi.reported_at, mi.revision, mi.mission_id,
            mi.objective_id, mi.project_id, mi.workspace_id,
            m.display_id AS mission_display_id, m.title AS mission_title,
            o.display_key AS objective_key, p.name AS project_name
       FROM mission_items mi
       JOIN deliveries d ON d.id = mi.delivery_id AND d.deleted_at IS NULL
       JOIN missions m ON m.id = mi.mission_id AND m.deleted_at IS NULL
       JOIN objectives o ON o.id = mi.objective_id AND o.deleted_at IS NULL
       JOIN projects p ON p.id = mi.project_id AND p.deleted_at IS NULL
      WHERE mi.workspace_id = ? AND mi.kind = 'human_action' AND mi.status = 'open'${where.sql}
      ORDER BY mi.reported_at DESC, mi.id ASC
      LIMIT ?`,
    [ctx.workspace.id, ...where.params, ACTION_ITEMS_READ_CAP + 1]
  );
  const items = rows.slice(0, ACTION_ITEMS_READ_CAP).map(row => {
    const detail = parseDetail(row.detail_json);
    return {
      id: row.id,
      kind: 'human_action' as const,
      text: row.text,
      category: category(detail.category),
      blocking: detail.blocking === true,
      reason: text(detail.reason),
      command: text(detail.command),
      verify: text(detail.verify),
      link: text(detail.link),
      options: null,
      allowsFreeText: null,
      answerable: null,
      notAnswerableReason: null,
      revision: Number(row.revision),
      project: { id: row.project_id, name: row.project_name, workspaceId: row.workspace_id },
      mission: {
        id: row.mission_id,
        displayId: row.mission_display_id,
        title: row.mission_title,
        route: missionRoute(row.project_id, row.mission_id),
        url: null
      },
      objective: {
        id: row.objective_id,
        displayId: row.objective_key ? `${row.mission_display_id}.${row.objective_key}` : null,
        key: row.objective_key
      },
      reportedAt: isoString(row.reported_at)
    };
  });
  return { items, capped: rows.length > ACTION_ITEMS_READ_CAP };
}

/** Why an open request cannot be answered from here, in words. */
const NOT_ANSWERABLE_TEXT: Record<string, string> = {
  request_closed: 'This request is already closed.',
  channel_ended: 'The agent session that asked has ended.',
  not_session_owner: 'Only the person who launched this session can answer it.',
  latch_session_exited: 'The agent session that asked has ended.',
  no_latch_session: 'The agent that asked is not running in a session that can receive answers.'
};

function notAnswerableText(reason: string | null): string {
  return (
    (reason ? NOT_ANSWERABLE_TEXT[reason] : undefined) ??
    'This answer cannot reach the agent from here. Open the mission in Overlord.'
  );
}

async function readOpenRequests(
  ctx: ServiceContext,
  scope: ActionItemsScopeFilter
): Promise<{ items: ActionItem[]; capped: boolean }> {
  const where = scopeClause(name => name, scope, ctx.allowedProjectIds);
  const rows = await ctx.db.all<AgentRequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM agent_requests
      WHERE workspace_id = ? AND deleted_at IS NULL AND status = 'open'
        AND kind IN ('question', 'choice') AND mission_id IS NOT NULL${where.sql}
      ORDER BY created_at DESC, id ASC
      LIMIT ?`,
    [ctx.workspace.id, ...where.params, ACTION_ITEMS_READ_CAP + 1]
  );
  const page = rows.slice(0, ACTION_ITEMS_READ_CAP);
  if (page.length === 0) return { items: [], capped: false };

  const missionIds = [...new Set(page.map(row => row.mission_id as string))];
  const missions = await ctx.db.all<{
    id: string;
    display_id: string;
    title: string;
    project_id: string;
    project_name: string;
  }>(
    `SELECT m.id, m.display_id, m.title, m.project_id, p.name AS project_name
       FROM missions m
       JOIN projects p ON p.id = m.project_id AND p.deleted_at IS NULL
      WHERE m.deleted_at IS NULL AND m.id IN (${sqlPlaceholders(missionIds.length)})`,
    missionIds
  );
  const missionById = new Map(missions.map(row => [row.id, row]));
  const objectiveIds = [
    ...new Set(page.map(row => row.objective_id).filter((id): id is string => Boolean(id)))
  ];
  const objectives =
    objectiveIds.length === 0
      ? []
      : await ctx.db.all<{ id: string; display_key: string | null }>(
          `SELECT id, display_key FROM objectives
            WHERE deleted_at IS NULL AND id IN (${sqlPlaceholders(objectiveIds.length)})`,
          objectiveIds
        );
  const keyById = new Map(objectives.map(row => [row.id, row.display_key]));

  const items: ActionItem[] = [];
  for (const row of page) {
    const mission = missionById.get(row.mission_id as string);
    if (!mission) continue;
    const delivery = await requestDelivery(ctx, row);
    const answerable = delivery.mode !== 'read_only';
    const options: ActionItemOption[] = requestOptions(row).map(option => ({
      optionId: option.optionId,
      label: option.label
    }));
    const key = row.objective_id ? (keyById.get(row.objective_id) ?? null) : null;
    items.push({
      id: row.id,
      kind: row.kind === 'choice' ? 'choice' : 'question',
      text: row.summary ?? '',
      category: null,
      blocking: false,
      reason: null,
      command: null,
      verify: null,
      link: null,
      options,
      allowsFreeText: row.allows_free_text === 1,
      answerable,
      notAnswerableReason: answerable ? null : notAnswerableText(delivery.reason),
      revision: Number(row.revision),
      project: {
        id: mission.project_id,
        name: mission.project_name,
        workspaceId: ctx.workspace.id
      },
      mission: {
        id: mission.id,
        displayId: mission.display_id,
        title: mission.title,
        route: missionRoute(mission.project_id, mission.id),
        url: null
      },
      objective: row.objective_id
        ? {
            id: row.objective_id,
            displayId: key ? `${mission.display_id}.${key}` : null,
            key
          }
        : null,
      reportedAt: isoString(row.created_at)
    });
  }
  return { items, capped: rows.length > ACTION_ITEMS_READ_CAP };
}

/**
 * Every open human action of the workspace (or one project or mission in it), plus its open
 * questions and choices when `includeRequests` (the caller holds `session:read`). Unsorted
 * across kinds: the caller orders the merged rows with `compareActionItems`.
 */
export async function readWorkspaceActionItems(
  ctx: ServiceContext,
  scope: ActionItemsScopeFilter,
  { includeRequests }: { includeRequests: boolean }
): Promise<WorkspaceActionItems> {
  const actions = await readHumanActions(ctx, scope);
  const requests = includeRequests
    ? await readOpenRequests(ctx, scope)
    : { items: [], capped: false };
  return {
    items: [...actions.items, ...requests.items],
    capped: actions.capped || requests.capped
  };
}
