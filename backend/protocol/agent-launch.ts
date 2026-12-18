import { PERMISSIONS } from '@overlord/auth';
import type { ExecutionRequestDto } from '@overlord/contract';
import { z } from 'zod';

import {
  type ExecutionTargetListDto,
  listAgentExecutionTargets
} from '../../packages/core/service/agent-orchestration.ts';
import { resolveMissionId, resolveProjectId } from '../../packages/core/service/context.ts';
import { ServiceError } from '../../packages/core/service/errors.ts';
import {
  MAX_DELEGATION_LEASE_SECONDS,
  MIN_DELEGATION_LEASE_SECONDS
} from '../../packages/core/service/execution-requests.ts';
import {
  LaunchObjectiveRejection,
  type LaunchRejectionReason,
  type TargetUnavailableReason
} from '../../packages/core/service/launch-objective.ts';
import {
  assertCoordinationEnabled,
  authorizeCoordinator,
  CoordinationError,
  openOrchestration
} from '../../packages/core/service/orchestrations.ts';
import { ApiError } from '../errors.ts';
import { launchObjectiveAsAgent } from '../execution/launch.ts';
import { requireProjectPermission } from '../rbac.ts';

import { readProtocolAddress } from './addressing.ts';
import {
  missionRefFlag,
  parseJsonInput,
  type ProtocolRequestBody,
  requireFlagValue,
  resolveInput,
  strFlag,
  type SubcommandTable
} from './flags.ts';

// ---- Agent-orchestrated launch (ADR 0170) ----------------------------------
//
// Every launch an agent makes through the protocol or MCP records
// requested_source 'agent', never resumes a Run Queue, and pauses a running
// queue that still holds waiting work of the same mission. The web-app Run
// button (REST) keeps 'webapp' and its queue-resume behavior.

export const MAX_LAUNCH_ITEMS = 20;
const OPERATION_ID = /^[A-Za-z0-9._:-]{8,128}$/;

type Executor =
  | { kind: 'default' }
  | { kind: 'target'; executionTargetId: string }
  | { kind: 'inline'; leaseSeconds?: number };

type LaunchItem = {
  objectiveId: string;
  agent?: string;
  model?: string;
  reasoningEffort?: string;
  executor: Executor;
};

export type LaunchItemResult = {
  coordination?: { orchestrationId: string; executionRequestId: string; requestStatus: string };
  coordinationError?: string;
} & (
  | ({
      objectiveId: string;
      status: 'launched';
      request: ExecutionRequestDto;
      executionTargetId: string | null;
      executor: Executor['kind'];
    } & Partial<InlineHandoff>)
  | ({
      objectiveId: string;
      status: 'already_active';
      request: ExecutionRequestDto;
      executionTargetId: string | null;
    } & Partial<InlineHandoff>)
  | {
      objectiveId: string;
      status: 'rejected';
      reason: LaunchRejectionReason;
      message: string;
      targetReason?: TargetUnavailableReason;
    }
);

/**
 * What an orchestrator hands its subagent for a delegated (inline) request:
 * the request id to attach with, the lease end, and the exact attach command.
 */
type InlineHandoff = {
  executionRequestId: string;
  delegationExpiresAt: string;
  attachCommand: string;
  /** Present when a re-send with the same operation id renewed the lease. */
  leaseRenewed: boolean;
};

export type LaunchObjectivesResultDto = {
  missionId: string;
  results: LaunchItemResult[];
  pausedQueueIds: string[];
};

function invalid(message: string): ApiError {
  return new ApiError(400, message, undefined, 'invalid_input');
}

