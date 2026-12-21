import {
  type AgentLaunchFlagDto,
  missionDisplayIdFromObjectiveRef,
  parseAgentLaunchFlagText,
  parseObjectiveRef,
  QUEUE_LAUNCH_STATE_PREFERENCE,
  resolveActiveObjective,
  type SelectableObjective
} from '@overlord/contract';

import { flagBoolean, flagValue } from '../args.js';
import { prepareMissionBranch } from '../branch-preparation.js';
import { loadConfig } from '../config.js';
import { resolvePreferredExecutionTargetId } from '../discover-project-local.js';
import { CliError } from '../errors.js';
import { launchAgent } from '../launch.js';
import { printJson } from '../output.js';
import { type CliRuntime } from '../runtime.js';

import { launchFailureMessage, reportHarnessNotes } from './launch-diagnostics.js';
import {
  parseLaunchEnvVarsValue,
  parsePreLaunchCommandsValue,
  recordBranchPrepared,
  resolveLaunchHarnessMode,
  resolveTerminalLaunchSettings
} from './launch-settings.js';
import { asRecord, type ManagementCommand } from './shared.js';

function repeatedLaunchFlags(args: string[], name: string): AgentLaunchFlagDto[] {
  const flags: AgentLaunchFlagDto[] = [];
  for (let index = 0; index < args.length; index += 1) {
    // `--flag=--sandbox=read-only` carries a value that itself starts with `--`, which the
    // two-token form cannot (the argument parser would read it as an unknown `ovld` flag).
    const inline = args[index]?.startsWith(`${name}=`) ? args[index]!.slice(name.length + 1) : null;
    if (inline !== null) {
      const parsed = parseAgentLaunchFlagText(inline);
      if (parsed) flags.push(parsed);
      continue;
    }
    if (args[index] !== name) continue;
    const value = args[index + 1];
    if (value !== undefined) {
      const parsed = parseAgentLaunchFlagText(value);
      if (parsed) flags.push(parsed);
      index += 1;
    }
  }
  return flags;
}

/**
 * The objective a local `ovld launch` acts on without `--objective-id`: the same
 * selection the Protocol Layer makes for unpinned attach.
 */
export function resolveActiveObjectiveId(mission: unknown): string | undefined {
  const objectives = asRecord(mission).objectives;
  if (!Array.isArray(objectives)) return undefined;
  const resolution = resolveActiveObjective(objectives as SelectableObjective[]);
  if (resolution.kind === 'ambiguous') {
    throw new CliError({ message: 'Multiple active objectives; pass --objective-id to launch' });
  }
  return resolution.kind === 'resolved' ? resolution.objective.id : undefined;
}

/** The objective `ovld attach` queues without `--objective-id`. */
export function queueableObjectiveId(mission: unknown): string | undefined {
  const objectives = asRecord(mission).objectives;
  if (!Array.isArray(objectives)) return undefined;
  for (const state of QUEUE_LAUNCH_STATE_PREFERENCE) {
    const match = objectives.find(objective => asRecord(objective).state === state);
    const id = asRecord(match).id;
    if (typeof id === 'string') return id;
  }
  return undefined;
}

/**
 * Find an objective on a fetched mission payload by any of the references a
 * caller may hold: UUID, full display id (`coo:756.k7xm`), or the bare display
 * key. Matching only the UUID would silently miss a `--objective-id` that used
 * the public form, which is the form every prompt and launch command prints.
 */
function findObjectiveByRef(
  mission: unknown,
  objectiveRef: string
): Record<string, unknown> | undefined {
  const objectives = asRecord(mission).objectives;
  if (!Array.isArray(objectives)) return undefined;
  const parsed = parseObjectiveRef(objectiveRef);
  const wanted = objectiveRef.trim().toLowerCase();
  return objectives
    .map(objective => asRecord(objective))
    .find(objective => {
      const id = typeof objective.id === 'string' ? objective.id.toLowerCase() : null;
      const displayId =
        typeof objective.displayId === 'string' ? objective.displayId.toLowerCase() : null;
      const displayKey =
        typeof objective.displayKey === 'string' ? objective.displayKey.toLowerCase() : null;
      if (id === wanted || displayId === wanted) return true;
      if (parsed.kind === 'display_id' && displayKey === parsed.displayKey) return true;
      if (parsed.kind === 'display_key' && displayKey === parsed.displayKey) return true;
      return false;
    });
}

