import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  rmdirSync,
  unlinkSync
} from 'node:fs';
import path from 'node:path';

import {
  DISPOSABLE_SCRATCH_DIRNAME,
  initializeLaunchScratch,
  isRealDirectory,
  withDeliveredScratch
} from './launch-scratch-state.js';
import { canonicalDirectory } from './local-file-storage.js';

export const PROJECT_TMP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const PROJECT_TMP_SESSIONS_DIRNAME = 'sessions';

export function projectTmpDir(workingDirectory: string): string {
  return path.join(workingDirectory, '.overlord', 'tmp');
}

export function projectTmpSessionsDir(workingDirectory: string): string {
  return path.join(projectTmpDir(workingDirectory), PROJECT_TMP_SESSIONS_DIRNAME);
}

/**
 * Shared temp root for harnesses that ignore `TMPDIR` and read their own variable
 * (Claude Code reads only `CLAUDE_CODE_TMPDIR`). Kept at a short, stable path rather
 * than a per-launch `sessions/<id>/` directory because the harness binds Unix sockets
 * beneath it.
 */
export const PROJECT_TMP_HARNESS_DIRNAME = 'harness';

/**
 * Claude Code binds `<CLAUDE_CODE_TMPDIR>/cc-socks/<pid>.sock`. Unix socket paths are
 * capped at 104 bytes on macOS (108 on Linux); past that Claude starts without its
 * messaging socket. Reserve room for a 7-digit pid and the terminating NUL.
 */
const UNIX_SOCKET_PATH_MAX_BYTES = 104;
const CLAUDE_SOCKET_SUFFIX_BYTES = Buffer.byteLength('/cc-socks/1234567.sock') + 1;

export function projectHarnessTmpDir(workingDirectory: string): string {
  return path.join(projectTmpDir(workingDirectory), PROJECT_TMP_HARNESS_DIRNAME);
}

/**
 * The `CLAUDE_CODE_TMPDIR` value for a checkout, or null when the checkout path is
 * so deep that Claude's messaging socket would not fit (Claude then keeps its default).
 */
export function claudeCodeTmpDir(workingDirectory: string): string | null {
  const dir = projectHarnessTmpDir(workingDirectory);
  return Buffer.byteLength(dir) + CLAUDE_SOCKET_SUFFIX_BYTES <= UNIX_SOCKET_PATH_MAX_BYTES
    ? dir
    : null;
}

