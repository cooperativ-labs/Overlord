import { isObjectiveStateIn, QUEUED_OBJECTIVE_STATES } from '@overlord/contract';
import { createHash } from 'node:crypto';

import { resolveObjectiveRef, type ServiceContext } from './context.js';
import { dispatchQueueRequest } from './dispatch-queue-request.js';
import { ServiceError } from './errors.js';
import { isManualAgentKey } from './manual-agent.js';
import { OBJECTIVE_LAUNCHED_AT_ASSIGNMENT } from './objective-lifecycle-timestamps.js';
import {
  countActiveMissionObjectives,
  missionAllowsParallelObjectives
} from './objective-parallelism.js';
import { lockMissionObjectiveQueue } from './objective-queue.js';
import { resolveLaunchExecutionTarget } from './project-execution-target.js';
import { createRunQueue, enqueueRunQueueEntry, listProjectRunQueues } from './run-queue.js';
import { newId, nowIso } from './util.js';

type Step = {
  objectiveId: string;
  agent: string | null;
  model: string | null;
  reasoningEffort: string | null;
  resourceKey: string | null;
  fingerprint: string;
  entryId: string | null;
  queueId: string | null;
  reviewAfter: boolean;
};
type Plan = {
  steps: Step[];
  parallelism: number;
  executionTargetId: string | null;
  suppressedCascade: string[];
  sharedQueuePeers: string[];
};
type Progress = { requests: Record<string, string>; approved: string[]; hold: string | null };
type Run = {
  id: string;
  project_id: string;
  mission_id: string;
  actor_id: string | null;
  state: 'preview' | 'running' | 'complete';
  plan_json: string;
  progress_json: string;
};
type Mission = { id: string; projectId: string };

function conflict(message: string) {
  return new ServiceError(message, 'mission_run_conflict', 409);
}

async function roster(ctx: ServiceContext, missionId: string, lock = false) {
  return ctx.db.all<{
    id: string;
    state: string;
    instruction_text: string;
    assigned_agent: string | null;
    model: string | null;
    reasoning_effort: string | null;
    resource_key: string | null;
    launch_config_json: string | null;
    mission_id: string;
    project_id: string;
  }>(
    `SELECT id,state,instruction_text,assigned_agent,model,reasoning_effort,resource_key,launch_config_json,mission_id,project_id FROM objectives WHERE mission_id=? AND workspace_id=? AND deleted_at IS NULL ORDER BY position,id ${lock && ctx.db.dialect === 'postgres' ? 'FOR UPDATE' : ''}`,
    [missionId, ctx.workspace.id]
  );
}
type Objective = Awaited<ReturnType<typeof roster>>[number];
function fingerprint(row: Objective) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        row.instruction_text,
        row.assigned_agent,
        row.model,
        row.reasoning_effort,
        row.resource_key,
        row.launch_config_json
      ])
    )
    .digest('hex');
}
function ids(value: unknown, required: boolean): string[] {
  if (!required && value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 100 ||
    (required && !value.length) ||
    !value.every(id => typeof id === 'string' && id.trim())
  )
    throw new ServiceError('Expected up to 100 objective references', 'invalid_objectives');
  return value;
}
async function makePlan(
  ctx: ServiceContext,
  mission: Mission,
  ordered: string[],
  stops: string[],
  parallelism: number
): Promise<Plan> {
  const rows = await roster(ctx, mission.id);
  const { queues } = await listProjectRunQueues(ctx.db, mission.projectId);
  const entries = queues.flatMap(queue => queue.entries);
  const cascades = new Set<string>();
  const peers = new Set<string>();
  const steps = ordered.map(objectiveId => {
    const index = rows.findIndex(o => o.id === objectiveId);
    const row = rows[index];
    if (
      !row ||
      !isObjectiveStateIn(row.state, QUEUED_OBJECTIVE_STATES) ||
      !row.instruction_text.trim()
    )
      throw conflict('Selected objective must be an unstarted objective with instructions');
    const entry = entries.find(e => e.objectiveId === row.id);
    const queue = queues.find(q => q.id === entry?.queueId);
    if (queue && (!queue.paused || entry?.state !== 'waiting' || entry.attemptCount > 0))
      throw conflict('Selected queue entry must be paused, waiting and unattempted');
    for (const peer of queue?.entries ?? [])
      if (!ordered.includes(peer.objectiveId)) peers.add(peer.objectiveId);
    if (!entry)
      for (const follower of rows.slice(index + 1))
        if (
          !ordered.includes(follower.id) &&
          isObjectiveStateIn(follower.state, QUEUED_OBJECTIVE_STATES) &&
          follower.instruction_text.trim() &&
          !entries.some(e => e.objectiveId === follower.id)
        )
          cascades.add(follower.id);
    return {
      objectiveId,
      agent: row.assigned_agent,
      model: row.model,
      reasoningEffort: row.reasoning_effort,
      resourceKey: row.resource_key,
      fingerprint: fingerprint(row),
      entryId: entry?.id ?? null,
      queueId: queue?.id ?? null,
      reviewAfter: stops.includes(objectiveId)
    };
  });
  const parallel = await missionAllowsParallelObjectives({ ctx, missionId: mission.id });
  if (parallelism > 1 && !parallel) throw conflict('Mission permits one active objective');
  const target = await resolveLaunchExecutionTarget({ ctx, projectId: mission.projectId });
  return {
    steps,
    parallelism,
    executionTargetId: target.executionTargetId,
    suppressedCascade: [...cascades],
    sharedQueuePeers: [...peers]
  };
}

