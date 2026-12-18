/**
 * Objective launch surface: execution-request queueing and copyable prompts/commands.
 * Resolves objective overrides, user target config and workspace defaults, then
 * snapshots the launch config into execution_requests for the runner.
 */
import { PERMISSIONS } from '@overlord/auth';
import type {
  ExecutionRequestDto,
  ExecutionRequestStatus,
  LaunchObjectiveBody,
  ObjectiveEffectiveLaunchConfigDto,
  ObjectiveLaunchCommandDto,
  ObjectivePromptDto
} from '@overlord/contract';
import { formatOvldLaunchCommand, normalizeAgentLaunchFlags } from '@overlord/contract';
import { type DatabaseClient, formatObjectiveDisplayId } from '@overlord/database';

import {
  ACTIVE_EXECUTION_REQUEST_STATUSES,
  type ExecutionRequestSummary,
  expireStaleExecutionRequests,
  selectExecutionRequestSummaries
} from '../../packages/core/service/execution-requests.ts';
import {
  AGENT_REQUESTED_SOURCE,
  launchObjectiveInTransaction,
  LaunchObjectiveRejection,
  type LaunchObjectiveResult
} from '../../packages/core/service/launch-objective.ts';
import {
  LOCAL_TARGET_MUTATION_REQUESTED_SOURCE,
  parseLocalTargetMutation
} from '../../packages/core/service/local-target-mutations.ts';
import { isManualAgentKey } from '../../packages/core/service/manual-agent.ts';
import { dequeueObjectiveAttempt } from '../../packages/core/service/objective-dequeue.ts';
import {
  resolveLaunchConfig,
  resolveLaunchExecutionTarget
} from '../../packages/core/service/project-execution-target.ts';
import {
  buildWebappServiceContextForWorkspace,
  findActiveMembershipId,
  requireDatabaseClient,
  resolveActiveProfileId
} from '../db.ts';
import { ApiError } from '../errors.ts';
import { resolveObjectiveIdForRest } from '../objective-ref.ts';
import { requireObjectivePermission } from '../rbac.ts';

// ---- Execution requests -----------------------------------------------------

function executionRequestMutationKind(
  requestedSource: string,
  metadata: Record<string, unknown>
): ExecutionRequestDto['localTargetMutationKind'] {
  if (requestedSource !== LOCAL_TARGET_MUTATION_REQUESTED_SOURCE) return null;
  const mutation = parseLocalTargetMutation(metadata);
  return mutation?.kind ?? null;
}

function executionSummaryToDto(r: ExecutionRequestSummary): ExecutionRequestDto {
  return {
    id: r.id,
    workspaceId: r.workspaceId,
    projectId: r.projectId,
    missionId: r.missionId,
    objectiveId: r.objectiveId,
    executionTargetId: r.executionTargetId,
    requestedAgent: r.requestedAgent,
    requestedModel: r.requestedModel,
    requestedReasoningEffort: r.requestedReasoningEffort,
    launchConfig: {
      preCommand: typeof r.launchFlags.preCommand === 'string' ? r.launchFlags.preCommand : '',
      flags: normalizeAgentLaunchFlags(r.launchFlags.flags)
    },
    status: r.status as ExecutionRequestStatus,
    requestedSource: r.requestedSource,
    localTargetMutationKind: executionRequestMutationKind(r.requestedSource, r.metadata),
    lastError: r.lastError,
    ...(r.delegationExpiresAt ? { delegationExpiresAt: r.delegationExpiresAt } : {}),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt
  };
}

/** Active (queued/claimed/launching/delegated) requests for a mission, newest first per objective. */
export async function listMissionExecutionRequests(
  missionId: string
): Promise<ExecutionRequestDto[]> {
  const summaries = await selectExecutionRequestSummaries(requireDatabaseClient(), {
    where: `er.mission_id = ?
          AND er.status IN (${ACTIVE_EXECUTION_REQUEST_STATUSES.map(() => '?').join(', ')})
          AND er.deleted_at IS NULL`,
    params: [missionId, ...ACTIVE_EXECUTION_REQUEST_STATUSES],
    orderBy: 'er.created_at DESC'
  });
  return summaries.map(executionSummaryToDto);
}

