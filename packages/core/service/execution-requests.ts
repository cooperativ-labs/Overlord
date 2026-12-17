import {
  type AgentLaunchFlagDto,
  formatAgentLaunchFlagText,
  isObjectiveStateIn,
  LAUNCHABLE_OBJECTIVE_STATES,
  parseObjectiveRef,
  PROJECT_RESOURCE_BRANCH_CAPABILITY,
  PROJECT_RESOURCE_CONFLICT_CAPABILITY,
  PROJECT_RESOURCE_READ_CAPABILITY,
  PROJECT_RESOURCE_SYNC_CAPABILITY,
  PROJECT_RESOURCE_WRITE_CAPABILITY
} from '@overlord/contract';
import type { DatabaseClient } from '@overlord/database';

import { emitNotification } from './notifications/notifications.js';
import { recordChange } from './change-feed.js';
import { allowsClaudeWakeClaim, enqueueClaudeWake } from './claude-cloud-wake.ts';
import { CLAUDE_WAKE, claudeWakeDisabled } from './claude-cloud-wake-policy.ts';
import type { ServiceContext } from './context.js';
import { resolveMissionId, resolveObjectiveRef, resolveProjectId } from './context.js';
import { launchRequestSql } from './current-objective-attempt.js';
import { ServiceError } from './errors.js';
import {
  recordRunnerHeartbeat,
  resolveRunnerTarget,
  type RunnerRegistrationInput
} from './execution-target-runners.js';
import type { ClientDeviceIdentity } from './execution-targets.js';
import { findActingDeviceExecutionTargetId } from './execution-targets.ts';
import { READ_LATCH_HOST_IDENTITY } from './latch-host-identity.ts';
import { type ExecutionProviderSession, mergeProviderSessionIntoMetadata } from './latch-launch.js';
import {
  LOCAL_TARGET_MUTATION_REQUESTED_SOURCE,
  localTargetMutationCapabilitySql,
  localTargetMutationOperationSql,
  parseLocalTargetMutation,
  recordAnswerDeliveryForTerminalRequest
} from './local-target-mutations.ts';
import {
  findConflictingActiveSibling,
  missionAllowsParallelObjectives
} from './objective-parallelism.js';
import { resolveLaunchSessionForExecutionTarget } from './project-execution-target.js';
import {
  PROJECT_RESOURCE_BRANCH_OPERATIONS,
  PROJECT_RESOURCE_CONFLICT_OPERATIONS,
  PROJECT_RESOURCE_READ_JOB_KEY,
  PROJECT_RESOURCE_READ_TIMEOUT_MS,
  PROJECT_RESOURCE_SYNC_OPERATIONS,
  PROJECT_RESOURCE_WRITE_JOB_KEY,
  PROJECT_RESOURCE_WRITE_TIMEOUT_MS,
  type ProjectResourceReadSource,
  READ_PROJECT_RESOURCE,
  resolveProjectResourceReadSource,
  WRITE_PROJECT_RESOURCE
} from './project-resource-read-bindings.ts';
import { resolveObjectiveWorkingDirectory } from './projects.js';
import { asRecord, parseMetadataJson } from './records.js';
import { enqueueRunQueueDispatch, resetWedgedLaunchingObjective } from './run-queue.js';
import { TERMINAL_PROBE_TIMEOUT_MS } from './terminal-probe-policy.ts';
import {
  LAUNCH_SESSION_METADATA_KEY,
  type LaunchSessionSnapshot,
  launchSessionSnapshotFromMetadata,
  toLaunchSessionSnapshot
} from './terminal-profile-types.js';
import { newId, nowIso } from './util.js';

export { asRecord, parseMetadataJson };

/**
 * Requests that still hold their objective: the duplicate-launch check, the
 * Run Queue's wedged-launch reset and target deletion all read this list.
 * `delegated` (ADR 0171) is active but never claimable: runner claim, the claim
 * long-poll wake trigger and stale recovery match `queued` / `claimed` /
 * `launching` / `launched` explicitly and never return or requeue it.
 */
export const ACTIVE_EXECUTION_REQUEST_STATUSES = [
  'queued',
  'claimed',
  'launching',
  'delegated'
] as const;
/** An objective reserved for an orchestrating agent to run itself (inline executor). */
export const DELEGATED_EXECUTION_REQUEST_STATUS = 'delegated';
// Objective states from which a run may still proceed (create a request, claim a
// queued request, or remain a candidate for stale-launch expiry).
export { LAUNCHABLE_OBJECTIVE_STATES };
const CLAIM_TTL_MS = 15 * 60 * 1000;
const LAUNCH_ATTACH_TTL_MS = 15 * 60 * 1000;
/**
 * Delegation lease (ADR 0171, D14): how long an inline reservation waits for
 * its subagent to attach. The default reuses the launch-to-attach window; the
 * cap bounds how long a crashed orchestrator can strand an objective, and a
 * re-send with the same operation id renews it for longer waits.
 */
export const DEFAULT_DELEGATION_LEASE_MS = LAUNCH_ATTACH_TTL_MS;
export const MIN_DELEGATION_LEASE_SECONDS = 60;
export const MAX_DELEGATION_LEASE_SECONDS = 1800;
// How long a request may sit in `launching` before expiry reclaims it. The window
// between `POST …/launching` and `POST …/launched` covers worktree preparation and
// opening the terminal, which on a cold, large repository with pre-launch commands
// can plausibly run for a few minutes — so this must be well above that, or a slow
// but healthy launch would be expired underneath itself. It must also be short
// enough that a runner killed mid-launch (the app bundle replaced under it, a
// reboot) does not strand the objective: while the row sits in `launching` it is
// still active, so every later Run click returns that same stranded row and every
// sibling objective on the mission is refused. Ten minutes is the compromise: a
// generous multiple of a realistic slow launch, and a bounded wait for the user.
const LAUNCH_START_TTL_MS = 10 * 60 * 1000;

/**
 * Keep the queue's planning state in lock-step with the execution request that
 * its dispatcher created. Queue entries are upstream planning state, but once
 * an entry points at a request this is the only place that can observe every
 * runner terminal transition. Keeping this small reconciliation here makes the
 * request update, mission event, and actionable queue state one transaction.
 *
 * A request that dies before the agent attaches (`failed`, `expired`,
 * `cleared`) is a *retryable* condition, not a human-actionable one: the entry
 * returns to `waiting` with `waiting_reason='retry_pending'`, releases its
 * request link, counts the attempt, and enqueues a dispatch tick. The planner
 * only converts that into `blocked('request_failed')` once the attempt ceiling
 * is reached. Before this, a runner that kept failing to attach parked the
 * entry in `blocked` on the first failure and the designed three attempts never
 * happened.
 */
async function reconcileLinkedRunQueueEntry({
  db,
  requestId,
  state,
  now,
  failureReason
}: {
  db: DatabaseClient;
  requestId: string;
  state: 'running' | 'retry';
  now: string;
  failureReason?: string | null;
}): Promise<void> {
  if (state === 'running') {
    await db.run(
      `UPDATE run_queue_entries
          SET state = 'running',
              blocked_reason = NULL,
              waiting_reason = NULL,
              waiting_on_objective_id = NULL,
              updated_at = ?,
              revision = revision + 1
        WHERE execution_request_id = ?
          AND deleted_at IS NULL
          AND state IN ('dispatched', 'running')`,
      [now, requestId]
    );
    return;
  }
  // Read first: the dispatch tick needs the entry's project/workspace, and the
  // UPDATE below clears the link this row is found by.
  const linked = await db.get<{ project_id: string; workspace_id: string }>(
    `SELECT project_id, workspace_id FROM run_queue_entries
      WHERE execution_request_id = ?
        AND deleted_at IS NULL
        AND state IN ('dispatched', 'running')`,
    [requestId]
  );
  if (!linked) return;
  await db.run(
    `UPDATE run_queue_entries
        SET state = 'waiting',
            waiting_reason = 'retry_pending',
            waiting_on_objective_id = NULL,
            blocked_reason = ?,
            execution_request_id = NULL,
            attempt_count = attempt_count + 1,
            updated_at = ?,
            revision = revision + 1
      WHERE execution_request_id = ?
        AND deleted_at IS NULL
        AND state IN ('dispatched', 'running')`,
    [
      `request_failed: ${(failureReason ?? 'Execution request failed.').slice(0, 380)}`,
      now,
      requestId
    ]
  );
  // Without this the retry waited for the 60 s sweep, which made a transient
  // runner failure look like a minute-long stall.
  await enqueueRunQueueDispatch(db, linked.project_id, linked.workspace_id);
}

