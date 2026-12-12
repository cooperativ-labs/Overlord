import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { managedFileSourceExists, resolveManagedFileContents } from '../connector-core-render.js';
import { connectorDir, type ConnectorManifest } from '../connector-manifest.js';
import { CliError } from '../errors.js';

/** Steps every harness writer shares: managed files, the install record and user JSON settings. */

export type ManagedFileResult = {
  path: string;
  action: 'written' | 'unchanged' | 'would-write' | 'removed' | 'would-remove';
  executable: boolean;
};

export type InstallState = {
  agentKey: string;
  agentIdentifier: string;
  contractVersion: string;
  installPath: string;
  installedAt: string;
  files: Array<{ path: string; sha256: string }>;
};

export function resolveHome(home?: string): string {
  return home ?? process.env.OVERLORD_HOME ?? os.homedir();
}

/** Expand a leading `~` in a manifest install path against the resolved home. */
export function expandInstallPath(installPath: string, home: string): string {
  if (installPath === '~') return home;
  if (installPath.startsWith('~/')) return path.join(home, installPath.slice(2));
  return installPath;
}

function installStatePath(agentKey: string, home: string): string {
  return path.join(home, '.ovld', 'connectors', `${agentKey}.json`);
}

function sha256(contents: Buffer | string): string {
  return createHash('sha256').update(contents).digest('hex');
}

export function findOnPath(command: string): boolean {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      if (statSync(candidate).isFile()) return true;
    } catch {
      // not here; keep looking
    }
  }
  return false;
}

/** Relative paths of every regular file under `root`, using `/` separators. */
function listFilesRecursive(root: string): string[] {
  if (!existsSync(root)) return [];
  const results: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) {
        results.push(path.relative(root, absolute).split(path.sep).join('/'));
      }
    }
  };
  walk(root);
  return results.sort();
}

/** Files under an install root that the connector manifest does not manage. */
export function listUnmanagedFiles(installPath: string, managedFiles: readonly string[]): string[] {
  const managed = new Set(managedFiles);
  return listFilesRecursive(installPath).filter(relativePath => !managed.has(relativePath));
}

export function describeUnmanagedFiles(installPath: string, unmanaged: readonly string[]): string {
  const shown = unmanaged.slice(0, 8).join(', ');
  const more = unmanaged.length > 8 ? `, and ${unmanaged.length - 8} more` : '';
  return (
    `${unmanaged.length} file(s) in ${installPath} are not managed by Overlord, and the agent may ` +
    `load them as part of the plugin: ${shown}${more}`
  );
}

