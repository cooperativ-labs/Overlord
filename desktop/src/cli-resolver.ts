import { constants } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { DesktopCliInfo } from '../../packages/core/service/local-target/desktop-bridge-contract.ts';

import { type ProcessResult, runProcess } from './run-process.js';

/**
 * The one place the desktop app decides which `ovld` it runs: the CLI installed on
 * this machine, because that is the one its owner sees and updates, then the copy
 * bundled with the app.
 *
 * No Electron imports: `desktop-cli.ts` supplies the app's paths.
 */

const PROBE_TIMEOUT_MS = 10_000;
const LOGIN_SHELL_TIMEOUT_MS = 5_000;
const RESOLUTION_TTL_MS = 5 * 60_000;
const LOGIN_SHELL_TTL_MS = 30 * 60_000;

const PATH_BEGIN = '__OVERLORD_PATH_BEGIN__';
const PATH_END = '__OVERLORD_PATH_END__';

/** A CLI this app can run, and how to run it. */
export type ResolvedCli = {
  info: DesktopCliInfo;
  command: string;
  argsPrefix: string[];
  env: NodeJS.ProcessEnv;
};

export type CliResolution = {
  /** An installed `ovld` that answered `version`, or null. */
  installed: ResolvedCli | null;
  /** The copy shipped with the app, or null when it is missing. */
  bundled: ResolvedCli | null;
};

export type CliResolver = {
  resolve: (options?: { refresh?: boolean }) => Promise<CliResolution>;
};

export type CliResolverOptions = {
  bundledEntry: () => string | null;
  /** The binary that runs the bundled entry as Node (Electron itself). */
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  /** Usual install directories, overridable so tests ignore the host's own. */
  installDirs?: string[];
  loginShellTimeoutMs?: number;
  now?: () => number;
};

/** The CLI to use for ordinary commands. */
export function preferredCli({ installed, bundled }: CliResolution): ResolvedCli | null {
  return installed ?? bundled;
}

export async function runCli({
  cli,
  args,
  timeoutMs,
  env = {}
}: {
  cli: ResolvedCli;
  args: string[];
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}): Promise<ProcessResult> {
  return runProcess({
    command: cli.command,
    args: [...cli.argsPrefix, ...args],
    env: { ...cli.env, ...env },
    timeoutMs
  });
}

