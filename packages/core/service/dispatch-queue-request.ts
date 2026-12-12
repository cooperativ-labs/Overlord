import type { ServiceContext } from './context.js';
import { createExecutionRequest } from './execution-requests.js';
import {
  type LaunchExecutionTargetResolution,
  resolveLaunchConfig
} from './project-execution-target.js';
import { markRunQueueEntryDispatched } from './run-queue.js';

export async function dispatchQueueRequest(
  ctx: ServiceContext,
  objective: {
    id: string;
    mission_id: string;
    project_id: string;
    assigned_agent: string | null;
    model: string | null;
    reasoning_effort: string | null;
    launch_config_json: string | null;
  },
  entryId: string,
  idempotencyKey: string,
  target: LaunchExecutionTargetResolution,
  now: string
) {
  // Both callers move the objective to launching in this transaction. Read
  // its resource after that write, since an edit may have won since planning.
  const current = await ctx.db.get<{ resource_key: string | null }>(
    'SELECT resource_key FROM objectives WHERE id = ?',
    [objective.id]
  );
  const resolved = await resolveLaunchConfig({
    ctx,
    objectiveLaunchConfigJson: objective.launch_config_json,
    executionTargetId: target.executionTargetId,
    agentKey: objective.assigned_agent!,
    userConfigs: target.agentConfigs,
    projectId: objective.project_id,
    objectiveResourceKey: current?.resource_key ?? null
  });
  const request = await createExecutionRequest({
    ctx,
    missionId: objective.mission_id,
    objectiveId: objective.id,
    requestedAgent: objective.assigned_agent,
    requestedModel: objective.model,
    requestedReasoningEffort: objective.reasoning_effort,
    launchFlags: { preCommand: resolved.config.preCommand, flags: resolved.config.flags },
    requestedSource: 'run_queue',
    idempotencyKey: idempotencyKey,
    executionTargetId: target.executionTargetId,
    metadata: { launchConfigSource: resolved.source, runQueueEntryId: entryId },
    eventSummary: `Queued ${objective.assigned_agent} execution from Run Queue.`,
    eventPayload: { runQueueEntryId: entryId }
  });
  await markRunQueueEntryDispatched(ctx.db, entryId, now, { executionRequestId: request.id });
  return request.id;
}