/** `value` as a JSON object, or null for an array, a scalar or nothing. */
export function asJsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readJsonObject(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    return asJsonObject(JSON.parse(readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

/**
 * Read a JSON file the user owns before merging into it. `value` is null when there is no file yet.
 * A file that exists but does not hold a strict JSON object, such as one with comments, gives a
 * `problem` instead: the caller must leave it alone, because writing it back would lose its contents.
 */
export function readUserJsonObject(
  filePath: string
): { value: Record<string, unknown> | null; problem: null } | { value: null; problem: string } {
  if (!existsSync(filePath)) return { value: null, problem: null };
  const value = readJsonObject(filePath);
  if (value) return { value, problem: null };
  return {
    value: null,
    problem:
      `Left ${filePath} unchanged because it could not be read as a strict JSON object ` +
      `(comments and trailing commas are not supported).`
  };
}

export function writeJsonFile(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

type ManagedFileStep = { files: ManagedFileResult[]; warnings: string[] };

/**
 * Remove files an earlier connector version installed and the manifest no longer declares. A file
 * the user changed, or one outside the install root, is left in place with a warning.
 */
export function removeObsoleteManagedFiles({
  manifest,
  installPath,
  previousState,
  dryRun
}: {
  manifest: ConnectorManifest;
  installPath: string;
  previousState: InstallState | null;
  dryRun: boolean;
}): ManagedFileStep {
  const files: ManagedFileResult[] = [];
  const warnings: string[] = [];
  if (previousState?.installPath !== installPath || !existsSync(installPath)) {
    return { files, warnings };
  }
  const declaredFiles = new Set(manifest.connector.managedFiles);
  const resolvedInstallPath = realpathSync(installPath);
  for (const recorded of previousState.files) {
    if (declaredFiles.has(recorded.path)) continue;

    const target = path.resolve(installPath, recorded.path);
    const resolvedTarget = existsSync(target) ? realpathSync(target) : target;
    if (!resolvedTarget.startsWith(`${resolvedInstallPath}${path.sep}`)) {
      warnings.push(
        `Refusing to remove obsolete managed path outside install root: ${recorded.path}`
      );
      continue;
    }
    if (!existsSync(target) || !statSync(target).isFile()) continue;
    if (sha256(readFileSync(target)) !== recorded.sha256) {
      warnings.push(`Preserved modified obsolete managed file: ${recorded.path}`);
      continue;
    }

    if (!dryRun) rmSync(target);
    files.push({
      path: recorded.path,
      action: dryRun ? 'would-remove' : 'removed',
      executable: false
    });
  }
  return { files, warnings };
}

/** Write every declared managed file whose contents changed, and mark its scripts executable. */
export function writeManagedFiles({
  agentKey,
  manifest,
  installPath,
  dryRun
}: {
  agentKey: string;
  manifest: ConnectorManifest;
  installPath: string;
  dryRun: boolean;
}): ManagedFileStep {
  const sourceDir = connectorDir(agentKey);
  const files: ManagedFileResult[] = [];
  const warnings: string[] = [];
  for (const relativePath of manifest.connector.managedFiles) {
    if (!managedFileSourceExists({ sourceDir, relativePath, adapterKey: agentKey })) {
      warnings.push(`Declared managed file missing from connector source: ${relativePath}`);
      continue;
    }

    let contents: Buffer;
    try {
      contents = resolveManagedFileContents({ sourceDir, relativePath, adapterKey: agentKey });
    } catch (error) {
      const message = error instanceof CliError ? error.message : String(error);
      warnings.push(message);
      continue;
    }
    const target = path.join(installPath, relativePath);
    const executable = relativePath.endsWith('.sh');

    const targetExists = existsSync(target);
    const unchanged = targetExists && sha256(readFileSync(target)) === sha256(contents);

    if (dryRun) {
      files.push({
        path: relativePath,
        action: unchanged ? 'unchanged' : 'would-write',
        executable
      });
    } else {
      if (!unchanged) {
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, contents);
      }
      if (executable) {
        chmodSync(target, 0o755);
      }
      files.push({ path: relativePath, action: unchanged ? 'unchanged' : 'written', executable });
    }
  }
  return { files, warnings };
}

/** Compare the files on disk with the install record and the manifest. */
export function inspectManagedFiles({
  manifest,
  state
}: {
  manifest: ConnectorManifest;
  state: InstallState;
}): string[] {
  const problems: string[] = [];
  const declared = new Set(manifest.connector.managedFiles);
  for (const relativePath of manifest.connector.managedFiles) {
    const target = path.join(state.installPath, relativePath);
    if (!existsSync(target)) {
      problems.push(`Missing managed file: ${relativePath}`);
      continue;
    }
    const recorded = state.files.find(file => file.path === relativePath);
    const actual = sha256(readFileSync(target));
    const expected = recorded?.sha256;
    if (expected && actual !== expected) {
      problems.push(`Modified or stale managed file: ${relativePath}`);
    }
  }
  for (const recorded of state.files) {
    if (!declared.has(recorded.path)) {
      problems.push(`Undeclared managed file recorded in install state: ${recorded.path}`);
    }
  }
  return problems;
}

export function readInstallState(agentKey: string, home: string): InstallState | null {
  const statePath = installStatePath(agentKey, home);
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, 'utf8')) as InstallState;
  } catch {
    return null;
  }
}

/** Record what is installed now, so doctor can detect drift and the next setup can clean up. */
export function writeInstallState({
  agentKey,
  home,
  manifest,
  installPath
}: {
  agentKey: string;
  home: string;
  manifest: ConnectorManifest;
  installPath: string;
}): void {
  const state: InstallState = {
    agentKey,
    agentIdentifier: manifest.connector.agentIdentifier,
    contractVersion: manifest.contractVersion,
    installPath,
    installedAt: new Date().toISOString(),
    files: manifest.connector.managedFiles.flatMap(relativePath => {
      const target = path.join(installPath, relativePath);
      if (!existsSync(target)) return [];
      return [{ path: relativePath, sha256: sha256(readFileSync(target)) }];
    })
  };
  writeJsonFile(installStatePath(agentKey, home), state);
}