function optionalString(value: unknown, field: string, index: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw invalid(`objectives[${index}].${field} must be a string`);
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function parseExecutor(value: unknown, index: number): Executor {
  if (value === undefined || value === null) return { kind: 'default' };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalid(`objectives[${index}].executor must be an object`);
  }
  const { kind, executionTargetId, leaseSeconds } = value as Record<string, unknown>;
  if (kind === 'default') return { kind };
  if (kind === 'inline') {
    if (leaseSeconds === undefined || leaseSeconds === null) return { kind };
    if (
      typeof leaseSeconds !== 'number' ||
      !Number.isInteger(leaseSeconds) ||
      leaseSeconds < MIN_DELEGATION_LEASE_SECONDS ||
      leaseSeconds > MAX_DELEGATION_LEASE_SECONDS
    ) {
      throw invalid(
        `objectives[${index}].executor.leaseSeconds must be an integer from ${MIN_DELEGATION_LEASE_SECONDS} to ${MAX_DELEGATION_LEASE_SECONDS}`
      );
    }
    return { kind, leaseSeconds };
  }
  if (kind === 'target') {
    if (typeof executionTargetId !== 'string' || !executionTargetId.trim()) {
      throw invalid(`objectives[${index}].executor.executionTargetId is required for kind target`);
    }
    return { kind, executionTargetId: executionTargetId.trim() };
  }
  throw invalid(`objectives[${index}].executor.kind must be default, target or inline`);
}

/** Validate the whole batch before launching anything: a malformed request launches nothing. */
export function parseLaunchItems(raw: unknown): LaunchItem[] {
  if (!Array.isArray(raw)) throw invalid('objectives must be a JSON array');
  if (raw.length < 1 || raw.length > MAX_LAUNCH_ITEMS) {
    throw invalid(`objectives must hold 1 to ${MAX_LAUNCH_ITEMS} items`);
  }
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw invalid(`objectives[${index}] must be an object`);
    }
    const item = entry as Record<string, unknown>;
    const objectiveId = optionalString(item.objectiveId, 'objectiveId', index);
    if (!objectiveId) throw invalid(`objectives[${index}].objectiveId is required`);
    if (seen.has(objectiveId)) throw invalid(`objectives[${index}].objectiveId is listed twice`);
    seen.add(objectiveId);
    return {
      objectiveId,
      agent: optionalString(item.agent, 'agent', index),
      model: optionalString(item.model, 'model', index),
      reasoningEffort: optionalString(item.reasoningEffort, 'reasoningEffort', index),
      executor: parseExecutor(item.executor, index)
    };
  });
}

function inlineHandoff(
  missionRef: string,
  request: ExecutionRequestDto,
  leaseRenewed: boolean | undefined
): Partial<InlineHandoff> {
  if (request.status !== 'delegated' || !request.delegationExpiresAt) return {};
  return {
    executionRequestId: request.id,
    delegationExpiresAt: request.delegationExpiresAt,
    attachCommand: `ovld protocol attach --mission-id ${missionRef} --execution-request-id ${request.id}`,
    leaseRenewed: Boolean(leaseRenewed)
  };
}

/** A per-item refusal, or null when the error is not an expected launch refusal. */
function rejectionFor(
  objectiveId: string,
  error: unknown
): Extract<LaunchItemResult, { status: 'rejected' }> | null {
  if (error instanceof CoordinationError)
    return {
      objectiveId,
      status: 'rejected',
      reason: 'permission',
      coordinationError: error.code,
      message: error.message
    };
  if (error instanceof LaunchObjectiveRejection) {
    return {
      objectiveId,
      status: 'rejected',
      reason: error.reason,
      message: error.message,
      ...(error.targetReason ? { targetReason: error.targetReason } : {})
    };
  }
  const status =
    error instanceof ApiError || error instanceof ServiceError ? error.status : undefined;
  if (status === 403) {
    return {
      objectiveId,
      status: 'rejected',
      reason: 'permission',
      message: String((error as Error).message)
    };
  }
  if (status === 404 || status === 400) {
    // Unknown or malformed references resolve to 400/404 before the primitive runs.
    return {
      objectiveId,
      status: 'rejected',
      reason: 'not_found',
      message: String((error as Error).message)
    };
  }
  return null;
}

