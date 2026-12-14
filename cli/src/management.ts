import { flagBoolean, flagValue, parseArgs } from './args.js';
import { type BackendConfigResult, configureBackend } from './backend-config.js';
import { CliError } from './errors.js';
import { printJson } from './output.js';

const BACKEND_INTRO = () => {
  console.log('Choose an Overlord backend before continuing.');
  console.log(
    'Use local for a Desktop/local backend on this machine, or cloud for a hosted Overlord backend.'
  );
};

const MANAGEMENT_PRESENTATION = {
  intro: BACKEND_INTRO,
  nonInteractiveMessage:
    'Interactive backend configuration requires a TTY. Run `ovld config set local [url]` or `ovld config set cloud <url>`.'
};

async function configureBackendFromArgs({
  parsed,
  json
}: {
  parsed: ReturnType<typeof parseArgs>;
  json: boolean;
}): Promise<void> {
  const {
    DEFAULT_LOCAL_BACKEND_URL,
    findEffectiveConfigPath,
    loadConfig,
    resolveConfigWritePath,
    resolveBackendUrl
  } = await import('./config.js');

  const sub = parsed.positional[0] ?? 'list';
  const targetPath = resolveConfigWritePath();
  const current = loadConfig(targetPath);

  if (sub === 'list') {
    const effectivePath = findEffectiveConfigPath();
    const mode = current.backendUrl ? current.backendMode : 'unset';
    const backendUrl = resolveBackendUrl(current);
    if (json) {
      printJson({
        config: current,
        path: effectivePath,
        backend: {
          configured: mode !== 'unset',
          mode,
          url: backendUrl
        }
      });
    } else {
      console.log(`config_path=${effectivePath ?? '(not configured)'}`);
      console.log(`backend_mode=${mode}`);
      console.log(`backend_url=${backendUrl}`);
      console.log(`web_host=${current.webHost}`);
      console.log(`web_port=${current.webPort}`);
      console.log(`default_agent=${current.defaultAgent}`);
    }
    return;
  }

  if (sub === 'get') {
    const key = parsed.positional[1] ?? 'backend';
    const values: Record<string, string | number | boolean | null> = {
      backend: current.backendUrl ?? `default local (${DEFAULT_LOCAL_BACKEND_URL})`,
      backend_mode: current.backendMode,
      backend_url: resolveBackendUrl(current),
      web_host: current.webHost,
      web_port: current.webPort,
      default_agent: current.defaultAgent
    };
    if (!(key in values)) throw new CliError({ message: `Unknown config key: ${key}` });
    if (json) printJson({ key, value: values[key] });
    else console.log(`${key}=${values[key] ?? ''}`);
    return;
  }

  if (sub !== 'set') {
    throw new CliError({
      message: 'Usage: ovld config list|get <key>|set [local [url]|cloud <url>]'
    });
  }

  const target = parsed.positional[1];
  const value = parsed.positional[2] ?? flagValue(parsed.flags, '--url');

  const result = target
    ? await configureBackend({ interactive: false, args: { target, url: value } })
    : await configureBackend({ interactive: true, presentation: MANAGEMENT_PRESENTATION });

  if (json) printJson(result);
  else {
    console.log(`Configured ${result.mode} backend at ${result.url}`);
    console.log(`Wrote ${result.configPath}`);
  }
}

async function runAuthStatusCommand({ json }: { json: boolean }): Promise<void> {
  const { resolveAuthStatus } = await import('./auth-status.js');
  const status = await resolveAuthStatus();

  if (json) {
    printJson(status);
    return;
  }

  console.log(`backend_url=${status.backendUrl}`);
  console.log(`backend_mode=${status.backendMode}`);
  console.log(`config_path=${status.configPath ?? '(not configured)'}`);
  console.log(`logged_in=${status.loggedIn ? 'true' : 'false'}`);
  console.log(`credential_source=${status.credentialSource}`);
  if (status.credentialType) console.log(`credential_type=${status.credentialType}`);
  if (status.credentialsPath) console.log(`credentials_path=${status.credentialsPath}`);
  if (status.expiresAt) {
    const remaining = status.expired
      ? 'expired'
      : status.expiresInDays !== null
        ? `${status.expiresInDays} day(s) remaining`
        : 'unknown';
    console.log(`expires_at=${status.expiresAt} (${remaining})`);
  }
  if (status.validationError) console.log(`validation_error=${status.validationError}`);
}

