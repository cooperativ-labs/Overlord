import { normalizeAgentLaunchFlags } from '@overlord/contract';
import { CLAUDE_WAKE } from '@overlord/core/service/claude-cloud-wake-policy';
import {
  executeLocalTargetMutation,
  parseMutationFromMetadata
} from '@overlord/core/service/local-target-mutation-runner';
import { launchSessionSnapshotFromMetadata } from '@overlord/core/service/terminal-profile-types';

import { flagBoolean, flagValue, parseArgs } from '../args.js';
import { prepareMissionBranch } from '../branch-preparation.js';
import { clientDeviceIdentity } from '../device-identity.js';
import { CliError } from '../errors.js';
import { launchAgent } from '../launch.js';
import { printJson } from '../output.js';
import { reportRunnerResourceObservations } from '../resource-observations.js';
import { runnerRegistrationPayload } from '../runner-identity.js';
import { isNoExecutionTargetRegisteredError, runRunnerLoop } from '../runner-loop.js';
import { type CliRuntime } from '../runtime.js';

import {
  launchFailureMessage,
  reportHarnessNotes,
  sanitizeRunnerFailureMessage
} from './launch-diagnostics.js';
import {
  parseLaunchEnvVarsValue,
  recordBranchPrepared,
  resolveLaunchHarnessMode,
  resolveTerminalLaunchSettings
} from './launch-settings.js';
import { runRunnerServiceCommand } from './runner-service.js';
import { asRecord } from './shared.js';

/**
 * The runner service cannot host an interactive agent inline without a TTY. A Codex objective in
 * app-server mode needs none: the supervisor runs the session, and a person attaches later.
 */
export function shouldRefuseInlineRunnerLaunch({
  dryRun,
  terminalLauncher,
  executionProvider,
  stdoutIsTTY,
  harnessMode
}: {
  dryRun: boolean;
  terminalLauncher?: string | null;
  executionProvider?: string | null;
  stdoutIsTTY?: boolean;
  harnessMode?: string | null;
}): boolean {
  if (harnessMode === 'appServer') return false;
  return !dryRun && !terminalLauncher && executionProvider !== 'latch' && !stdoutIsTTY;
}