/**
 * Remove an objective from the runner queue when a user manually completes,
 * disconnects, or deletes it in the UI. Clears any active (queued/claimed/
 * launching/launched) execution requests so a retry cannot reuse work the
 * user has stopped, and ends any still-open agent session bound to the
 * objective so the session status reflects the new objective state.
 *
 * Must be called inside the caller's transaction so the objective mutation and
 * these queue/session updates land atomically. Returns the counts so callers
 * can decide whether to surface them.
 */
export async function dequeueObjective({
  objectiveId,
  projectId,
  missionId,
  workspaceId,
  workspaceUserId,
  reason,
  newState,
  now,
  tx = requireDatabaseClient()
}: {
  objectiveId: string;
  projectId: string;
  missionId: string;
  /** The objective's own workspace — not the caller's active one (coo:135). */
  workspaceId: string;
  workspaceUserId: string | null;
  /** Why the objective left the queue, for the audit event payload. */
  reason: 'completed' | 'disconnected' | 'deleted';
  /** New objective state, or null when the objective is being deleted. */
  newState: string | null;
  now: string;
  tx?: DatabaseClient;
}): Promise<{ clearedRequests: number; endedSessions: number }> {
  return dequeueObjectiveAttempt({
    ctx: await buildWebappServiceContextForWorkspace(workspaceId, tx, workspaceUserId),
    objectiveId,
    projectId,
    missionId,
    reason,
    newState,
    now
  });
}

type LaunchPreflight = { objectiveId: string; workspaceId: string; missionId: string };

/**
 * Direct launches are also a stale-request recovery boundary. Do this before
 * opening the launch transaction, then re-read inside it, so a Run click cannot
 * keep returning a request whose runner disappeared mid-launch.
 */
async function preflightLaunch(objectiveRef: string): Promise<LaunchPreflight> {
  const db = requireDatabaseClient();
  const { id: preflightObjectiveId } = await resolveObjectiveIdForRest({ ref: objectiveRef, db });
  const preflightObjective = await db.get<{ workspace_id: string; mission_id: string }>(
    'SELECT workspace_id, mission_id FROM objectives WHERE id = ? AND deleted_at IS NULL',
    [preflightObjectiveId]
  );
  if (!preflightObjective) throw new ApiError(404, 'Objective not found');
  const preflightProfileId = await resolveActiveProfileId(db);
  const preflightWorkspaceUserId = preflightProfileId
    ? await findActiveMembershipId(preflightObjective.workspace_id, preflightProfileId, db)
    : null;
  if (preflightWorkspaceUserId) {
    const preflightCtx = await buildWebappServiceContextForWorkspace(
      preflightObjective.workspace_id,
      db,
      preflightWorkspaceUserId
    );
    await expireStaleExecutionRequests({ ctx: preflightCtx });
  }
  return {
    objectiveId: preflightObjectiveId,
    workspaceId: preflightObjective.workspace_id,
    missionId: preflightObjective.mission_id
  };
}

/**
 * Re-raise a primitive rejection with the exact status, message and hint the
 * REST Run button has always returned. Only the Manual refusal carried a code.
 */
function restLaunchError(error: unknown): unknown {
  if (!(error instanceof LaunchObjectiveRejection)) return error;
  return new ApiError(
    error.status,
    error.message,
    error.detail,
    error.reason === 'manual' ? error.code : undefined
  );
}

/**
 * Queue an execution request for an objective from the web app Run button
 * (`requested_source = 'webapp'`). Persists the agent/model selection onto the
 * objective, stores an explicit launch override when one is supplied, resolves
 * the effective launch config, moves a draft objective to `launching`, resumes
 * the objective's Run Queue, and writes the `execution_requests` row plus the
 * `mission_events` / `entity_changes` records in one transaction through the
 * shared launch primitive.
 */
