/**
 * The shared objective launch primitive (mission coo:1528, contract ADR 0170).
 *
 * Every direct launch runs through {@link launchObjectiveInTransaction}: the web
 * app Run button (REST, `requested_source = 'webapp'`) and every agent launch
 * from the protocol or MCP (`requested_source = 'agent'`), single or batch. The
 * Run Queue dispatcher keeps its own path (`dispatch-queue-request.ts`).
 *
 * The caller owns authorization (`execution_request:create` in the objective's
 * workspace) and the transaction. This function takes the locks in the
 * dispatcher's order — mission, then the queues that hold the mission's waiting
 * entries, then the objective — so a launch and a concurrent dispatch tick
 * serialize on the mission row and can never deadlock.
 *
 * Rejections throw {@link LaunchObjectiveRejection}, which carries a stable
 * batch reason (`sibling_active`, `not_launchable`, …) next to the HTTP status
 * and wording the REST adapter has always returned.
 */
import type { LaunchAttributionDto, ObjectiveState } from '@overlord/contract';
import {
  type LaunchRejectionReason,
  normalizeAgentLaunchFlags,
  type RequestCoordination,
  type TargetUnavailableReason
} from '@overlord/contract';

import { recordChange } from './change-feed.js';
import type { ServiceContext } from './context.js';
import { launchRequestSql } from './current-objective-attempt.js';
import { ServiceError } from './errors.js';
import {
  ACTIVE_EXECUTION_REQUEST_STATUSES,
  createExecutionRequest,
  DEFAULT_DELEGATION_LEASE_MS,
  DELEGATED_EXECUTION_REQUEST_STATUS,
  type ExecutionRequestSummary,
  LAUNCHABLE_OBJECTIVE_STATES,
  selectExecutionRequestSummaries
} from './execution-requests.js';
import { listRunnerRegistrations } from './execution-target-runners.js';
import { isManualAgentKey } from './manual-agent.js';
import { OBJECTIVE_LAUNCHED_AT_ASSIGNMENT } from './objective-lifecycle-timestamps.js';
import {
  findConflictingActiveSibling,
  missionAllowsParallelObjectives
} from './objective-parallelism.js';
import {
  adoptExecutionRequest,
  type AdoptionRefusal,
  assertCoordinationEnabled,
  authorizeCoordinator,
  coordinationDisabled,
  findLaunchInitiatingSession,
  lockLaunchCoordinator,
  readRequestCoordination
} from './orchestrations.js';
import {
  listEligibleProjectExecutionTargets,
  readAgentConfigsForExecutionTarget,
  resolveLaunchConfig,
  resolveLaunchExecutionTarget,
  resolveProjectExecutionTargetForLaunch
} from './project-execution-target.js';
import { assertLaunchResourceConnected } from './projects.js';
import { resumeRunQueueForObjective } from './run-queue.js';
import { isTruthyFlag, newId, nowIso, sqlPlaceholders } from './util.js';

/** `execution_requests.requested_source` of a launch made by an agent through the protocol or MCP. */
export const AGENT_REQUESTED_SOURCE = 'agent';

export type LaunchObjectiveSource = 'webapp' | typeof AGENT_REQUESTED_SOURCE;

export type { LaunchRejectionReason, TargetUnavailableReason };

export class LaunchObjectiveRejection extends ServiceError {
  constructor(
    readonly reason: LaunchRejectionReason,
    message: string,
    status: number,
    options: {
      code?: string;
      /** Human hint the REST adapter returns as `detail`. */
      detail?: string;
      targetReason?: TargetUnavailableReason;
    } = {}
  ) {
    super(message, options.code ?? `launch_${reason}`, status);
    this.name = 'LaunchObjectiveRejection';
    this.detail = options.detail;
    this.targetReason = options.targetReason;
  }
  readonly detail: string | undefined;
  readonly targetReason: TargetUnavailableReason | undefined;
}