/**
 * `ovld auth repair` — the recovery path the mission skill tells agents to run
 * after an auth/session failure. It reconciles stored credentials with the
 * backend instead of silently leaving a broken auth.json in place (the 401
 * handler is intentionally non-destructive, so nothing else clears stale creds).
 *
 * Behavior:
 *  - Healthy session -> report and exit 0, no changes.
 *  - Env-var token is the source and it's broken -> stored file can't fix it;
 *    tell the caller to refresh the environment variable.
 *  - Stored creds broken/expired/mismatched -> delete the stale auth.json and
 *    run the interactive login flow to mint a fresh credential.
 */
async function runAuthRepairCommand({
  rest,
  json
}: {
  rest: string[];
  json: boolean;
}): Promise<void> {
  const { resolveAuthStatus } = await import('./auth-status.js');
  const status = await resolveAuthStatus();

  if (status.loggedIn) {
    if (json) {
      printJson({ ok: true, action: 'none', reason: 'healthy', status });
    } else {
      console.log('Authentication is healthy; no repair needed.');
      if (status.expiresAt && !status.expired && status.expiresInDays !== null) {
        console.log(
          `Credential expires ${status.expiresAt} (${status.expiresInDays} day(s) remaining).`
        );
      }
    }
    return;
  }

  if (status.credentialSource === 'environment') {
    throw new CliError({
      message:
        'Your credential comes from an environment variable (OVERLORD_USER_TOKEN / OVLD_USER_TOKEN / USER_TOKEN) and cannot be repaired from disk.\n' +
        `Refresh that variable with a valid token${status.validationError ? ` (backend said: ${status.validationError})` : ''}.`
    });
  }

  const { clearStoredAuthCredentials, readStoredAuthCredentials } =
    await import('./auth-credentials.js');
  const hadStored = readStoredAuthCredentials() !== null;
  if (hadStored) {
    // Deliberate reset: unlike the 401 handler, repair is the explicit "fix my
    // login" path, so clearing the stale file here is expected and safe.
    clearStoredAuthCredentials();
    if (!json) console.log('Cleared stale stored credentials; re-authenticating...');
  } else if (!json) {
    console.log('No stored credentials found; starting a fresh login...');
  }

  // Fall through to the standard interactive login to mint a fresh credential.
  await runAuthLoginFlow({ parsed: parseArgs(rest.filter(arg => arg !== 'repair')), json });
}

async function runAuthCommand({ rest, json }: { rest: string[]; json: boolean }): Promise<void> {
  const parsed = parseArgs(rest);
  const sub = parsed.positional[0] ?? 'login';

  if (sub === 'status') {
    await runAuthStatusCommand({ json });
    return;
  }

  if (sub === 'repair') {
    await runAuthRepairCommand({ rest, json });
    return;
  }

  if (sub !== 'login') {
    throw new CliError({
      message:
        'Usage: ovld auth login [--token <out_...>] | ovld auth status [--json] | ovld auth repair [--json]'
    });
  }

  await runAuthLoginFlow({ parsed, json });
}

/**
 * Shared interactive/token login flow used by both `ovld auth login` and, after
 * clearing stale credentials, `ovld auth repair`.
 */
