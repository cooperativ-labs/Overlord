/**
 * Extract the version from a harness `--version` line. Comparison lives in
 * `@overlord/core/service/semver` (full SemVer 2.0.0), shared by every harness version gate.
 */

/** The first `MAJOR.MINOR.PATCH` in a `--version` line (`codex-cli 0.170.0` → `0.170.0`), or null. */
export function parseSemver(output: string): string | null {
  const match = /(\d+\.\d+\.\d+)/.exec(output);
  return match?.[1] ?? null;
}
