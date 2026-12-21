/**
 * Launch response shapes named by contract/protocol-commands.yaml
 * (`launch-objectives`, `list-execution-targets`) and the closed vocabularies
 * they carry (ADR 0170, ADR 0186). Type-only apart from the vocabulary arrays;
 * the backend and core implement them, the CLI and MCP clients read them.
 */

import type { ExecutionRequestDto } from './generated/api.js';

/** Why a launch item was refused. Stable; returned per item by `launch-objectives`. */
export const LAUNCH_REJECTION_REASONS = [
  'sibling_active',
  'not_launchable',
  'manual',
  'no_instruction',
  'permission',
  'target_unavailable',
  'delegation_expired',
  'not_found',
  'wrong_mission'
] as const;
export type LaunchRejectionReason = (typeof LAUNCH_REJECTION_REASONS)[number];

/** Why a named execution target cannot take a launch. */
export const TARGET_UNAVAILABLE_REASONS = [
  'unreachable',
  'resource_not_connected',
  'agent_unsupported',
  'no_access'
] as const;
export type TargetUnavailableReason = (typeof TARGET_UNAVAILABLE_REASONS)[number];

/**
 * Who coordinates one execution request, safe for any mission reader (ADR 0186).
 * The coordinator's id and state are shown only to its owner; keys never are.
 */
export type RequestCoordination = {
  coordinated: boolean;
  orchestrationId: string | null;
  state: 'open' | 'closed' | 'revoked' | null;
};

export type LaunchExecutor =
  | { kind: 'default' }
  | { kind: 'target'; executionTargetId: string }
  | { kind: 'inline'; leaseSeconds?: number };

export type LaunchExecutorKind = LaunchExecutor['kind'];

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

/**
 * What an orchestrator hands its subagent for a delegated (inline) request:
 * the request id to attach with, the lease end, and the exact attach command.
 */
export type InlineHandoff = {
  executionRequestId: string;
  delegationExpiresAt: string;
  attachCommand: string;
  /** Present when a re-send with the same operation id renewed the lease. */
  leaseRenewed: boolean;
};

export type LaunchItemResult = LaunchCoordinationFields &
  (
    | ({
        objectiveId: string;
        status: 'launched';
        request: ExecutionRequestDto;
        executionTargetId: string | null;
        executor: LaunchExecutorKind;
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

export type LaunchObjectivesResultDto = LaunchCoordinatorFields & {
  missionId: string;
  results: LaunchItemResult[];
  pausedQueueIds: string[];
};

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