/** Same refusal wording and status as the REST adapter, plus the stable code. */
function protocolLaunchError(error: unknown): unknown {
  if (!(error instanceof LaunchObjectiveRejection)) return error;
  return new ApiError(error.status, error.message, error.detail, error.code);
}

function coordinatorKey(body: ProtocolRequestBody) {
  const value = body.flags?.['--coordinator-key'];
  if (value !== undefined && typeof value !== 'string') throw invalid('Expected coordinator key');
  if (value !== undefined && body.flags?.['--coordinator-key-file'] !== undefined)
    throw invalid('Supply one coordinator key');
  return resolveInput(body, '--coordinator-key', '--coordinator-key-file')?.trim();
}

export const agentLaunchSubcommands: SubcommandTable = {
  'open-orchestration': {
    permission: PERMISSIONS.EXECUTION_REQUEST_CREATE,
    projectAutomation: 'denied',
    handler: async (ctx, body) => {
      const mission = await resolveMissionId(ctx, missionRefFlag(body));
      const operationId = strFlag(body, '--operation-id');
      const sessionKey = body.flags?.['--session-key'];
      if (
        !operationId ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(operationId) ||
        (sessionKey !== undefined && typeof sessionKey !== 'string')
      )
        throw invalid('Invalid orchestration input');
      const flags = body.flags ?? {};
      if (
        ('--notifications-json' in flags && typeof flags['--notifications-json'] !== 'string') ||
        ('--notifications-json' in flags && '--notifications-file' in flags)
      )
        throw invalid('Invalid notifications');
      let raw: unknown;
      try {
        const payload = resolveInput(body, '--notifications-json', '--notifications-file');
        if (payload !== undefined) raw = JSON.parse(payload);
      } catch {
        throw invalid('Invalid notifications');
      }
      const parsed = z
        .strictObject({ questions: z.boolean(), completion: z.boolean() })
        .safeParse(raw === undefined ? { questions: false, completion: false } : raw);
      if (!parsed.success) throw invalid('Invalid notifications');
      return ctx.db.transaction(tx =>
        openOrchestration({ ...ctx, db: tx }, mission.id, {
          operationId,
          sessionKey,
          notifications: parsed.data
        })
      );
    }
  },
  'close-orchestration': {
    permission: PERMISSIONS.EXECUTION_REQUEST_CREATE,
    projectAutomation: 'denied',
    handler: async (ctx, body) => {
      const mission = await resolveMissionId(ctx, missionRefFlag(body));
      const key = requireFlagValue(coordinatorKey(body), '--coordinator-key');
      return ctx.db.transaction(tx =>
        authorizeCoordinator({ ...ctx, db: tx }, mission.id, key, true)
      );
    }
  },
  'launch-objective': {
    permission: PERMISSIONS.EXECUTION_REQUEST_CREATE,
    projectAutomation: 'denied',
    handler: async (_ctx, body) => {
      try {
        const result = await launchObjectiveAsAgent({
          objectiveRef: requireFlagValue(readProtocolAddress(body).objectiveRef, '--objective-id'),
          agent: strFlag(body, '--agent') ?? null,
          model: strFlag(body, '--model') ?? null,
          reasoningEffort: strFlag(body, '--reasoning-effort') ?? null,
          executionTargetId: strFlag(body, '--execution-target-id') ?? null
        });
        return { ...result.request, pausedQueueIds: result.pausedQueueIds };
      } catch (error) {
        throw protocolLaunchError(error);
      }
    }
  },

  'launch-objectives': {
    permission: PERMISSIONS.EXECUTION_REQUEST_CREATE,
    projectAutomation: 'denied',
    handler: async (ctx, body: ProtocolRequestBody): Promise<LaunchObjectivesResultDto> => {
      const mission = await resolveMissionId(ctx, missionRefFlag(body));
      const operationId = strFlag(body, '--operation-id');
      if (operationId !== undefined && !OPERATION_ID.test(operationId)) {
        throw invalid('--operation-id must be 8 to 128 letters, digits, ".", "_", ":" or "-"');
      }
      const items = parseLaunchItems(
        parseJsonInput<unknown>(body, '--objectives-json', '--objectives-file')
      );
      const key = coordinatorKey(body);
      if (key !== undefined)
        await ctx.db.transaction(async tx => {
          await authorizeCoordinator({ ...ctx, db: tx }, mission.id, key);
          // ADR 0179: refuse the whole coordinated batch before any item launches.
          assertCoordinationEnabled();
        });
      const results: LaunchItemResult[] = [];
      const pausedQueueIds = new Set<string>();
      // Supplied order, one transaction per item; objectives.position is never read.
      const missionRef = mission.displayId ?? mission.id;
      for (const item of items) {
        try {
          const executionTargetId =
            item.executor.kind === 'target' ? item.executor.executionTargetId : null;
          const outcome = await launchObjectiveAsAgent({
            coordinatorKey: key,
            objectiveRef: item.objectiveId,
            expectedMissionId: mission.id,
            agent: item.agent ?? null,
            model: item.model ?? null,
            reasoningEffort: item.reasoningEffort ?? null,
            executionTargetId,
            idempotencyKey: operationId ? `agent_launch:${operationId}:${item.objectiveId}` : null,
            metadata: {
              executor: { kind: item.executor.kind },
              ...(operationId ? { operationId } : {})
            },
            inline:
              item.executor.kind === 'inline'
                ? {
                    leaseMs:
                      item.executor.leaseSeconds === undefined
                        ? undefined
                        : item.executor.leaseSeconds * 1000
                  }
                : null
          });
          const handoff = {
            ...inlineHandoff(missionRef, outcome.request, outcome.leaseRenewed),
            ...(outcome.orchestrationId
              ? {
                  coordination: {
                    orchestrationId: outcome.orchestrationId,
                    executionRequestId: outcome.request.id,
                    requestStatus: outcome.request.status
                  }
                }
              : {})
          };
          for (const id of outcome.pausedQueueIds) pausedQueueIds.add(id);
          results.push(
            outcome.outcome === 'launched'
              ? {
                  objectiveId: item.objectiveId,
                  status: 'launched',
                  request: outcome.request,
                  executionTargetId: outcome.executionTargetId,
                  executor: item.executor.kind,
                  ...handoff
                }
              : {
                  objectiveId: item.objectiveId,
                  status: 'already_active',
                  request: outcome.request,
                  executionTargetId: outcome.executionTargetId,
                  ...handoff
                }
          );
        } catch (error) {
          const rejection = rejectionFor(item.objectiveId, error);
          if (!rejection) {
            // Never drop the results of items that already committed.
            console.error('[launch-objectives] unexpected launch failure', {
              objectiveId: item.objectiveId,
              error
            });
            results.push({
              objectiveId: item.objectiveId,
              status: 'rejected',
              reason: 'not_launchable',
              message: error instanceof Error ? error.message : 'Launch failed'
            });
            continue;
          }
          results.push(rejection);
        }
      }
      return { missionId: mission.id, results, pausedQueueIds: [...pausedQueueIds] };
    }
  },

  'list-execution-targets': {
    permission: PERMISSIONS.PROJECT_READ,
    projectAutomation: 'denied',
    handler: async (ctx, body): Promise<ExecutionTargetListDto> => {
      const address = readProtocolAddress(body);
      const projectId = address.projectRef
        ? await resolveProjectId(ctx, address.projectRef)
        : (await resolveMissionId(ctx, missionRefFlag(body))).projectId;
      await requireProjectPermission({ projectId, permission: PERMISSIONS.PROJECT_READ });
      return listAgentExecutionTargets({ ctx, projectId });
    }
  }
};
