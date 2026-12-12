import type { ObjectiveState, StatusType } from '@overlord/contract';
import {
  type MissionCard,
  type MissionCardBatch,
  type MissionCardContext,
  type MissionCardObjective,
  type MissionCardsView,
  PROJECT_MISSION_SECTION_ORDER,
  PROJECT_REVIEW_PREVIEW_LIMIT,
  type ProjectMissionExclusion,
  type ProjectMissionSection,
  type ProjectMissionSectionKey,
  type ProjectMissionsView
} from '@overlord/contract/mcp-render';
import { formatObjectiveDisplayId } from '@overlord/database';

import type { ServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import { nowIso } from './util.js';

/**
 * Compact mission cards for the MCP render tools (ADR 0130): one batched read per set of
 * missions, never one query per card. Progress is counted from objective states; the
 * live context is derived from objectives, open requests and queue entries, never from
 * the mission status alone.
 */

/** What the caller may read beyond missions and objectives. */
export type MissionCardReadAccess = {
  /** Open question and choice requests (`session:read`). */
  requests: boolean;
};

type MissionCardSelection =
  | { refs: string[] }
  | {
      query: string;
      limit: number;
      search: () => Promise<{ results: Array<{ id: string }>; totalMatchedBeforeLimit: number }>;
    };

/** Compose the view using reads already scoped to the caller by the backend. */
export async function readMissionCardsView(
  selection: MissionCardSelection,
  readCards: (refs: string[]) => Promise<MissionCardBatch>
): Promise<MissionCardsView> {
  let refs: string[];
  let query: string | null = null;
  let totalMatched: number | null = null;
  if ('refs' in selection) {
    refs = selection.refs;
  } else {
    query = selection.query;
    const found = await selection.search();
    refs = found.results.slice(0, selection.limit).map(result => result.id);
    totalMatched = found.totalMatchedBeforeLimit;
  }
  const batch = refs.length > 0 ? await readCards(refs) : { cards: [], missing: [] };
  return {
    kind: 'mission_cards',
    cards: batch.cards,
    source: query === null ? 'ids' : 'search',
    query,
    missing: batch.missing,
    totalMatched,
    generatedAt: nowIso()
  };
}

const OBJECTIVE_LABEL_LIMIT = 120;
const EXCLUDED_STATUS_TYPES: readonly StatusType[] = ['draft', 'complete', 'blocked', 'cancelled'];

type MissionRow = {
  id: string;
  workspace_id: string;
  project_id: string;
  display_id: string;
  title: string;
  status_id: string;
  status_type: string;
  status_name: string | null;
  board_position: number;
  status_entered_at: string | null;
  updated_at: string;
};

type ObjectiveRow = {
  id: string;
  mission_id: string;
  display_key: string;
  title: string | null;
  summary: string | null;
  instruction_head: string | null;
  state: string;
  position: number;
  assigned_agent: string | null;
  model: string | null;
  reasoning_effort: string | null;
  started_at: string | null;
  launched_at: string | null;
  completed_at: string | null;
  queue_state: string | null;
  queue_position: number | null;
};

function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(', ');
}

/** Title, else summary, else the first non-empty instruction line, cut to a label. */
export function objectiveLabel(row: {
  title: string | null;
  summary: string | null;
  instruction_head: string | null;
}): string {
  const source =
    row.title?.trim() ||
    row.summary?.trim() ||
    row.instruction_head
      ?.split('\n')
      .map(line => line.trim())
      .find(line => line !== '') ||
    'Untitled objective';
  const flat = source.replace(/\s+/g, ' ');
  return flat.length > OBJECTIVE_LABEL_LIMIT
    ? `${flat.slice(0, OBJECTIVE_LABEL_LIMIT - 1).trimEnd()}…`
    : flat;
}

/**
 * The live context of a mission, most urgent first: a question waiting on a person, a
 * running objective, one finishing its delivery, one launching, one queued; otherwise the
 * time the mission entered its status (review), all objectives complete, or idle.
 */