export async function previewMissionRun(
  ctx: ServiceContext,
  mission: Mission,
  objectives: unknown,
  reviews: unknown,
  parallelism: number
) {
  const resolve = async (refs: string[]) =>
    Promise.all(
      refs.map(async ref => (await resolveObjectiveRef({ ctx, ref, missionId: mission.id })).id)
    );
  const ordered = await resolve(ids(objectives, true));
  const stops = await resolve(ids(reviews, false));
  if (new Set(ordered).size !== ordered.length || stops.some(id => !ordered.includes(id)))
    throw new ServiceError(
      'Select distinct objectives and review only selected objectives',
      'invalid_objectives'
    );
  return ctx.db.transaction(async db => {
    const plan = await makePlan({ ...ctx, db }, mission, ordered, stops, parallelism);
    const runId = newId();
    const progress: Progress = { requests: {}, approved: [], hold: null };
    await db.run(
      "INSERT INTO mission_runs (id,workspace_id,project_id,mission_id,actor_id,state,plan_json,progress_json) VALUES (?,?,?,?,?,'preview',?,?)",
      [
        runId,
        ctx.workspace.id,
        mission.projectId,
        mission.id,
        ctx.actorWorkspaceUserId,
        JSON.stringify(plan),
        JSON.stringify(progress)
      ]
    );
    return { runId, state: 'preview', plan, progress };
  });
}

