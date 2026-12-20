import { PERMISSIONS } from '@overlord/auth';
import type { ExecutionRequestDto } from '@overlord/contract';
import { z } from 'zod';

import {
  type ExecutionTargetListDto,
  listAgentExecutionTargets
} from '../../packages/core/service/agent-orchestration.ts';
import {
  resolveMissionId,
  resolveObjectiveRef,
  resolveProjectId,
  type ServiceContext
} from '../../packages/core/service/context.ts';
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
  type AdoptionRefusal,
  assertCoordinationEnabled,
  authorizeCoordinator,
  coordinationDisabled,
  CoordinationError,
  discardUnusedLaunchCoordinator,
  type LaunchCoordinator,
  openLaunchCoordinator,
  openOrchestration,
  type RequestCoordination
} from '../../packages/core/service/orchestrations.ts';
import { ApiError } from '../errors.ts';
import {
  type AgentLaunchInput,
  type AgentLaunchOutcome,
  launchObjectiveAsAgent
} from '../execution/launch.ts';
import { requireProjectPermission } from '../rbac.ts';

import { readProtocolAddress } from './addressing.ts';
import {
  coordinatorKeyInput,
  exclusiveTextInput,
  missionRefFlag,
  optionalBooleanFlag,
  parseJsonInput,
  type ProtocolRequestBody,
  requireFlagValue,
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

/** How one returned request is coordinated (ADR 0186). Never holds a key. */
export type LaunchCoordinationFields = {
  /** Present when the request belongs to this launch's coordinator. */
  coordination?: {
    orchestrationId: string;
    executionRequestId: string;
    requestStatus: string;
    /** This call linked a request that was already running. */
    adopted?: true;
  };
  requestCoordination?: RequestCoordination;
  /** `<code>: <what it means and what to do>`; present when this caller cannot reach the worker. */
  coordinationWarning?: string;
  coordinationError?: string;
};

/** The coordinator a keyless launch was given. */
export type LaunchCoordinatorFields = {
  orchestrationId?: string;
  coordinatorKey?: string;
  coordinatorNotice?: string;
};

export type LaunchItemResult = LaunchCoordinationFields &
  (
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

export type LaunchObjectivesResultDto = LaunchCoordinatorFields & {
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
  return coordinatorKeyInput(body, reason =>
    invalid(reason === 'type' ? 'Expected coordinator key' : 'Supply one coordinator key')
  );
}

type LaunchAuthority = {
  key?: string;
  /** Opened for this keyless launch. */
  opened?: LaunchCoordinator;
};

function launchOperationId(body: ProtocolRequestBody) {
  const operationId = strFlag(body, '--operation-id');
  if (operationId !== undefined && !OPERATION_ID.test(operationId))
    throw invalid('--operation-id must be 8 to 128 letters, digits, ".", "_", ":" or "-"');
  return operationId;
}

function coordinatorOptions(body: ProtocolRequestBody) {
  const sessionKey = body.flags?.['--session-key'];
  if (sessionKey !== undefined && typeof sessionKey !== 'string')
    throw invalid('Invalid session key');
  let raw: unknown;
  try {
    const payload = exclusiveTextInput(body, '--notifications-json', '--notifications-file', () =>
      invalid('Invalid notifications')
    );
    if (payload !== undefined) raw = JSON.parse(payload);
  } catch {
    throw invalid('Invalid notifications');
  }
  const parsed = z
    .strictObject({ questions: z.boolean().default(false), completion: z.boolean().optional() })
    .safeParse(raw === undefined ? {} : raw);
  if (!parsed.success) throw invalid('Invalid notifications');
  return { sessionKey, notifications: parsed.data };
}

function coordinateFlag(body: ProtocolRequestBody): boolean {
  return (
    optionalBooleanFlag(body, '--coordinate', () =>
      invalid('--coordinate must be true or false')
    ) ?? true
  );
}

/**
 * Decide the coordinator before anything launches (ADR 0186): the supplied key,
 * else a coordinator opened for this launch, else none after an opt-out.
 */
async function launchAuthority(
  ctx: ServiceContext,
  missionId: string,
  body: ProtocolRequestBody,
  operationId: string | undefined
): Promise<LaunchAuthority> {
  const coordinate = coordinateFlag(body);
  const key = coordinatorKey(body);
  if (key !== undefined) {
    if (!coordinate) throw invalid('Supply a coordinator key or coordinate false, not both');
    await ctx.db.transaction(async tx => {
      await authorizeCoordinator({ ...ctx, db: tx }, missionId, key);
      // ADR 0179: refuse the whole coordinated batch before any item launches.
      assertCoordinationEnabled();
    });
    return { key };
  }
  if (!coordinate || coordinationDisabled()) return {};
  const options = coordinatorOptions(body);
  try {
    return {
      opened: await ctx.db.transaction(tx =>
        openLaunchCoordinator({ ...ctx, db: tx }, missionId, operationId, options)
      )
    };
  } catch (error) {
    // The caller did not ask for coordination, so it never blocks the launch;
    // each result then carries the uncoordinated warning.
    if (error instanceof CoordinationError) return {};
    throw error;
  }
}

/** Hand over the opened coordinator if a request joined it, otherwise remove it. */
async function settleLaunchAuthority(
  ctx: ServiceContext,
  { opened }: LaunchAuthority,
  outcomes: Pick<AgentLaunchOutcome, 'orchestrationId'>[]
): Promise<LaunchCoordinatorFields> {
  if (!opened) return {};
  if (!outcomes.some(outcome => outcome.orchestrationId === opened.orchestrationId)) {
    await discardUnusedLaunchCoordinator(ctx, opened.orchestrationId);
    return {};
  }
  return {
    ...opened,
    coordinatorNotice: opened.coordinatorKey
      ? 'A coordinator was opened for this launch. Keep coordinatorKey private, out of worker prompts, and pass it to every later launch and message of this mission.'
      : 'This launch already has a coordinator and its key is in use, so it is not returned again. Pass the coordinatorKey you received; if it is lost, the owner issues a new one in the web app.'
  };
}

const ADOPTION_REFUSALS: Record<AdoptionRefusal, string> = {
  other_coordinator: 'another coordinator owns this request; only its key can message this worker',
  not_request_owner: 'another member launched this request, so you cannot coordinate it',
  human_launch: 'a person launched this request, so a coordinator cannot adopt it',
  request_dead: 'this run has been delivered or has ended',
  request_expired: 'this inline reservation has lapsed; launch again with a new operationId'
};

const ACTIVE_STATUSES = ['queued', 'claimed', 'launching', 'launched', 'delegated'];

function coordinationFields(outcome: AgentLaunchOutcome): LaunchCoordinationFields {
  const { orchestrationId, request, requestCoordination, adoptionRefusal } = outcome;
  if (orchestrationId)
    return {
      coordination: {
        orchestrationId,
        executionRequestId: request.id,
        requestStatus: request.status,
        ...(outcome.adopted ? { adopted: true as const } : {})
      },
      requestCoordination,
      ...(outcome.workerEnded
        ? {
            coordinationWarning:
              'worker_ended: the launched session has ended; messages wait until a successor attaches to this execution request'
          }
        : {})
    };
  let warning: string | undefined;
  if (adoptionRefusal) warning = `${adoptionRefusal}: ${ADOPTION_REFUSALS[adoptionRefusal]}`;
  else if (requestCoordination?.coordinated)
    warning = `other_coordinator: ${ADOPTION_REFUSALS.other_coordinator}`;
  else if (ACTIVE_STATUSES.includes(request.status))
    warning =
      request.requestedSource === 'agent'
        ? 'uncoordinated: you cannot message this worker. To adopt it, send launch-objectives for this objective with a coordinatorKey'
        : `uncoordinated: you cannot message this worker; ${ADOPTION_REFUSALS.human_launch}`;
  return {
    requestCoordination,
    ...(warning ? { coordinationWarning: warning } : {}),
    ...(adoptionRefusal ? { coordinationError: adoptionRefusal } : {})
  };
}

type LaunchItemInput = Pick<
  AgentLaunchInput,
  'objectiveRef' | 'expectedMissionId' | 'metadata' | 'inline'
> & {
  /**
   * What the idempotency key names. launch-objective passes the resolved
   * objective UUID and launch-objectives the supplied reference; the two
   * differ on purpose and are kept as they are.
   */
  idempotencyRef: string;
  operationId: string | undefined;
  agent: string | null;
  model: string | null;
  reasoningEffort: string | null;
  executionTargetId: string | null;
};

/**
 * Launch one objective for both launch commands: under the launch's coordinator,
 * keyed by the operation id when one is supplied. Each handler shapes its own
 * result and errors and settles the authority itself.
 */
async function launchItem(
  authority: LaunchAuthority,
  { idempotencyRef, operationId, ...input }: LaunchItemInput
): Promise<{ outcome: AgentLaunchOutcome; fields: LaunchCoordinationFields }> {
  const outcome = await launchObjectiveAsAgent({
    ...input,
    coordinatorKey: authority.key,
    launchCoordinatorId: authority.opened?.orchestrationId,
    idempotencyKey: operationId ? `agent_launch:${operationId}:${idempotencyRef}` : null
  });
  return { outcome, fields: coordinationFields(outcome) };
}

export const agentLaunchSubcommands: SubcommandTable = {
  'open-orchestration': {
    permission: PERMISSIONS.EXECUTION_REQUEST_CREATE,
    projectAutomation: 'denied',
    privateResponse: true,
    handler: async (ctx, body) => {
      const mission = await resolveMissionId(ctx, missionRefFlag(body));
      const operationId = strFlag(body, '--operation-id');
      if (!operationId || !/^[A-Za-z0-9_-]{1,128}$/.test(operationId))
        throw invalid('Invalid orchestration input');
      const options = coordinatorOptions(body);
      return ctx.db.transaction(tx =>
        openOrchestration({ ...ctx, db: tx }, mission.id, {
          operationId,
          ...options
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
    privateResponse: true,
    handler: async (ctx, body) => {
      const objectiveRef = requireFlagValue(
        readProtocolAddress(body).objectiveRef,
        '--objective-id'
      );
      const operationId = launchOperationId(body);
      const objective = await resolveObjectiveRef({ ctx, ref: objectiveRef });
      const authority = await launchAuthority(ctx, objective.missionId, body, operationId);
      const outcomes: AgentLaunchOutcome[] = [];
      try {
        const { outcome, fields } = await launchItem(authority, {
          objectiveRef,
          idempotencyRef: objective.id,
          operationId,
          agent: strFlag(body, '--agent') ?? null,
          model: strFlag(body, '--model') ?? null,
          reasoningEffort: strFlag(body, '--reasoning-effort') ?? null,
          executionTargetId: strFlag(body, '--execution-target-id') ?? null
        });
        outcomes.push(outcome);
        return {
          ...outcome.request,
          pausedQueueIds: outcome.pausedQueueIds,
          ...fields,
          ...(await settleLaunchAuthority(ctx, authority, outcomes))
        };
      } catch (error) {
        if (!outcomes.length) await settleLaunchAuthority(ctx, authority, outcomes);
        throw protocolLaunchError(error);
      }
    }
  },

  'launch-objectives': {
    permission: PERMISSIONS.EXECUTION_REQUEST_CREATE,
    projectAutomation: 'denied',
    privateResponse: true,
    handler: async (ctx, body: ProtocolRequestBody): Promise<LaunchObjectivesResultDto> => {
      const mission = await resolveMissionId(ctx, missionRefFlag(body));
      const operationId = launchOperationId(body);
      const items = parseLaunchItems(
        parseJsonInput<unknown>(body, '--objectives-json', '--objectives-file')
      );
      const authority = await launchAuthority(ctx, mission.id, body, operationId);
      const outcomes: AgentLaunchOutcome[] = [];
      const results: LaunchItemResult[] = [];
      const pausedQueueIds = new Set<string>();
      // Supplied order, one transaction per item; objectives.position is never read.
      const missionRef = mission.displayId ?? mission.id;
      for (const item of items) {
        try {
          // launchObjectiveAsAgent stores the executor kind; only operationId is added here.
          const { outcome, fields } = await launchItem(authority, {
            objectiveRef: item.objectiveId,
            idempotencyRef: item.objectiveId,
            operationId,
            expectedMissionId: mission.id,
            agent: item.agent ?? null,
            model: item.model ?? null,
            reasoningEffort: item.reasoningEffort ?? null,
            executionTargetId:
              item.executor.kind === 'target' ? item.executor.executionTargetId : null,
            metadata: operationId ? { operationId } : undefined,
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
          outcomes.push(outcome);
          const handoff = {
            ...inlineHandoff(missionRef, outcome.request, outcome.leaseRenewed),
            ...fields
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
      return {
        missionId: mission.id,
        results,
        pausedQueueIds: [...pausedQueueIds],
        ...(await settleLaunchAuthority(ctx, authority, outcomes))
      };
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