export type ExecutionRequestSummary = {
  id: string;
  workspaceId: string;
  projectId: string;
  /**
   * Null only for a `local_target_mutation` capability call with no mission —
   * a Latch probe, a repository read, `doctor`. Every launch request has one.
   */
  missionId: string | null;
  missionDisplayId: string | null;
  objectiveId: string | null;
  objectiveTitle: string | null;
  objectiveState: string | null;
  executionTargetId: string | null;
  requestedAgent: string | null;
  requestedModel: string | null;
  requestedReasoningEffort: string | null;
  launchFlags: Record<string, unknown>;
  metadata: Record<string, unknown>;
  /**
   * Execution provider + viewer frozen at claim time, so a later settings change
   * cannot retroactively change what this run did. `null` for a request that was
   * claimed before snapshots existed, or not yet claimed — resolve normally then.
   */
  launchSession: LaunchSessionSnapshot | null;
  requestedSource: string;
  status: string;
  claimedByDeviceId: string | null;
  claimedByExecutionTargetId: string | null;
  claimExpiresAt: string | null;
  /** Lease of a `delegated` (inline) request; null for every runner launch. */
  delegationExpiresAt: string | null;
  launchedSessionId: string | null;
  resolvedWorkingDirectory: string | null;
  lastError: string | null;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
};

export type ClaimedExecutionRequest = ExecutionRequestSummary & {
  workingDirectory: string;
};

function parseJsonObject(raw: string): Record<string, unknown> {
  return asRecord(JSON.parse(raw) as unknown);
}