export type LaunchObjectiveInput = {
  /** Context in the objective's own workspace, `db` bound to the caller's transaction. */
  ctx: ServiceContext;
  /** Resolved objective UUID. */
  objectiveId: string;
  /** Mission the caller addressed; a different objective mission is `wrong_mission`. */
  expectedMissionId?: string | null;
  /** Agent key; for the agent source, omitted means the objective's assigned agent. */
  agent?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  executionTargetId?: string | null;
  launchConfigOverride?: { preCommand?: string; flags?: unknown } | null;
  source: LaunchObjectiveSource;
  channel: LaunchAttributionDto['channel'];
  /** Transient key for attribution. Validated independently of coordinator authority. */
  initiatingSessionKey?: string;
  /** Web-app Run only: a direct Run on a queued objective also starts its queue. */
  resumeQueue: boolean;
  /** Agent launches: pause running queues that still hold waiting work of this mission. */
  pauseRunningQueues: boolean;
  /** Transient authority, never included in launch metadata. */
  coordinatorKey?: string;
  /**
   * Coordinator the server opened for this launch because the agent sent no key
   * (ADR 0186). It receives new requests only and never adopts a running one.
   */
  launchCoordinatorId?: string;
  /** `agent_launch:<operationId>:<objectiveId>` for a batch sent with an operation id. */
  idempotencyKey?: string | null;
  /** Extra request metadata (merged under `launchConfigSource`). */
  metadata?: Record<string, unknown>;
  /**
   * Inline executor (agent launches only, ADR 0171): reserve the objective as a
   * `delegated` request the orchestrator's subagent attaches to, held for
   * `leaseMs`. No target is resolved and no runner ever claims it.
   */
  inline?: { leaseMs?: number } | null;
};

export type LaunchObjectiveResult = {
  orchestrationId?: string;
  /** Agent launches: who coordinates the returned request. */
  requestCoordination?: RequestCoordination;
  /** True when this call linked a running, uncoordinated request to the coordinator. */
  adopted?: boolean;
  /** Adopted, but the launched session has ended; mail waits for a successor. */
  workerEnded?: boolean;
  adoptionRefusal?: AdoptionRefusal;
  outcome: 'launched' | 'already_active';
  request: ExecutionRequestSummary;
  /** Target stamped on the request; null means any eligible runner may claim it. */
  executionTargetId: string | null;
  /** Queues this launch paused (agent launches only). */
  pausedQueueIds: string[];
  /** Inline only: true when a re-send with the same operation id renewed the lease. */
  leaseRenewed?: boolean;
};

type LaunchObjectiveRow = {
  id: string;
  workspace_id: string;
  project_id: string;
  mission_id: string;
  instruction_text: string | null;
  state: string;
  assigned_agent: string | null;
  model: string | null;
  reasoning_effort: string | null;
  launch_config_json: string | null;
  resource_key: string | null;
  revision: number;
};

const REUSABLE_REQUEST_STATUSES = [...ACTIVE_EXECUTION_REQUEST_STATUSES, 'launched'] as const;

async function findReusableRequest(
  ctx: ServiceContext,
  objectiveId: string
): Promise<ExecutionRequestSummary | undefined> {
  const [active] = await selectExecutionRequestSummaries(ctx.db, {
    where: `er.objective_id = ? AND er.deleted_at IS NULL AND ${launchRequestSql('er')}
          AND er.status IN (${sqlPlaceholders(REUSABLE_REQUEST_STATUSES.length)})`,
    params: [objectiveId, ...REUSABLE_REQUEST_STATUSES],
    orderBy: 'er.created_at DESC',
    limit: 1
  });
  return active;
}

async function findKeyedRequest(
  ctx: ServiceContext,
  idempotencyKey: string
): Promise<ExecutionRequestSummary | undefined> {
  const [keyed] = await selectExecutionRequestSummaries(ctx.db, {
    where: 'er.workspace_id = ? AND er.idempotency_key = ? AND er.deleted_at IS NULL',
    params: [ctx.workspace.id, idempotencyKey],
    orderBy: 'er.created_at DESC',
    limit: 1
  });
  return keyed;
}