async function runAuthLoginFlow({
  parsed,
  json
}: {
  parsed: ReturnType<typeof parseArgs>;
  json: boolean;
}): Promise<void> {
  const tokenFlag = flagValue(parsed.flags, '--token');

  const { findEffectiveConfigPath, hasExplicitBackendConfig, loadConfig } =
    await import('./config.js');
  let config = loadConfig();
  let configPath = findEffectiveConfigPath();
  let configured = hasExplicitBackendConfig(config);
  let setup: BackendConfigResult | null = null;

  if (!configured) {
    setup = await configureBackend({ interactive: true, presentation: MANAGEMENT_PRESENTATION });
    config = loadConfig(setup.configPath);
    configPath = setup.configPath;
    configured = hasExplicitBackendConfig(config);
  }

  if (!configured)
    throw new CliError({ message: 'Backend configuration is required before login.' });

  const { resolveBackendUrl } = await import('./config.js');
  const mode = config.backendMode;
  const backendUrl = resolveBackendUrl(config);
  const { loginWithUserToken, runInteractiveAuthLogin } = await import('./auth-login.js');
  const login = tokenFlag
    ? await loginWithUserToken({ backendUrl, token: tokenFlag })
    : await runInteractiveAuthLogin({
        backendUrl,
        // Always exchange the password sign-in for a long-lived (90-day) user
        // token, regardless of backend mode. Storing the raw Better Auth session
        // token (session_bearer) gave local-mode logins a ~7-day lifetime while
        // cloud logins got 90 days; minting a full_user_token in both modes keeps
        // the lifetime consistent and avoids surprise "token expired" churn.
        passwordCredentialTarget: 'full_user_token'
      });

  if (json) {
    printJson({
      ...login,
      backend: {
        mode,
        url: backendUrl,
        configPath
      },
      configuredDuringLogin: setup !== null
    });
  } else {
    const methodLabel = login.authMethod === 'user_token' ? 'USER_TOKEN' : 'email and password';
    console.log(`Logged in to ${backendUrl} using ${methodLabel}.`);
    console.log(`Saved credentials to ${login.credentialsPath}`);
  }
}

/**
 * Local management commands that do NOT require the database/service layer:
 * `update`, `init`, `doctor`, `setup`, `agent-setup`, `config`, `auth login`, and `auth status`. These are dispatched separately from the
 * DB-backed commands in `commands.ts` so they never statically import the
 * service layer — keeping them runnable from a globally installed `ovld`
 * binary (where the root project `dist/` is not on disk).
 */
