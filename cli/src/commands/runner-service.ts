import { flagBoolean, parseArgs } from '../args.js';
import { loadConfig, resolveBackendUrl } from '../config.js';
import { CliError } from '../errors.js';
import { printJson, printKeyValue } from '../output.js';
import {
  buildRunnerServiceEnv,
  describeRunnerServiceExecutable,
  inspectInstalledLaunchdPlist,
  readRunnerServiceState,
  resolveOvldInvocation,
  resolveServiceManager,
  runnerServiceReinstallHint,
  writeRunnerServiceState
} from '../runner-service.js';

/**
 * `ovld runner service <install|start|stop|restart|status|uninstall>` — manage
 * the OS-level persistent runner service. The desktop Settings panel and the
 * sidebar runner control invoke exactly these operations, so this is the single
 * owner of local service lifecycle.
 */
export async function runRunnerServiceCommand({
  parsed,
  json
}: {
  parsed: ReturnType<typeof parseArgs>;
  json: boolean;
}): Promise<void> {
  const action = parsed.positional[1] ?? 'status';
  const manager = resolveServiceManager();
  if (!manager) {
    throw new CliError({
      message: `Persistent runner service is not supported on ${process.platform} yet. Use \`ovld runner start\` for a foreground runner.`
    });
  }

  if (action === 'status') {
    const runState = await manager.status();
    const state = readRunnerServiceState();
    const publisher =
      process.platform !== 'darwin' || !state.execProgram
        ? 'unknown'
        : state.execProgram.includes('.app/Contents/MacOS/')
          ? 'overlord'
          : 'node';
    const inspected =
      manager.kind === 'launchd' && runState.installed
        ? inspectInstalledLaunchdPlist(manager.unitPath())
        : null;
    const processType = inspected?.processType ?? null;
    const reinstallHint = runnerServiceReinstallHint({
      installed: runState.installed,
      publisher,
      processType,
      ...(inspected ? { path: inspected.path } : {})
    });
    const service = runState.installed ? describeRunnerServiceExecutable(state) : null;
    const payload = {
      supported: true,
      kind: manager.kind,
      identifier: manager.identifier,
      unitPath: manager.unitPath(),
      installed: runState.installed,
      running: runState.running,
      backendUrl: state.backendUrl,
      installedAt: state.installedAt,
      lastHeartbeatAt: state.lastHeartbeatAt,
      lastClaimedAt: state.lastClaimedAt,
      lastLaunchedAt: state.lastLaunchedAt,
      lastError: state.lastError,
      currentPollIntervalMs: state.currentPollIntervalMs,
      publisher,
      service,
      processType,
      path: inspected?.path ?? null,
      reinstallHint
    };
    if (json) printJson(payload);
    else {
      printKeyValue({
        Service: `${manager.kind} (${manager.identifier})`,
        Installed: runState.installed ? 'yes' : 'no',
        Running: runState.running,
        Publisher: publisher === 'unknown' ? '(unknown)' : publisher,
        ...(service
          ? {
              Runs: `${service.cliPath ?? service.program} (${service.version ?? 'unknown version'})`
            }
          : {}),
        ...(processType ? { 'Process type': processType } : {}),
        Backend: state.backendUrl ?? '(unknown)',
        'Last heartbeat': state.lastHeartbeatAt ?? '(never)',
        'Last launched': state.lastLaunchedAt ?? '(never)',
        'Poll interval': state.currentPollIntervalMs
          ? `${state.currentPollIntervalMs}ms`
          : '(idle)',
        'Last error': state.lastError ?? '(none)'
      });
      if (reinstallHint) console.log(`\nNote: ${reinstallHint}`);
    }
    return;
  }

  if (action === 'install') {
    const config = loadConfig();
    const backendUrl = resolveBackendUrl(config);
    const invocation = resolveOvldInvocation();
    const env = buildRunnerServiceEnv({
      backendUrl,
      runAsElectronNode: invocation.runAsElectronNode
    });
    const autoStart = !flagBoolean(parsed.flags, '--no-start');
    await manager.install({ invocation, env, autoStart });
    writeRunnerServiceState({
      ...readRunnerServiceState(),
      serviceKind: manager.kind,
      serviceIdentifier: manager.identifier,
      execProgram: invocation.program,
      execArgs: invocation.args,
      backendUrl,
      installedAt: new Date().toISOString(),
      lastError: null
    });
    const runState = await manager.status();
    if (json) printJson({ started: autoStart, ...runState });
    else
      console.log(
        `Persistent runner installed (${manager.kind}) and ${autoStart ? 'started' : 'not started'}.` +
          (manager.kind === 'launchd'
            ? ' Re-running install rewrites the LaunchAgent (ProcessType Interactive and PATH prefix); app auto-update respawns the process but does not rewrite the plist.'
            : '')
      );
    return;
  }

  if (action === 'start' || action === 'stop' || action === 'restart') {
    await manager[action]();
    const runState = await manager.status();
    if (json) printJson({ action, ...runState });
    else console.log(`Persistent runner ${action} complete (running: ${runState.running}).`);
    return;
  }

  if (action === 'uninstall') {
    await manager.uninstall();
    writeRunnerServiceState({
      ...readRunnerServiceState(),
      serviceKind: null,
      serviceIdentifier: null,
      installedAt: null
    });
    if (json) printJson({ uninstalled: true });
    else console.log('Persistent runner uninstalled.');
    return;
  }

  throw new CliError({
    message:
      'Usage: ovld runner service <install|start|stop|restart|status|uninstall> [--no-start] [--json]'
  });
}