function delegationExpiry(leaseMs: number | undefined, now: string): string {
  return new Date(Date.parse(now) + (leaseMs ?? DEFAULT_DELEGATION_LEASE_MS)).toISOString();
}

/**
 * Renew a live delegation's lease (D14): the orchestrator re-sent the same
 * operation id, so it still means to run the objective. Never shortens a lease.
 */
async function renewDelegationLease(
  ctx: ServiceContext,
  request: ExecutionRequestSummary,
  leaseMs: number | undefined
): Promise<ExecutionRequestSummary> {
  const now = nowIso();
  const expiresAt = delegationExpiry(leaseMs, now);
  const result = await ctx.db.run(
    `UPDATE execution_requests
        SET delegation_expires_at = ?, updated_at = ?, revision = revision + 1
      WHERE id = ? AND status = ? AND delegation_expires_at IS NOT NULL
        AND delegation_expires_at < ?`,
    [expiresAt, now, request.id, DELEGATED_EXECUTION_REQUEST_STATUS, expiresAt]
  );
  if (result.changes === 0) return request;
  const row = await ctx.db.get<{ revision: number }>(
    'SELECT revision FROM execution_requests WHERE id = ?',
    [request.id]
  );
  await recordChange({
    ctx,
    entityType: 'execution_request',
    entityId: request.id,
    operation: 'update',
    entityRevision: row?.revision ?? 1,
    projectId: request.projectId,
    missionId: request.missionId,
    objectiveId: request.objectiveId,
    changedFields: ['delegation_expires_at']
  });
  const [renewed] = await selectExecutionRequestSummaries(ctx.db, {
    where: 'er.id = ?',
    params: [request.id],
    limit: 1
  });
  return renewed ?? request;
}

/**
 * Lock (Postgres) and return the unpaused queues that hold a not-yet-started
 * entry of this mission other than `objectiveId`'s own. Called right after the
 * mission lock, as the dispatcher locks a queue right after its mission.
 */
async function lockRunningQueuesHoldingMission(
  ctx: ServiceContext,
  missionId: string,
  objectiveId: string
): Promise<string[]> {
  const lock = ctx.db.dialect === 'postgres' ? ' FOR UPDATE OF q' : '';
  const rows = await ctx.db.all<{ id: string; paused: number | boolean }>(
    `SELECT q.id, q.paused FROM run_queues q
      WHERE q.deleted_at IS NULL
        AND q.id IN (SELECT e.queue_id FROM run_queue_entries e
                      WHERE e.mission_id = ? AND e.deleted_at IS NULL
                        AND e.objective_id <> ?
                        AND e.state IN ('waiting', 'blocked'))
      ORDER BY q.id${lock}`,
    [missionId, objectiveId]
  );
  return rows.filter(row => !isTruthyFlag(row.paused)).map(row => row.id);
}

async function pauseQueuesForAgentLaunch({
  ctx,
  queueIds,
  objective,
  request
}: {
  ctx: ServiceContext;
  queueIds: readonly string[];
  objective: LaunchObjectiveRow;
  request: ExecutionRequestSummary;
}): Promise<string[]> {
  const paused: string[] = [];
  const now = nowIso();
  const pausedValue = ctx.db.dialect === 'postgres' ? true : 1;
  const unpausedValue = ctx.db.dialect === 'postgres' ? false : 0;
  for (const queueId of queueIds) {
    const result = await ctx.db.run(
      'UPDATE run_queues SET paused = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND paused = ? AND deleted_at IS NULL',
      [pausedValue, now, queueId, unpausedValue]
    );
    if (result.changes === 0) continue;
    paused.push(queueId);
    const queue = await ctx.db.get<{ name: string }>('SELECT name FROM run_queues WHERE id = ?', [
      queueId
    ]);
    // Like every other queue pause, this writes no entity change; the mission
    // event below refreshes the mission timeline and records the cause.
    await ctx.db.run(
      `INSERT INTO mission_events
           (id, workspace_id, project_id, mission_id, objective_id,
            type, phase, summary, payload_json, source, actor_workspace_user_id, created_at)
         VALUES (?, ?, ?, ?, ?, 'status_change', 'execute', ?, ?, ?, ?, ?)`,
      [
        newId(),
        ctx.workspace.id,
        objective.project_id,
        objective.mission_id,
        objective.id,
        `Paused Run Queue "${queue?.name ?? queueId}": an agent launched an objective of this mission directly.`,
        JSON.stringify({
          kind: 'run_queue_paused_by_agent_launch',
          queueId,
          executionRequestId: request.id,
          objectiveId: objective.id,
          launchedBy: AGENT_REQUESTED_SOURCE
        }),
        ctx.source,
        ctx.actorWorkspaceUserId,
        now
      ]
    );
  }
  return paused;
}

