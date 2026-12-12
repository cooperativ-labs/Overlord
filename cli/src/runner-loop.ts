import {
  applyPollJitter,
  captureRunnerSupervisorIdentity,
  FALLBACK_POLL_INTERVAL_MS,
  patchRunnerServiceState,
  readRunnerServiceState,
  shouldRestartRunnerSupervisor
} from './runner-service.js';

export type RunnerPollResult = { launched: boolean; longPoll: boolean; processed?: boolean };

/**
 * A claim from a machine that never declared an execution target. Retrying cannot
 * fix it, so it ends the runner loop.
 */
export function isNoExecutionTargetRegisteredError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'no_execution_target_registered') return true;
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('no_execution_target_registered') ||
    message.includes('No execution target is registered')
  );
}

/**
 * The long-lived poll loop behind both `ovld runner start` and `ovld runner
 * supervise`. It owns only the loop and fallback polling; each poll delegates to
 * the same one-shot claim-and-launch closure used by `ovld runner once`, so
 * claim, worktree, terminal, and launch behavior are never duplicated.
 *
 * `serviceManaged` is true only for `supervise`, which an OS service manager
 * keeps alive: it persists the service-state heartbeat that `runner service
 * status` reads, and exits when its executable is replaced so the manager
 * restarts the installed build. A foreground runner does neither, because it
 * must not overwrite the service's diagnostics and nothing would respawn it.
 */
export async function runRunnerLoop({
  runOnce,
  serviceManaged,
  sleep = ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
  random = Math.random
}: {
  runOnce: () => Promise<RunnerPollResult>;
  serviceManaged: boolean;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}): Promise<never> {
  const initialExecutableIdentity = serviceManaged ? captureRunnerSupervisorIdentity() : null;
  for (;;) {
    if (
      initialExecutableIdentity &&
      shouldRestartRunnerSupervisor({
        initial: initialExecutableIdentity,
        current: captureRunnerSupervisorIdentity()
      })
    ) {
      // launchd KeepAlive and systemd Restart both respawn a clean exit. A
      // non-zero exit would be reported as a crash instead of an intentional
      // handoff to the newly installed program.
      console.error(
        'Runner supervisor executable was replaced or removed; exiting cleanly so the service manager restarts the installed build.'
      );
      process.exit(0);
    }
    const now = new Date();
    let result: RunnerPollResult = { launched: false, longPoll: false };
    let lastError: string | null = null;
    try {
      result = await runOnce();
    } catch (error) {
      // An undeclared machine is a configuration error, not a transient poll
      // failure: surface it and exit non-zero. Every other failure, including a
      // failed launch, must not end the runner, or queued work has no claimer.
      if (isNoExecutionTargetRegisteredError(error)) throw error;
      lastError = error instanceof Error ? error.message : String(error);
      // The persistent service has no interactive terminal. Mirror the exact
      // diagnostic persisted below to stderr so launchd/systemd captures it in
      // the durable service error log as well.
      console.error(`[overlord] Runner poll failed: ${lastError}`);
    }
    if (serviceManaged) {
      const state = readRunnerServiceState();
      patchRunnerServiceState({
        lastHeartbeatAt: now.toISOString(),
        lastClaimedAt:
          result.launched || result.processed ? now.toISOString() : state.lastClaimedAt,
        lastLaunchedAt: result.launched ? now.toISOString() : state.lastLaunchedAt,
        // Reflect the latest poll's outcome rather than falling back to the stored
        // value. A successful poll must clear a resolved failure (for example, an
        // auth error from before login) instead of leaving the desktop status box
        // stuck on "Runner error"; persistent failures recur on every poll.
        lastError,
        currentPollIntervalMs: FALLBACK_POLL_INTERVAL_MS
      });
    }
    // Postgres holds idle claims for the bounded long-poll; sleeping here would
    // reintroduce the egress-heavy polling gap after every timeout/wake.
    if (!result.longPoll) {
      await sleep(applyPollJitter(FALLBACK_POLL_INTERVAL_MS, random));
    }
  }
}