export async function launchObjective(
  objectiveRef: string,
  body: LaunchObjectiveBody
): Promise<ExecutionRequestDto> {
  await preflightLaunch(objectiveRef);
  const db = requireDatabaseClient();
  return db.transaction(async tx => {
    const agentKey = (body.agent ?? '').trim();
    if (!agentKey) throw new ApiError(400, 'agent is required');
    // Clients hide Run for Manual objectives; this keeps stale clients from
    // queueing an execution request no runner can serve.
    if (isManualAgentKey(agentKey)) {
      throw new ApiError(
        400,
        'Manual objectives are done by a person and cannot be launched',
        'Assign an agent to launch this objective, or mark it complete when the work is done.',
        'manual_agent_not_launchable'
      );
    }

    const { objectiveId, workspaceId, workspaceUserId } = await requireObjectivePermission({
      objectiveId: objectiveRef,
      permission: PERMISSIONS.EXECUTION_REQUEST_CREATE,
      db: tx
    });
    const ctx = await buildWebappServiceContextForWorkspace(workspaceId, tx, workspaceUserId);
    try {
      const result = await launchObjectiveInTransaction({
        ctx,
        objectiveId,
        agent: agentKey,
        model: body.model ?? null,
        reasoningEffort: body.reasoningEffort ?? null,
        executionTargetId: body.executionTargetId,
        launchConfigOverride: body.launchConfigOverride,
        source: 'webapp',
        resumeQueue: true,
        pauseRunningQueues: false
      });
      return executionSummaryToDto(result.request);
    } catch (error) {
      throw restLaunchError(error);
    }
  });
}

export type AgentLaunchInput = {
  coordinatorKey?: string;
  /** Coordinator opened by default for this launch (ADR 0186). */
  launchCoordinatorId?: string;
  objectiveRef: string;
  /** Mission the caller addressed; an objective of another mission is `wrong_mission`. */
  expectedMissionId?: string | null;
  /** Omitted: the objective's assigned agent. */
  agent?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  executionTargetId?: string | null;
  idempotencyKey?: string | null;
  metadata?: Record<string, unknown>;
  /** Inline executor (ADR 0171): reserve as a delegated request with this lease. */
  inline?: { leaseMs?: number } | null;
};

export type AgentLaunchOutcome = Pick<
  LaunchObjectiveResult,
  'requestCoordination' | 'adopted' | 'workerEnded' | 'adoptionRefusal'
> & {
  orchestrationId?: string;
  outcome: 'launched' | 'already_active';
  request: ExecutionRequestDto;
  executionTargetId: string | null;
  pausedQueueIds: string[];
  leaseRenewed?: boolean;
};

/**
 * Launch one objective for an agent (protocol `launch-objective` and each item
 * of `launch-objectives`, ADR 0170). Records `requested_source = 'agent'`, never
 * resumes a Run Queue, and pauses a running queue that still holds waiting work
 * of the same mission in the launch transaction. Rejections propagate as
 * {@link LaunchObjectiveRejection} or the permission `ApiError`.
 */
