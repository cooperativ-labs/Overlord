import { resolveCodexHarnessMode } from '../agent-session/codex-app-server/launch.js';
import { flagBoolean, flagValue } from '../args.js';
import { type BranchAutomationPayload } from '../branch-preparation.js';
import { fetchAgentHarnessMode } from '../launch-settings.js';
import { type CliRuntime } from '../runtime.js';
import { type TerminalLaunchSettings } from '../terminal-launcher.js';
import { fetchTerminalProfile, terminalProfileToLaunchSettings } from '../terminal-profile.js';

/**
 * The stored terminal profile for this device, as launch settings.
 *
 * A read failure is reported, never swallowed: falling back to
 * `terminalLauncher: null` makes the agent run **inline** in the runner's own
 * process, which under `ovld runner service` (no TTY) is exactly the
 * "Launch command exited with status 1" failure, and under a foreground
 * `ovld runner start` blocks the poll loop behind the agent. The caller passes
 * the workspace it already knows (the claimed request's, or the mission's) so
 * the workspace-scoped launch-settings route is used — see `launch-settings.ts`.
 */
export async function resolveTerminalLaunchSettings({
  runtime,
  flags,
  workspaceId
}: {
  runtime: CliRuntime;
  flags: Map<string, string | true>;
  workspaceId?: string | null;
}): Promise<TerminalLaunchSettings> {
  if (flagBoolean(flags, '--no-terminal')) {
    return { terminalLauncher: null };
  }

  const override = flagValue(flags, '--terminal');
  try {
    const profile = await fetchTerminalProfile({ backend: runtime.backend, workspaceId });
    if (!override) return terminalProfileToLaunchSettings(profile);
    return {
      terminalLauncher: override,
      terminalLaunchPlacement: profile.placement,
      terminalLaunchChord: profile.chord,
      terminalLaunchBackground: profile.background ?? false
    };
  } catch (error) {
    console.error(
      `[overlord] Could not read your terminal profile (${
        error instanceof Error ? error.message : String(error)
      }). ${
        override
          ? `Launching with --terminal ${override} and default placement.`
          : 'The agent will run inline in this process instead of a new terminal window/tab.'
      }`
    );
    return override ? { terminalLauncher: override } : { terminalLauncher: null };
  }
}

/** Coerce an unknown API/claim value to a clean list of pre-launch command strings. */
export function parsePreLaunchCommandsValue(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/** Coerce an unknown API/claim value to a clean name→value launch env-var map. */
export function parseLaunchEnvVarsValue(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const vars: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (key.trim() && typeof raw === 'string') vars[key] = raw;
  }
  return vars;
}

export async function recordBranchPrepared({
  runtime,
  missionId,
  requestId,
  branchAutomation
}: {
  runtime: CliRuntime;
  missionId: string;
  requestId?: string | null;
  branchAutomation: BranchAutomationPayload | null;
}): Promise<void> {
  if (!branchAutomation) return;
  await runtime.backend.post({
    path: `/api/missions/${encodeURIComponent(missionId)}/branch-prepared`,
    body: { requestId: requestId ?? null, branchAutomation }
  });
}

/**
 * Resolve how this launch drives the agent (ADR 0092): the acting user's per-machine setting,
 * the runner's own `OVERLORD_CODEX_APP_SERVER=1`, or the project's launch env var of that name.
 * Only Codex has a second mode; every other agent is a terminal launch.
 */
export async function resolveLaunchHarnessMode({
  runtime,
  agent,
  workspaceId,
  launchEnvVars
}: {
  runtime: CliRuntime;
  agent: string;
  workspaceId?: string | null;
  launchEnvVars?: Record<string, string> | null;
}): Promise<'hooks' | 'appServer'> {
  if (agent !== 'codex') return 'hooks';
  const configuredMode = await fetchAgentHarnessMode({
    backend: runtime.backend,
    workspaceId,
    agent
  });
  return resolveCodexHarnessMode({ agent, configuredMode, launchEnvVars });
}
