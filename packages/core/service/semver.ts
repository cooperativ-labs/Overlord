/**
 * Semantic Versioning 2.0.0 precedence, shared by the backend (announcement retirement
 * evidence), the CLI (harness version gates, `ovld update`) and Latch launch gating.
 *
 * Dependency-free on purpose: the CLI bundles it and `scripts/version-contract.mjs` keeps its own
 * bigint-only copy because that script runs before any build exists.
 */

const SEMVER =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * Precedence of two version strings (an optional leading `v` is allowed; build metadata is
 * ignored): -1 when `a` is lower, 0 when equal, 1 when higher, and null when either is not a
 * semantic version.
 */
export function compareSemanticVersions(a: string, b: string): -1 | 0 | 1 | null {
  const left = SEMVER.exec(a.trim());
  const right = SEMVER.exec(b.trim());
  if (!left || !right) return null;
  for (let index = 1; index <= 3; index += 1) {
    const x = BigInt(left[index]!);
    const y = BigInt(right[index]!);
    if (x !== y) return x < y ? -1 : 1;
  }
  const leftPre = left[4];
  const rightPre = right[4];
  if (leftPre === undefined || rightPre === undefined) {
    if (leftPre === rightPre) return 0;
    // A version without a prerelease has higher precedence.
    return leftPre === undefined ? 1 : -1;
  }
  const xs = leftPre.split('.');
  const ys = rightPre.split('.');
  for (let index = 0; index < Math.min(xs.length, ys.length); index += 1) {
    const x = xs[index]!;
    const y = ys[index]!;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return xs.length === ys.length ? 0 : xs.length < ys.length ? -1 : 1;
}

/**
 * Whether `version` is at least `minimum`. A version either side that is not a semantic version
 * answers false, so an unreadable version never falsely satisfies a gate.
 */
export function semverAtLeast(version: string, minimum: string): boolean {
  const order = compareSemanticVersions(version, minimum);
  return order !== null && order >= 0;
}

/** Whether `version` is strictly newer than `reference`; false when either is unreadable. */
export function semverGreaterThan(version: string, reference: string): boolean {
  return compareSemanticVersions(version, reference) === 1;
}