export async function runRunnerOnce({
  runtime,
  parsed,
  json
}: {
  runtime: CliRuntime;
  parsed: ReturnType<typeof parseArgs>;
  json: boolean;
}): Promise<{ launched: boolean; longPoll: boolean; processed?: boolean }> {
  let claim: unknown;
  try {
    claim = await runtime.backend.post<unknown>({
      path: '/api/runner/claim',
      body: {
        projectId: flagValue(parsed.flags, '--project-id'),
        ...clientDeviceIdentity(),
        // Contract v40: the claim poll doubles as this runner instance's
        // heartbeat, so local target liveness reflects a runner that can
        // actually take work rather than any CLI traffic from the machine.
        ...runnerRegistrationPayload()
      }
    });
  } catch (error) {
    // Contract v39: starting a runner never declares an execution target. A
    // machine nobody declared is unconfigured, not a new target, so say so and
    // stop instead of polling forever against work it can never claim.
    if (isNoExecutionTargetRegisteredError(error)) {
      throw new CliError({
        message: `${error instanceof Error ? error.message : String(error)}\nThe runner will not register a target for you — declare this machine first, then start it again.`
      });
    }
    throw error;
  }
  const request = asRecord(claim).request;
  const longPoll = asRecord(claim).longPoll === true;
  if (!request) return { launched: false, longPoll };
  const requestRecord = asRecord(request);
  const requestId = String(requestRecord.id);
  const projectId = String(requestRecord.projectId ?? '');
  const executionTargetId =
    typeof requestRecord.executionTargetId === 'string'
      ? requestRecord.executionTargetId.trim()
      : '';
  const mutation = parseMutationFromMetadata(requestRecord.metadata);
  // Project resource reads and writes are private, owner-only jobs (ADR 0111, 0117).
  const privateResourceRead =
    mutation?.capability === 'readProjectResource' ||
    mutation?.capability === 'writeProjectResource';
  const privateWake = mutation?.capability === CLAUDE_WAKE;
  if (projectId && executionTargetId && !privateResourceRead && !privateWake) {
    try {
      await reportRunnerResourceObservations({
        backend: runtime.backend,
        projectId,
        executionTargetId
      });
    } catch {
      // Observation writeback is best-effort; launch should still proceed.
    }
  }
  try {
    // This call must stay INSIDE the try: it is the claim-to-launch handoff, and a failure
    // here (transient network error, a 409 because the request was cleared under us, an
    // auth blip) used to escape before any reporting ran. The request then sat in `claimed`
    // with no `failed` event and no `last_error`, the claim query only ever reconsiders
    // `queued` rows, and an expired claim moves to the terminal `expired` status — so the
    // work was never retried and the UI kept rendering "Queued" forever with nothing
    // anywhere saying why. Reporting the failure returns the objective to a launchable
    // state on the first poll instead of stranding it until someone clears the queue.
    if (!privateResourceRead && !privateWake) {
      await runtime.backend.post({ path: `/api/runner/requests/${requestId}/launching` });
    }
    if (mutation) {
      const mutationResult = await executeLocalTargetMutation({
        mutation,
        authorizeAlert: async () => {
          await runtime.backend.post({ path: `/api/runner/requests/${requestId}/launching` });
        },
        workingDirectory:
          typeof requestRecord.workingDirectory === 'string' ? requestRecord.workingDirectory : null
      });
      // Report *both* outcomes through `/completed`. A typed failure is an
      // answer — the caller waiting on this job needs the code and message, not
      // a bare `failed` status — and storing it is what releases that waiter.
      // `/completed` sets the request to `failed` for a failure envelope, so the
      // queue state is the same as the old `/failed` post.
      await runtime.backend.post({
        path: `/api/runner/requests/${requestId}/completed`,
        body: { mutationResult }
      });
      // An absent session is an expected inspection outcome. The backend
      // removes its stale mapping; preserve the envelope without marking the
      // supervisor unhealthy or reporting an already-completed request twice.
      const absentSession =
        mutation.capability === 'inspectLatchSession' &&
        !mutationResult.ok &&
        mutationResult.code === 'LATCH_SESSION_ABSENT';
      if (privateWake) {
        if (json) printJson({ requestId, processed: true });
        return { launched: false, longPoll, processed: true };
      }
      if (privateResourceRead) {
        if (json) printJson({ requestId, processed: true });
        else
          console.log(
            `Completed project resource ${mutation.capability === 'writeProjectResource' ? 'write' : 'read'} for ${requestRecord.projectId}`
          );
        return { launched: false, longPoll, processed: true };
      }
      if (!mutationResult.ok && !absentSession) {
        throw new CliError({ message: mutationResult.message });
      }
      if (json) printJson({ request, mutationResult });
      else {
        const scope = requestRecord.missionId ?? requestRecord.projectId;
        console.log(`Completed ${mutation.capability} for ${scope}`);
      }
      return { launched: false, longPoll, processed: true };
    }

    // The execution request's agent is decided upstream from the objective row,
    // so a missing value is an invariant violation — never silently substitute a
    // default agent, which would launch work as the wrong tool. Fail the request
    // up front (the catch below reports it) so the cause surfaces instead of being
    // masked, and so no branch/terminal work is done for a request that can't run.
    const requestedAgent =
      typeof requestRecord.requestedAgent === 'string' ? requestRecord.requestedAgent.trim() : '';
    if (!requestedAgent) {
      throw new CliError({
        message: `Execution request ${requestId} has no agent; the objective must specify one before it can be launched.`
      });
    }
    const launchConfig = asRecord(requestRecord.launchConfig);
    // Launch settings are workspace-scoped: address the claimed request's own
    // workspace so a secondary-workspace run reads the same profile the user
    // configured, and so the read does not 400 (see `launch-settings.ts`).
    const requestWorkspaceId =
      typeof requestRecord.workspaceId === 'string' ? requestRecord.workspaceId : null;
    const terminal = await resolveTerminalLaunchSettings({
      runtime,
      flags: parsed.flags,
      workspaceId: requestWorkspaceId
    });
    const missionId = String(requestRecord.missionId);
    const dryRun = flagBoolean(parsed.flags, '--dry-run');
    const prepared = await prepareMissionBranch({
      runtime,
      options: {
        missionId,
        workingDirectory: String(requestRecord.workingDirectory ?? process.cwd()),
        objectiveId: String(requestRecord.objectiveId ?? ''),
        dryRun,
        overrideBranch: flagValue(parsed.flags, '--branch'),
        noWorktree: flagBoolean(parsed.flags, '--no-worktree')
      }
    });
    await recordBranchPrepared({
      runtime,
      missionId,
      requestId,
      branchAutomation: prepared.branchAutomation
    });
    const launchSession = launchSessionSnapshotFromMetadata(asRecord(requestRecord.metadata));
    const claimedLaunchEnvVars = parseLaunchEnvVarsValue(requestRecord.launchEnvVars);
    const harnessMode = await resolveLaunchHarnessMode({
      runtime,
      agent: requestedAgent,
      workspaceId: requestWorkspaceId,
      launchEnvVars: claimedLaunchEnvVars
    });
    // A runner must hand the agent a terminal of its own (a launcher window/tab,
    // or a Latch session). With neither, `launchAgent` spawns the agent inline on
    // the runner's own stdio: under the persistent runner service there is no TTY
    // at all, so an interactive agent exits immediately and the only trace is a
    // bare "Launch command exited with status 1". Refuse up front with the repair
    // instruction instead of producing that unexplained exit code.
    if (
      shouldRefuseInlineRunnerLaunch({
        dryRun,
        terminalLauncher: terminal.terminalLauncher,
        executionProvider: launchSession?.executionProvider.kind,
        stdoutIsTTY: process.stdout.isTTY,
        harnessMode
      })
    ) {
      throw new CliError({
        message:
          `Refusing to launch ${requestedAgent} inline: this runner has no TTY and no terminal ` +
          'launcher is configured for this device, so the agent would have nowhere to run. ' +
          'Set a terminal in Settings → Terminal & IDE (or run `ovld setup`), or select the ' +
          'Latch execution provider for this target, then re-run the objective.'
      });
    }
    const result = await launchAgent({
      runtime,
      options: {
        agent: requestedAgent,
        harnessMode,
        missionId,
        workingDirectory: prepared.workingDirectory,
        model:
          typeof requestRecord.requestedModel === 'string'
            ? requestRecord.requestedModel
            : undefined,
        thinking:
          typeof requestRecord.requestedReasoningEffort === 'string'
            ? requestRecord.requestedReasoningEffort
            : undefined,
        flags: normalizeAgentLaunchFlags(launchConfig.flags),
        preCommand:
          typeof launchConfig.preCommand === 'string' ? launchConfig.preCommand : undefined,
        preLaunchCommands: Array.isArray(requestRecord.preLaunchCommands)
          ? requestRecord.preLaunchCommands.filter(
              (value): value is string => typeof value === 'string'
            )
          : undefined,
        launchEnvVars: claimedLaunchEnvVars,
        executionRequestId: requestId,
        executionTargetId: executionTargetId || undefined,
        objectiveId:
          typeof requestRecord.objectiveId === 'string' ? requestRecord.objectiveId : undefined,
        launchSession,
        ...terminal,
        dryRun
      }
    });
    if (result.providerFallbackWarning) {
      console.error(`[overlord] ${result.providerFallbackWarning}`);
    }
    reportHarnessNotes(result);
    if (result.viewerOpen && result.viewerOpen.ok === false) {
      console.error(`[overlord] ${result.viewerOpen.warning}`);
    }
    if (result.status && result.status !== 0) {
      throw new CliError({
        message: launchFailureMessage({
          status: result.status,
          execution: result.plan.execution,
          terminal
        })
      });
    }
    await runtime.backend.post({
      path: `/api/runner/requests/${requestId}/launched`,
      body: result.providerSession ? { providerSession: result.providerSession } : {}
    });
    if (json || dryRun) {
      printJson({
        request,
        plan: result.plan,
        status: result.status,
        providerSession: result.providerSession ?? null,
        viewerOpen: result.viewerOpen ?? null,
        providerFallbackWarning: result.providerFallbackWarning ?? null
      });
    } else {
      console.log(`Launched ${requestedAgent} for ${requestRecord.missionId}`);
    }
    return { launched: true, longPoll };
  } catch (error) {
    // Best-effort: the report is how the backend learns this claim died, but a
    // failure to report must never replace the real error with "could not reach
    // the backend" or a 409 from a request that is already terminal — that is
    // what the supervisor writes to `runner-service.json` and shows the user.
    try {
      await runtime.backend.post({
        path: `/api/runner/requests/${requestId}/failed`,
        body: {
          error: sanitizeRunnerFailureMessage(error instanceof Error ? error.message : error)
        }
      });
    } catch {
      // Reporting failed too; surface the original cause below.
    }
    throw error;
  }
}

