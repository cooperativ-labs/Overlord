import { type LaunchAgentResult } from '../launch.js';
import { redactSecrets } from '../redact-secrets.js';
import { type TerminalLaunchSettings } from '../terminal-launcher.js';

/**
 * Why a launch command exited non-zero, in terms a user can act on.
 *
 * The bare "Launch command exited with status 1" said nothing about *what* ran:
 * the same message covered a missing agent binary, an inline spawn with no TTY,
 * and a terminal launcher that could not open. Name the resolved invocation and
 * the terminal it used (or the fact that there was none) so the mission event and
 * the runner service log both carry the cause.
 */
const MAX_RUNNER_FAILURE_MESSAGE_LENGTH = 1_200;

/** Keep launch diagnostics useful without letting env-bearing command text leak. */
export function sanitizeRunnerFailureMessage(value: unknown): string {
  const redacted = redactSecrets(value);
  return redacted.length <= MAX_RUNNER_FAILURE_MESSAGE_LENGTH
    ? redacted
    : `${redacted.slice(0, MAX_RUNNER_FAILURE_MESSAGE_LENGTH)}… [truncated]`;
}

export function launchFailureMessage({
  status,
  execution,
  terminal
}: {
  status: number | null;
  execution: { display: string; terminal: string | null };
  terminal: TerminalLaunchSettings;
}): string {
  const where = execution.terminal
    ? `in ${execution.terminal}${
        terminal.terminalLaunchPlacement ? ` (${terminal.terminalLaunchPlacement})` : ''
      }`
    : 'inline (no terminal launcher resolved for this device)';
  return sanitizeRunnerFailureMessage(
    `Launch command exited with status ${status ?? 'unknown'} running ${where}: ${execution.display}`
  );
}

/** Print the non-fatal notes a launch produced about its harness mode. */
export function reportHarnessNotes(result: LaunchAgentResult): void {
  for (const warning of result.plan.harnessWarnings ?? []) {
    console.error(`[overlord] ${warning}`);
  }
  if (result.plan.controlPlane && result.supervisorPid) {
    console.error(
      `[overlord] Codex app-server session started (supervisor pid ${result.supervisorPid}). ` +
        `Attach a terminal with: ovld agent-session attach --channel-id ${result.plan.controlPlane.channelId}`
    );
  }
}