/** The objective UUID for any reference form, falling back to the reference itself. */
function objectiveIdForRef(mission: unknown, objectiveRef: string): string {
  const id = asRecord(findObjectiveByRef(mission, objectiveRef)).id;
  return typeof id === 'string' && id.trim() ? id : objectiveRef;
}

/** The agent already assigned to an objective on a fetched mission payload, if any. */
function objectiveAssignedAgent(mission: unknown, objectiveRef: string): string | undefined {
  const agent = asRecord(findObjectiveByRef(mission, objectiveRef)).assignedAgent;
  return typeof agent === 'string' && agent.trim() ? agent.trim() : undefined;
}

function missionDisplayId(mission: unknown): string {
  const record = asRecord(mission);
  return typeof record.displayId === 'string'
    ? record.displayId
    : typeof record.id === 'string'
      ? record.id
      : 'unknown';
}

export async function queueLaunch({ runtime, parsed, json }: ManagementCommand): Promise<void> {
  const objectiveRef = flagValue(parsed.flags, '--objective-id');
  const missionId =
    parsed.positional[0] ??
    flagValue(parsed.flags, '--mission-id') ??
    missionDisplayIdFromObjectiveRef(objectiveRef);
  const explicitAgent = parsed.positional[1] ?? flagValue(parsed.flags, '--agent');
  if (!missionId) {
    throw new CliError({
      message:
        'Usage: ovld attach <missionId> [agent] (or --objective-id <mission-display-id>.<key>)'
    });
  }
  const mission = await runtime.backend.get<unknown>(
    `/api/missions/${encodeURIComponent(missionId)}`
  );
  const objectiveId = objectiveRef
    ? objectiveIdForRef(mission, objectiveRef)
    : queueableObjectiveId(mission);
  if (!objectiveId)
    throw new CliError({ message: `No launchable objective found for ${missionId}` });
  // Honor an explicit agent; otherwise reuse the agent already stored on the
  // objective (the db is the source of truth) so launching never overrides the
  // chosen agent, and fall back to the configured default rather than codex.
  const agent =
    explicitAgent ?? objectiveAssignedAgent(mission, objectiveId) ?? loadConfig().defaultAgent;
  const request = await runtime.backend.post({
    path: `/api/objectives/${encodeURIComponent(objectiveId)}/launch`,
    body: {
      launchChannel: 'cli',
      agent,
      model: flagValue(parsed.flags, '--model'),
      reasoningEffort: flagValue(parsed.flags, '--thinking')
    }
  });
  if (json) printJson({ request });
  else console.log(`Delegated ${agent} for ${missionDisplayId(mission)}`);
}

