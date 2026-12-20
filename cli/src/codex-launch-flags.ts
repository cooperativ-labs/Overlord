import type { AgentLaunchFlagDto } from '@overlord/contract';
import { spawnSync } from 'node:child_process';

import { CliError } from './errors.js';

const FLAG_NAME = /^(--[a-zA-Z0-9][a-zA-Z0-9-]*|-[a-zA-Z0-9])/;
const CONFIG_KEY = /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/;
const PROBE_TIMEOUT_MS = 5_000;

/** Split both saved name/value pairs and inline Codex options, without shell parsing. */
export function splitCodexLaunchFlag(flag: AgentLaunchFlagDto): {
  name: string | null;
  value: string | null;
} {
  const token = flag.name.trim();
  const name = FLAG_NAME.exec(token)?.[0] ?? null;
  if (!name) return { name: null, value: null };
  const suffix = token.slice(name.length);
  const separateValue = flag.value?.trim() || null;
  if (suffix && (separateValue || (name.startsWith('--') && !suffix.startsWith('=')))) {
    return { name: null, value: null };
  }
  const value = suffix ? suffix.replace(/^=/, '').trim() : separateValue;
  return { name, value };
}

function isConfigFlag(name: string | null): boolean {
  return name === '-c' || name === '--config';
}

function assignmentKey(value: string | null): string {
  if (!value) return '';
  const equals = value.indexOf('=');
  return equals < 1 ? '' : value.slice(0, equals).trim();
}

export function describeCodexLaunchFlag(name: string | null, value: string | null): string {
  const key = isConfigFlag(name) ? assignmentKey(value) : '';
  return CONFIG_KEY.test(key) ? `${name} ${key}` : (name ?? 'an invalid option');
}

/**
 * Ask the selected CLI about the TUI grammar and the frozen -c vocabulary separately.
 * The help path checks the CLI parser but skips config validation. Completion checks config
 * keys without opening a session or loading a provider. Neither probe receives the prompt.
 */
export function validateCodexTerminalFlags({
  flags,
  objectiveFlags,
  cwd,
  env,
  findLoginBinary
}: {
  flags: AgentLaunchFlagDto[];
  objectiveFlags: AgentLaunchFlagDto[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  findLoginBinary: () => string | undefined;
}): void {
  const options = flags.filter(flag => flag.name.trim()).map(splitCodexLaunchFlag);
  if (!options.length) return;

  const tuiArgs: string[] = [];
  const configArgs: string[] = [];
  for (const { name, value } of [...objectiveFlags.map(splitCodexLaunchFlag), ...options]) {
    if (!name || ['--help', '-h', '--version', '-V'].includes(name)) {
      throw new CliError({
        message: `Codex cannot use ${name ?? 'this option syntax'} for an objective launch. Use a Codex terminal flag with its optional value.`
      });
    }
    if (value?.includes('\0')) {
      throw new CliError({
        message: `Codex ${name} received an invalid value. Check the launch setting.`
      });
    }
    if (isConfigFlag(name)) {
      if (!assignmentKey(value)) {
        throw new CliError({ message: `Codex ${name} requires a key=value override.` });
      }
      configArgs.push(`--config=${value}`);
    }
    // Keep each supplied value bound to its option so the probe can only display help.
    tuiArgs.push(value === null ? name : `${name}=${value}`);
  }

  let executable = 'codex';
  const run = (args: string[]) =>
    spawnSync(executable, args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 128 * 1024
    });
  const probe = (args: string[]) => {
    let result = run(args);
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      // Service PATH can omit a binary available to the terminal's login shell.
      const loginBinary = findLoginBinary();
      if (loginBinary && loginBinary !== executable) {
        executable = loginBinary;
        result = run(args);
      }
    }
    if (result.error || result.status === null) {
      throw new CliError({
        message:
          'Could not validate Codex launch flags. Check that Codex is runnable on this target.'
      });
    }
    return result;
  };

  const tui = probe([...tuiArgs, '--help']);
  if (tui.status !== 0) {
    const diagnostic = /^error: .*?'(--?[a-zA-Z0-9-]+)(?=[ '\n])/m.exec(tui.stderr ?? '')?.[1];
    const names = options.map(({ name }) => name).filter(Boolean);
    const offending = diagnostic && names.includes(diagnostic) ? diagnostic : names.join(', ');
    const remedy =
      offending === '--full-auto'
        ? 'Use --sandbox workspace-write and --ask-for-approval on-request.'
        : 'Check the options and values in codex --help.';
    throw new CliError({ message: `Codex rejected launch flags (${offending}). ${remedy}` });
  }

  if (!configArgs.length) return;
  const config = probe([...configArgs, 'completion', 'bash']);
  if (config.status !== 0) {
    // Codex reports a canonical field path, including * for names inside dynamic tables.
    const field =
      /^(?:Error: )?unknown configuration field `([a-zA-Z0-9_*-]+(?:\.[a-zA-Z0-9_*-]+)*)` for -c\/--config\./m.exec(
        config.stderr ?? ''
      )?.[1];
    const overrides = options
      .filter(({ name }) => isConfigFlag(name))
      .map(({ name, value }) => describeCodexLaunchFlag(name, value));
    throw new CliError({
      message: `Codex rejected ${field ? `configuration key ${field}` : `configuration overrides (${overrides.join(', ')})`}. Remove the override or use a dedicated Codex flag when available.`
    });
  }
}
