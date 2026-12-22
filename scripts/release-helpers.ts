/* eslint-disable no-console */
// Shared by the desktop build and the publish scripts.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { enforceReleaseGate, SKIP_GATE_FLAG } from './release-gate.mjs';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Where a child command runs. Defaults to the repo root with this process's environment. */
export type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv };

export function fail(message: string): never {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

export function run(
  command: string,
  commandArgs: string[],
  { cwd = repoRoot, env = process.env }: RunOptions = {}
): void {
  console.log(`\n→ ${command} ${commandArgs.join(' ')}`);
  const result = spawnSync(command, commandArgs, { cwd, stdio: 'inherit', env });
  if (result.status !== 0) {
    fail(`Command failed (${result.status}): ${command} ${commandArgs.join(' ')}`);
  }
}

/** Trimmed stdout, or null when the command fails or prints nothing. */
export function runCapture(
  command: string,
  commandArgs: string[],
  { cwd = repoRoot, env = process.env }: RunOptions = {}
): string | null {
  const result = spawnSync(command, commandArgs, {
    cwd,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.status !== 0) return null;
  return result.stdout.trim() || null;
}

/** A package.json `version`. The two names are how each failure message refers to the file. */
export function readPackageVersion(
  pkgPath: string,
  names: { missingVersion: string; unreadable: string }
): string {
  if (!existsSync(pkgPath)) fail(`Could not find ${pkgPath}`);
  try {
    const version = JSON.parse(readFileSync(pkgPath, 'utf8')).version;
    if (typeof version !== 'string' || version.length === 0) {
      fail(`${names.missingVersion} is missing a string version.`);
    }
    return version;
  } catch (error) {
    fail(`Could not read ${names.unreadable} version: ${(error as Error).message}`);
  }
}

// Release gate (contract/releases/README.md, ADR 0052): refuses unless the tree
// is clean and .release/preflight.json names HEAD. A dry run reports a refusal
// without failing. Returns the arguments without the escape-hatch flag.
export function applyReleaseGate(stepName: string, argv: string[]): string[] {
  if (argv.includes('--help')) return argv.filter(token => token !== SKIP_GATE_FLAG);
  try {
    return enforceReleaseGate({ step: stepName, argv, dryRun: argv.includes('--dry-run') }).args;
  } catch (error) {
    fail((error as Error).message);
  }
}
