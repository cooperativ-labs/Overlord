import { CLAUDE_WAKE } from '../../packages/core/service/claude-cloud-wake-policy.ts';
import { PERMISSIONS } from '@overlord/auth';
import {
  type AgentLaunchConfigDto,
  type ExecutionRequestStatus,
  normalizeAgentLaunchFlags,
  type RunnerClaimedRequestDto,
  type RunnerClaimResponse,
  type RunnerExecutionRequestDto
} from '@overlord/contract';
import type { DatabaseClient } from '@overlord/database';

import type { BranchAutomationAction } from '../../packages/core/service/branch-planning.ts';
import type { ServiceContext } from '../../packages/core/service/context.ts';
import { ServiceError } from '../../packages/core/service/errors.ts';
import {
  claimNextExecutionRequest,
  clearExecutionRequests,
  type ExecutionRequestSummary,
  expireStaleExecutionRequests,
  getExecutionRequest,
  listExecutionRequests,
  markExecutionFailed,
  markExecutionLaunched,
  markExecutionLaunching,
  recordResolvedLaunchConfigEvent
} from '../../packages/core/service/execution-requests.ts';
import type { RunnerRegistrationInput } from '../../packages/core/service/execution-target-runners.ts';
import { NO_EXECUTION_TARGET_REGISTERED } from '../../packages/core/service/execution-targets.ts';
import {
  type ExecutionProviderSession,
  parseExecutionProviderSession
} from '../../packages/core/service/latch-launch.ts';
import type { CapabilityResult } from '../../packages/core/service/local-target/types.ts';
import {
  completeLocalTargetMutationRequest,
  parseLocalTargetMutation
} from '../../packages/core/service/local-target-mutations.ts';
import { upsertMissionBranchObservationTx } from '../../packages/core/service/mission-branch-observations.ts';
import { resolveClaimLaunchConfig } from '../../packages/core/service/project-execution-target.ts';
import {
  READ_PROJECT_RESOURCE,
  WRITE_PROJECT_RESOURCE
} from '../../packages/core/service/project-resource-read-bindings.ts';
import { parseMetadataJson } from '../../packages/core/service/records.ts';
import { recordRunnerBranchEvent } from '../branching/branch-activity.ts';
import {
  buildWebappServiceContextForWorkspace,
  DATABASE_DIALECT,
  getClientDeviceIdentity,
  nowIso,
  recordChange,
  requireDatabaseClient
} from '../db.ts';
import { ApiError } from '../errors.ts';
import { clientDeviceFromBody } from '../http/client-device.ts';
import { requireMissionPermission, requireWorkspacePermission } from '../rbac.ts';
import {
  callerWorkspaceMemberships,
  readProjectLaunchEnvVars,
  readProjectPreLaunchCommands
} from '../repository.ts';

import { recordBranchActionActivityFromMutation } from './local-target-mutation-queue.ts';
import { longPollRunnerClaim } from './runner-queue-notify.ts';

type ClientDeviceBody = {
  deviceFingerprint?: string | null;
  deviceLabel?: string | null;
  devicePlatform?: string | null;
} | null;

/**
 * A `ServiceContext` scoped to `workspaceId` with the caller's own membership
 * (`actorWorkspaceUserId`) in *that* workspace — never the active workspace's
 * actor. Every runner operation runs under the context of the workspace that
 * actually owns the execution request/mission it touches (coo:135), so a
 * desktop runner claims and drives executions queued in a secondary workspace,
 * and every mission_event / entity_changes row is attributed to the correct
 * workspace instead of whichever one the caller currently has active.
 */
async function workspaceServiceContext(
  workspaceId: string,
  actorWorkspaceUserId: string,
  clientDevice?: ClientDeviceBody
): Promise<ServiceContext> {
  const ctx = await buildWebappServiceContextForWorkspace(
    workspaceId,
    requireDatabaseClient(),
    actorWorkspaceUserId
  );
  return {
    ...ctx,
    clientDevice: clientDeviceFromBody(clientDevice) ?? getClientDeviceIdentity()
  };
}

/**
 * Resolve, authorize, and scope a `ServiceContext` for the workspace that owns
 * execution request `requestId`. Membership + `execution_request:claim` are
 * checked against the request's *own* workspace (`requireWorkspacePermission`),
 * so status transitions and completion work for a secondary-workspace request
 * without the caller having it active. A request the caller cannot reach is an
 * honest 404 (never leaks existence across the org boundary).
 */