function rowToSummary(row: {
  id: string;
  background_probe_key?: string | null;
  workspace_id: string;
  project_id: string;
  mission_id: string | null;
  display_id: string | null;
  objective_id: string | null;
  title: string | null;
  state: string | null;
  execution_target_id: string | null;
  requested_agent: string | null;
  requested_model: string | null;
  requested_reasoning_effort: string | null;
  launch_flags_json: string;
  metadata_json: string;
  requested_source: string;
  status: string;
  claimed_by_device_id: string | null;
  claimed_by_execution_target_id: string | null;
  claim_expires_at: string | null;
  delegation_expires_at?: string | null;
  launched_session_id: string | null;
  resolved_working_directory: string | null;
  last_error: string | null;
  attempt_count: number;
  created_at: string;
  updated_at: string;
}): ExecutionRequestSummary {
  const metadata =
    row.background_probe_key === CLAUDE_WAKE ? {} : parseJsonObject(row.metadata_json);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    missionId: row.mission_id,
    missionDisplayId: row.display_id,
    objectiveId: row.objective_id,
    objectiveTitle: row.title,
    objectiveState: row.state,
    executionTargetId: row.execution_target_id,
    requestedAgent: row.requested_agent,
    requestedModel: row.requested_model,
    requestedReasoningEffort: row.requested_reasoning_effort,
    launchFlags: parseJsonObject(row.launch_flags_json),
    metadata,
    launchSession: launchSessionSnapshotFromMetadata(metadata),
    requestedSource: row.requested_source,
    status: row.status,
    claimedByDeviceId: row.claimed_by_device_id,
    claimedByExecutionTargetId: row.claimed_by_execution_target_id,
    claimExpiresAt: row.claim_expires_at,
    delegationExpiresAt: row.delegation_expires_at ?? null,
    launchedSessionId: row.launched_session_id,
    resolvedWorkingDirectory: row.resolved_working_directory,
    lastError: row.last_error,
    attemptCount: row.attempt_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * The one `execution_requests` summary read: every row joined to its mission
 * display id and objective title/state (LEFT JOIN, so a mission-less capability
 * call is still readable), mapped through `rowToSummary`. Callers own scoping:
 * `where` must be written against the `er` alias and include its own
 * `deleted_at` and workspace/mission guards. `db` may be a transaction.
 */
export async function selectExecutionRequestSummaries(
  db: Pick<DatabaseClient, 'all'>,
  {
    where,
    params,
    orderBy,
    limit
  }: {
    where: string;
    params: ReadonlyArray<string | number>;
    orderBy?: string;
    limit?: number;
  }
): Promise<ExecutionRequestSummary[]> {
  const orderClause = orderBy ? ` ORDER BY ${orderBy}` : '';
  const limitClause = limit === undefined ? '' : ' LIMIT ?';
  const rows = (await db.all(
    `SELECT er.*, t.display_id, o.title, o.state
       FROM execution_requests er
       LEFT JOIN missions t ON t.id = er.mission_id
       LEFT JOIN objectives o ON o.id = er.objective_id
       WHERE ${where}${orderClause}${limitClause}`,
    limit === undefined ? params : [...params, limit]
  )) as Array<Parameters<typeof rowToSummary>[0]>;
  return rows.map(rowToSummary);
}

type ExecutionRequestStateRow = {
  id: string;
  workspace_id: string;
  project_id: string;
  mission_id: string | null;
  objective_id: string | null;
  execution_target_id: string | null;
  status: string;
  revision: number;
  launch_flags_json: string;
  launched_session_id: string | null;
  background_probe_key: string | null;
};

type DelegationAwareRow = ExecutionRequestStateRow & { delegation_expires_at: string | null };

async function getExecutionRequestStateRow({
  ctx,
  requestId
}: {
  ctx: ServiceContext;
  requestId: string;
}): Promise<ExecutionRequestStateRow> {
  const row = (await ctx.db.get(
    `SELECT id, workspace_id, project_id, mission_id, objective_id, execution_target_id,
              status, revision, launch_flags_json, launched_session_id, background_probe_key
         FROM execution_requests
        WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`,
    [requestId, ctx.workspace.id]
  )) as ExecutionRequestStateRow | undefined;
  if (!row) {
    throw new ServiceError('Execution request not found', 'execution_request_not_found', 404);
  }
  return row;
}

async function appendExecutionRequestEvent({
  ctx,
  row,
  summary,
  payload
}: {
  ctx: ServiceContext;
  row: Pick<ExecutionRequestStateRow, 'id' | 'project_id' | 'mission_id' | 'objective_id'>;
  summary: string;
  payload?: Record<string, unknown>;
}): Promise<void> {
  // A mission event needs a mission. A `local_target_mutation` capability call
  // queued without one is tracked by `entity_changes` alone.
  if (row.mission_id === null || row.objective_id === null) return;
  await ctx.db.run(
    `INSERT INTO mission_events
         (id, workspace_id, project_id, mission_id, objective_id,
          type, phase, summary, payload_json, source, actor_workspace_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, 'status_change', 'execute', ?, ?, ?, ?, ?)`,
    [
      newId(),
      ctx.workspace.id,
      row.project_id,
      row.mission_id,
      row.objective_id,
      summary,
      JSON.stringify({ executionRequestId: row.id, ...(payload ?? {}) }),
      ctx.source,
      ctx.actorWorkspaceUserId,
      nowIso()
    ]
  );
}

/**
 * A delegation that ends without an attach (lease lapsed, cleared) frees its
 * objective: one still parked in `launching` with no other active request goes
 * back to `draft`, so it no longer holds the sibling lock or shows as active in
 * `capacity`, and can be launched again. Same reset the Run Queue dispatcher
 * applies to a wedged launch (`resetWedgedLaunchingObjective`).
 */
async function releaseDelegatedObjective({
  ctx,
  row,
  now
}: {
  ctx: ServiceContext;
  row: Pick<ExecutionRequestStateRow, 'project_id' | 'mission_id' | 'objective_id'>;
  now: string;
}): Promise<void> {
  if (row.objective_id === null) return;
  if (!(await resetWedgedLaunchingObjective(ctx.db, row.objective_id, now))) return;
  const objective = await ctx.db.get<{ revision: number }>(
    'SELECT revision FROM objectives WHERE id = ?',
    [row.objective_id]
  );
  await recordChange({
    ctx,
    entityType: 'objective',
    entityId: row.objective_id,
    operation: 'update',
    entityRevision: objective?.revision ?? 1,
    projectId: row.project_id,
    missionId: row.mission_id,
    objectiveId: row.objective_id,
    changedFields: ['state']
  });
}

/**
 * Record, as a mission event, the launch parameters a runner was actually handed
 * for a claimed request — the resolved pre-command and flags (see
 * `resolveClaimLaunchConfig`) plus the agent — so the exact params injected into a
 * launch are always auditable from the mission timeline, not merely inferred from
 * whatever the queue-time snapshot happened to hold. Emitted right after a claim
 * resolves the config; keep the call best-effort so it never fails a claim.
 */
export async function recordResolvedLaunchConfigEvent({
  ctx,
  request,
  launchConfig
}: {
  ctx: ServiceContext;
  request: Pick<
    ExecutionRequestSummary,
    'id' | 'projectId' | 'missionId' | 'objectiveId' | 'requestedAgent'
  >;
  launchConfig: { preCommand: string; flags: AgentLaunchFlagDto[] };
}): Promise<void> {
  const preCommand = launchConfig.preCommand.trim();
  const flagText = launchConfig.flags.map(formatAgentLaunchFlagText).filter(Boolean);
  const parts: string[] = [];
  if (preCommand) parts.push(`pre-command \`${preCommand}\``);
  if (flagText.length > 0) parts.push(`flags \`${flagText.join(' ')}\``);
  const agentLabel = request.requestedAgent?.trim() || 'agent';
  const summary =
    parts.length > 0
      ? `Launch parameters for ${agentLabel}: ${parts.join(', ')}.`
      : `Launch parameters for ${agentLabel}: no pre-command or flags.`;
  await appendExecutionRequestEvent({
    ctx,
    row: {
      id: request.id,
      project_id: request.projectId,
      mission_id: request.missionId,
      objective_id: request.objectiveId
    },
    summary,
    payload: {
      launchConfig: { preCommand: launchConfig.preCommand, flags: launchConfig.flags }
    }
  });
}

async function recordExecutionRequestUpdate({
  ctx,
  row,
  revision,
  changedFields
}: {
  ctx: ServiceContext;
  row: Pick<
    ExecutionRequestStateRow,
    'id' | 'project_id' | 'mission_id' | 'objective_id' | 'background_probe_key'
  >;
  revision: number;
  changedFields: string[];
}): Promise<void> {
  if (row.background_probe_key !== null) return;
  await recordChange({
    ctx,
    entityType: 'execution_request',
    entityId: row.id,
    operation: 'update',
    entityRevision: revision,
    projectId: row.project_id,
    missionId: row.mission_id,
    objectiveId: row.objective_id,
    changedFields
  });
}

function assertTransition({
  row,
  allowedFrom,
  to
}: {
  row: ExecutionRequestStateRow;
  allowedFrom: readonly string[];
  to: string;
}): void {
  if (!allowedFrom.includes(row.status)) {
    throw new ServiceError(
      `Cannot transition execution request ${row.id} from ${row.status} to ${to}`,
      'invalid_execution_request_transition',
      409
    );
  }
}

export async function getExecutionRequest({
  ctx,
  id
}: {
  ctx: ServiceContext;
  id: string;
}): Promise<ExecutionRequestSummary> {
  const [summary] = await selectExecutionRequestSummaries(ctx.db, {
    where: 'er.id = ? AND er.workspace_id = ? AND er.deleted_at IS NULL',
    params: [id, ctx.workspace.id]
  });
  if (!summary) {
    throw new ServiceError('Execution request not found', 'execution_request_not_found', 404);
  }
  return summary;
}

async function resolveWorkingDirectory({
  ctx,
  projectId,
  objectiveResourceKey = null,
  explicitWorkingDirectory,
  executionTargetId = null
}: {
  ctx: ServiceContext;
  projectId: string;
  objectiveResourceKey?: string | null;
  explicitWorkingDirectory?: string | null | undefined;
  executionTargetId?: string | null;
}): Promise<{ workingDirectory: string; resourceId: string | null }> {
  return resolveObjectiveWorkingDirectory({
    ctx,
    projectId,
    objectiveResourceKey,
    explicitWorkingDirectory,
    executionTargetId
  });
}

export async function createExecutionRequest({
  ctx,
  missionId,
  objectiveId,
  requestedAgent,
  requestedModel,
  requestedReasoningEffort,
  launchFlags = {},
  requestedSource,
  idempotencyKey,
  orchestrationId,
  workingDirectory,
  executionTargetId = null,
  metadata = {},
  eventSummary,
  eventPayload = {},
  delegationExpiresAt = null
}: {
  ctx: ServiceContext;
  missionId: string;
  objectiveId?: string | null;
  requestedAgent?: string | null;
  requestedModel?: string | null;
  requestedReasoningEffort?: string | null;
  launchFlags?: Record<string, unknown>;
  requestedSource: string;
  idempotencyKey?: string | null;
  orchestrationId?: string;
  workingDirectory?: string | null;
  executionTargetId?: string | null;
  metadata?: Record<string, unknown>;
  eventSummary?: string | null;
  eventPayload?: Record<string, unknown>;
  /**
   * Inline executor (ADR 0171): create the request as `delegated` with this
   * lease instead of `queued`. No runner ever claims it and no working
   * directory is resolved: the orchestrator runs it in its own environment.
   */
  delegationExpiresAt?: string | null;
}): Promise<ExecutionRequestSummary> {
  const mission = await resolveMissionId(ctx, missionId);
  type LaunchableObjectiveRow = {
    id: string;
    state: string;
    assigned_agent: string | null;
    model: string | null;
    reasoning_effort: string | null;
    resource_key: string | null;
  };
  const objective = objectiveId
    ? ((await ctx.db.get(
        `SELECT id, state, assigned_agent, model, reasoning_effort, resource_key
             FROM objectives WHERE id = ? AND mission_id = ?`,
        [objectiveId, mission.id]
      )) as LaunchableObjectiveRow | undefined)
    : ((await ctx.db.get(
        `SELECT id, state, assigned_agent, model, reasoning_effort, resource_key FROM objectives
           WHERE mission_id = ? AND state IN (${LAUNCHABLE_OBJECTIVE_STATES.map(() => '?').join(', ')})
           ORDER BY position ASC LIMIT 1`,
        [mission.id, ...LAUNCHABLE_OBJECTIVE_STATES]
      )) as LaunchableObjectiveRow | undefined);

  if (!objective) {
    throw new ServiceError(
      'No launchable objective found for mission',
      'no_launchable_objective',
      409
    );
  }
  if (!isObjectiveStateIn(objective.state, LAUNCHABLE_OBJECTIVE_STATES)) {
    throw new ServiceError(
      `Objective is not launchable from state: ${objective.state}`,
      'objective_not_launchable',
      409
    );
  }

  // The Run Queue dispatcher plans from a snapshot, so two queues holding the
  // same serial mission can both decide to dispatch before either write lands.
  // The planner's per-tick claims close that inside one tick; this closes it
  // across concurrent ticks, and makes the contract's "at most one dispatched
  // entry per serial mission" a database-enforced guarantee rather than a
  // planner convention. The dispatcher maps this to a retryable wait, so the
  // loser simply goes again once the sibling delivers.
  if (requestedSource === 'run_queue') {
    const conflicting = await findConflictingActiveSibling({
      ctx,
      missionId: mission.id,
      objectiveId: objective.id,
      allowParallelObjectives: await missionAllowsParallelObjectives({ ctx, missionId: mission.id })
    });
    if (conflicting) {
      throw new ServiceError(
        `Mission already has an active objective: ${conflicting.id}`,
        'objective_sibling_active',
        409
      );
    }
  }

  if (idempotencyKey) {
    const existing = (await ctx.db.get(
      `SELECT id FROM execution_requests
         WHERE workspace_id = ? AND idempotency_key = ? AND deleted_at IS NULL`,
      [ctx.workspace.id, idempotencyKey]
    )) as { id: string } | undefined;
    if (existing) return await getExecutionRequest({ ctx, id: existing.id });
  }

  // The objective row is the source of truth for the agent/model selection. When
  // the caller does not name an agent (e.g. auto-advance), fall back to what is
  // stored on the objective so execution never silently reverts to the hardcoded
  // runner default. An explicit agent still wins, but only carries an explicit
  // model/reasoning — it must not borrow the objective's model for a different agent.
  const useObjectiveDefaults = requestedAgent === undefined || requestedAgent === null;
  const resolvedAgent = requestedAgent ?? objective.assigned_agent ?? null;
  const resolvedModel = useObjectiveDefaults
    ? (requestedModel ?? objective.model ?? null)
    : (requestedModel ?? null);
  const resolvedReasoningEffort = useObjectiveDefaults
    ? (requestedReasoningEffort ?? objective.reasoning_effort ?? null)
    : (requestedReasoningEffort ?? null);

  const now = nowIso();
  const id = newId();
  const resolvedProjectId = await resolveProjectId(ctx, mission.projectId);
  const delegated = Boolean(delegationExpiresAt);
  const { workingDirectory: resolvedDirectory, resourceId } = delegated
    ? { workingDirectory: null, resourceId: null }
    : await resolveWorkingDirectory({
        ctx,
        projectId: resolvedProjectId,
        objectiveResourceKey: objective.resource_key,
        explicitWorkingDirectory: workingDirectory,
        executionTargetId
      });

  await ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    await txCtx.db.run(
      `INSERT INTO execution_requests
           (id, workspace_id, project_id, mission_id, objective_id, execution_target_id,
            requested_agent,
            requested_model, requested_reasoning_effort, launch_mode, launch_flags_json,
            requested_source, idempotency_key, status, requested_by_workspace_user_id,
            resolved_resource_id, resolved_working_directory, metadata_json,
            delegation_expires_at, orchestration_id, created_at, updated_at, revision)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'run', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        id,
        ctx.workspace.id,
        resolvedProjectId,
        mission.id,
        objective.id,
        executionTargetId,
        resolvedAgent,
        resolvedModel,
        resolvedReasoningEffort,
        JSON.stringify(launchFlags),
        requestedSource,
        idempotencyKey ?? null,
        delegated ? DELEGATED_EXECUTION_REQUEST_STATUS : 'queued',
        ctx.actorWorkspaceUserId,
        resourceId,
        resolvedDirectory,
        JSON.stringify(metadata),
        delegationExpiresAt,
        orchestrationId ?? null,
        now,
        now
      ]
    );

    await txCtx.db.run(
      `INSERT INTO mission_events
           (id, workspace_id, project_id, mission_id, objective_id,
            type, phase, summary, payload_json, source, actor_workspace_user_id, created_at)
         VALUES (?, ?, ?, ?, ?, 'execution_requested', 'execute', ?, ?, ?, ?, ?)`,
      [
        newId(),
        ctx.workspace.id,
        resolvedProjectId,
        mission.id,
        objective.id,
        eventSummary ?? `Delegated execution request for ${resolvedAgent ?? 'default agent'}.`,
        JSON.stringify({ executionRequestId: id, requestedSource, ...eventPayload }),
        ctx.source,
        ctx.actorWorkspaceUserId,
        now
      ]
    );

    await recordChange({
      ctx: txCtx,
      entityType: 'execution_request',
      entityId: id,
      operation: 'insert',
      entityRevision: 1,
      projectId: resolvedProjectId,
      missionId: mission.id,
      objectiveId: objective.id
    });
  });
  return await getExecutionRequest({ ctx, id });
}

export async function listExecutionRequests({
  ctx,
  projectId,
  includeInactive = false,
  limit = 50
}: {
  ctx: ServiceContext;
  projectId?: string | null;
  includeInactive?: boolean;
  limit?: number;
}): Promise<ExecutionRequestSummary[]> {
  const conditions = [
    'er.workspace_id = ?',
    'er.deleted_at IS NULL',
    'er.background_probe_key IS NULL'
  ];
  const params: Array<string | number> = [ctx.workspace.id];
  if (!includeInactive) {
    conditions.push(
      `er.status IN (${ACTIVE_EXECUTION_REQUEST_STATUSES.map(() => '?').join(', ')})`
    );
    params.push(...ACTIVE_EXECUTION_REQUEST_STATUSES);
  }
  if (projectId) {
    conditions.push('er.project_id = ?');
    params.push(await resolveProjectId(ctx, projectId));
  }
  return await selectExecutionRequestSummaries(ctx.db, {
    where: conditions.join(' AND '),
    params,
    orderBy: 'er.created_at ASC',
    limit
  });
}

export async function claimNextExecutionRequest({
  ctx,
  projectId,
  claimTtlMs = CLAIM_TTL_MS,
  clientDevice,
  runner
}: {
  ctx: ServiceContext;
  projectId?: string | null;
  claimTtlMs?: number;
  clientDevice?: ClientDeviceIdentity | null;
  runner?: RunnerRegistrationInput | null;
}): Promise<ClaimedExecutionRequest | null> {
  await expireStaleExecutionRequests({ ctx });
  const runnerInput = runner ?? {};
  const claimCtx: ServiceContext = {
    ...ctx,
    clientDevice: clientDevice ?? ctx.clientDevice ?? null
  };
  // Resolve which already-declared target this runner serves — its own machine,
  // or the host target an adopting container was explicitly pointed at. Never
  // creates a target (contract v40).
  const target = await resolveRunnerTarget({ ctx: claimCtx, input: runnerInput });
  // Publish the runner heartbeat before looking for queue entries, including
  // on the first poll or when the queue is empty.
  const runnerInstanceId = runnerInput.runnerInstanceId?.trim();
  const registration = runnerInstanceId
    ? await recordRunnerHeartbeat({
        ctx: claimCtx,
        executionTargetId: target.executionTargetId,
        runnerInstanceId,
        relation: target.relation,
        label: runnerInput.label,
        runnerVersion: runnerInput.runnerVersion,
        capabilities: runnerInput.capabilities,
        supportedAgents: runnerInput.supportedAgents
      })
    : null;
  const conditions = [
    'er.workspace_id = ?',
    "er.status = 'queued'",
    'er.deleted_at IS NULL',
    'o.deleted_at IS NULL',
    `(er.requested_source = ? OR o.state IN (${LAUNCHABLE_OBJECTIVE_STATES.map(() => '?').join(', ')}))`,
    '(er.execution_target_id IS NULL OR er.execution_target_id = ?)',
    `(er.background_probe_key IS NULL OR
      (er.background_probe_key = ? AND er.created_at >= ?) OR
      (er.background_probe_key = ? AND er.created_at >= ?) OR er.created_at >= ?)`
  ];
  const params: string[] = [
    ctx.workspace.id,
    LOCAL_TARGET_MUTATION_REQUESTED_SOURCE,
    ...LAUNCHABLE_OBJECTIVE_STATES,
    target.executionTargetId,
    PROJECT_RESOURCE_READ_JOB_KEY,
    new Date(Date.now() - PROJECT_RESOURCE_READ_TIMEOUT_MS).toISOString(),
    PROJECT_RESOURCE_WRITE_JOB_KEY,
    new Date(Date.now() - PROJECT_RESOURCE_WRITE_TIMEOUT_MS).toISOString(),
    new Date(Date.now() - TERMINAL_PROBE_TIMEOUT_MS).toISOString()
  ];
  const capability = localTargetMutationCapabilitySql(ctx.db.dialect);
  const requester = ctx.actorWorkspaceUserId;
  const isOwnNativeRunner =
    requester !== null && registration?.relation === 'native' && target.matchesActingDevice;
  if (isOwnNativeRunner) {
    conditions.push(`(COALESCE(${capability}, '') <> ? OR
      (er.requested_by_workspace_user_id = ? AND EXISTS (
        SELECT 1 FROM execution_targets owner_target
         WHERE owner_target.id = er.execution_target_id
           AND owner_target.workspace_id = er.workspace_id
           AND owner_target.owner_workspace_user_id = er.requested_by_workspace_user_id
           AND owner_target.status = 'active' AND owner_target.deleted_at IS NULL
      )))`);
    params.push(READ_LATCH_HOST_IDENTITY, requester);
  } else {
    conditions.push(`COALESCE(${capability}, '') <> ?`);
    params.push(READ_LATCH_HOST_IDENTITY);
  }
  if (isOwnNativeRunner && runnerInput.capabilities?.[PROJECT_RESOURCE_READ_CAPABILITY] === true) {
    conditions.push(`(COALESCE(${capability}, '') <> ? OR EXISTS (
      SELECT 1 FROM execution_targets owner_target
       WHERE owner_target.id = er.execution_target_id
         AND owner_target.workspace_id = er.workspace_id
         AND owner_target.owner_workspace_user_id = ?
    ))`);
    params.push(READ_PROJECT_RESOURCE, requester);
  } else {
    conditions.push(`COALESCE(${capability}, '') <> ?`);
    params.push(READ_PROJECT_RESOURCE);
  }
  if (runnerInput.capabilities?.wakeLatch !== true)
    conditions.push(
      `(COALESCE(${capability}, '') <> 'wakeClaudeCloud' OR COALESCE(${localTargetMutationOperationSql(ctx.db.dialect)}, '') <> 'latch')`
    );
  if (
    isOwnNativeRunner &&
    runnerInput.capabilities?.[CLAUDE_WAKE] === true &&
    !claudeWakeDisabled()
  ) {
    conditions.push(`(COALESCE(${capability}, '') <> ? OR
      (er.requested_by_workspace_user_id = ? AND EXISTS (
        SELECT 1 FROM execution_targets owner_target
         JOIN devices mac ON mac.id = owner_target.device_id AND mac.workspace_id = er.workspace_id
         JOIN workspace_user_execution_targets a ON a.execution_target_id = owner_target.id
           AND a.workspace_id = er.workspace_id AND a.workspace_user_id = owner_target.owner_workspace_user_id
           AND a.access_status = 'active' AND a.deleted_at IS NULL
         WHERE owner_target.id = er.execution_target_id
           AND owner_target.workspace_id = er.workspace_id
           AND owner_target.owner_workspace_user_id = er.requested_by_workspace_user_id
           AND owner_target.status = 'active' AND owner_target.deleted_at IS NULL
           AND mac.platform = 'darwin' AND mac.status = 'active' AND mac.deleted_at IS NULL
      )))`);
    params.push(CLAUDE_WAKE, requester);
  } else {
    conditions.push(`COALESCE(${capability}, '') <> ?`);
    params.push(CLAUDE_WAKE);
  }
  // Writes: only the target owner's own native runner that advertises them (ADR 0117).
  if (
    isOwnNativeRunner &&
    runnerInput.capabilities?.[PROJECT_RESOURCE_READ_CAPABILITY] === true &&
    runnerInput.capabilities?.[PROJECT_RESOURCE_WRITE_CAPABILITY] === true
  ) {
    conditions.push(`(COALESCE(${capability}, '') <> ? OR EXISTS (
      SELECT 1 FROM execution_targets owner_target
       WHERE owner_target.id = er.execution_target_id
         AND owner_target.workspace_id = er.workspace_id
         AND owner_target.owner_workspace_user_id = ?
    ))`);
    params.push(WRITE_PROJECT_RESOURCE, requester);
  } else {
    conditions.push(`COALESCE(${capability}, '') <> ?`);
    params.push(WRITE_PROJECT_RESOURCE);
  }
  // Fetch, pull and push only reach a runner that also advertises sync (ADR 0118):
  // an older write-capable runner never claims an operation it does not know.
  if (runnerInput.capabilities?.[PROJECT_RESOURCE_SYNC_CAPABILITY] !== true) {
    const operation = localTargetMutationOperationSql(ctx.db.dialect);
    conditions.push(`(COALESCE(${capability}, '') <> ? OR
      COALESCE(${operation}, '') NOT IN (${PROJECT_RESOURCE_SYNC_OPERATIONS.map(() => '?').join(', ')}))`);
    params.push(WRITE_PROJECT_RESOURCE, ...PROJECT_RESOURCE_SYNC_OPERATIONS);
  }
  // Branch and worktree changes only reach a runner that advertises them (ADR 0119).
  if (runnerInput.capabilities?.[PROJECT_RESOURCE_BRANCH_CAPABILITY] !== true) {
    const operation = localTargetMutationOperationSql(ctx.db.dialect);
    conditions.push(`(COALESCE(${capability}, '') <> ? OR
      COALESCE(${operation}, '') NOT IN (${PROJECT_RESOURCE_BRANCH_OPERATIONS.map(() => '?').join(', ')}))`);
    params.push(WRITE_PROJECT_RESOURCE, ...PROJECT_RESOURCE_BRANCH_OPERATIONS);
  }
  // Conflict resolution only reaches a runner that advertises it (ADR 0120).
  if (runnerInput.capabilities?.[PROJECT_RESOURCE_CONFLICT_CAPABILITY] !== true) {
    const operation = localTargetMutationOperationSql(ctx.db.dialect);
    conditions.push(`(COALESCE(${capability}, '') <> ? OR
      COALESCE(${operation}, '') NOT IN (${PROJECT_RESOURCE_CONFLICT_OPERATIONS.map(() => '?').join(', ')}))`);
    params.push(WRITE_PROJECT_RESOURCE, ...PROJECT_RESOURCE_CONFLICT_OPERATIONS);
  }
  if (projectId) {
    conditions.push('er.project_id = ?');
    params.push(await resolveProjectId(ctx, projectId));
  }

  return await ctx.db.transaction(async (tx): Promise<ClaimedExecutionRequest | null> => {
    const txCtx = { ...ctx, db: tx };
    const candidate = (await txCtx.db.get(
      `SELECT er.id, er.workspace_id, er.project_id, er.mission_id, er.objective_id,
                er.execution_target_id, er.status, er.revision, er.launch_flags_json,
                er.launched_session_id, er.resolved_working_directory, er.metadata_json,
                er.background_probe_key, er.requested_by_workspace_user_id,
                o.resource_key
           FROM execution_requests er
           LEFT JOIN objectives o ON o.id = er.objective_id
          WHERE ${conditions.join(' AND ')}
          ORDER BY er.created_at ASC
          LIMIT 1`,
      params
    )) as
      | (ExecutionRequestStateRow & {
          resolved_working_directory: string | null;
          metadata_json: string;
          resource_key: string | null;
          requested_by_workspace_user_id: string | null;
        })
      | undefined;

    if (!candidate) return null;

    let workingDirectory: string;
    let resourceId: string | null;
    try {
      const mutation = parseLocalTargetMutation(candidate.metadata_json);
      if (mutation?.capability === CLAUDE_WAKE) {
        if (!(await allowsClaudeWakeClaim(txCtx, candidate, mutation.input))) {
          await markExecutionFailed({
            ctx: txCtx,
            requestId: candidate.id,
            error: 'Claude wake is unavailable.'
          });
          return null;
        }
        workingDirectory = '';
        resourceId = null;
      } else if (
        mutation?.capability === READ_PROJECT_RESOURCE ||
        mutation?.capability === WRITE_PROJECT_RESOURCE
      ) {
        const source = await resolveProjectResourceReadSource({
          ctx: txCtx,
          projectId: candidate.project_id,
          source: mutation.input as ProjectResourceReadSource,
          // Queue admission already checked the requester's token scope. Claim
          // rechecks the requester's live role and source, using the runner only
          // to verify that this is the target that can perform the operation.
          actor: { actorWorkspaceUserId: candidate.requested_by_workspace_user_id },
          access: mutation.capability === WRITE_PROJECT_RESOURCE ? 'write' : 'read'
        });
        if (!source || mutation.input.executionTargetId !== target.executionTargetId) {
          await markExecutionFailed({
            ctx: txCtx,
            requestId: candidate.id,
            error: 'The project resource source is no longer available.'
          });
          return null;
        }
        ({ repoPath: workingDirectory, resourceId } = source);
      } else {
        ({ workingDirectory, resourceId } = await resolveWorkingDirectory({
          ctx: txCtx,
          projectId: candidate.project_id,
          // A mission-less capability call names its resource in the queued
          // metadata (a repository read of `mobile` must not resolve `primary`).
          objectiveResourceKey: candidate.resource_key ?? mutation?.resourceKey,
          explicitWorkingDirectory: candidate.resolved_working_directory,
          executionTargetId: candidate.execution_target_id ?? target.executionTargetId
        }));
      }
    } catch (error) {
      if (
        error instanceof ServiceError &&
        (error.code === 'primary_resource_not_connected' ||
          error.code === 'objective_resource_not_connected' ||
          error.code === 'working_directory_missing')
      ) {
        await markExecutionFailed({ ctx: txCtx, requestId: candidate.id, error: error.message });
        return null;
      }
      throw error;
    }

    const now = nowIso();
    const expires = new Date(Date.now() + claimTtlMs).toISOString();
    const revision = candidate.revision + 1;

    // Freeze the execution provider and viewer this run will use. Resolving here
    // rather than at spawn time means a settings change made while the agent is
    // running can never retroactively change what the run did — and the mission
    // panel can report the provider for a historical run truthfully. Best-effort:
    // an unreadable preference must never fail a claim, it just leaves the
    // snapshot absent, which callers treat as "resolve normally" (direct).
    let metadataJson = candidate.metadata_json;
    if (candidate.background_probe_key === null) {
      try {
        const session = await resolveLaunchSessionForExecutionTarget({
          ctx: txCtx,
          executionTargetId: candidate.execution_target_id ?? target.executionTargetId
        });
        metadataJson = JSON.stringify({
          ...parseJsonObject(candidate.metadata_json),
          [LAUNCH_SESSION_METADATA_KEY]: toLaunchSessionSnapshot(session, now)
        });
      } catch {
        // Keep the request's existing metadata; the launch resolves direct.
      }
    }

    const updated = await txCtx.db.run(
      `UPDATE execution_requests
            SET status = 'claimed',
                metadata_json = ?,
                claimed_by_device_id = ?,
                claimed_by_execution_target_id = ?,
                claimed_by_runner_registration_id = ?,
                claimed_at = ?,
                claim_expires_at = ?,
                resolved_resource_id = COALESCE(resolved_resource_id, ?),
                resolved_working_directory = ?,
                attempt_count = attempt_count + 1,
                updated_at = ?,
                revision = ?
          WHERE id = ? AND status = 'queued' AND revision = ?`,
      [
        metadataJson,
        target.deviceId,
        target.executionTargetId,
        registration?.id ?? null,
        now,
        expires,
        resourceId,
        workingDirectory,
        now,
        revision,
        candidate.id,
        candidate.revision
      ]
    );

    if (updated.changes === 0) return null;

    await recordExecutionRequestUpdate({
      ctx: txCtx,
      row: candidate,
      revision,
      changedFields: [
        'status',
        ...(metadataJson === candidate.metadata_json ? [] : (['metadata_json'] as const)),
        'claimed_by_device_id',
        'claimed_by_execution_target_id',
        ...(registration ? (['claimed_by_runner_registration_id'] as const) : []),
        'claimed_at',
        'claim_expires_at',
        'resolved_working_directory',
        ...(resourceId ? (['resolved_resource_id'] as const) : [])
      ]
    });
    await appendExecutionRequestEvent({
      ctx: txCtx,
      row: candidate,
      summary: 'Runner claimed execution request.'
    });

    const claimed = await getExecutionRequest({ ctx: txCtx, id: candidate.id });
    return {
      ...claimed,
      ...(candidate.background_probe_key === CLAUDE_WAKE
        ? { metadata: parseJsonObject(metadataJson) }
        : {}),
      workingDirectory
    };
  });
}

export async function markExecutionLaunching({
  ctx,
  requestId
}: {
  ctx: ServiceContext;
  requestId: string;
}): Promise<ExecutionRequestSummary> {
  return await ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const row = await getExecutionRequestStateRow({ ctx: txCtx, requestId });
    assertTransition({ row, allowedFrom: ['claimed'], to: 'launching' });
    if (row.background_probe_key === CLAUDE_WAKE) {
      const job = await tx.get<{ metadata_json: string }>(
        `SELECT er.metadata_json FROM execution_requests er
        JOIN execution_target_runner_registrations reg ON reg.id=er.claimed_by_runner_registration_id
          AND reg.workspace_id=er.workspace_id AND reg.execution_target_id=er.execution_target_id
          AND reg.relation='native' AND reg.deleted_at IS NULL
        WHERE er.id=? AND er.requested_by_workspace_user_id=?`,
        [row.id, ctx.actorWorkspaceUserId]
      );
      const mutation = parseLocalTargetMutation(job?.metadata_json ?? '{}');
      if (
        mutation?.input.operation !== 'latch' ||
        (await findActingDeviceExecutionTargetId({ ctx: txCtx })) !== row.execution_target_id ||
        !(await allowsClaudeWakeClaim(txCtx, row, mutation.input))
      )
        throw new ServiceError('Alert binding expired', 'execution_request_conflict', 409);
    }
    const now = nowIso();
    const revision = row.revision + 1;
    const updated = await txCtx.db.run(
      `UPDATE execution_requests
            SET status = 'launching',
                launch_started_at = ?,
                updated_at = ?,
                revision = ?
          WHERE id = ? AND status = 'claimed' AND revision = ?`,
      [now, now, revision, requestId, row.revision]
    );
    if (updated.changes === 0) {
      throw new ServiceError(
        'Execution request changed while marking launch started',
        'execution_request_conflict',
        409
      );
    }
    await recordExecutionRequestUpdate({
      ctx: txCtx,
      row,
      revision,
      changedFields: ['status', 'launch_started_at']
    });
    await appendExecutionRequestEvent({
      ctx: txCtx,
      row,
      summary: 'Runner started launching execution request.'
    });
    return await getExecutionRequest({ ctx: txCtx, id: requestId });
  });
}

export async function markExecutionLaunched({
  ctx,
  requestId,
  providerSession
}: {
  ctx: ServiceContext;
  requestId: string;
  providerSession?: ExecutionProviderSession | null;
}): Promise<ExecutionRequestSummary> {
  return await ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const row = await getExecutionRequestStateRow({ ctx: txCtx, requestId });
    if (row.status === 'expired') {
      // A launch slower than the launch TTL is expired underneath itself: the runner
      // is alive and did open the agent, but the row moved to `expired` while it was
      // still working. Reporting `launched` then arrives against a terminal row. That
      // is not a runner error — treat it as tolerated and record why, rather than
      // raising a 409 the runner would turn into a spurious launch failure. The row
      // is deliberately left `expired` (never re-launched, never re-queued): the
      // objective is launchable again, and the agent that did start attaches through
      // the session link, which already skips terminal requests.
      const expiredFromLaunching = (await txCtx.db.get(
        `SELECT launch_started_at, launch_completed_at
           FROM execution_requests
          WHERE id = ? AND deleted_at IS NULL`,
        [requestId]
      )) as { launch_started_at: string | null; launch_completed_at: string | null } | undefined;
      if (expiredFromLaunching?.launch_started_at && !expiredFromLaunching.launch_completed_at) {
        await appendExecutionRequestEvent({
          ctx: txCtx,
          row,
          summary: 'Runner reported a completed launch after the request had already expired.'
        });
        return await getExecutionRequest({ ctx: txCtx, id: requestId });
      }
    }
    assertTransition({ row, allowedFrom: ['launching'], to: 'launched' });
    const now = nowIso();
    const revision = row.revision + 1;

    let metadataJson: string | null = null;
    const changedFields: string[] = ['status', 'launch_completed_at'];
    if (providerSession) {
      const existing = (await txCtx.db.get<{ metadata_json: string }>(
        `SELECT metadata_json FROM execution_requests WHERE id = ? AND deleted_at IS NULL`,
        [requestId]
      )) as { metadata_json: string } | undefined;
      metadataJson = mergeProviderSessionIntoMetadata({
        metadataJson: existing?.metadata_json,
        providerSession
      });
      changedFields.push('metadata_json');
    }

    const updated = metadataJson
      ? await txCtx.db.run(
          `UPDATE execution_requests
                SET status = 'launched',
                    launch_completed_at = ?,
                    metadata_json = ?,
                    updated_at = ?,
                    revision = ?
              WHERE id = ? AND status = 'launching' AND revision = ?`,
          [now, metadataJson, now, revision, requestId, row.revision]
        )
      : await txCtx.db.run(
          `UPDATE execution_requests
                SET status = 'launched',
                    launch_completed_at = ?,
                    updated_at = ?,
                    revision = ?
              WHERE id = ? AND status = 'launching' AND revision = ?`,
          [now, now, revision, requestId, row.revision]
        );
    if (updated.changes === 0) {
      throw new ServiceError(
        'Execution request changed while marking launch complete',
        'execution_request_conflict',
        409
      );
    }
    await recordExecutionRequestUpdate({
      ctx: txCtx,
      row,
      revision,
      changedFields
    });
    await appendExecutionRequestEvent({
      ctx: txCtx,
      row,
      summary: providerSession
        ? `Runner opened the agent launch command (Latch session ${providerSession.providerSessionId}).`
        : 'Runner opened the agent launch command.',
      ...(providerSession
        ? {
            payload: {
              providerSession: {
                provider: providerSession.provider,
                providerSessionId: providerSession.providerSessionId,
                lastObservedState: providerSession.lastObservedState
              }
            }
          }
        : {})
    });
    await reconcileLinkedRunQueueEntry({
      db: txCtx.db,
      requestId,
      state: 'running',
      now
    });
    return await getExecutionRequest({ ctx: txCtx, id: requestId });
  });
}

export async function markExecutionFailed({
  ctx,
  requestId,
  error
}: {
  ctx: ServiceContext;
  requestId: string;
  error: string;
}): Promise<ExecutionRequestSummary> {
  return await ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const row = await getExecutionRequestStateRow({ ctx: txCtx, requestId });
    assertTransition({ row, allowedFrom: ['queued', 'claimed', 'launching'], to: 'failed' });
    const now = nowIso();
    const revision = row.revision + 1;
    const updated = await txCtx.db.run(
      `UPDATE execution_requests
            SET status = 'failed',
                last_error = ?,
                launch_completed_at = ?,
                updated_at = ?,
                revision = ?
          WHERE id = ? AND status = ? AND revision = ?`,
      [error, now, now, revision, requestId, row.status, row.revision]
    );
    if (updated.changes === 0) {
      throw new ServiceError(
        'Execution request changed while marking launch failed',
        'execution_request_conflict',
        409
      );
    }
    await recordExecutionRequestUpdate({
      ctx: txCtx,
      row,
      revision,
      changedFields: ['status', 'last_error', 'launch_completed_at']
    });
    await appendExecutionRequestEvent({
      ctx: txCtx,
      row,
      summary: `Agent run failed: ${error}`,
      payload: { error }
    });
    // A failed launch strands the mission with nobody working it. The error text
    // stays in the mission event and never in the durable notification payload.
    // A mission-less capability call has nothing to strand and nobody to notify.
    if (row.mission_id !== null) {
      const thread = await tx.get<{ orchestration_id: string | null }>(
        'SELECT orchestration_id FROM execution_requests WHERE id = ? AND workspace_id = ?',
        [requestId, ctx.workspace.id]
      );
      if (thread?.orchestration_id)
        await enqueueClaudeWake(
          tx,
          ctx.workspace.id,
          thread.orchestration_id,
          requestId,
          'completion',
          now,
          requestId
        );
      await emitNotification({
        db: txCtx.db,
        workspaceId: ctx.workspace.id,
        missionId: row.mission_id,
        type: 'mission_failed',
        objectiveId: row.objective_id,
        now
      });
    }
    await reconcileLinkedRunQueueEntry({
      db: txCtx.db,
      requestId,
      state: 'retry',
      now,
      failureReason: error
    });
    return await getExecutionRequest({ ctx: txCtx, id: requestId });
  });
}

export async function clearExecutionRequests({
  ctx,
  objectiveId,
  projectId,
  now = nowIso(),
  emitEvents = true,
  eventSummary = 'Cleared execution request.',
  includeLaunched = false
}: {
  ctx: ServiceContext;
  objectiveId?: string | null;
  projectId?: string | null;
  now?: string;
  emitEvents?: boolean;
  eventSummary?: string;
  /** A force-disconnect must also release a request whose runner already launched. */
  includeLaunched?: boolean;
}): Promise<{ cleared: number }> {
  return await ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const clearableStatuses = includeLaunched
      ? [...ACTIVE_EXECUTION_REQUEST_STATUSES, 'launched']
      : ACTIVE_EXECUTION_REQUEST_STATUSES;
    const conditions = [
      `workspace_id = ?`,
      `deleted_at IS NULL`,
      `status IN (${clearableStatuses.map(() => '?').join(', ')})`
    ];
    const params: Array<string> = [ctx.workspace.id, ...clearableStatuses];
    if (objectiveId) {
      // `ovld runner clear coo:756.k7xm` passes a display id; comparing it to the
      // UUID column would report "cleared 0" instead of clearing the queue. A
      // UUID is used as-is: the query is already workspace-scoped, and callers
      // that sweep every workspace (clearRunnerRequests, dequeueObjective) rely
      // on a foreign objective matching nothing rather than raising not-found.
      const parsed = parseObjectiveRef(objectiveId);
      conditions.push('objective_id = ?');
      params.push(
        parsed.kind === 'uuid'
          ? parsed.id
          : (await resolveObjectiveRef({ ctx: txCtx, ref: objectiveId })).id
      );
    }
    if (projectId) {
      conditions.push('project_id = ?');
      params.push(await resolveProjectId(txCtx, projectId));
    }
    const rows = (await txCtx.db.all(
      `SELECT id, workspace_id, project_id, mission_id, objective_id, execution_target_id,
                status, revision, launch_flags_json, launched_session_id, background_probe_key
           FROM execution_requests
          WHERE ${conditions.join(' AND ')}`,
      params
    )) as ExecutionRequestStateRow[];
    for (const row of rows) {
      const revision = row.revision + 1;
      await txCtx.db.run(
        `UPDATE execution_requests
              SET status = 'cleared',
                  updated_at = ?,
                  revision = ?
            WHERE id = ? AND status = ? AND revision = ?`,
        [now, revision, row.id, row.status, row.revision]
      );
      await recordExecutionRequestUpdate({
        ctx: txCtx,
        row,
        revision,
        changedFields: ['status']
      });
      if (emitEvents) {
        await appendExecutionRequestEvent({
          ctx: txCtx,
          row,
          summary: eventSummary
        });
      }
      await reconcileLinkedRunQueueEntry({
        db: txCtx.db,
        requestId: row.id,
        state: 'retry',
        now,
        failureReason: 'Execution request cleared before the agent attached.'
      });
      if (row.status === DELEGATED_EXECUTION_REQUEST_STATUS) {
        await releaseDelegatedObjective({ ctx: txCtx, row, now });
      }
    }
    return { cleared: rows.length };
  });
}

export async function expireStaleExecutionRequests({
  ctx,
  now = nowIso(),
  launchAttachTtlMs = LAUNCH_ATTACH_TTL_MS,
  launchStartTtlMs = LAUNCH_START_TTL_MS
}: {
  ctx: ServiceContext;
  now?: string;
  launchAttachTtlMs?: number;
  launchStartTtlMs?: number;
}): Promise<{ expired: number }> {
  return await ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const nowMs = Date.parse(now);
    const baseMs = Number.isNaN(nowMs) ? Date.now() : nowMs;
    const attachCutoff = new Date(baseMs - launchAttachTtlMs).toISOString();
    const launchCutoff = new Date(baseMs - launchStartTtlMs).toISOString();
    // LEFT JOIN so a mission-less capability call is swept too. Its terminal
    // success status *is* `launched`, so it is excluded from the launched-but-
    // never-attached branch — there is no agent to attach — while the abandoned
    // `claimed` / `launching` cases still expire and free the waiter.
    const rows = (await txCtx.db.all(
      `SELECT er.id, er.workspace_id, er.project_id, er.mission_id, er.objective_id,
                er.execution_target_id, er.status, er.revision, er.launch_flags_json,
                er.launched_session_id, er.background_probe_key
           FROM execution_requests er
           LEFT JOIN objectives o ON o.id = er.objective_id
          WHERE er.workspace_id = ?
            AND er.deleted_at IS NULL
            AND (
              (er.status = 'claimed' AND er.claim_expires_at IS NOT NULL AND er.claim_expires_at < ?)
              OR
              (er.status = 'delegated'
                AND er.delegation_expires_at IS NOT NULL AND er.delegation_expires_at < ?)
              OR
              (er.requested_source <> ?
                AND er.status = 'launched' AND er.launched_session_id IS NULL
                AND er.launch_completed_at IS NOT NULL AND er.launch_completed_at < ?
                AND o.state IN (${LAUNCHABLE_OBJECTIVE_STATES.map(() => '?').join(', ')}))
              OR
              (er.status = 'launching'
                AND er.launch_started_at IS NOT NULL AND er.launch_started_at < ?
                AND (er.requested_source = ?
                     OR o.state IN (${LAUNCHABLE_OBJECTIVE_STATES.map(() => '?').join(', ')})))
            )`,
      [
        ctx.workspace.id,
        now,
        now,
        LOCAL_TARGET_MUTATION_REQUESTED_SOURCE,
        attachCutoff,
        ...LAUNCHABLE_OBJECTIVE_STATES,
        launchCutoff,
        LOCAL_TARGET_MUTATION_REQUESTED_SOURCE,
        ...LAUNCHABLE_OBJECTIVE_STATES
      ]
    )) as ExecutionRequestStateRow[];

    for (const row of rows) {
      const revision = row.revision + 1;
      const message =
        row.status === 'claimed'
          ? 'Execution request expired before launch started.'
          : row.status === DELEGATED_EXECUTION_REQUEST_STATUS
            ? 'Delegation lease expired before the agent attached.'
            : row.status === 'launching'
              ? 'Execution request expired before the runner reported a completed launch.'
              : 'Execution request expired before the launched agent attached.';
      await txCtx.db.run(
        `UPDATE execution_requests
              SET status = 'expired',
                  last_error = ?,
                  updated_at = ?,
                  revision = ?
            WHERE id = ? AND status = ? AND revision = ?`,
        [message, now, revision, row.id, row.status, row.revision]
      );
      await recordExecutionRequestUpdate({
        ctx: txCtx,
        row,
        revision,
        changedFields: ['status', 'last_error']
      });
      await appendExecutionRequestEvent({
        ctx: txCtx,
        row,
        summary: message
      });
      await reconcileLinkedRunQueueEntry({
        db: txCtx.db,
        requestId: row.id,
        state: 'retry',
        now,
        failureReason: message
      });
      // A lapsed delegation is never requeued: no runner could claim it. Free
      // the objective so the orchestrator (or a person) can launch it again.
      if (row.status === DELEGATED_EXECUTION_REQUEST_STATUS) {
        await releaseDelegatedObjective({ ctx: txCtx, row, now });
      }
      // An answer job a runner claimed and never completed may have been sent:
      // close its delivery record as unconfirmed instead of leaving it "sending".
      const stored = (await txCtx.db.get(
        `SELECT metadata_json FROM execution_requests WHERE id = ? AND requested_source = ?`,
        [row.id, LOCAL_TARGET_MUTATION_REQUESTED_SOURCE]
      )) as { metadata_json: string | null } | undefined;
      if (stored) {
        await recordAnswerDeliveryForTerminalRequest({
          ctx: txCtx,
          metadataJson: stored.metadata_json,
          status: 'expired',
          executionRequestId: row.id
        });
      }
    }

    return { expired: rows.length };
  });
}

export async function linkExecutionRequestToSession({
  ctx,
  missionId,
  objectiveId,
  sessionId,
  executionRequestId
}: {
  ctx: ServiceContext;
  missionId: string;
  objectiveId: string;
  sessionId: string;
  executionRequestId?: string | null;
}): Promise<ExecutionRequestSummary | null> {
  return await ctx.db.transaction(async tx => {
    const txCtx = { ...ctx, db: tx };
    const row = executionRequestId
      ? ((await txCtx.db.get(
          `SELECT id, workspace_id, project_id, mission_id, objective_id, execution_target_id,
                    status, revision, launch_flags_json, launched_session_id, background_probe_key,
                    delegation_expires_at
               FROM execution_requests
              WHERE id = ?
                AND workspace_id = ?
                AND mission_id = ?
                AND objective_id = ?
                AND deleted_at IS NULL`,
          [executionRequestId, ctx.workspace.id, missionId, objectiveId]
        )) as DelegationAwareRow | undefined)
      : ((await txCtx.db.get(
          `SELECT id, workspace_id, project_id, mission_id, objective_id, execution_target_id,
                    status, revision, launch_flags_json, launched_session_id, background_probe_key,
                    delegation_expires_at
               FROM execution_requests er
              WHERE workspace_id = ?
                AND mission_id = ?
                AND objective_id = ?
                AND ${launchRequestSql('er')}
                AND status IN ('launching', 'launched', 'delegated')
                AND launched_session_id IS NULL
                AND deleted_at IS NULL
              ORDER BY updated_at DESC, created_at DESC
              LIMIT 1`,
          [ctx.workspace.id, missionId, objectiveId]
        )) as DelegationAwareRow | undefined);

    if (!row) {
      if (executionRequestId) {
        throw new ServiceError(
          'Execution request does not match this mission/objective',
          'execution_request_mismatch',
          409
        );
      }
      return null;
    }

    const now = nowIso();
    if (row.delegation_expires_at !== null && row.delegation_expires_at !== undefined) {
      // An inline reservation (ADR 0171). Its request id is the subagent's
      // ticket: once the lease lapsed or the reservation was cleared, attach is
      // refused so the orchestrator launches again instead of running work
      // nobody holds. A lease that lapsed but was not swept yet is refused too.
      const lapsed =
        row.status === DELEGATED_EXECUTION_REQUEST_STATUS &&
        Date.parse(String(row.delegation_expires_at)) < Date.parse(now);
      if (
        lapsed ||
        (row.status !== DELEGATED_EXECUTION_REQUEST_STATUS &&
          !['launching', 'launched'].includes(row.status))
      ) {
        throw new ServiceError(
          `Delegation ${row.id} is no longer held (${lapsed ? 'lease expired' : row.status}); launch the objective again.`,
          'delegation_expired',
          409
        );
      }
    }
    if (row.status === DELEGATED_EXECUTION_REQUEST_STATUS) {
      // Bind the subagent's session and complete the delegation in the attach
      // transaction: delegated -> launched. The caller moves the objective to
      // executing in the same transaction.
      const revision = row.revision + 1;
      const updated = await txCtx.db.run(
        `UPDATE execution_requests
            SET status = 'launched',
                launched_session_id = ?,
                launch_started_at = COALESCE(launch_started_at, ?),
                launch_completed_at = ?,
                updated_at = ?,
                revision = ?
          WHERE id = ? AND status = 'delegated' AND revision = ?`,
        [sessionId, now, now, now, revision, row.id, row.revision]
      );
      if (updated.changes === 0) {
        throw new ServiceError(
          'Execution request changed while linking session',
          'execution_request_conflict',
          409
        );
      }
      await recordExecutionRequestUpdate({
        ctx: txCtx,
        row,
        revision,
        changedFields: ['status', 'launched_session_id', 'launch_started_at', 'launch_completed_at']
      });
      await appendExecutionRequestEvent({
        ctx: txCtx,
        row,
        summary: 'Delegated execution attached: the orchestrating agent started the objective.',
        payload: { sessionId }
      });
      await reconcileLinkedRunQueueEntry({
        db: txCtx.db,
        requestId: row.id,
        state: 'running',
        now
      });
      return await getExecutionRequest({ ctx: txCtx, id: row.id });
    }

    if (!['launching', 'launched'].includes(row.status)) {
      // Terminal states (cleared, failed, expired, ...): the agent process may
      // already be running — agent-pod recovers the id from the launch script
      // after the runner has cleared the request. Skip linking rather than
      // failing attach, or PostToolUse never gets the objective/session binding
      // required for direct change-ledger capture.
      return null;
    }

    if (row.launched_session_id && row.launched_session_id !== sessionId) {
      throw new ServiceError(
        'Execution request is already linked to another session',
        'execution_request_already_linked',
        409
      );
    }
    if (row.launched_session_id === sessionId)
      return await getExecutionRequest({ ctx: txCtx, id: row.id });

    const revision = row.revision + 1;
    const updated = await txCtx.db.run(
      `UPDATE execution_requests
            SET launched_session_id = ?,
                updated_at = ?,
                revision = ?
          WHERE id = ?
            AND revision = ?
            AND (launched_session_id IS NULL OR launched_session_id = ?)`,
      [sessionId, now, revision, row.id, row.revision, sessionId]
    );
    if (updated.changes === 0) {
      throw new ServiceError(
        'Execution request changed while linking session',
        'execution_request_conflict',
        409
      );
    }
    await recordExecutionRequestUpdate({
      ctx: txCtx,
      row,
      revision,
      changedFields: ['launched_session_id']
    });
    await reconcileLinkedRunQueueEntry({
      db: txCtx.db,
      requestId: row.id,
      state: 'running',
      now
    });
    return await getExecutionRequest({ ctx: txCtx, id: row.id });
  });
}