export async function launchObjectiveAsAgent(input: AgentLaunchInput): Promise<AgentLaunchOutcome> {
  await preflightLaunch(input.objectiveRef);
  const db = requireDatabaseClient();
  return db.transaction(async tx => {
    const { objectiveId, workspaceId, workspaceUserId } = await requireObjectivePermission({
      objectiveId: input.objectiveRef,
      permission: PERMISSIONS.EXECUTION_REQUEST_CREATE,
      db: tx
    });
    const ctx = await buildWebappServiceContextForWorkspace(workspaceId, tx, workspaceUserId);
    const result = await launchObjectiveInTransaction({
      ctx,
      objectiveId,
      expectedMissionId: input.expectedMissionId ?? null,
      agent: input.agent ?? null,
      model: input.model ?? null,
      reasoningEffort: input.reasoningEffort ?? null,
      executionTargetId: input.executionTargetId ?? null,
      coordinatorKey: input.coordinatorKey,
      launchCoordinatorId: input.launchCoordinatorId,
      source: AGENT_REQUESTED_SOURCE,
      resumeQueue: false,
      pauseRunningQueues: true,
      idempotencyKey: input.idempotencyKey ?? null,
      metadata: {
        launchedBy: AGENT_REQUESTED_SOURCE,
        actorWorkspaceUserId: workspaceUserId,
        executor: {
          kind: input.inline ? 'inline' : input.executionTargetId ? 'target' : 'default'
        },
        ...(input.metadata ?? {})
      },
      inline: input.inline ?? null
    });
    return {
      orchestrationId: result.orchestrationId,
      requestCoordination: result.requestCoordination,
      adopted: result.adopted,
      workerEnded: result.workerEnded,
      adoptionRefusal: result.adoptionRefusal,
      outcome: result.outcome,
      request: executionSummaryToDto(result.request),
      executionTargetId: result.executionTargetId,
      pausedQueueIds: result.pausedQueueIds,
      ...(result.leaseRenewed ? { leaseRenewed: true } : {})
    };
  });
}

// ---- Copyable prompt --------------------------------------------------------

/**
 * Assemble a prompt the user can paste into an agent they start themselves.
 * Mirrors the shape of the context `ovld launch` hands to agents: the
 * objective, mission identity, and the protocol attach instruction.
 */
export async function getObjectivePrompt(objectiveRef: string): Promise<ObjectivePromptDto> {
  const db = requireDatabaseClient();
  // Resolves in the objective's own workspace (coo:135), not necessarily the
  // request's active one, since the caller may be viewing a secondary
  // workspace's mission.
  const { objectiveId } = await requireObjectivePermission({
    objectiveId: objectiveRef,
    permission: PERMISSIONS.OBJECTIVE_READ,
    db
  });
  const row = await db.get<{
    id: string;
    mission_id: string;
    instruction_text: string;
    display_id: string;
    display_key: string;
    mission_title: string;
  }>(
    `SELECT o.id, o.mission_id, o.instruction_text, o.display_key,
              t.display_id, t.title AS mission_title
         FROM objectives o
         JOIN missions t ON t.id = o.mission_id
        WHERE o.id = ? AND o.deleted_at IS NULL`,
    [objectiveId]
  );
  if (!row) throw new ApiError(404, 'Objective not found');

  const prompt = [
    `# Overlord Agent Instructions`,
    ``,
    `You are an AI coding agent working on mission **${row.display_id}** via Overlord.`,
    `Complete the work described below, then deliver a summary back to the platform.`,
    ``,
    `## Task`,
    ``,
    `- **Title:** ${row.mission_title}`,
    `- **Mission ID:** ${row.display_id} — pass this as \`--mission-id\``,
    `- **Objective ID:** ${formatObjectiveDisplayId({ missionDisplayId: row.display_id, displayKey: row.display_key })} — pass this as \`--objective-id\`; never as \`--mission-id\``,
    ``,
    `### Objective`,
    ``,
    row.instruction_text,
    ``,
    `## Overlord Protocol`,
    ``,
    `Attach to this objective before doing anything else, then post updates while you`,
    `work and deliver a summary when you finish:`,
    ``,
    // Markdown code fences use backticks, which leave a shell with an unmatched
    // command substitution when a copied prompt is pasted into a terminal.
    // Indentation preserves a clearly copyable command without shell syntax.
    `    ovld protocol attach --mission-id ${row.display_id} --objective-id ${formatObjectiveDisplayId({ missionDisplayId: row.display_id, displayKey: row.display_key })}`
  ].join('\n');

  return { objectiveId: row.id, missionId: row.mission_id, prompt };
}

export type ObjectiveLaunchCommandQuery = {
  agent: string;
  model?: string | null;
  reasoningEffort?: string | null;
  executionTargetId?: string | null;
};