async function requestRunnerContext(
  requestId: string,
  clientDevice?: ClientDeviceBody
): Promise<ServiceContext> {
  const row = (await requireDatabaseClient().get(
    `SELECT workspace_id FROM execution_requests WHERE id = ? AND deleted_at IS NULL`,
    [requestId]
  )) as { workspace_id: string } | undefined;
  if (!row) throw new ApiError(404, 'Execution request not found');
  const actor = await requireWorkspacePermission({
    workspaceId: row.workspace_id,
    permission: PERMISSIONS.EXECUTION_REQUEST_CLAIM,
    notFoundMessage: 'Execution request not found'
  });
  return workspaceServiceContext(row.workspace_id, actor, clientDevice);
}

/** The workspace that owns project `projectId` by id, or `null` (slug/name refs fall through). */
async function directProjectWorkspaceId(projectId: string): Promise<string | null> {
  const row = (await requireDatabaseClient().get(
    `SELECT workspace_id FROM projects WHERE id = ? AND deleted_at IS NULL`,
    [projectId]
  )) as { workspace_id: string } | undefined;
  return row?.workspace_id ?? null;
}

/**
 * The caller's runner scope: every workspace the caller is an active member of
 * across organizations (every role grants `execution_request:claim`),
 * narrowed to a single workspace when `projectId` resolves to one by id. This
 * resolves active memberships independently for runner queue access.
 */
async function resolveRunnerScopes(
  projectId?: string | null
): Promise<Array<{ workspaceId: string; workspaceUserId: string }>> {
  const scopes = await callerWorkspaceMemberships();
  if (projectId) {
    const owningWorkspaceId = await directProjectWorkspaceId(projectId);
    if (owningWorkspaceId) return scopes.filter(scope => scope.workspaceId === owningWorkspaceId);
  }
  return scopes;
}

type ExecutionRequestRow = {
  id: string;
  workspace_id: string;
  project_id: string;
  mission_id: string;
  objective_id: string;
  execution_target_id: string | null;
  claimed_by_execution_target_id: string | null;
  requested_agent: string | null;
  requested_model: string | null;
  requested_reasoning_effort: string | null;
  launch_flags_json: string;
  status: string;
  requested_source: string;
  resolved_resource_id: string | null;
  resolved_working_directory: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
};

type BranchPreparedPayload = {
  branchName: string;
  baseBranch: string;
  worktreePath: string;
  resourceKey: string;
  action: BranchAutomationAction;
  cycle: number;
  /**
   * The branch belongs to one objective running in parallel with a sibling on the
   * same resource, not to the mission as a whole. It is recorded on the objective
   * and in the runner branch event, but it must not move `missions.active_branch`
   * or the mission-level branch observation off the shared mission branch.
   */
  isolated: boolean;
};

const EXECUTION_REQUEST_COLUMNS = `
  id, workspace_id, project_id, mission_id, objective_id, execution_target_id,
  claimed_by_execution_target_id, requested_agent, requested_model, requested_reasoning_effort,
  launch_flags_json, status, requested_source, resolved_resource_id,
  resolved_working_directory, last_error, created_at, updated_at, revision
`;

function serviceSummaryToDto(row: ExecutionRequestSummary): RunnerExecutionRequestDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    missionId: row.missionId,
    objectiveId: row.objectiveId,
    // A request may be queued for "any eligible target" and therefore carry no
    // queue-time target. Once claimed, the runner must receive the concrete
    // target that won the claim: Latch discovery/provider launch and resource
    // observation both execute on that target. Falling back to the nullable
    // queue-time value here made a correctly resolved Latch snapshot launch
    // directly instead.
    executionTargetId: row.claimedByExecutionTargetId ?? row.executionTargetId,
    requestedAgent: row.requestedAgent,
    requestedModel: row.requestedModel,
    requestedReasoningEffort: row.requestedReasoningEffort,
    launchConfig: {
      preCommand: typeof row.launchFlags.preCommand === 'string' ? row.launchFlags.preCommand : '',
      flags: normalizeAgentLaunchFlags(row.launchFlags.flags)
    },
    metadata: row.metadata,
    status: row.status as ExecutionRequestStatus,
    requestedSource: row.requestedSource,
    workingDirectory: row.resolvedWorkingDirectory,
    lastError: row.lastError,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

