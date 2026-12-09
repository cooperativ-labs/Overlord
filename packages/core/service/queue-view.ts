import type { ObjectiveState } from '@overlord/contract';
import type { QueueEntry, QueueGroup, QueueSettings } from '@overlord/contract/mcp-render';

import type { ServiceContext } from './context.js';
import { missionRoute, objectiveLabel } from './mission-cards.js';
import { listProjectRunQueues } from './run-queue.js';
import { sqlPlaceholders } from './util.js';

/**
 * The Objective Queue view (ADR 0132): a project's Run Queues in authoritative order, each
 * entry joined with the settings the dispatcher will read from its objective (agent, model,
 * reasoning effort, revision) and, for a dispatched or running entry, the settings that were
 * snapshotted onto its execution request. Read-only; the caller authorizes the workspace.
 */

export type QueueGroupRead = Omit<QueueGroup, 'canEditSettings' | 'canManageQueue'>;

type ObjectiveRow = {
  id: string;
  display_key: string;
  title: string | null;
  summary: string | null;
  instruction_head: string | null;
  state: ObjectiveState;
  revision: number;
  assigned_agent: string | null;
  model: string | null;
  reasoning_effort: string | null;
};

type RequestRow = {
  id: string;
  requested_agent: string | null;
  requested_model: string | null;
  requested_reasoning_effort: string | null;
};

function blankToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function settings(
  agent: string | null | undefined,
  model: string | null | undefined,
  effort: string | null | undefined
): QueueSettings {
  return {
    agent: blankToNull(agent),
    model: blankToNull(model),
    reasoningEffort: blankToNull(effort)
  };
}

/**
 * The projects of a workspace with at least one live Run Queue entry, by project name. A
 * project-scoped token reads only its own projects (`ctx.allowedProjectIds`).
 */
export async function projectsWithQueuedEntries(
  ctx: ServiceContext
): Promise<Array<{ id: string; name: string }>> {
  const allowed = ctx.allowedProjectIds;
  if (allowed && allowed.length === 0) return [];
  const narrow = allowed ? ` AND p.id IN (${sqlPlaceholders(allowed.length)})` : '';
  return ctx.db.all<{ id: string; name: string }>(
    `SELECT p.id, p.name FROM projects p
      WHERE p.workspace_id = ? AND p.deleted_at IS NULL${narrow}
        AND EXISTS (SELECT 1 FROM run_queue_entries e
                     WHERE e.project_id = p.id AND e.deleted_at IS NULL)
      ORDER BY LOWER(p.name), p.id`,
    [ctx.workspace.id, ...(allowed ?? [])]
  );
}

/** One project's non-empty Run Queues as Objective Queue groups. */
export async function readProjectObjectiveQueues(
  ctx: ServiceContext,
  project: { id: string; name: string },
  options: { webBaseUrl?: string | null } = {}
): Promise<QueueGroupRead[]> {
  const projection = await listProjectRunQueues(ctx.db, project.id);
  const entries = projection.queues.flatMap(queue => queue.entries);
  if (entries.length === 0) return [];

  const objectiveIds = [...new Set(entries.map(entry => entry.objectiveId))];
  const objectives = await ctx.db.all<ObjectiveRow>(
    `SELECT o.id, o.display_key, o.title, o.summary, SUBSTR(o.instruction_text, 1, 240) AS instruction_head,
            o.state, o.revision, o.assigned_agent, o.model, o.reasoning_effort
       FROM objectives o
      WHERE o.id IN (${sqlPlaceholders(objectiveIds.length)})`,
    objectiveIds
  );
  const objectiveById = new Map(objectives.map(row => [row.id, row]));

  const requestIds = entries
    .map(entry => entry.executionRequestId)
    .filter((id): id is string => typeof id === 'string');
  const requests = requestIds.length
    ? await ctx.db.all<RequestRow>(
        `SELECT id, requested_agent, requested_model, requested_reasoning_effort
           FROM execution_requests WHERE id IN (${sqlPlaceholders(requestIds.length)})`,
        requestIds
      )
    : [];
  const requestById = new Map(requests.map(row => [row.id, row]));
  const base = options.webBaseUrl ? options.webBaseUrl.replace(/\/+$/, '') : null;

  return projection.queues
    .filter(queue => queue.entries.length > 0)
    .map(queue => ({
      queueId: queue.id,
      name: queue.name,
      isDefault: queue.isDefault,
      paused: queue.paused,
      missionDisplayId: queue.missionDisplayId,
      project: { id: project.id, name: project.name, workspaceId: ctx.workspace.id },
      entries: queue.entries.flatMap((entry): QueueEntry[] => {
        const objective = objectiveById.get(entry.objectiveId);
        if (!objective) return [];
        const request = entry.executionRequestId
          ? requestById.get(entry.executionRequestId)
          : undefined;
        const inFlight = entry.state === 'dispatched' || entry.state === 'running';
        const route = missionRoute(project.id, entry.missionId);
        return [
          {
            entryId: entry.id,
            position: entry.position,
            state: entry.state,
            blockedReason: entry.blockedReason,
            waitingReason: entry.waitingReason,
            waitingOnObjectiveDisplayId: entry.waitingOnObjectiveDisplayId,
            objective: {
              id: objective.id,
              displayId: entry.objectiveDisplayId,
              key: objective.display_key,
              label: objectiveLabel(objective),
              state: objective.state,
              revision: Number(objective.revision)
            },
            mission: {
              id: entry.missionId,
              displayId: entry.missionDisplayId,
              title: entry.missionTitle,
              route,
              url: base ? `${base}${route}` : null
            },
            settings: settings(
              objective.assigned_agent,
              objective.model,
              objective.reasoning_effort
            ),
            runSettings:
              inFlight && request
                ? settings(
                    request.requested_agent,
                    request.requested_model,
                    request.requested_reasoning_effort
                  )
                : null
          }
        ];
      })
    }));
}