export async function runRunnerCommand({
  runtime,
  parsed,
  json
}: {
  runtime: CliRuntime;
  parsed: ReturnType<typeof parseArgs>;
  json: boolean;
}): Promise<void> {
  const sub = parsed.positional[0] ?? 'status';
  if (sub === 'status') {
    const result = await runtime.backend.get<unknown>('/api/runner/status');
    if (json) printJson(result);
    else printJson(result);
    return;
  }
  if (sub === 'clear' || sub === 'clear-all') {
    // The queue is addressed by objective, so accept the display id users read
    // off a prompt (`coo:756.k7xm`) as readily as the positional UUID.
    const objectiveRef =
      sub === 'clear'
        ? (parsed.positional[1] ?? flagValue(parsed.flags, '--objective-id'))
        : undefined;
    const result = await runtime.backend.post({
      path: '/api/runner/clear',
      body: {
        objectiveId: objectiveRef,
        projectId: flagValue(parsed.flags, '--project-id')
      }
    });
    if (json) printJson(result);
    else console.log(`Cleared ${asRecord(result).cleared ?? 0} execution request(s).`);
    return;
  }
  if (sub === 'service') {
    await runRunnerServiceCommand({ parsed, json });
    return;
  }
  if (sub !== 'once' && sub !== 'start' && sub !== 'supervise') {
    throw new CliError({
      message:
        'Usage: ovld runner once|start|supervise|status|clear <objectiveId>|clear-all|service <install|start|stop|restart|status|uninstall>'
    });
  }

  // A long-running runner reports this machine's live Codex models (at start, then every few
  // hours) so the workspace model picker offers what its launches can run. Never awaited and
  // never fatal: a missing Codex or a missing permission only skips the report.
  const { createRunnerCodexModelsReporter } = await import('../codex-models.js');
  const { resolveLaunchSettingsWorkspaceId } = await import('../launch-settings.js');
  const codexModelsReporter = createRunnerCodexModelsReporter({
    backend: runtime.backend,
    resolveWorkspaceId: () => resolveLaunchSettingsWorkspaceId({ backend: runtime.backend })
  });
  const runOnce = () => {
    if (sub !== 'once') void codexModelsReporter.tick();
    return runRunnerOnce({ runtime, parsed, json });
  };

  if (sub === 'once') {
    const result = await runOnce();
    if (!result.launched && !result.processed) {
      if (json) printJson({ launched: false });
      else console.log('No claimable execution requests.');
    }
    return;
  }

  const serviceManaged = sub === 'supervise';
  if (!json) {
    console.log(
      `Runner ${serviceManaged ? 'supervisor ' : ''}started. Polling for execution requests.`
    );
  }
  await runRunnerLoop({ runOnce, serviceManaged });
}