export async function runnerStatus(
  projectId?: string | null
): Promise<{ queue: RunnerExecutionRequestDto[]; activeCount: number }> {
  const scopes = await resolveRunnerScopes(projectId);
  const queue: RunnerExecutionRequestDto[] = [];
  for (const scope of scopes) {
    const ctx = await workspaceServiceContext(scope.workspaceId, scope.workspaceUserId);
    await expireStaleExecutionRequests({ ctx });
    try {
      const rows = await listExecutionRequests({ ctx, projectId });
      queue.push(...rows.map(serviceSummaryToDto));
    } catch (error) {
      // A slug/name `projectId` that doesn't resolve in this scope's workspace
      // is simply not this workspace's project — skip, don't fail the poll.
      if (error instanceof ServiceError && error.code === 'project_not_found') continue;
      throw error;
    }
  }
  return { queue, activeCount: queue.length };
}

export async function claimRunnerRequest({
  projectId,
  clientDevice,
  runner,
  onListenArmed
}: {
  projectId?: string | null;
  clientDevice?: ClientDeviceBody;
  runner?: RunnerRegistrationInput | null;
  onListenArmed?: () => void;
} = {}): Promise<RunnerClaimResponse> {
  const claimNow = async (): Promise<RunnerClaimedRequestDto | null> => {
    // Claim across every workspace the caller belongs to across organizations.
    // Iterate in membership order and return the first workspace that yields a
    // claimable request; subsequent polls drain the remaining workspaces.
    const scopes = await resolveRunnerScopes(projectId);
    // A machine may be a declared execution target in some of the caller's
    // workspaces and not others. Missing there is "nothing to claim here", not a
    // failure — the poll only reports it when *no* workspace has declared it.
    let undeclaredEverywhere: ServiceError | null = null;
    let declaredSomewhere = false;
    for (const scope of scopes) {
      const ctx = await workspaceServiceContext(
        scope.workspaceId,
        scope.workspaceUserId,
        clientDevice
      );
      let request;
      try {
        request = await claimNextExecutionRequest({
          ctx,
          projectId,
          clientDevice: clientDeviceFromBody(clientDevice),
          runner
        });
        declaredSomewhere = true;
      } catch (error) {
        if (error instanceof ServiceError && error.code === 'project_not_found') continue;
        if (error instanceof ServiceError && error.code === NO_EXECUTION_TARGET_REGISTERED) {
          undeclaredEverywhere = error;
          continue;
        }
        throw error;
      }
      if (request) {
        const dto = serviceSummaryToDto(request);
        if (parseLocalTargetMutation(request.metadata)?.capability === CLAUDE_WAKE) {
          return { ...dto, preLaunchCommands: [], launchEnvVars: {} };
        }
        // Resolve pre-command/flags against the target that won the claim, filling
        // in any config that a queue-time ambiguous target could not capture, so
        // launch mechanics resolve at the same point as the pre-launch commands and
        // env vars below (best-effort: fall back to the queue-time snapshot).
        let launchConfig: AgentLaunchConfigDto = dto.launchConfig;
        try {
          launchConfig = await resolveClaimLaunchConfig({
            ctx,
            snapshot: launchConfig,
            agentKey: request.requestedAgent,
            claimingExecutionTargetId: request.claimedByExecutionTargetId,
            objectiveId: request.objectiveId
          });
        } catch {
          // Keep the snapshot `serviceSummaryToDto` already produced.
        }
        // Record the exact params handed to the runner so the injected launch config
        // is always visible on the mission timeline (best-effort — never fail a claim).
        try {
          await recordResolvedLaunchConfigEvent({ ctx, request, launchConfig });
        } catch {
          // Audit event is best-effort; a claim must still succeed without it.
        }
        const settings = await claimProjectLaunchSettings(ctx.db, request.projectId);
        return {
          ...dto,
          launchConfig,
          preLaunchCommands: settings.preLaunchCommands,
          launchEnvVars: settings.launchEnvVars
        };
      }
    }
    if (undeclaredEverywhere && !declaredSomewhere) throw undeclaredEverywhere;
    return null;
  };

  const request = await claimNow();
  if (request) return { request, longPoll: DATABASE_DIALECT === 'postgres' };
  // SQLite has no cross-process queue notification primitive. Its callers keep
  // the portable fallback cadence instead of reconnecting in a tight loop.
  if (DATABASE_DIALECT !== 'postgres') return { request: null, longPoll: false };

  return longPollRunnerClaim({
    claimNow,
    onListenArmed
  });
}