export function missionCardContext(
  mission: { statusType: StatusType; statusEnteredAt: string | null },
  objectives: MissionCardObjective[]
): MissionCardContext {
  const pick = (
    kind: MissionCardContext['kind'],
    objective: MissionCardObjective,
    since: string | null
  ): MissionCardContext => ({
    kind,
    objectiveKey: objective.key,
    objectiveLabel: objective.label,
    agent: objective.agent,
    since
  });
  const waiting = objectives.find(
    objective => (objective.openQuestions ?? 0) > 0 && objective.state !== 'complete'
  );
  if (waiting) return pick('waiting_on_you', waiting, null);
  const executing = objectives.find(objective => objective.state === 'executing');
  if (executing) return pick('executing', executing, executing.startedAt);
  const finishing = objectives.find(objective => objective.state === 'pending_delivery');
  if (finishing) return pick('pending_delivery', finishing, finishing.startedAt);
  const launching = objectives.find(objective => objective.state === 'launching');
  if (launching) return pick('launching', launching, null);
  const none: MissionCardContext = {
    kind: 'idle',
    objectiveKey: null,
    objectiveLabel: null,
    agent: null,
    since: null
  };
  if (mission.statusType === 'review') {
    return { ...none, kind: 'entered_status', since: mission.statusEnteredAt };
  }
  const queued = objectives
    .filter(objective => objective.queue !== null && objective.state !== 'complete')
    .sort((a, b) => (a.queue?.position ?? 0) - (b.queue?.position ?? 0))[0];
  if (queued) return pick('queued', queued, null);
  if (objectives.length > 0 && objectives.every(objective => objective.state === 'complete')) {
    return { ...none, kind: 'complete' };
  }
  return none;
}

/**
 * Builds cards for missions already authorized by the caller, in the order given. Missions
 * that no longer exist are skipped; callers compare ids to report them.
 */
