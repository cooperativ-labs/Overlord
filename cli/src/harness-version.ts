import { spawnSync } from 'node:child_process';

import { findHarnessDescriptor } from './agent-session/catalog.generated.js';
import { parseSemver } from './semver.js';

/**
 * Harness version probing and descriptor-derived version gates.
 *
 * Every `<bin> --version` probe goes through `readHarnessVersion`, and every harness version gate
 * is read from the adapter's `harness-capabilities.yaml` (`harness.versionRange` floor and
 * `harness.verifiedVersion`) through the generated catalog. Nothing here hardcodes a version.
 */

export const HARNESS_VERSION_TIMEOUT_MS = 10_000;

/** The slice of `spawnSync`'s result a version probe reads. */
export type HarnessVersionProbeResult = {
  status: number | null;
  stdout?: string | Buffer | null;
  error?: Error;
};

export type HarnessVersionRunner = (
  bin: string,
  args: string[],
  options: { encoding: 'utf8'; timeout: number; env?: NodeJS.ProcessEnv }
) => HarnessVersionProbeResult;

/** The version from a finished `--version` probe, or null when it failed or printed none. */
export function harnessVersionFromResult(result: HarnessVersionProbeResult): string | null {
  if (result.error || result.status !== 0) return null;
  return parseSemver(String(result.stdout ?? ''));
}

/**
 * Run `<bin> --version` and return its `MAJOR.MINOR.PATCH` (`codex-cli 0.170.0` → `0.170.0`), or
 * null when the binary is missing, exits non-zero or prints no version.
 */
export function readHarnessVersion(
  bin: string,
  {
    env,
    timeoutMs = HARNESS_VERSION_TIMEOUT_MS,
    run = spawnSync as HarnessVersionRunner
  }: { env?: NodeJS.ProcessEnv; timeoutMs?: number; run?: HarnessVersionRunner } = {}
): string | null {
  return harnessVersionFromResult(
    run(bin, ['--version'], { encoding: 'utf8', timeout: timeoutMs, ...(env ? { env } : {}) })
  );
}

export type HarnessVersionGates = {
  /** The `versionRange` floor (`>=X.Y.Z`), or null when the range is not a plain floor. */
  minimum: string | null;
  /** `verifiedVersion` when it is a plain `X.Y.Z`, or null. */
  verified: string | null;
};

/** The version gates an adapter declares in its `harness-capabilities.yaml`. */
export function harnessVersionGates(adapter: string): HarnessVersionGates {
  const harness = findHarnessDescriptor(adapter)?.harness;
  const floor = /^>=\s*(\d+\.\d+\.\d+)$/.exec(harness?.versionRange?.trim() ?? '');
  const verified = /^(\d+\.\d+\.\d+)$/.exec(harness?.verifiedVersion?.trim() ?? '');
  return { minimum: floor?.[1] ?? null, verified: verified?.[1] ?? null };
}

/** The floor for an adapter that must declare one; a missing descriptor is a build defect. */
export function requireHarnessMinimum(adapter: string): string {
  const { minimum } = harnessVersionGates(adapter);
  if (!minimum) {
    throw new Error(`Adapter ${adapter} declares no plain \`>=X.Y.Z\` harness.versionRange.`);
  }
  return minimum;
}

/** The verified version for an adapter that must declare one. */
export function requireHarnessVerified(adapter: string): string {
  const { verified } = harnessVersionGates(adapter);
  if (!verified) {
    throw new Error(`Adapter ${adapter} declares no plain \`X.Y.Z\` harness.verifiedVersion.`);
  }
  return verified;
}