/**
 * Strict target check for agent launches (D11, A5): the default and an explicit
 * target are checked the same way, and a failure is never silently replaced by
 * another target. A null default (no selection, several eligible targets) means
 * "any eligible runner" and is accepted.
 */
export async function checkAgentLaunchTarget({
  ctx,
  projectId,
  executionTargetId,
  agentKey,
  objectiveResourceKey
}: {
  ctx: ServiceContext;
  projectId: string;
  executionTargetId: string;
  agentKey: string;
  objectiveResourceKey: string | null;
}): Promise<{ ok: true } | { ok: false; reason: TargetUnavailableReason; message: string }> {
  const eligible = await listEligibleProjectExecutionTargets({ ctx, projectId });
  const target = eligible.find(entry => entry.executionTargetId === executionTargetId);
  if (!target) {
    const access = await ctx.db.get<{ id: string }>(
      `SELECT wuet.id FROM workspace_user_execution_targets wuet
         JOIN execution_targets et ON et.id = wuet.execution_target_id
          AND et.workspace_id = wuet.workspace_id AND et.deleted_at IS NULL AND et.status = 'active'
        WHERE wuet.workspace_id = ? AND wuet.workspace_user_id = ? AND wuet.execution_target_id = ?
          AND wuet.deleted_at IS NULL AND wuet.access_status = 'active'`,
      [ctx.workspace.id, ctx.actorWorkspaceUserId, executionTargetId]
    );
    return access
      ? {
          ok: false,
          reason: 'resource_not_connected',
          message: `Execution target ${executionTargetId} has no resource linked for this project.`
        }
      : {
          ok: false,
          reason: 'no_access',
          message: `Execution target ${executionTargetId} is not an active target you can use.`
        };
  }
  if (!target.reachable) {
    return {
      ok: false,
      reason: 'unreachable',
      message: `Execution target "${target.label}" has no healthy runner right now.`
    };
  }
  try {
    await assertLaunchResourceConnected({
      ctx,
      projectId,
      objectiveResourceKey,
      executionTargetId
    });
  } catch (error) {
    if (error instanceof ServiceError) {
      return { ok: false, reason: 'resource_not_connected', message: error.message };
    }
    throw error;
  }
  const supported = await targetSupportedAgents(ctx, executionTargetId);
  if (supported.length > 0 && !supported.includes(agentKey.toLowerCase())) {
    return {
      ok: false,
      reason: 'agent_unsupported',
      message: `No runner on execution target "${target.label}" reports support for agent "${agentKey}".`
    };
  }
  return { ok: true };
}

/**
 * Lowercased union of the agents the target's runners reported. Empty means no
 * runner reported a list (virtual targets, older runners): support is unknown
 * and not refused.
 */
export async function targetSupportedAgents(
  ctx: ServiceContext,
  executionTargetId: string
): Promise<string[]> {
  const registrations = await listRunnerRegistrations({
    ctx,
    executionTargetIds: [executionTargetId]
  });
  const agents = new Set<string>();
  for (const registration of registrations.get(executionTargetId) ?? [])
    for (const agent of registration.supportedAgents) agents.add(agent.toLowerCase());
  return [...agents].sort();
}

function rejectTarget(reason: TargetUnavailableReason, message: string): never {
  throw new LaunchObjectiveRejection('target_unavailable', message, 409, {
    code: 'execution_target_unavailable',
    targetReason: reason
  });
}