export async function runLocalCommand({
  command,
  rest
}: {
  command: string;
  rest: string[];
}): Promise<void> {
  const parsed = parseArgs(rest);
  const json = flagBoolean(parsed.flags, '--json');

  switch (command) {
    case 'update': {
      const { runUpdateCommand } = await import('./update.js');
      await runUpdateCommand({ rest });
      return;
    }
    case 'init': {
      const {
        DEFAULT_LOCAL_BACKEND_URL,
        writeConfig,
        resolveRepoPath,
        loadConfig,
        resolveBackendUrl
      } = await import('./config.js');
      const target = resolveRepoPath('overlord.toml');
      writeConfig({
        targetPath: target,
        config: {
          instanceName: 'Local Overlord',
          backendMode: 'local',
          backendUrl: DEFAULT_LOCAL_BACKEND_URL
        }
      });
      // Report the URL that will actually be used: in development a repo-local
      // `OVERLORD_BACKEND_URL_DEV` (.env.local) overrides the toml default.
      const backendUrl = resolveBackendUrl(loadConfig(target));
      if (json) {
        printJson({ ok: true, configPath: target, backendUrl });
      } else {
        console.log(`Initialized Overlord at ${target}`);
        console.log(`Configured local backend at ${backendUrl}`);
      }
      return;
    }
    case 'setup': {
      const { runSetupCommand } = await import('./setup.js');
      await runSetupCommand({ rest, json });
      return;
    }
    case 'agent-setup': {
      const { runAgentSetupCommand } = await import('./setup.js');
      await runAgentSetupCommand({ rest, json });
      return;
    }
    case 'config': {
      await configureBackendFromArgs({ parsed, json });
      return;
    }
    case 'auth': {
      await runAuthCommand({ rest, json });
      return;
    }
    case 'user-token': {
      const { runUserTokenCommand } = await import('./user-token.js');
      await runUserTokenCommand({ rest });
      return;
    }
    case 'prune': {
      if (flagBoolean(parsed.flags, '--help') || rest.includes('-h')) {
        console.log('Usage: ovld prune [--force] [--json]');
        console.log(
          'Clean .overlord/tmp and reclaim disposable/ contents after confirmed CLI delivery.'
        );
        console.log('Keeps exported session temp roots, shared harness files, and sockets.');
        console.log('--force removes protected paths too and can disrupt open sessions.');
        return;
      }
      const { pruneProjectTmpContents } = await import('./project-tmp.js');
      const result = pruneProjectTmpContents(process.cwd(), {
        force: flagBoolean(parsed.flags, '--force')
      });
      if (json) {
        printJson({ ok: true, ...result });
      } else if (result.warned) {
        console.warn('Warning: no .overlord folder found in the current directory.');
      } else {
        console.log(`Removed ${result.removedCount} item(s) from .overlord/tmp.`);
        if (result.reclaimedSessionCount > 0) {
          console.log(
            `Reclaimed disposable contents from ${result.reclaimedSessionCount} delivered launch(es).`
          );
        }
        if (result.skippedCount > 0) {
          console.log(
            `Kept ${result.skippedCount} session temp root(s). Kept all contents for ${result.skippedCount - result.deliveredCount} path(s) without eligible delivery evidence.`
          );
        }
        if (result.keptSharedHarness) console.log('Kept the shared harness temp directory.');
        if (result.skippedCount > 0 || result.keptSharedHarness) {
          console.log('Pass --force to remove protected paths. This can disrupt open sessions.');
        }
      }
      return;
    }
    case 'doctor': {
      const { createBackendClient } = await import('./backend-client.js');
      const { inspectConnector, listAvailableConnectors } = await import('./connectors.js');
      const { inspectInstalledDescriptor } = await import('./agent-session/descriptor.js');
      const backend = createBackendClient();
      const health = await backend.health().catch(error => ({
        ok: false,
        detail: error instanceof Error ? error.message : String(error)
      }));
      const checks: Array<{ name: string; ok: boolean; required: boolean; detail: string }> = [
        {
          name: 'backend',
          ok: health.ok,
          required: true,
          detail: health.ok ? backend.baseUrl : `Backend unreachable at ${backend.baseUrl}`
        }
      ];

      for (const agentKey of listAvailableConnectors()) {
        const report = inspectConnector({ agentKey });
        if (!report.installed) {
          checks.push({
            name: `connector:${agentKey}`,
            ok: true,
            required: false,
            detail: `not installed — run \`ovld agent-setup ${agentKey}\``
          });
        } else {
          checks.push({
            name: `connector:${agentKey}`,
            ok: report.healthy,
            required: true,
            detail: report.healthy
              ? `installed at ${report.installPath}`
              : report.problems.join('; ')
          });
          if (report.warnings.length > 0) {
            checks.push({
              name: `connector-warnings:${agentKey}`,
              ok: false,
              required: false,
              detail: report.warnings.join('; ')
            });
          }
        }
        checks.push({
          name: `agent-binary:${report.binaryName}`,
          ok: report.binaryFound,
          required: false,
          detail: report.binaryFound
            ? `found on PATH`
            : `not found on PATH (install ${report.binaryName} to launch this agent)`
        });

        // Harness capability descriptor drift. A connector whose installed descriptor differs
        // from the one compiled into this CLI is gating on capabilities that are not the ones
        // installed — an otherwise invisible failure. This comparison is purely local: it
        // hashes an installed file and reads the compiled catalog, and makes no network call.
        const descriptorReport = inspectInstalledDescriptor({
          agentKey,
          installPath: report.installed ? report.installPath : null
        });
        checks.push({
          name: `harness-descriptor:${agentKey}`,
          ok: !descriptorReport.drift,
          required: false,
          detail: descriptorReport.detail
        });
      }

      // Which mission, if any, this working directory's native agent session is bound to.
      // An unbound session is the normal, silent case and must stay free of I/O: no request is
      // made, nothing is written, and the check simply reports that nothing is bound.
      {
        const { readActiveMissionPointer } = await import('./agent-session/binding.js');
        const binding = readActiveMissionPointer({ workingDirectory: process.cwd() });
        checks.push({
          name: 'agent-session-binding',
          ok: true,
          required: false,
          detail: binding.detail
        });
      }

      // Which Codex sessions on this machine run through the app-server control plane, and which
      // through hooks (ADR 0092). Local only; orphaned app servers are reaped on the way.
      {
        const { describeCodexHarnessSessions } =
          await import('./agent-session/codex-app-server/state.js');
        const { removeImplicitTrustEntry } =
          await import('./agent-session/codex-app-server/trust.js');
        const sessions = describeCodexHarnessSessions({
          cleanup: state => {
            if (state.trustEntryAdded) removeImplicitTrustEntry(state.trustEntryAdded);
          }
        });
        checks.push({
          name: 'codex-harness-mode',
          ok: true,
          required: false,
          detail: sessions.detail
        });
      }

      // Whether this process holds a session-channel credential, and where it came from.
      // Reported without a network call and without revealing the credential itself: an
      // unbound session must be able to run `doctor` with nothing requested on its behalf, and
      // a bound one should be able to tell "no channel" apart from "channel, but the backend
      // refused it" — the two failures look identical from the feed, which is empty either way.
      {
        const { resolveChannelBootstrap } = await import('./agent-session/channel.js');
        const bootstrap = resolveChannelBootstrap();
        checks.push({
          name: 'agent-session-channel',
          ok: true,
          required: false,
          detail: bootstrap
            ? `channel ${bootstrap.channelId} (credential from ${bootstrap.source === 'env' ? 'the launch environment' : 'the owner-only local cache'})`
            : 'no session channel in this process — an unlaunched or manually started session ' +
              'carries no agent-session traffic, which is the silent default'
        });
      }

      // Warn when the credentials directory is nested inside a cloud-sync root,
      // which silently replicates the plaintext `auth.json` token off-device
      // (security audit 2026-06-18).
      {
        const pathMod = await import('node:path');
        const { authCredentialsPath } = await import('./auth-credentials.js');
        const { detectCloudSyncRoot } = await import('./sync-root.js');
        const credentialsDir = pathMod.dirname(authCredentialsPath());
        const syncMatch = detectCloudSyncRoot(credentialsDir);
        checks.push({
          name: 'credentials-sync-root',
          ok: syncMatch === null,
          required: false,
          detail:
            syncMatch === null
              ? `${credentialsDir} is not inside a known cloud-sync folder`
              : `${credentialsDir} is inside ${syncMatch.provider} (${syncMatch.matchedSegment}); the plaintext token is replicated to cloud storage. Relocate it with OVLD_HOME or exclude this folder from sync.`
        });
      }

      const allOk = checks.every(check => !check.required || check.ok);
      if (json) {
        printJson({ ok: allOk, checks });
      } else {
        for (const check of checks) {
          const status = check.ok ? 'ok' : check.required ? 'fail' : 'warn';
          console.log(`${status} ${check.name}: ${check.detail}`);
        }
      }
      if (!allOk) {
        throw new CliError({ message: 'Doctor found problems. Fix the items above and retry.' });
      }
      return;
    }
    default:
      throw new CliError({ message: `Unknown command: ${command}` });
  }
}