export async function readMissionCards(
  ctx: ServiceContext,
  missionIds: readonly string[],
  access: MissionCardReadAccess
): Promise<MissionCard[]> {
  if (missionIds.length === 0) return [];
  const ids = [...new Set(missionIds)];
  const missions = await ctx.db.all<MissionRow>(
    `SELECT m.id, m.workspace_id, m.project_id, m.display_id, m.title, m.status_id, m.status_type,
            ps.name AS status_name, m.board_position, m.status_entered_at, m.updated_at
       FROM missions m
       LEFT JOIN project_statuses ps ON ps.id = m.status_id AND ps.project_id = m.project_id
      WHERE m.workspace_id = ? AND m.deleted_at IS NULL AND m.id IN (${placeholders(ids)})`,
    [ctx.workspace.id, ...ids]
  );
  if (missions.length === 0) return [];
  const found = missions.map(mission => mission.id);

  const objectives = await ctx.db.all<ObjectiveRow>(
    `SELECT o.id, o.mission_id, o.display_key, o.title, o.summary,
            SUBSTR(o.instruction_text, 1, 240) AS instruction_head,
            o.state, o.position, o.assigned_agent, o.model, o.reasoning_effort,
            o.started_at, o.launched_at, o.completed_at,
            qe.state AS queue_state,
            (CASE WHEN qe.id IS NULL THEN NULL ELSE (
               SELECT COUNT(*) FROM run_queue_entries ahead
                WHERE ahead.queue_id = qe.queue_id AND ahead.deleted_at IS NULL
                  AND (ahead.position < qe.position
                       OR (ahead.position = qe.position AND ahead.id <= qe.id))) END)
              AS queue_position
       FROM objectives o
       LEFT JOIN run_queue_entries qe
         ON qe.objective_id = o.id AND qe.workspace_id = o.workspace_id
        AND qe.mission_id = o.mission_id AND qe.deleted_at IS NULL
      WHERE o.workspace_id = ? AND o.deleted_at IS NULL AND o.mission_id IN (${placeholders(found)})
      ORDER BY o.mission_id, o.position, o.id`,
    [ctx.workspace.id, ...found]
  );

  const openQuestionsByObjective = new Map<string, number>();
  if (access.requests) {
    const rows = await ctx.db.all<{ objective_id: string; open_count: number }>(
      `SELECT objective_id, COUNT(*) AS open_count FROM agent_requests
        WHERE workspace_id = ? AND deleted_at IS NULL AND status = 'open'
          AND kind IN ('question', 'choice') AND objective_id IS NOT NULL
          AND mission_id IN (${placeholders(found)})
        GROUP BY objective_id`,
      [ctx.workspace.id, ...found]
    );
    for (const row of rows) openQuestionsByObjective.set(row.objective_id, Number(row.open_count));
  }

  const humanActionRows = await ctx.db.all<{ mission_id: string; open_count: number }>(
    `SELECT mission_id, COUNT(*) AS open_count FROM mission_items
      WHERE workspace_id = ? AND kind = 'human_action' AND status = 'open'
        AND mission_id IN (${placeholders(found)})
      GROUP BY mission_id`,
    [ctx.workspace.id, ...found]
  );
  const humanActions = new Map(
    humanActionRows.map(row => [row.mission_id, Number(row.open_count)])
  );

  const byMission = new Map<string, MissionCardObjective[]>();
  for (const row of objectives) {
    const mission = missions.find(candidate => candidate.id === row.mission_id);
    if (!mission) continue;
    const list = byMission.get(row.mission_id) ?? [];
    list.push({
      id: row.id,
      displayId: formatObjectiveDisplayId({
        missionDisplayId: mission.display_id,
        displayKey: row.display_key
      }),
      key: row.display_key,
      label: objectiveLabel(row),
      state: row.state as ObjectiveState,
      position: Number(row.position),
      agent: row.assigned_agent,
      model: row.model,
      reasoningEffort: row.reasoning_effort,
      openQuestions: access.requests ? (openQuestionsByObjective.get(row.id) ?? 0) : null,
      queue:
        row.queue_state === null
          ? null
          : { state: row.queue_state, position: Number(row.queue_position ?? 0) },
      startedAt: row.started_at ?? row.launched_at,
      completedAt: row.completed_at
    });
    byMission.set(row.mission_id, list);
  }

  const cards = new Map<string, MissionCard>();
  for (const mission of missions) {
    const list = byMission.get(mission.id) ?? [];
    const statusType = mission.status_type as StatusType;
    const openQuestions = access.requests
      ? list.reduce((sum, objective) => sum + (objective.openQuestions ?? 0), 0)
      : null;
    const openHumanActions = humanActions.get(mission.id) ?? 0;
    cards.set(mission.id, {
      id: mission.id,
      displayId: mission.display_id,
      title: mission.title,
      projectId: mission.project_id,
      workspaceId: mission.workspace_id,
      status: {
        id: mission.status_id,
        name: mission.status_name ?? statusType,
        type: statusType
      },
      boardPosition: Number(mission.board_position),
      statusEnteredAt: mission.status_entered_at,
      updatedAt: mission.updated_at,
      progress: {
        completed: list.filter(objective => objective.state === 'complete').length,
        total: list.length
      },
      context: missionCardContext({ statusType, statusEnteredAt: mission.status_entered_at }, list),
      forYou: openQuestions === null ? null : openQuestions + openHumanActions,
      openHumanActions,
      openQuestions,
      route: missionRoute(mission.project_id, mission.id),
      url: null,
      objectives: list
    });
  }
  return ids.flatMap(id => {
    const card = cards.get(id);
    return card ? [card] : [];
  });
}

export function missionRoute(projectId: string, missionId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/missions/${encodeURIComponent(missionId)}`;
}

export function projectRoute(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}`;
}

const SECTION_ORDER_TEXT: Record<ProjectMissionSectionKey, string> = {
  review: 'Most recently entered first',
  execute: 'Board order',
  next: 'Board order'
};

export type ProjectMissionsPage = {
  /** Only this section; all three when omitted. */
  section?: ProjectMissionSectionKey;
  offset?: number;
  /** Page size; review defaults to PROJECT_REVIEW_PREVIEW_LIMIT, the others to 25. At most 100. */
  limit?: number;
};

export const PROJECT_SECTION_DEFAULT_LIMIT = 25;
export const PROJECT_SECTION_MAX_LIMIT = 100;

