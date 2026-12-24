import type { RunnerServiceControlResult } from '../../packages/core/service/local-target/desktop-bridge-contract.ts';

import { type CliResolver, describeCliFailure, type ResolvedCli, runCli } from './cli-resolver.js';

/**
 * Desktop → CLI process-supervision surface for the persistent runner service.
 *
 * The renderer never spawns processes; it asks the shell to run the CLI-owned
 * `ovld runner service <action>` operations (the same commands a user could run
 * manually) and reports the JSON result back. This keeps the CLI as the single
 * owner of local service lifecycle — the shell only starts/stops/monitors it.
 */

export type RunnerServiceAction = 'status' | 'install' | 'start' | 'stop' | 'restart' | 'uninstall';

const ACTION_TIMEOUT_MS = 30_000;

/**
 * Which CLIs may run an action, in order.
 *
 * `install` is the only action that writes the service definition, and it records
 * the program that runs it. The service must keep running from the app's own binary
 * and CLI copy (macOS then lists it as "Overlord", and the runtime matches the app's
 * Electron ABI), so only the bundled copy may install. The other actions read or
 * control the definition that exists: the installed CLI runs them, and the bundled
 * copy takes over when it is broken or too old. All of them are safe to repeat.
 */
function cliCandidates(
  action: RunnerServiceAction,
  { installed, bundled }: { installed: ResolvedCli | null; bundled: ResolvedCli | null }
): ResolvedCli[] {
  const candidates = action === 'install' ? [bundled] : [installed, bundled];
  return candidates.filter(cli => cli !== null);
}

type Attempt = { ok: true; status: Record<string, unknown> | null } | { ok: false; error: string };

async function attempt({
  cli,
  action,
  args,
  env,
  hasFallback
}: {
  cli: ResolvedCli;
  action: RunnerServiceAction;
  args: string[];
  env: NodeJS.ProcessEnv;
  hasFallback: boolean;
}): Promise<Attempt> {
  try {
    const result = await runCli({ cli, args, env, timeoutMs: ACTION_TIMEOUT_MS });
    if (result.exitCode !== 0) return { ok: false, error: describeCliFailure(result) };
    const text = result.stdout.trim();
    let status: unknown;
    try {
      status = JSON.parse(text);
    } catch {
      return { ok: false, error: `Unexpected CLI output: ${text.slice(0, 500)}` };
    }
    if (!status || typeof status !== 'object' || Array.isArray(status)) {
      return { ok: false, error: `Unexpected CLI output: ${text.slice(0, 500)}` };
    }
    // CLIs from before `service` was reported cannot say what the service runs.
    if (action === 'status' && hasFallback && !('service' in status)) {
      return { ok: false, error: 'its status report is from an older version' };
    }
    return { ok: true, status: status as Record<string, unknown> };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Run one `ovld runner service <action>` command and return its parsed JSON status
 * with the CLI that produced it. Never throws across the IPC boundary — failures
 * come back as `{ ok: false, error }`.
 */
export async function runRunnerServiceControl({
  action,
  resolver,
  backendUrl,
  extraArgs = []
}: {
  action: RunnerServiceAction;
  resolver: CliResolver;
  /**
   * The active backend, captured by an install. CLI authentication is separate from
   * the desktop session. Null leaves the CLI to its own configuration.
   */
  backendUrl: string | null;
  extraArgs?: string[];
}): Promise<RunnerServiceControlResult> {
  const args = ['runner', 'service', action, ...extraArgs, '--json'];
  const env = backendUrl ? { OVERLORD_BACKEND_URL: backendUrl } : {};
  try {
    const candidates = cliCandidates(action, await resolver.resolve());
    let note: string | null = null;
    let failure: RunnerServiceControlResult | null = null;
    for (const [index, cli] of candidates.entries()) {
      const hasFallback = index < candidates.length - 1;
      const outcome = await attempt({ cli, action, args, env, hasFallback });
      const info = { ...cli.info, note: note ?? cli.info.note };
      if (outcome.ok) return { ok: true, status: outcome.status, error: null, cli: info };
      failure = { ok: false, status: null, error: outcome.error, cli: info };
      note = `The CLI installed at ${cli.info.path} could not run this (${outcome.error.slice(0, 300)}), so the app used its own copy.`;
    }
    return (
      failure ?? {
        ok: false,
        status: null,
        error:
          action === 'install'
            ? 'The CLI that ships with the Overlord app is missing. Reinstall the app, then install the service again.'
            : 'No Overlord CLI was found on this device.',
        cli: null
      }
    );
  } catch (error) {
    return {
      ok: false,
      status: null,
      error: error instanceof Error ? error.message : String(error),
      cli: null
    };
  }
}