/**
 * The project's configured launch-preparation settings (see
 * `ProjectDto.preLaunchCommands` and `ProjectDto.launchEnvVars`), resolved for
 * the claimed request so the runner can inject them into the launch environment
 * before the agent starts. Best-effort: a missing project or unreadable settings
 * yields empty values and never blocks a claim.
 */
async function claimProjectLaunchSettings(
  db: DatabaseClient,
  projectId: string
): Promise<{ preLaunchCommands: string[]; launchEnvVars: Record<string, string> }> {
  const row = await db.get<{ settings_json: string }>(
    `SELECT settings_json FROM projects WHERE id = ? AND deleted_at IS NULL`,
    [projectId]
  );
  return {
    preLaunchCommands: row ? readProjectPreLaunchCommands(row.settings_json) : [],
    launchEnvVars: row ? readProjectLaunchEnvVars(row.settings_json) : {}
  };
}

export async function updateRunnerRequestStatus({
  requestId,
  status,
  error,
  providerSession
}: {
  requestId: string;
  status: 'launching' | 'launched' | 'failed';
  error?: string | null;
  providerSession?: ExecutionProviderSession | null;
}): Promise<RunnerExecutionRequestDto> {
  const ctx = await requestRunnerContext(requestId);
  const request =
    status === 'launching'
      ? await markExecutionLaunching({ ctx, requestId })
      : status === 'launched'
        ? await markExecutionLaunched({ ctx, requestId, providerSession })
        : await markExecutionFailed({ ctx, requestId, error: error ?? 'Launch failed' });

  return serviceSummaryToDto(request);
}

/** Normalize the additive `providerSession` body on POST …/launched. */
export function providerSessionFromLaunchedBody(body: unknown): ExecutionProviderSession | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  return parseExecutionProviderSession((body as { providerSession?: unknown }).providerSession);
}

export async function completeRunnerMutationRequest({
  requestId,
  mutationResult
}: {
  requestId: string;
  mutationResult: unknown;
}): Promise<RunnerExecutionRequestDto> {
  if (
    !mutationResult ||
    typeof mutationResult !== 'object' ||
    !('ok' in mutationResult) ||
    typeof (mutationResult as { ok: unknown }).ok !== 'boolean'
  ) {
    throw new ApiError(400, 'mutationResult must be a CapabilityResult envelope.');
  }
  const result = mutationResult as CapabilityResult<unknown>;
  const ctx = await requestRunnerContext(requestId);
  const completed = await completeLocalTargetMutationRequest({
    ctx,
    requestId,
    result
  });
  if (
    completed?.kind === 'branch_action' &&
    result.ok &&
    result.value &&
    typeof result.value === 'object' &&
    result.value !== null &&
    typeof (result.value as { summary?: unknown }).summary === 'string'
  ) {
    await recordBranchActionActivityFromMutation({
      ctx,
      requestId,
      summary: (result.value as { summary: string }).summary
    });
  }
  const request = await getExecutionRequest({ ctx, id: requestId });
  const dto = serviceSummaryToDto(request);
  const capability = (completed ?? parseLocalTargetMutation(request.metadata))?.capability;
  const isResourceJob =
    capability === READ_PROJECT_RESOURCE || capability === WRITE_PROJECT_RESOURCE;
  return isResourceJob ? { ...dto, metadata: {}, workingDirectory: null } : dto;
}

/** Every `BranchAutomationAction`; the `Record` keeps this exhaustive at compile time. */
const BRANCH_AUTOMATION_ACTIONS: Readonly<Record<BranchAutomationAction, true>> = {
  create: true,
  reuse: true,
  new_cycle: true
};

function isBranchAutomationAction(value: unknown): value is BranchAutomationAction {
  return typeof value === 'string' && Object.hasOwn(BRANCH_AUTOMATION_ACTIONS, value);
}

function requireBranchPayload(value: unknown): BranchPreparedPayload {
  const body = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const branchName = typeof body.branchName === 'string' ? body.branchName.trim() : '';
  const baseBranch = typeof body.baseBranch === 'string' ? body.baseBranch.trim() : '';
  const worktreePath = typeof body.worktreePath === 'string' ? body.worktreePath.trim() : '';
  const resourceKey = typeof body.resourceKey === 'string' ? body.resourceKey.trim() : '';
  const action = body.action;
  const cycle = typeof body.cycle === 'number' && Number.isFinite(body.cycle) ? body.cycle : 1;
  const isolated = body.isolated === true;
  if (!branchName || !baseBranch || !worktreePath || !resourceKey) {
    throw new ApiError(400, 'branchName, baseBranch, worktreePath, and resourceKey are required');
  }
  if (!isBranchAutomationAction(action)) {
    throw new ApiError(400, 'Invalid branch preparation action');
  }
  return { branchName, baseBranch, worktreePath, resourceKey, action, cycle, isolated };
}