function sectionLimit(section: ProjectMissionSectionKey, page: ProjectMissionsPage): number {
  const fallback =
    section === 'review' ? PROJECT_REVIEW_PREVIEW_LIMIT : PROJECT_SECTION_DEFAULT_LIMIT;
  const requested = page.limit ?? fallback;
  if (!Number.isInteger(requested) || requested < 1 || requested > PROJECT_SECTION_MAX_LIMIT) {
    throw new ServiceError(
      `limit must be an integer from 1 to ${PROJECT_SECTION_MAX_LIMIT}`,
      'invalid_input'
    );
  }
  return requested;
}

/**
 * The project mission view: review missions (most recently entered first), then every
 * execute-type and next-type mission in board order (status position, then
 * `board_position`). Each section reports its full total and pages with `nextOffset`, so
 * nothing is left out silently. Other status types are counted in `excluded`.
 */
export async function readProjectMissions(
  ctx: ServiceContext,
  projectId: string,
  access: MissionCardReadAccess,
  page: ProjectMissionsPage = {}
): Promise<ProjectMissionsView> {
  const offset = page.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new ServiceError('offset must be a non-negative integer', 'invalid_input');
  }
  const project = await ctx.db.get<{ id: string; name: string }>(
    `SELECT id, name FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [projectId, ctx.workspace.id]
  );
  if (!project) throw new ServiceError('Project not found', 'project_not_found', 404);

  const statuses = await ctx.db.all<{ id: string; name: string; type: string; position: number }>(
    `SELECT id, name, type, position FROM project_statuses
      WHERE project_id = ? AND deleted_at IS NULL ORDER BY position, id`,
    [project.id]
  );
  const counts = await ctx.db.all<{ status_type: string; total: number }>(
    `SELECT status_type, COUNT(*) AS total FROM missions
      WHERE workspace_id = ? AND project_id = ? AND deleted_at IS NULL
      GROUP BY status_type`,
    [ctx.workspace.id, project.id]
  );
  const totalOf = (type: string) =>
    Number(counts.find(row => row.status_type === type)?.total ?? 0);
  const namesOf = (type: string) =>
    statuses.filter(status => status.type === type).map(status => status.name);

  const keys = page.section ? [page.section] : PROJECT_MISSION_SECTION_ORDER;
  const sections: ProjectMissionSection[] = [];
  for (const key of keys) {
    const limit = sectionLimit(key, page);
    const sectionOffset = page.section ? offset : 0;
    const orderBy =
      key === 'review'
        ? 'COALESCE(m.status_entered_at, m.updated_at) DESC, m.id ASC'
        : 'COALESCE(ps.position, 0) ASC, m.board_position ASC, m.id ASC';
    const rows = await ctx.db.all<{ id: string }>(
      `SELECT m.id FROM missions m
         LEFT JOIN project_statuses ps ON ps.id = m.status_id AND ps.project_id = m.project_id
        WHERE m.workspace_id = ? AND m.project_id = ? AND m.deleted_at IS NULL
          AND m.status_type = ?
        ORDER BY ${orderBy}
        LIMIT ? OFFSET ?`,
      [ctx.workspace.id, project.id, key, limit, sectionOffset]
    );
    const total = totalOf(key);
    const missions = await readMissionCards(
      ctx,
      rows.map(row => row.id),
      access
    );
    const end = sectionOffset + rows.length;
    sections.push({
      key,
      statusNames: namesOf(key),
      total,
      offset: sectionOffset,
      missions,
      nextOffset: end < total ? end : null,
      order: SECTION_ORDER_TEXT[key]
    });
  }

  const excluded: ProjectMissionExclusion[] = EXCLUDED_STATUS_TYPES.map(type => ({
    type,
    statusNames: namesOf(type),
    total: totalOf(type)
  })).filter(entry => entry.total > 0 || entry.statusNames.length > 0);

  return {
    kind: 'project_missions',
    project: {
      id: project.id,
      name: project.name,
      workspaceId: ctx.workspace.id,
      route: projectRoute(project.id),
      url: null
    },
    sections,
    excluded,
    generatedAt: nowIso()
  };
}
