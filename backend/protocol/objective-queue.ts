import { PERMISSIONS } from '@overlord/auth';
import type { AgentCatalogDto } from '@overlord/contract';
import type {
  ObjectiveQueueView,
  QueueCatalog,
  QueueGroup,
  QueueViewScope
} from '@overlord/contract/mcp-render';

import { resolveProjectId, type ServiceContext } from '../../packages/core/service/context.ts';
import {
  projectsWithQueuedEntries,
  readProjectObjectiveQueues
} from '../../packages/core/service/queue-view.ts';
import { readEffectiveAgentCatalog } from '../agent-catalog.ts';
import { buildWebappServiceContextForWorkspace, serviceDatabaseClient } from '../db.ts';
import { ApiError } from '../errors.ts';
import { actorCan, requireWorkspacePermission } from '../rbac.ts';
import { callerMembershipsInActiveOrganization } from '../repository.ts';

import { readProtocolAddress } from './addressing.ts';
import { type ProtocolRequestBody, type SubcommandTable } from './flags.ts';

// ---- Objective Queue (ADR 0132) ---------------------------------------------
//
// `objective-queue` is the read behind the hosted MCP render tool `overlord_render_queue`:
// queued objective executions in authoritative order, each joined with the agent, model and
// reasoning effort the dispatcher will read from its objective, and the workspace agent
// catalog that offers the valid choices. The catalog is served here under `objective:read`
// (the permission that reads the queue) rather than `launch:read`, so a hosted
// `mission_lifecycle` connection can edit the settings it can already read and write.

type QueueSource = { ctx: ServiceContext; projects: Array<{ id: string; name: string }> };

/**
 * The catalog projection a queue row needs: agents with their models, levels and defaults.
 * Live-source diagnostics are left out.
 */
export function queueCatalogFromAgentCatalog(catalog: AgentCatalogDto): QueueCatalog {
  return {
    agents: catalog.agents.map(agent => ({
      key: agent.key,
      label: agent.label,
      availableByDefault: agent.availableByDefault,
      models: agent.models.map(model => ({
        id: model.id,
        displayName: model.displayName,
        reasoningOptions: [...model.reasoningOptions],
        enabled: model.enabled
      })),
      defaultModel: agent.defaultModel,
      defaultReasoningEffort: agent.defaultReasoningEffort,
      reasoningLabel: agent.reasoningLabel
    }))
  };
}

async function queueSources(
  ctx: ServiceContext,
  body: ProtocolRequestBody
): Promise<{ sources: QueueSource[]; scope: QueueViewScope }> {
  const { projectRef } = readProtocolAddress(body);
  if (projectRef) {
    await requireWorkspacePermission({
      workspaceId: ctx.workspace.id,
      permission: PERMISSIONS.OBJECTIVE_READ
    });
    const projectId = await resolveProjectId(ctx, projectRef);
    const project = await ctx.db.get<{ name: string }>(
      'SELECT name FROM projects WHERE id = ? AND deleted_at IS NULL',
      [projectId]
    );
    if (!project) throw new ApiError(404, 'Project not found');
    return {
      sources: [{ ctx, projects: [{ id: projectId, name: project.name }] }],
      scope: { kind: 'project', label: project.name, projectId }
    };
  }

  const client = serviceDatabaseClient();
  const sources: QueueSource[] = [];
  for (const membership of await callerMembershipsInActiveOrganization(client)) {
    let workspaceUserId: string;
    try {
      workspaceUserId = await requireWorkspacePermission({
        workspaceId: membership.workspaceId,
        permission: PERMISSIONS.OBJECTIVE_READ,
        db: client
      });
    } catch {
      // A workspace without objective:read is out of scope; it never fails the others.
      continue;
    }
    const workspaceCtx: ServiceContext = {
      ...(await buildWebappServiceContextForWorkspace(
        membership.workspaceId,
        client,
        workspaceUserId
      )),
      source: 'protocol'
    };
    const projects = await projectsWithQueuedEntries(workspaceCtx);
    if (projects.length > 0) sources.push({ ctx: workspaceCtx, projects });
  }
  return { sources, scope: { kind: 'all', label: 'all projects' } };
}

/**
 * `objective-queue`: one project's Run Queues (or every project with queued work in the
 * caller's active organization), entry by entry in execution order, with each objective's
 * settings and revision, the run settings of a dispatched or running entry, the caller's
 * edit and queue permissions, and the agent catalog of each workspace. Read-only.
 */
export async function readObjectiveQueue(
  ctx: ServiceContext,
  body: ProtocolRequestBody
): Promise<ObjectiveQueueView & { responseShapeVersion: 1 }> {
  const { sources, scope } = await queueSources(ctx, body);
  const queues: QueueGroup[] = [];
  const catalogs: Record<string, QueueCatalog> = {};
  for (const source of sources) {
    const workspaceId = source.ctx.workspace.id;
    const actor = { workspaceId, workspaceUserId: source.ctx.actorWorkspaceUserId };
    const canEditSettings = await actorCan(PERMISSIONS.OBJECTIVE_UPDATE, actor);
    const canManageQueue = await actorCan(PERMISSIONS.EXECUTION_REQUEST_CREATE, actor);
    let any = false;
    for (const project of source.projects) {
      for (const group of await readProjectObjectiveQueues(source.ctx, project)) {
        any = true;
        queues.push({ ...group, canEditSettings, canManageQueue });
      }
    }
    if (any && !catalogs[workspaceId]) {
      catalogs[workspaceId] = queueCatalogFromAgentCatalog(
        await readEffectiveAgentCatalog(source.ctx.db, workspaceId)
      );
    }
  }
  return {
    responseShapeVersion: 1,
    kind: 'objective_queue',
    scope,
    queues,
    catalogs,
    total: queues.reduce((sum, queue) => sum + queue.entries.length, 0),
    truncated: false,
    generatedAt: new Date().toISOString()
  };
}

export const objectiveQueueSubcommands: SubcommandTable = {
  'objective-queue': {
    // The handler authorizes objective:read in each workspace it reads (the named project's,
    // or every workspace of the active organization) and reports write permissions per queue.
    permission: PERMISSIONS.OBJECTIVE_READ,
    projectAutomation: 'denied',
    dispatchGate: 'handler',
    handler: (ctx, body) => readObjectiveQueue(ctx, body)
  }
};