/** Create the private (0700) harness temp root Claude Code requires. */
export function ensureHarnessTmpDir(workingDirectory: string): void {
  const dir = claudeCodeTmpDir(workingDirectory);
  if (!dir) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function safeTmpNamePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Directory name prefix for one launch's private scratch space:
 * `<objective-or-mission slug>-<execution request id | pid>`.
 */
export function sessionScratchName({
  missionDisplayId,
  objectiveDisplayId,
  executionRequestId
}: {
  missionDisplayId: string;
  objectiveDisplayId?: string | null;
  executionRequestId?: string | null;
}): string {
  const identity = objectiveDisplayId?.trim()
    ? `objective-${safeTmpNamePart(objectiveDisplayId)}`
    : `mission-${safeTmpNamePart(missionDisplayId)}`;
  const request = executionRequestId?.trim()
    ? safeTmpNamePart(executionRequestId)
    : `${process.pid}`;
  return `${identity || 'launch'}-${request || 'launch'}`;
}

/** True when `candidate` is a direct child of `<cwd>/.overlord/tmp/sessions/`. */
export function isSessionScratchDir(workingDirectory: string, candidate: string): boolean {
  const resolved = path.resolve(candidate);
  const candidateCheckout = path.resolve(resolved, '../../../..');
  return (
    path.dirname(resolved) === projectTmpSessionsDir(candidateCheckout) &&
    canonicalDirectory(candidateCheckout) === canonicalDirectory(workingDirectory)
  );
}

export function createLaunchScratchDir(
  workingDirectory: string,
  identity: {
    missionDisplayId: string;
    objectiveDisplayId: string | null;
    executionRequestId: string | null;
  }
): string {
  if (!hasProjectTmp(workingDirectory)) {
    throw new Error('Launch scratch must be a directory inside the checkout.');
  }
  const sessionsDir = projectTmpSessionsDir(workingDirectory);
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  if (!isRealDirectory(sessionsDir)) {
    throw new Error('Launch scratch must be a directory inside the checkout.');
  }
  // Even a second invocation for the same execution request gets its own root.
  const scratchDir = mkdtempSync(path.join(sessionsDir, `${sessionScratchName(identity)}-`));
  initializeLaunchScratch(scratchDir, identity);
  mkdirSync(path.join(scratchDir, DISPOSABLE_SCRATCH_DIRNAME), { mode: 0o700 });
  return scratchDir;
}

export function inheritedLaunchScratchDir(workingDirectory: string): string | undefined {
  const scratch = process.env.OVERLORD_TMPDIR?.trim() || process.env.TMPDIR?.trim();
  if (!scratch || !isSessionScratchDir(workingDirectory, scratch)) return;
  if (!hasProjectTmp(workingDirectory) || !isRealDirectory(projectTmpSessionsDir(workingDirectory)))
    return;
  const candidate = path.join(projectTmpSessionsDir(workingDirectory), path.basename(scratch));
  if (isRealDirectory(candidate)) return candidate;
}

function hasProjectTmp(workingDirectory: string): boolean {
  return (
    isRealDirectory(path.join(workingDirectory, '.overlord')) &&
    isRealDirectory(projectTmpDir(workingDirectory))
  );
}

export function removeLaunchBriefing(workingDirectory: string, contextFile: string | null): void {
  if (!contextFile) return;
  const resolved = path.resolve(contextFile);
  if (path.dirname(resolved) !== path.resolve(projectTmpDir(workingDirectory))) return;
  if (!resolved.endsWith('.md')) return;
  try {
    unlinkSync(resolved);
  } catch {
    // Best-effort cleanup only.
  }
}

export function ensureProjectTmpDir(workingDirectory: string): string {
  const tmpDir = projectTmpDir(workingDirectory);
  mkdirSync(tmpDir, { recursive: true });
  return tmpDir;
}

export function pruneStaleProjectTmp({
  workingDirectory,
  now = Date.now(),
  retentionMs = PROJECT_TMP_RETENTION_MS
}: {
  workingDirectory: string;
  now?: number;
  retentionMs?: number;
}): void {
  pruneProjectTmp(workingDirectory, now - retentionMs, false);
}

export function pruneProjectTmpContents(
  workingDirectory: string,
  { force = false }: { force?: boolean } = {}
) {
  return pruneProjectTmp(workingDirectory, Infinity, force);
}

function pruneProjectTmp(workingDirectory: string, cutoff: number, force: boolean) {
  const result = {
    warned: !existsSync(path.join(workingDirectory, '.overlord')),
    removedCount: 0,
    skippedCount: 0,
    deliveredCount: 0,
    reclaimedSessionCount: 0,
    keptSharedHarness: false
  };
  if (!hasProjectTmp(workingDirectory)) return result;
  const tmpDir = projectTmpDir(workingDirectory);
  for (const entry of readChildren(tmpDir)) {
    const target = path.join(tmpDir, entry.name);
    if (force) {
      if (entry.isSymbolicLink()) unlinkSync(target);
      else rmSync(target, { recursive: true, force: true });
      result.removedCount += 1;
    } else if (entry.name === PROJECT_TMP_HARNESS_DIRNAME) {
      result.keptSharedHarness = true;
    } else if (entry.name === PROJECT_TMP_SESSIONS_DIRNAME) {
      if (!entry.isDirectory()) {
        // An older checkout may use an alias for the exported root.
        result.skippedCount += 1;
        continue;
      }
      for (const session of readChildren(target)) {
        const directory = path.join(target, session.name);
        if (!session.isDirectory()) {
          result.removedCount += pruneEntry(directory, cutoff);
          continue;
        }
        result.skippedCount += 1;
        try {
          const removed = withDeliveredScratch(directory, deliveryCutoff => {
            const disposable = path.join(directory, DISPOSABLE_SCRATCH_DIRNAME);
            if (!isRealDirectory(disposable)) return 0;
            return readChildren(disposable).reduce(
              (count, child) =>
                count + pruneEntry(path.join(disposable, child.name), cutoff, deliveryCutoff),
              0
            );
          });
          if (removed !== undefined) {
            result.deliveredCount += 1;
            result.removedCount += removed;
            if (removed > 0) result.reclaimedSessionCount += 1;
          }
        } catch {
          // Unavailable state or lock: keep the launch protected.
        }
      }
    } else {
      result.removedCount += pruneEntry(target, cutoff);
    }
  }
  return result;
}

function readChildren(directory: string) {
  try {
    return readdirSync(directory, { withFileTypes: true, encoding: 'utf8' });
  } catch {
    return [];
  }
}

function pruneEntry(target: string, cutoff: number, deliveryCutoff = Infinity): number {
  let removed = 0;
  try {
    const stats = lstatSync(target);
    if (stats.isDirectory()) {
      for (const child of readChildren(target)) {
        removed += pruneEntry(path.join(target, child.name), cutoff, deliveryCutoff);
      }
      if (stats.mtimeMs <= cutoff && stats.ctimeMs < deliveryCutoff) {
        // An empty directory can be removed atomically; concurrent writes keep it.
        rmdirSync(target);
        removed += 1;
      }
    } else if (
      (stats.isFile() || stats.isSymbolicLink()) &&
      stats.mtimeMs <= cutoff &&
      Math.max(stats.mtimeMs, stats.ctimeMs) < deliveryCutoff
    ) {
      unlinkSync(target);
      removed += 1;
    }
  } catch {
    // Best-effort cleanup only.
  }
  return removed;
}