export type ObjectiveEffectiveLaunchConfigQuery = {
  agent: string;
  executionTargetId?: string | null;
};

type ObjectiveLaunchResolutionRow = {
  id: string;
  mission_id: string;
  project_id: string;
  launch_config_json: string | null;
  resource_key: string | null;
  display_id: string;
  display_key: string;
};

/**
 * Shared read path for the copyable launch command and the effective launch
 * config: authorize `objective:read` in the objective's own workspace, then run
 * the same target + launch-config resolution `launchObjective` snapshots.
 */
async function resolveObjectiveLaunchResolution(
  objectiveRef: string,
  { agent, executionTargetId }: { agent: string; executionTargetId?: string | null }
) {
  const db = requireDatabaseClient();
  const { workspaceId, workspaceUserId, objectiveId } = await requireObjectivePermission({
    objectiveId: objectiveRef,
    permission: PERMISSIONS.OBJECTIVE_READ,
    db
  });
  const row = await db.get<ObjectiveLaunchResolutionRow>(
    `SELECT o.id, o.mission_id, o.project_id, o.launch_config_json, o.resource_key,
              o.display_key, t.display_id
         FROM objectives o
         JOIN missions t ON t.id = o.mission_id
        WHERE o.id = ? AND o.deleted_at IS NULL`,
    [objectiveId]
  );
  if (!row) throw new ApiError(404, 'Objective not found');

  const serviceCtx = await buildWebappServiceContextForWorkspace(workspaceId, db, workspaceUserId);
  const launchTarget = await resolveLaunchExecutionTarget({
    ctx: serviceCtx,
    projectId: row.project_id,
    executionTargetId
  });
  const resolved = await resolveLaunchConfig({
    ctx: serviceCtx,
    objectiveLaunchConfigJson: row.launch_config_json,
    executionTargetId: launchTarget.executionTargetId,
    agentKey: agent,
    userConfigs: launchTarget.agentConfigs,
    projectId: row.project_id,
    objectiveResourceKey: row.resource_key
  });
  return { row, serviceCtx, launchTarget, resolved };
}

/** Return the exact read-only launch config direct and queued launches snapshot. */
export async function getObjectiveEffectiveLaunchConfig(
  objectiveRef: string,
  query: ObjectiveEffectiveLaunchConfigQuery
): Promise<ObjectiveEffectiveLaunchConfigDto> {
  const agentKey = (query.agent ?? '').trim();
  if (!agentKey) throw new ApiError(400, 'agent is required');

  const { row, launchTarget, resolved } = await resolveObjectiveLaunchResolution(objectiveRef, {
    agent: agentKey,
    executionTargetId: query.executionTargetId
  });
  return {
    objectiveId: row.id,
    missionId: row.mission_id,
    executionTargetId: launchTarget.executionTargetId,
    launchConfig: resolved.config,
    source: resolved.source
  };
}

/**
 * Build a paste-ready `ovld launch` command for the objective using the caller's
 * current agent/model selection and the same launch-config resolution order as
 * `launchObjective`.
 */
export async function getObjectiveLaunchCommand(
  objectiveRef: string,
  query: ObjectiveLaunchCommandQuery
): Promise<ObjectiveLaunchCommandDto> {
  const agentKey = (query.agent ?? '').trim();
  if (!agentKey) throw new ApiError(400, 'agent is required');

  const { row, resolved } = await resolveObjectiveLaunchResolution(objectiveRef, {
    agent: agentKey,
    executionTargetId: query.executionTargetId
  });

  const command = formatOvldLaunchCommand({
    agent: agentKey,
    missionDisplayId: row.display_id,
    objectiveId: formatObjectiveDisplayId({
      missionDisplayId: row.display_id,
      displayKey: row.display_key
    }),
    model: query.model,
    thinking: query.reasoningEffort,
    preCommand: resolved.config.preCommand,
    flags: resolved.config.flags
  });

  return { objectiveId: row.id, missionId: row.mission_id, command };
}
