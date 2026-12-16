/**
 * Read side of agent-orchestrated launch (ADR 0170): the execution targets an
 * agent may launch on, the caller's default executor, and a mission's launch
 * capacity. Every answer is computed from the same checks the launch primitive
 * (`launch-objective.ts`) applies, so a read and a launch cannot disagree except
 * through changes that land in between.
 */
import { PARALLEL_BLOCKING_OBJECTIVE_STATES } from '@overlord/automations';

import type { ServiceContext } from './context.js';
import { ServiceError } from './errors.js';
import { LAUNCHABLE_OBJECTIVE_STATES } from './execution-requests.js';
import { targetSupportedAgents } from './launch-objective.js';
import { isManualAgentKey } from './manual-agent.js';
import {
  findSiblingLockHolders,
  missionAllowsParallelObjectives
} from './objective-parallelism.js';
import {
  getProjectExecutionTargetSelection,
  listEligibleProjectExecutionTargets
} from './project-execution-target.js';
import { assertLaunchResourceConnected } from './projects.js';

export type DefaultExecutorDto =
  | { kind: 'target'; executionTargetId: string; label: string; reachable: boolean }
  | { kind: 'any' };

export type AgentExecutionTargetDto = {
  executionTargetId: string;
  type: string;
  label: string;
  deviceLabel: string | null;
  reachable: boolean;
  resources: Array<{ resourceKey: string; connected: boolean }>;
  /** Lowercased union reported by the target's runners; empty means unknown. */
  supportedAgents: string[];
};

export type ExecutionTargetListDto = {
  projectId: string;
  targets: AgentExecutionTargetDto[];
  defaultExecutor: DefaultExecutorDto;
};

export type CapacityHoldReason = 'sibling_active' | 'manual' | 'no_instruction' | 'not_launchable';

export type MissionCapacityDto = {
  parallelAllowed: boolean;
  activeObjectiveIds: string[];
  launchableNow: string[];
  held: Array<{ objectiveId: string; reason: CapacityHoldReason }>;
  defaultExecutor: DefaultExecutorDto;
};

/**
 * The executor an agent launch uses when it names none: the caller's web-app
 * target selection for the project, or the sole eligible target, resolved
 * exactly as `resolveProjectExecutionTargetForLaunch` does; `any` otherwise.
 */
export async function readDefaultExecutor({
  ctx,
  projectId
}: {
  ctx: ServiceContext;
  projectId: string;
}): Promise<DefaultExecutorDto> {
  const { selectedExecutionTargetId, eligibleTargets } = await getProjectExecutionTargetSelection({
    ctx,
    projectId
  });
  const id =
    selectedExecutionTargetId ??
    (eligibleTargets.length === 1 ? eligibleTargets[0]!.executionTargetId : null);
  const target = id ? eligibleTargets.find(entry => entry.executionTargetId === id) : undefined;
  return target
    ? {
        kind: 'target',
        executionTargetId: target.executionTargetId,
        label: target.label,
        reachable: target.reachable
      }
    : { kind: 'any' };
}

async function projectResourceKeys(ctx: ServiceContext, projectId: string): Promise<string[]> {
  const rows = await ctx.db.all<{ resource_key: string }>(
    `SELECT DISTINCT resource_key FROM project_resources
      WHERE project_id = ? AND workspace_id = ? AND deleted_at IS NULL AND status = 'active'
      ORDER BY resource_key`,
    [projectId, ctx.workspace.id]
  );
  return rows.map(row => row.resource_key).filter(key => key && key.trim());
}

/**
 * Accessible targets an agent can launch a project's objectives on. Lists the
 * caller's eligible targets (active, active grant, a resource for the project)
 * — the same list launch validates an explicit or default target against.
 */
export async function listAgentExecutionTargets({
  ctx,
  projectId
}: {
  ctx: ServiceContext;
  projectId: string;
}): Promise<ExecutionTargetListDto> {
  const eligible = await listEligibleProjectExecutionTargets({ ctx, projectId });
  const keys = await projectResourceKeys(ctx, projectId);
  const targets: AgentExecutionTargetDto[] = [];
  for (const target of eligible) {
    const resources: AgentExecutionTargetDto['resources'] = [];
    for (const resourceKey of keys) {
      let connected = true;
      try {
        await assertLaunchResourceConnected({
          ctx,
          projectId,
          objectiveResourceKey: resourceKey,
          executionTargetId: target.executionTargetId
        });
      } catch (error) {
        if (!(error instanceof ServiceError)) throw error;
        connected = false;
      }
      resources.push({ resourceKey, connected });
    }
    targets.push({
      executionTargetId: target.executionTargetId,
      type: target.type,
      label: target.label,
      deviceLabel: target.deviceLabel,
      reachable: target.reachable,
      resources,
      supportedAgents: await targetSupportedAgents(ctx, target.executionTargetId)
    });
  }
  return { projectId, targets, defaultExecutor: await readDefaultExecutor({ ctx, projectId }) };
}

/**
 * Advisory launch capacity of a mission for an orchestrating agent. Mirrors the
 * launch primitive's order of refusals for an agent launch that names no agent
 * and no target: objective state, assigned agent (manual), instructions, then
 * the sibling lock. Target eligibility is reported once, as `defaultExecutor`.
 * Run Queue membership is neither considered nor reported (D8).
 */
export async function readMissionCapacity({
  ctx,
  missionId,
  projectId
}: {
  ctx: ServiceContext;
  missionId: string;
  projectId: string;
}): Promise<MissionCapacityDto> {
  const parallelAllowed = await missionAllowsParallelObjectives({ ctx, missionId });
  const holders = await findSiblingLockHolders({
    db: ctx.db,
    workspaceId: ctx.workspace.id,
    missionIds: [missionId]
  });
  const objectives = await ctx.db.all<{
    id: string;
    state: string;
    assigned_agent: string | null;
    instruction_text: string | null;
  }>(
    `SELECT id, state, assigned_agent, instruction_text FROM objectives
      WHERE mission_id = ? AND workspace_id = ? AND deleted_at IS NULL
      ORDER BY id`,
    [missionId, ctx.workspace.id]
  );
  const activeObjectiveIds = holders.map(holder => holder.objectiveId).sort();
  const launchableNow: string[] = [];
  const held: MissionCapacityDto['held'] = [];
  for (const objective of objectives) {
    if ((PARALLEL_BLOCKING_OBJECTIVE_STATES as readonly string[]).includes(objective.state))
      continue;
    if (!(LAUNCHABLE_OBJECTIVE_STATES as readonly string[]).includes(objective.state)) continue;
    const agent = objective.assigned_agent?.trim() ?? '';
    let reason: CapacityHoldReason | null = null;
    if (!agent) reason = 'not_launchable';
    else if (isManualAgentKey(agent)) reason = 'manual';
    else if (!(objective.instruction_text ?? '').trim()) reason = 'no_instruction';
    else if (!parallelAllowed && holders.some(holder => holder.objectiveId !== objective.id))
      reason = 'sibling_active';
    if (reason) held.push({ objectiveId: objective.id, reason });
    else launchableNow.push(objective.id);
  }
  return {
    parallelAllowed,
    activeObjectiveIds,
    launchableNow,
    held,
    defaultExecutor: await readDefaultExecutor({ ctx, projectId })
  };
}