export async function launchLocally({
  runtime,
  parsed,
  json,
  rest
}: ManagementCommand): Promise<void> {
  const agent = parsed.positional[0];
  const objectiveRef = flagValue(parsed.flags, '--objective-id');
  // `--objective-id coo:756.k7xm` is a complete address, so a caller who was
  // handed only the objective (the reconnect case) does not need to restate
  // the mission it belongs to.
  const missionId =
    flagValue(parsed.flags, '--mission-id') ??
    parsed.positional[1] ??
    missionDisplayIdFromObjectiveRef(objectiveRef) ??
    undefined;
  if (!agent || !missionId) {
    throw new CliError({
      message:
        'Usage: ovld launch <agent> --mission-id <missionId> (or --objective-id <mission-display-id>.<key>)'
    });
  }
  const workingDirectory = flagValue(parsed.flags, '--working-directory') ?? process.cwd();
  const dryRun = flagBoolean(parsed.flags, '--dry-run');
  const mission = await runtime.backend.get<unknown>(
    `/api/missions/${encodeURIComponent(missionId)}`
  );
  const scopedRuntime: CliRuntime = runtime;
  // The mission's own workspace owns its launch settings; passing it keeps a
  // secondary-workspace launch on the same terminal profile as its runner.
  const missionWorkspaceId =
    typeof asRecord(mission).workspaceId === 'string'
      ? (asRecord(mission).workspaceId as string)
      : null;
  const terminal = await resolveTerminalLaunchSettings({
    runtime: scopedRuntime,
    flags: parsed.flags,
    workspaceId: missionWorkspaceId
  });
  const objectiveId = objectiveRef
    ? objectiveIdForRef(mission, objectiveRef)
    : resolveActiveObjectiveId(mission);
  const executionTargetId = await resolvePreferredExecutionTargetId({
    backend: scopedRuntime.backend,
    workspaceId: missionWorkspaceId
  });
  // Per-project pre-launch commands and launch env vars run/apply before the
  // agent starts. Resolved from the mission's project so a manual launch
  // behaves like a runner one.
  const missionProjectId = asRecord(mission).projectId;
  const projectLaunchSettings =
    typeof missionProjectId === 'string'
      ? await scopedRuntime.backend
          .get<unknown>(`/api/projects/${encodeURIComponent(missionProjectId)}`)
          .then(project => ({
            preLaunchCommands: parsePreLaunchCommandsValue(asRecord(project).preLaunchCommands),
            launchEnvVars: parseLaunchEnvVarsValue(asRecord(project).launchEnvVars)
          }))
          .catch(() => ({
            preLaunchCommands: [] as string[],
            launchEnvVars: {} as Record<string, string>
          }))
      : { preLaunchCommands: [] as string[], launchEnvVars: {} as Record<string, string> };
  const preLaunchCommands = projectLaunchSettings.preLaunchCommands;
  const launchEnvVars = projectLaunchSettings.launchEnvVars;
  const prepared = await prepareMissionBranch({
    runtime: scopedRuntime,
    options: {
      missionId,
      workingDirectory,
      objectiveId: objectiveId ?? undefined,
      dryRun,
      overrideBranch: flagValue(parsed.flags, '--branch'),
      noWorktree: flagBoolean(parsed.flags, '--no-worktree')
    }
  });
  await recordBranchPrepared({
    runtime: scopedRuntime,
    missionId,
    branchAutomation: prepared.branchAutomation
  });

  const harnessMode = await resolveLaunchHarnessMode({
    runtime: scopedRuntime,
    agent,
    workspaceId: missionWorkspaceId,
    launchEnvVars
  });
  const result = await launchAgent({
    runtime: scopedRuntime,
    options: {
      agent,
      harnessMode,
      missionId,
      workingDirectory: prepared.workingDirectory,
      model: flagValue(parsed.flags, '--model'),
      thinking: flagValue(parsed.flags, '--thinking'),
      flags: repeatedLaunchFlags(rest, '--flag'),
      preCommand: flagValue(parsed.flags, '--pre-command'),
      preLaunchCommands: preLaunchCommands.length > 0 ? preLaunchCommands : undefined,
      launchEnvVars: Object.keys(launchEnvVars).length > 0 ? launchEnvVars : undefined,
      executionTargetId: executionTargetId ?? undefined,
      objectiveId: objectiveId ?? undefined,
      ...terminal,
      dryRun
    }
  });
  if (json || dryRun) {
    printJson({ plan: result.plan, status: result.status, signal: result.signal });
  }
  reportHarnessNotes(result);
  if (result.status && result.status !== 0) {
    throw new CliError({
      message: launchFailureMessage({
        status: result.status,
        execution: result.plan.execution,
        terminal
      })
    });
  }
}