/**
 * Launch one objective inside the caller's transaction. See the module comment
 * for ownership and lock order.
 */
export async function launchObjectiveInTransaction(
  input: LaunchObjectiveInput
): Promise<LaunchObjectiveResult> {
  const { ctx, objectiveId, source } = input;
  const isAgent = source === AGENT_REQUESTED_SOURCE;
  const tx = ctx.db;

  const located = await tx.get<{ mission_id: string }>(
    'SELECT mission_id FROM objectives WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL',
    [objectiveId, ctx.workspace.id]
  );
  if (!located) throw new LaunchObjectiveRejection('not_found', 'Objective not found', 404);
  if (input.expectedMissionId && located.mission_id !== input.expectedMissionId) {
    throw new LaunchObjectiveRejection(
      'wrong_mission',
      'Objective does not belong to this mission',
      400
    );
  }

  // Lock order: mission → queues holding the mission's waiting entries →
  // objective, as queue dispatch takes mission → queue → entry → objective.
  // FOR NO KEY UPDATE leaves foreign-key checks on the mission available while
  // an objective edit records its change before releasing the objective row.
  if (tx.dialect === 'postgres') {
    await tx.get('SELECT id FROM missions WHERE id = ? FOR NO KEY UPDATE', [located.mission_id]);
  }
  const runningQueueIds = input.pauseRunningQueues
    ? await lockRunningQueuesHoldingMission(ctx, located.mission_id, objectiveId)
    : [];
  const objectiveLock = tx.dialect === 'postgres' ? ' FOR NO KEY UPDATE' : '';
  const objective = await tx.get<LaunchObjectiveRow>(
    `SELECT id, workspace_id, project_id, mission_id, instruction_text, state,
              assigned_agent, model, reasoning_effort, launch_config_json, resource_key, revision
         FROM objectives
        WHERE id = ? AND deleted_at IS NULL${objectiveLock}`,
    [objectiveId]
  );
  if (!objective) throw new LaunchObjectiveRejection('not_found', 'Objective not found', 404);

  // Agent re-sends are cheap and never mutate: an operation-id replay returns
  // the original request, and a live request is reported as already active
  // before any state, target or sibling check could refuse it.
  const explicitKey = isAgent ? input.coordinatorKey : undefined;
  let orchestrationId: string | undefined;
  if (explicitKey !== undefined) {
    orchestrationId = (await authorizeCoordinator(ctx, objective.mission_id, explicitKey))
      .orchestrationId;
    // ADR 0179: a coordinated launch is new coordination; refuse it per item.
    assertCoordinationEnabled();
  } else if (isAgent && input.launchCoordinatorId && !coordinationDisabled()) {
    // The agent asked for nothing, so the switch turns the default off quietly.
    orchestrationId = input.launchCoordinatorId;
    await lockLaunchCoordinator(ctx, objective.mission_id, orchestrationId);
  }
  const inline = isAgent && input.inline ? input.inline : null;
  if (isAgent) {
    const keyed = input.idempotencyKey
      ? await findKeyedRequest(ctx, input.idempotencyKey)
      : undefined;
    const existing = keyed ?? (await findReusableRequest(ctx, objective.id));
    if (existing) {
      let matches: unknown =
        orchestrationId &&
        existing.objectiveId === objective.id &&
        (await tx.get(
          'SELECT id FROM execution_requests WHERE id = ? AND orchestration_id = ? AND mission_id = ? AND requested_by_workspace_user_id = ?',
          [existing.id, orchestrationId, objective.mission_id, ctx.actorWorkspaceUserId]
        ));
      const live = (REUSABLE_REQUEST_STATUSES as readonly string[]).includes(existing.status);
      if (keyed && existing.delegationExpiresAt !== null && !live) {
        // The operation id names a delegation that lapsed or was cleared; its
        // key cannot be reused, so the orchestrator launches with a new one.
        throw new LaunchObjectiveRejection(
          'delegation_expired',
          `The delegation for this operation id is no longer held (${existing.status}); launch again with a new operation id.`,
          409,
          { code: 'delegation_expired' }
        );
      }
      const adoption =
        explicitKey !== undefined &&
        orchestrationId &&
        !matches &&
        live &&
        existing.objectiveId === objective.id
          ? await adoptExecutionRequest(ctx, {
              missionId: objective.mission_id,
              objectiveId: objective.id,
              requestId: existing.id,
              orchestrationId
            })
          : undefined;
      if (adoption?.adopted) matches = true;
      const renew =
        (explicitKey === undefined || Boolean(matches)) &&
        Boolean(keyed) &&
        inline !== null &&
        existing.status === DELEGATED_EXECUTION_REQUEST_STATUS;
      const request = renew ? await renewDelegationLease(ctx, existing, inline?.leaseMs) : existing;
      return {
        ...(matches ? { orchestrationId } : {}),
        requestCoordination: await readRequestCoordination(ctx, request.id),
        ...(adoption?.adopted ? { adopted: true, workerEnded: adoption.workerEnded } : {}),
        ...(adoption && !adoption.adopted ? { adoptionRefusal: adoption.refusal } : {}),
        outcome: live ? 'already_active' : 'launched',
        request,
        executionTargetId: request.executionTargetId,
        pausedQueueIds: [],
        ...(renew ? { leaseRenewed: true } : {})
      };
    }
  }

  if (!LAUNCHABLE_OBJECTIVE_STATES.includes(objective.state as ObjectiveState)) {
    throw new LaunchObjectiveRejection(
      'not_launchable',
      `Objective is not launchable from state "${objective.state}"`,
      409,
      {
        code: 'objective_not_launchable',
        detail: 'Only draft, submitted, or launching objectives can be launched.'
      }
    );
  }

  const agentKey = (input.agent ?? '').trim() || (isAgent ? (objective.assigned_agent ?? '') : '');
  if (!agentKey) {
    throw new LaunchObjectiveRejection(
      'not_launchable',
      isAgent ? 'Objective has no assigned agent; pass agent to launch it' : 'agent is required',
      400,
      { code: 'agent_required' }
    );
  }
  if (isManualAgentKey(agentKey)) {
    throw new LaunchObjectiveRejection(
      'manual',
      'Manual objectives are done by a person and cannot be launched',
      400,
      {
        code: 'manual_agent_not_launchable',
        detail:
          'Assign an agent to launch this objective, or mark it complete when the work is done.'
      }
    );
  }
  if (isAgent && !(objective.instruction_text ?? '').trim()) {
    throw new LaunchObjectiveRejection(
      'no_instruction',
      'Objective has no instructions to execute',
      409,
      { code: 'objective_no_instruction' }
    );
  }

  const allowParallelObjectives = await missionAllowsParallelObjectives({
    ctx,
    missionId: objective.mission_id
  });
  const activeSibling = await findConflictingActiveSibling({
    ctx,
    missionId: objective.mission_id,
    projectId: objective.project_id,
    objectiveId: objective.id,
    resourceKey: objective.resource_key,
    allowParallelObjectives
  });
  if (activeSibling) {
    throw new LaunchObjectiveRejection(
      'sibling_active',
      isAgent
        ? `Another objective on this serial mission is already active: ${activeSibling.id}`
        : 'Another objective on this mission is already active. Add this objective to a Run Queue to run it after the active objective.',
      409,
      { code: 'objective_sibling_active' }
    );
  }

  let executionTargetId: string | null;
  let agentConfigs: Awaited<ReturnType<typeof resolveLaunchExecutionTarget>>['agentConfigs'];
  if (inline) {
    // The orchestrator runs it in its own environment: no target, no runner,
    // no Overlord-side resource check (D9, ADR 0171).
    executionTargetId = null;
    agentConfigs = {};
  } else if (isAgent) {
    executionTargetId =
      input.executionTargetId?.trim() ||
      (await resolveProjectExecutionTargetForLaunch({ ctx, projectId: objective.project_id }));
    if (executionTargetId) {
      const check = await checkAgentLaunchTarget({
        ctx,
        projectId: objective.project_id,
        executionTargetId,
        agentKey,
        objectiveResourceKey: objective.resource_key
      });
      if (!check.ok) rejectTarget(check.reason, check.message);
      agentConfigs = await readAgentConfigsForExecutionTarget({ ctx, executionTargetId });
    } else {
      agentConfigs = {};
    }
  } else {
    const launchTarget = await resolveLaunchExecutionTarget({
      ctx,
      projectId: objective.project_id,
      executionTargetId: input.executionTargetId
    });
    executionTargetId = launchTarget.executionTargetId;
    agentConfigs = launchTarget.agentConfigs;
  }
  const now = nowIso();

  if (!inline) {
    try {
      await assertLaunchResourceConnected({
        ctx,
        projectId: objective.project_id,
        objectiveResourceKey: objective.resource_key,
        executionTargetId
      });
    } catch (error) {
      if (isAgent && error instanceof ServiceError)
        rejectTarget('resource_not_connected', error.message);
      throw error;
    }
  }

  // Persist the selection (and explicit override) onto the objective so the
  // queue snapshot and the objective row never disagree about what was asked.
  // An agent launch that names no model keeps the objective's own selection.
  const model = input.model ?? (isAgent && !input.agent ? objective.model : null) ?? null;
  const reasoningEffort =
    input.reasoningEffort ?? (isAgent && !input.agent ? objective.reasoning_effort : null) ?? null;
  const fields: string[] = [];
  const setParams: unknown[] = [];
  const changed: string[] = [];
  if (objective.assigned_agent !== agentKey) {
    fields.push('assigned_agent = ?');
    setParams.push(agentKey);
    changed.push('assigned_agent');
  }
  if (objective.model !== model) {
    fields.push('model = ?');
    setParams.push(model);
    changed.push('model');
  }
  if (objective.reasoning_effort !== reasoningEffort) {
    fields.push('reasoning_effort = ?');
    setParams.push(reasoningEffort);
    changed.push('reasoning_effort');
  }
  let launchConfigJson = objective.launch_config_json;
  if (input.launchConfigOverride !== undefined && input.launchConfigOverride !== null) {
    let parsed: Record<string, Record<string, unknown>>;
    try {
      parsed = launchConfigJson
        ? (JSON.parse(launchConfigJson) as Record<string, Record<string, unknown>>)
        : {};
    } catch {
      parsed = {};
    }
    const launchConfigTargetKey = executionTargetId ?? '*';
    parsed[launchConfigTargetKey] = {
      ...(parsed[launchConfigTargetKey] ?? {}),
      [agentKey]: {
        preCommand: input.launchConfigOverride.preCommand ?? '',
        flags: normalizeAgentLaunchFlags(input.launchConfigOverride.flags)
      }
    };
    launchConfigJson = JSON.stringify(parsed);
    fields.push('launch_config_json = ?');
    setParams.push(launchConfigJson);
    changed.push('launch_config_json');
  }
  if (objective.state === 'draft') {
    fields.push(`state = 'launching'`, OBJECTIVE_LAUNCHED_AT_ASSIGNMENT);
    setParams.push(now);
    changed.push('state', 'launched_at');
  }

  let revision = objective.revision;
  if (fields.length > 0) {
    revision += 1;
    await tx.run(
      `UPDATE objectives SET ${fields.join(', ')}, updated_at = ?, revision = ?
         WHERE id = ?`,
      [...setParams, now, revision, objective.id]
    );
    await recordChange({
      ctx,
      entityType: 'objective',
      entityId: objective.id,
      operation: 'update',
      entityRevision: revision,
      projectId: objective.project_id,
      missionId: objective.mission_id,
      objectiveId: objective.id,
      changedFields: changed
    });
  }

  // Inline work starts no process from Overlord, so no launch config applies.
  const resolved = inline
    ? { config: { preCommand: '', flags: [] as unknown }, source: 'inline' }
    : await resolveLaunchConfig({
        ctx,
        objectiveLaunchConfigJson: launchConfigJson,
        executionTargetId,
        agentKey,
        userConfigs: agentConfigs,
        projectId: objective.project_id,
        objectiveResourceKey: objective.resource_key
      });

  // Queue membership is inert until the user starts it. A web-app Run on a
  // queued objective is also an explicit queue-start gesture, so resume the
  // queue in this transaction. Do this before the idempotency return because a
  // previously delegated objective must still be able to start its queue.
  // Agent launches never resume a queue (D15).
  if (input.resumeQueue) await resumeRunQueueForObjective(tx, objective.id);

  // An objective stays in `launching` state until the runner claims and
  // launches its request; a second Run click in that window must not queue a
  // duplicate. Once the prior request reaches a terminal status, this check
  // clears and a relaunch is allowed.
  const activeRequest = await findReusableRequest(ctx, objective.id);
  if (activeRequest) {
    return {
      outcome: 'already_active',
      request: activeRequest,
      executionTargetId: activeRequest.executionTargetId,
      pausedQueueIds: []
    };
  }

  const initiatingSession = input.initiatingSessionKey
    ? await findLaunchInitiatingSession(ctx, objective.mission_id, input.initiatingSessionKey)
    : undefined;
  const coordinatorId = explicitKey === undefined ? undefined : orchestrationId;
  const launchAttribution: LaunchAttributionDto = {
    channel: input.channel,
    actorKind: !isAgent
      ? 'human'
      : input.channel === 'cli' || coordinatorId || initiatingSession
        ? 'agent'
        : 'unknown',
    ...(coordinatorId ? { coordinatorId } : {}),
    ...(initiatingSession ? { initiatingSessionId: initiatingSession.id } : {})
  };
  const request = await createExecutionRequest({
    ctx,
    missionId: objective.mission_id,
    objectiveId: objective.id,
    requestedAgent: agentKey,
    requestedModel: model,
    requestedReasoningEffort: reasoningEffort,
    launchFlags: {
      preCommand: resolved.config.preCommand,
      flags: resolved.config.flags
    },
    requestedSource: source,
    orchestrationId,
    idempotencyKey: input.idempotencyKey ?? null,
    // WS-C (R3): stamp the project's selected execution target (or the sole
    // eligible target). NULL still means "any eligible target may claim."
    executionTargetId,
    metadata: { launchConfigSource: resolved.source, ...(input.metadata ?? {}) },
    eventSummary: inline
      ? `Reserved ${agentKey}${model ? ` (${model})` : ''} execution for the orchestrating agent to run inline.`
      : `Delegated ${agentKey}${model ? ` (${model})` : ''} execution for a runner.`,
    eventPayload: {
      agent: agentKey,
      model,
      reasoningEffort,
      launchAttribution,
      ...(inline ? { inline: true } : {})
    },
    delegationExpiresAt: inline ? delegationExpiry(inline.leaseMs, now) : null
  });
  // A direct launch bypasses queue ordering, but if this objective already
  // belongs to a Run Queue it becomes that queue's in-flight entry so delivery
  // removes it. Bookkeeping follows the objective (D8).
  await tx.run(
    `UPDATE run_queue_entries
        SET state = 'running', blocked_reason = NULL, execution_request_id = ?,
            dispatched_at = COALESCE(dispatched_at, ?), updated_at = ?, revision = revision + 1
      WHERE objective_id = ? AND deleted_at IS NULL AND state IN ('waiting', 'blocked')`,
    [request.id, now, now, objective.id]
  );

  // One launch mechanism per mission at a time (D19): a running queue that
  // still holds waiting work of this mission stops dispatching new entries.
  const pausedQueueIds = runningQueueIds.length
    ? await pauseQueuesForAgentLaunch({ ctx, queueIds: runningQueueIds, objective, request })
    : [];

  return {
    ...(orchestrationId ? { orchestrationId } : {}),
    ...(isAgent ? { requestCoordination: await readRequestCoordination(ctx, request.id) } : {}),
    outcome: 'launched',
    request,
    executionTargetId,
    pausedQueueIds
  };
}