async function advance(
  ctx: ServiceContext,
  run: Run,
  plan: Plan,
  progress: Progress,
  approval?: string
) {
  const rows = await roster(ctx, run.mission_id, true);
  let active = await countActiveMissionObjectives({ ctx, missionId: run.mission_id });
  const limit = (await missionAllowsParallelObjectives({ ctx, missionId: run.mission_id }))
    ? plan.parallelism
    : 1;
  let unfinished = false;
  for (const step of plan.steps) {
    const id = step.objectiveId;
    const row = rows.find(o => o.id === id);
    if (!row) return 'objective_removed';
    if (row.state === 'complete') {
      if (step.reviewAfter && !progress.approved.includes(id)) {
        if (unfinished || approval !== id) return 'review:' + id;
        progress.approved.push(id);
      }
      continue;
    }
    unfinished = true;
    if (progress.requests[id]) {
      if (isObjectiveStateIn(row.state, QUEUED_OBJECTIVE_STATES)) return 'launch_interrupted:' + id;
      const request = await ctx.db.get<{ status: string }>(
        'SELECT status FROM execution_requests WHERE id=? AND deleted_at IS NULL',
        [progress.requests[id]]
      );
      if (!request || ['failed', 'cleared', 'expired', 'cancelled'].includes(request.status))
        return 'launch_interrupted:' + id;
      if (step.reviewAfter) return 'awaiting_delivery:' + id;
      continue;
    }
    if (fingerprint(row) !== step.fingerprint) return 'objective_changed:' + id;
    if (!row.assigned_agent || isManualAgentKey(row.assigned_agent)) return 'manual:' + id;
    if (active >= limit) return 'parallelism';
    if (!isObjectiveStateIn(row.state, QUEUED_OBJECTIVE_STATES)) return 'objective_busy:' + id;
    const lock = ctx.db.dialect === 'postgres' ? ' FOR UPDATE' : '';
    // Lock the existing queue before its entry, as queue mutation operations do.
    if (step.queueId) {
      const queue = await ctx.db.get<{ paused: boolean | number }>(
        `SELECT paused FROM run_queues WHERE id=? AND deleted_at IS NULL${lock}`,
        [step.queueId]
      );
      if (!queue?.paused) return 'queue_changed:' + id;
      const busy = await ctx.db.get(
        "SELECT id FROM run_queue_entries WHERE queue_id=? AND deleted_at IS NULL AND state IN ('dispatched','running')",
        [step.queueId]
      );
      if (busy) return 'queue_busy:' + id;
    }
    const entry = await ctx.db.get<{
      id: string;
      queue_id: string;
      state: string;
      attempt_count: number;
    }>(
      `SELECT id,queue_id,state,attempt_count FROM run_queue_entries WHERE objective_id=? AND deleted_at IS NULL${lock}`,
      [id]
    );
    if (
      (entry?.id ?? null) !== step.entryId ||
      (entry &&
        (entry.queue_id !== step.queueId || entry.state !== 'waiting' || entry.attempt_count !== 0))
    )
      return 'queue_changed:' + id;
    const target = await resolveLaunchExecutionTarget({
      ctx,
      projectId: run.project_id,
      executionTargetId: plan.executionTargetId
    });
    if (target.executionTargetId !== plan.executionTargetId) return 'target_changed:' + id;
    let entryId = entry?.id;
    if (!entryId) {
      const queue = await createRunQueue(
        ctx.db,
        run.project_id,
        `Run ${run.id} · ${id}`,
        ctx.actorWorkspaceUserId
      );
      entryId = (
        await enqueueRunQueueEntry(ctx.db, run.project_id, id, {
          queueId: queue.id,
          cascade: false,
          actorId: ctx.actorWorkspaceUserId
        })
      ).id;
    }
    const now = nowIso();
    await ctx.db.run(
      `UPDATE objectives SET state='launching', ${OBJECTIVE_LAUNCHED_AT_ASSIGNMENT}, updated_at=?, revision=revision+1 WHERE id=?`,
      [now, now, id]
    );
    progress.requests[id] = await dispatchQueueRequest(
      ctx,
      row,
      entryId,
      `run_queue:${entryId}:attempt:1`,
      target,
      now
    );
    active++;
    if (step.reviewAfter) return 'awaiting_delivery:' + id;
  }
  if (!unfinished) run.state = 'complete';
  return unfinished ? 'awaiting_delivery' : null;
}

export async function accessMissionRun(
  ctx: ServiceContext,
  mission: Mission,
  runId: string,
  action: 'start' | 'inspect' | 'resume' | 'tick',
  approval?: string
) {
  return ctx.db.transaction(async db => {
    const local = { ...ctx, db };
    if (action !== 'inspect') await lockMissionObjectiveQueue(db, mission.id);
    const run = await db.get<Run>(
      `SELECT r.* FROM mission_runs r JOIN missions m ON m.id=r.mission_id
       AND m.project_id=r.project_id AND m.workspace_id=r.workspace_id AND m.deleted_at IS NULL
       WHERE r.id=? AND r.workspace_id=? AND r.mission_id=? AND r.project_id=?`,
      [runId, ctx.workspace.id, mission.id, mission.projectId]
    );
    if (!run) throw new ServiceError('Mission run not found', 'run_not_found', 404);
    const plan: Plan = JSON.parse(run.plan_json);
    const progress: Progress = JSON.parse(run.progress_json);
    if (action !== 'inspect' && run.actor_id !== ctx.actorWorkspaceUserId)
      throw new ServiceError('Run belongs to another operator', 'forbidden', 403);
    const previousState = run.state;
    if (action === 'start' && run.state === 'preview') {
      const current = await makePlan(
        local,
        mission,
        plan.steps.map(s => s.objectiveId),
        plan.steps.filter(s => s.reviewAfter).map(s => s.objectiveId),
        plan.parallelism
      );
      if (JSON.stringify(current) !== run.plan_json)
        throw conflict('Preview changed. Preview again before starting.');
      run.state = 'running';
    } else if (action === 'start' || action === 'inspect' || run.state === 'complete')
      return { runId, state: run.state, plan, progress };
    if (run.state !== 'running') throw conflict('Start the preview before resuming');
    progress.hold = await advance(local, run, plan, progress, approval);
    if (JSON.stringify(progress) !== run.progress_json || previousState !== run.state)
      await db.run('UPDATE mission_runs SET state=?,progress_json=? WHERE id=?', [
        run.state,
        JSON.stringify(progress),
        runId
      ]);
    return { runId, state: run.state, plan, progress };
  });
}