async function resolveBranchResourceKey({
  tx,
  branch,
  requestRow
}: {
  tx: DatabaseClient;
  branch: BranchPreparedPayload;
  requestRow: ExecutionRequestRow | undefined;
}): Promise<string> {
  if (branch.resourceKey.trim()) return branch.resourceKey.trim();
  if (!requestRow?.resolved_resource_id) return 'project';
  const row = (await tx.get<{ resource_key: string | null }>(
    `SELECT resource_key FROM project_resources WHERE id = ?`,
    [requestRow.resolved_resource_id]
  )) as { resource_key: string | null } | undefined;
  return row?.resource_key?.trim() || 'project';
}

type BranchPreparedMission = { id: string; project_id: string; revision: number };

/**
 * Stamp the prepared branch onto the execution request it was prepared for:
 * `launch_flags_json.branchAutomation` and the resolved working directory.
 */
async function stampRequestBranchTx(
  tx: DatabaseClient,
  {
    workspaceId,
    requestId,
    branch
  }: { workspaceId: string; requestId: string; branch: BranchPreparedPayload }
): Promise<ExecutionRequestRow> {
  const requestRow = await tx.get<ExecutionRequestRow>(
    `SELECT ${EXECUTION_REQUEST_COLUMNS} FROM execution_requests
       WHERE id = ? AND workspace_id = ?`,
    [requestId, workspaceId]
  );
  if (!requestRow) throw new ApiError(404, 'Execution request not found');
  const flags = parseMetadataJson(requestRow.launch_flags_json);
  flags.branchAutomation = branch;
  const revision = requestRow.revision + 1;
  await tx.run(
    `UPDATE execution_requests
        SET launch_flags_json = ?,
            resolved_working_directory = ?,
            updated_at = ?,
            revision = ?
      WHERE id = ?`,
    [JSON.stringify(flags), branch.worktreePath, nowIso(), revision, requestRow.id]
  );
  await recordChange(
    {
      workspaceId,
      entityType: 'execution_request',
      entityId: requestRow.id,
      operation: 'update',
      entityRevision: revision,
      projectId: requestRow.project_id,
      missionId: requestRow.mission_id,
      objectiveId: requestRow.objective_id,
      changedFields: ['launch_flags_json', 'resolved_working_directory']
    },
    tx
  );
  return requestRow;
}

/** Record the prepared branch on the objective the execution request runs. */
async function recordObjectiveBranchTx(
  tx: DatabaseClient,
  {
    workspaceId,
    mission,
    objectiveId,
    branchName,
    now
  }: {
    workspaceId: string;
    mission: BranchPreparedMission;
    objectiveId: string;
    branchName: string;
    now: string;
  }
): Promise<void> {
  const objective = await tx.get<{ revision: number }>(
    `SELECT revision FROM objectives WHERE id = ?`,
    [objectiveId]
  );
  if (!objective) return;
  const objectiveRevision = objective.revision + 1;
  await tx.run(
    `UPDATE objectives
        SET branch = ?, updated_at = ?, revision = ?
      WHERE id = ?`,
    [branchName, now, objectiveRevision, objectiveId]
  );
  await recordChange(
    {
      workspaceId,
      entityType: 'objective',
      entityId: objectiveId,
      operation: 'update',
      entityRevision: objectiveRevision,
      projectId: mission.project_id,
      missionId: mission.id,
      objectiveId,
      changedFields: ['branch']
    },
    tx
  );
}

/** Move `missions.active_branch` to the prepared branch and clear any override. */
async function recordMissionBranchTx(
  tx: DatabaseClient,
  {
    workspaceId,
    mission,
    objectiveId,
    branchName,
    now
  }: {
    workspaceId: string;
    mission: BranchPreparedMission;
    objectiveId: string | null;
    branchName: string;
    now: string;
  }
): Promise<void> {
  const missionRevision = mission.revision + 1;
  await tx.run(
    `UPDATE missions
        SET active_branch = ?, branch_override = NULL,
            updated_at = ?, revision = ?
      WHERE id = ?`,
    [branchName, now, missionRevision, mission.id]
  );
  await recordChange(
    {
      workspaceId,
      entityType: 'mission',
      entityId: mission.id,
      operation: 'update',
      entityRevision: missionRevision,
      projectId: mission.project_id,
      missionId: mission.id,
      objectiveId,
      changedFields: ['active_branch', 'branch_override']
    },
    tx
  );
}