/** One line saying why a finished command did not succeed. */
export function describeCliFailure(result: ProcessResult): string {
  if (result.timedOut) return 'it did not finish in time';
  return result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`;
}

/**
 * Where package managers put global commands. An app opened from the Dock inherits
 * only the system PATH, so these are searched as well. The first three match the
 * runner service's own PATH (`composeRunnerServicePath` in the CLI). Version managers
 * with per-version directories (nvm, fnm) are left to the login shell.
 */
function usualInstallDirs(homeDir: string): string[] {
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, 'Library', 'pnpm')
  ];
}

/** Absolute PATH entries only: a relative one would search the app's working directory. */
function absoluteDirs(searchPath: string | undefined): string[] {
  return (searchPath ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    if (!(await stat(candidate)).isFile()) return false;
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Identity of the file behind a command, so an update in place is noticed. */
async function fileIdentity(candidate: string): Promise<string | null> {
  try {
    const { dev, ino, ctimeMs } = await stat(candidate);
    return `${dev}:${ino}:${ctimeMs}`;
  } catch {
    return null;
  }
}

async function realpathOrNull(candidate: string): Promise<string | null> {
  return realpath(candidate).catch(() => null);
}

function parseCliVersion(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
  } catch {
    // Older CLIs may ignore `--json`; read the plain line below.
  }
  return /^Overlord CLI (\d+\.\d+\.\S+)\s*$/m.exec(stdout)?.[1] ?? null;
}

async function readBundledVersion(entry: string): Promise<string | null> {
  try {
    const manifest = path.join(path.dirname(entry), '..', 'package.json');
    const { version } = JSON.parse(await readFile(manifest, 'utf8')) as { version?: unknown };
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/**
 * The PATH the user's login shell exports, or null. A small `sh` prints it between
 * markers, so shell start-up output is never read as a path and the answer does not
 * depend on the shell's own syntax. Reading the PATH, rather than asking the shell
 * where `ovld` is, also finds the `node` an installed CLI needs and ignores aliases.
 */
export async function readLoginShellPath({
  env = process.env,
  timeoutMs = LOGIN_SHELL_TIMEOUT_MS,
  platform = process.platform
}: {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
} = {}): Promise<string | null> {
  if (platform === 'win32') return null;
  const shell = env.SHELL?.trim() || (platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
  if (!path.isAbsolute(shell) || !(await isExecutableFile(shell))) return null;
  const pattern = new RegExp(`${PATH_BEGIN}(.*?)${PATH_END}`, 's');
  try {
    const { stdout } = await runProcess({
      command: shell,
      args: ['-ilc', `/bin/sh -c 'printf "%s%s%s" "${PATH_BEGIN}" "$PATH" "${PATH_END}"'`],
      env: withoutElectronFlag(env),
      timeoutMs,
      until: output => pattern.test(output)
    });
    return pattern.exec(stdout)?.[1] || null;
  } catch {
    return null;
  }
}

function withoutElectronFlag(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const rest = { ...env };
  delete rest.ELECTRON_RUN_AS_NODE;
  return rest;
}

export function createCliResolver({
  bundledEntry,
  execPath = process.execPath,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  installDirs = usualInstallDirs(homeDir),
  loginShellTimeoutMs = LOGIN_SHELL_TIMEOUT_MS,
  now = Date.now
}: CliResolverOptions): CliResolver {
  const names = platform === 'win32' ? ['ovld.cmd', 'ovld.exe', 'ovld'] : ['ovld'];
  let cached: { resolution: CliResolution; identity: string | null; at: number } | null = null;
  let loginShell: { path: string | null; at: number } | null = null;
  let pending: Promise<CliResolution> | null = null;

  async function findInstalled(dirs: string[], bundledRealPath: string | null): Promise<string[]> {
    const found = new Map<string, string>();
    for (const dir of new Set(dirs)) {
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (!(await isExecutableFile(candidate))) continue;
        const target = await realpathOrNull(candidate);
        // A link to the app's own copy is the bundled CLI, not another install.
        if (!target || target === bundledRealPath || found.has(target)) continue;
        found.set(target, candidate);
      }
    }
    return [...found.values()];
  }

  /**
   * Run `version` to learn the version and prove the CLI starts. Its script needs a
   * `node`; one installed next to it is the matching one, so its directory goes first.
   */
  async function probe(
    command: string,
    dirs: string[]
  ): Promise<{ cli: ResolvedCli } | { failure: string }> {
    const childEnv = {
      ...withoutElectronFlag(env),
      PATH: [...new Set([path.dirname(command), ...dirs])].join(path.delimiter)
    };
    const cli = (version: string): ResolvedCli => ({
      info: { source: 'installed', path: command, version, note: null },
      command,
      argsPrefix: [],
      env: childEnv
    });
    try {
      const result = await runProcess({
        command,
        args: ['version', '--json'],
        env: childEnv,
        timeoutMs: PROBE_TIMEOUT_MS
      });
      const version = result.exitCode === 0 ? parseCliVersion(result.stdout) : null;
      if (version) return { cli: cli(version) };
      return { failure: describeCliFailure(result) };
    } catch (error) {
      return { failure: error instanceof Error ? error.message : String(error) };
    }
  }

  async function loginShellDirs(refresh: boolean): Promise<string[]> {
    if (refresh || !loginShell || now() - loginShell.at > LOGIN_SHELL_TTL_MS) {
      const shellPath = await readLoginShellPath({
        env,
        timeoutMs: loginShellTimeoutMs,
        platform
      });
      loginShell = { path: shellPath, at: now() };
    }
    return absoluteDirs(loginShell.path ?? undefined);
  }

  async function resolveNow(refresh: boolean): Promise<CliResolution> {
    const entry = bundledEntry();
    const bundledRealPath = entry ? await realpathOrNull(entry) : null;
    const nearDirs = [...absoluteDirs(env.PATH), ...installDirs];

    let installed: ResolvedCli | null = null;
    let broken: { path: string; failure: string } | null = null;
    const tryDirs = async (dirs: string[]): Promise<void> => {
      for (const candidate of await findInstalled(dirs, bundledRealPath)) {
        const result = await probe(candidate, dirs);
        if ('cli' in result) {
          installed = result.cli;
          return;
        }
        broken ??= { path: candidate, failure: result.failure };
      }
    };

    await tryDirs(nearDirs);
    if (!installed) {
      // Not found, or found without the `node` it needs: ask the user's shell.
      const shellDirs = await loginShellDirs(refresh);
      if (shellDirs.length > 0) await tryDirs([...shellDirs, ...nearDirs]);
    }

    const bundled: ResolvedCli | null = entry
      ? {
          info: {
            source: 'bundled',
            path: entry,
            version: await readBundledVersion(entry),
            note: brokenNote(broken)
          },
          command: execPath,
          argsPrefix: [entry],
          // Without this flag Electron opens a second app window instead of the script.
          env: { ...env, ELECTRON_RUN_AS_NODE: '1' }
        }
      : null;
    return { installed, bundled };
  }

  async function isCacheFresh(): Promise<boolean> {
    if (!cached || now() - cached.at > RESOLUTION_TTL_MS) return false;
    const { installed } = cached.resolution;
    return !installed || (await fileIdentity(installed.command)) === cached.identity;
  }

  async function resolve(refresh: boolean): Promise<CliResolution> {
    if (!refresh && cached && (await isCacheFresh())) return cached.resolution;
    const resolution = await resolveNow(refresh);
    const identity = resolution.installed ? await fileIdentity(resolution.installed.command) : null;
    cached = { resolution, identity, at: now() };
    return resolution;
  }

  return {
    resolve: ({ refresh = false } = {}) => {
      pending ??= resolve(refresh).finally(() => {
        pending = null;
      });
      return pending;
    }
  };
}

function brokenNote(broken: { path: string; failure: string } | null): string | null {
  return broken
    ? `The CLI installed at ${broken.path} did not run: ${broken.failure.slice(0, 300)}`
    : null;
}