async function recordBranchPreparedTx(
  tx: DatabaseClient,
  {
    workspaceId,
    missionId,
    requestId,
    payload
  }: {
    workspaceId: string;
    missionId: string;
    requestId?: string | null;
    payload: unknown;
  }
): Promise<{ ok: true }> {
  const branch = requireBranchPayload(payload);
  const mission = await tx.get<BranchPreparedMission>(
    `SELECT id, project_id, revision FROM missions
      WHERE workspace_id = ?
        AND deleted_at IS NULL
        AND (id = ? OR display_id = ?)`,
    [workspaceId, missionId, missionId]
  );
  if (!mission) throw new ApiError(404, 'Mission not found');

  const requestRow = requestId
    ? await stampRequestBranchTx(tx, { workspaceId, requestId, branch })
    : undefined;
  const objectiveId = requestRow?.objective_id ?? null;
  const now = nowIso();

  if (objectiveId) {
    await recordObjectiveBranchTx(tx, {
      workspaceId,
      mission,
      objectiveId,
      branchName: branch.branchName,
      now
    });
  }

  // A per-objective isolated branch is that objective's checkout, not the
  // mission's. `missions.active_branch` (and the mission-level branch
  // observation below) must keep pointing at the shared mission branch so a later
  // sequential objective still continues the mission's work instead of a sibling's
  // isolated cycle, and so the mission panel keeps showing mission-level git state.
  if (!branch.isolated) {
    await recordMissionBranchTx(tx, {
      workspaceId,
      mission,
      objectiveId,
      branchName: branch.branchName,
      now
    });
  }

  await recordRunnerBranchEvent(tx, {
    workspaceId,
    projectId: mission.project_id,
    missionId: mission.id,
    objectiveId,
    summary: branch.isolated
      ? `Prepared isolated objective branch ${branch.branchName} in worktree ${branch.worktreePath}.`
      : `Prepared branch ${branch.branchName} in worktree ${branch.worktreePath}.`,
    payload: branch,
    now
  });

  const executionTargetId =
    requestRow?.claimed_by_execution_target_id?.trim() ||
    requestRow?.execution_target_id?.trim() ||
    null;
  if (executionTargetId && !branch.isolated) {
    await upsertMissionBranchObservationTx(tx, {
      workspaceId,
      executionTargetId,
      missionId: mission.id,
      resourceKey: await resolveBranchResourceKey({ tx, branch, requestRow }),
      status: 'created',
      dirty: false,
      worktreePath: branch.worktreePath,
      observedAt: now,
      now
    });
  }

  return { ok: true };
}

export async function recordBranchPrepared({
  missionId,
  requestId,
  payload
}: {
  missionId: string;
  requestId?: string | null;
  payload: unknown;
}): Promise<{ ok: true }> {
  // Resolve the mission within the request's organization-bounded, consented
  // workspaces (an ambiguous display id answers 409) and authorize the runner
  // action there, as the other runner routes do.
  const scope = await requireMissionPermission({
    missionRef: missionId,
    permission: PERMISSIONS.EXECUTION_REQUEST_CLAIM
  });

  return requireDatabaseClient().transaction(async tx =>
    recordBranchPreparedTx(tx, {
      workspaceId: scope.workspaceId,
      missionId: scope.missionId,
      requestId,
      payload
    })
  );
}

export async function clearRunnerRequests({
  objectiveId,
  projectId
}: { objectiveId?: string | null; projectId?: string | null } = {}): Promise<{ cleared: number }> {
  // Clear across every workspace the caller belongs to in the active
  // organization, narrowed to the project's own workspace when `projectId`
  // resolves to one — so clearing a secondary-workspace project's queue works
  // regardless of which workspace is active (coo:135).
  let cleared = 0;
  for (const scope of await resolveRunnerScopes(projectId)) {
    const ctx = await workspaceServiceContext(scope.workspaceId, scope.workspaceUserId);
    try {
      cleared += (await clearExecutionRequests({ ctx, objectiveId, projectId })).cleared;
    } catch (error) {
      if (error instanceof ServiceError && error.code === 'project_not_found') continue;
      throw error;
    }
  }
  return { cleared };
}
