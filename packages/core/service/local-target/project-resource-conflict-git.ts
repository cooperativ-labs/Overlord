// Target-side bodies for merge conflicts and mission attribution (ADR 0120):
// the read-only `conflict_state` and `change_attribution` reads, and the
// reviewed `conflict_resolve`, `conflict_abort` and `conflict_continue` writes.
//
// Conflict writes re-check the operation and HEAD the user reviewed and refuse
// with `precondition_failed` on any difference. Marking a file resolved stages
// it exactly as it is (never choosing a side), and refuses while the file still
// has conflict markers unless the user confirmed. Abort and continue refuse
// while an active Overlord agent session works in this checkout, because both
// rewrite files under it.
//
// Attribution never guesses from branch names. A changed file is attributed to
// an objective only when that objective's change ledger records the path on
// this resource from a session working in this very checkout, observed after
// the current HEAD commit. A commit is attributed only when it was made on the
// branch Overlord prepared for the objective, after Git created that branch
// (per the branch's own reflog). Everything else is left out.

import type {
  ProjectResourceMissionOwner,
  ProjectResourceWriteRequest,
  RepositoryChangeAttributionData,
  RepositoryConflictStateData
} from '@overlord/contract';
import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { isCommitId, isSafeRefName } from './project-history-git.ts';
import {
  agentOwnersByWorktree,
  type AgentWorktree,
  parseWorktreeRecords,
  type WorktreeRecord
} from './project-resource-branch-git.ts';
import {
  exactRoot,
  failureText,
  gitText,
  operationInProgress
} from './project-resource-sync-git.ts';
import {
  exactWritePath,
  PROJECT_RESOURCE_WRITE_TARGET_BUDGET_MS,
  type ProjectResourceWriteOutcome,
  type ProjectResourceWriteValue,
  readHead,
  readStatus,
  runWriteGit,
  sameHead
} from './project-resource-write-git.ts';
import {
  ReadDeadline,
  REPOSITORY_READ_TARGET_BOUNDS,
  type RepositoryReadFailure
} from './repository-read-git.ts';
import type { RepositoryReadTargetValue } from './types.ts';
import { resolveRealPath } from './worktree-git.ts';

export type ConflictOperation = 'conflict_resolve' | 'conflict_abort' | 'conflict_continue';
export type InProgressOperation = NonNullable<RepositoryConflictStateData['operation']>;

export const CONFLICT_OPERATIONS: ReadonlySet<string> = new Set<ConflictOperation>([
  'conflict_resolve',
  'conflict_abort',
  'conflict_continue'
]);

export type ProjectResourceConflictInput = Extract<
  ProjectResourceWriteRequest,
  { operation: ConflictOperation }
> & {
  repoPath: string;
  resourceId: string;
  agentWorktrees?: AgentWorktree[];
};

export function isConflictInput(input: {
  operation: string;
}): input is ProjectResourceConflictInput {
  return CONFLICT_OPERATIONS.has(input.operation);
}

const CONFLICT_LIST_LIMIT = 500;
/** Files larger than this are not scanned for conflict markers (reported as having none). */
const MARKER_SCAN_BYTES = 2 * 1024 * 1024;
const MESSAGE_CHARS = 200;
const PATHS_SHOWN = 5;
const OWNERS_PER_ITEM = 10;
const BRANCH_COMMIT_LIMIT = 2_000;
const CONFLICT_MARKER = /^(?:<{7}|>{7})(?: |$)/m;
/** Git's verbs for each in-progress operation. */
const GIT_COMMAND: Record<InProgressOperation, string> = {
  merge: 'merge',
  rebase: 'rebase',
  cherry_pick: 'cherry-pick',
  revert: 'revert'
};
const LABELS: Record<InProgressOperation, string> = {
  merge: 'merge',
  rebase: 'rebase',
  cherry_pick: 'cherry-pick',
  revert: 'revert'
};

/** One line of a file in the Git directory (`MERGE_HEAD`, `rebase-merge/onto`, …), or null. */
async function gitDirText(cwd: string, name: string, deadline: ReadDeadline) {
  const relative = (await gitText(cwd, ['rev-parse', '--git-path', name], deadline))?.trim();
  if (!relative) return null;
  try {
    const file = path.resolve(cwd, relative);
    if (!lstatSync(file).isFile()) return null;
    return readFileSync(file, 'utf8').slice(0, 4096);
  } catch {
    return null;
  }
}

async function gitDirLine(cwd: string, name: string, deadline: ReadDeadline) {
  const text = await gitDirText(cwd, name, deadline);
  const line = text?.split('\n')[0]?.trim();
  return line || null;
}

async function commitSubject(cwd: string, sha: string, deadline: ReadDeadline) {
  const text = await gitText(
    cwd,
    ['log', '-1', '--no-color', '--format=%s', '--end-of-options', sha, '--'],
    deadline
  );
  return text?.trim().slice(0, MESSAGE_CHARS) || null;
}

/** Whether a regular file inside the checkout still has `<<<<<<<` or `>>>>>>>` lines. */
export function hasConflictMarkers(root: string, relativePath: string): boolean {
  const checked = exactWritePath(relativePath);
  if (!checked) return false;
  const absolute = path.resolve(root, relativePath);
  let parent: string;
  try {
    parent = realpathSync(path.dirname(absolute));
  } catch {
    return false;
  }
  if (parent !== root && !parent.startsWith(root + path.sep)) return false;
  const target = path.join(parent, path.basename(absolute));
  let fd: number | null = null;
  try {
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.size > MARKER_SCAN_BYTES) return false;
    fd = openSync(target, 'r');
    const buffer = Buffer.alloc(stat.size);
    const read = readSync(fd, buffer, 0, stat.size, 0);
    return CONFLICT_MARKER.test(buffer.subarray(0, read).toString('utf8'));
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The branch name Git recorded in a merge message, when it names one. */
export function mergeLabel(message: string | null): string | null {
  if (!message) return null;
  const branch = /^Merge (?:remote-tracking )?branch '([^']+)'/.exec(message);
  if (branch) return branch[1]!;
  const ours = /^Merge (\S+) into \S+/.exec(message);
  return ours ? ours[1]! : null;
}

function shaOrNull(value: string | null) {
  return value && /^[0-9a-f]{40,64}$/.test(value) ? value : null;
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function listed(paths: readonly string[]) {
  const shown = paths.slice(0, PATHS_SHOWN).join(', ');
  return paths.length > PATHS_SHOWN ? `${shown} and ${paths.length - PATHS_SHOWN} more` : shown;
}

/** The checkout's in-progress merge, rebase, cherry-pick or revert and its conflicts. */
export async function readConflictStateGit(
  input: { repoPath: string },
  signal?: AbortSignal
): Promise<RepositoryReadTargetValue<RepositoryConflictStateData | null> | RepositoryReadFailure> {
  const deadline = new ReadDeadline(REPOSITORY_READ_TARGET_BOUNDS.commandTimeoutMs, signal);
  const root = await exactRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  const cwd = root.realRoot;
  const [operation, status] = await Promise.all([
    operationInProgress(cwd, deadline),
    readStatus(cwd, null, deadline)
  ]);
  const base = { head: root.head, branch: root.branch, observedAt: new Date().toISOString() };
  if (!status) {
    return { ...base, outcome: 'unavailable', truncated: false, data: null };
  }
  const conflicted = status.data.conflicted.slice(0, CONFLICT_LIST_LIMIT).map(entry => ({
    path: entry.path,
    index: entry.index,
    worktree: entry.worktree,
    markers: hasConflictMarkers(cwd, entry.path)
  }));
  let branch = root.branch;
  let incoming: RepositoryConflictStateData['incoming'] = null;
  let onto: string | null = null;
  let step: RepositoryConflictStateData['step'] = null;
  let message: string | null = null;
  switch (operation) {
    case 'merge': {
      message = (await gitDirLine(cwd, 'MERGE_MSG', deadline))?.slice(0, MESSAGE_CHARS) ?? null;
      const sha = shaOrNull(await gitDirLine(cwd, 'MERGE_HEAD', deadline));
      incoming = sha ? { sha, label: mergeLabel(message) } : null;
      break;
    }
    case 'cherry_pick':
    case 'revert': {
      message = (await gitDirLine(cwd, 'MERGE_MSG', deadline))?.slice(0, MESSAGE_CHARS) ?? null;
      const sha = shaOrNull(
        await gitDirLine(cwd, operation === 'revert' ? 'REVERT_HEAD' : 'CHERRY_PICK_HEAD', deadline)
      );
      incoming = sha ? { sha, label: null } : null;
      break;
    }
    case 'rebase': {
      const dir = (await gitDirLine(cwd, 'rebase-merge/head-name', deadline))
        ? 'rebase-merge'
        : 'rebase-apply';
      const headName = await gitDirLine(cwd, `${dir}/head-name`, deadline);
      const name = headName?.startsWith('refs/heads/') ? headName.slice(11) : null;
      branch = name && isSafeRefName(name) ? name : null;
      onto = shaOrNull(await gitDirLine(cwd, `${dir}/onto`, deadline));
      const [current, total] = await Promise.all([
        gitDirLine(cwd, dir === 'rebase-merge' ? `${dir}/msgnum` : `${dir}/next`, deadline),
        gitDirLine(cwd, dir === 'rebase-merge' ? `${dir}/end` : `${dir}/last`, deadline)
      ]);
      if (current && total && /^\d+$/.test(current) && /^\d+$/.test(total)) {
        step = { current: Number(current), total: Number(total) };
      }
      const sha = shaOrNull(await gitDirLine(cwd, 'REBASE_HEAD', deadline));
      if (sha) {
        incoming = { sha, label: null };
        message = await commitSubject(cwd, sha, deadline);
      }
      break;
    }
    default:
      break;
  }
  return {
    ...base,
    outcome: 'ok',
    truncated: status.truncated || status.data.conflicted.length > CONFLICT_LIST_LIMIT,
    data: {
      operation,
      branch,
      head: root.head,
      incoming,
      onto,
      step,
      message,
      conflicted,
      conflictedTruncated: status.data.conflicted.length > CONFLICT_LIST_LIMIT,
      stagedCount: status.data.staged.length
    }
  };
}

export async function conflictProjectResourceGit(
  input: ProjectResourceConflictInput
): Promise<ProjectResourceWriteValue | RepositoryReadFailure> {
  const deadline = new ReadDeadline(PROJECT_RESOURCE_WRITE_TARGET_BUDGET_MS);
  const root = await exactRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  const cwd = root.realRoot;
  const answer = (
    outcome: ProjectResourceWriteOutcome,
    message: string | null,
    at: { head: string | null; branch: string | null } = root,
    commit: ProjectResourceWriteValue['commit'] = null
  ): ProjectResourceWriteValue => ({
    outcome,
    message,
    head: at.head,
    branch: at.branch,
    observedAt: new Date().toISOString(),
    commit
  });
  const timedOut = (): RepositoryReadFailure => ({
    ok: false,
    code: 'LOCAL_TARGET_TIMEOUT',
    message: 'The operation timed out on the target. Refresh before trying again.'
  });

  const operation = await operationInProgress(cwd, deadline);
  if (!operation) {
    return answer('rejected', 'No merge, rebase, cherry-pick or revert is in progress.');
  }
  if (!sameHead(input.expectedHead, root.head)) {
    return answer(
      'precondition_failed',
      'HEAD moved since you reviewed the conflict. Review the refreshed state.'
    );
  }
  const label = LABELS[operation];

  if (input.operation === 'conflict_resolve') {
    const paths = input.entries.map(entry => entry.path);
    if (paths.some(entry => !exactWritePath(entry)) || new Set(paths).size !== paths.length) {
      return answer('rejected', 'Use exact resource-relative paths, each once.');
    }
    const status = await readStatus(cwd, paths, deadline);
    if (!status) return answer('failed', 'Git status could not be read on the target.');
    const current = new Map(status.data.conflicted.map(entry => [entry.path, entry]));
    const changed = input.entries.some(entry => {
      const now = current.get(entry.path);
      return !now || now.index !== entry.index || now.worktree !== entry.worktree;
    });
    if (changed) {
      return answer(
        'precondition_failed',
        'These files are no longer conflicted as you reviewed them. Review the refreshed state.'
      );
    }
    const marked = paths.filter(entry => hasConflictMarkers(cwd, entry));
    if (marked.length > 0 && input.allowMarkers !== true) {
      return answer(
        'rejected',
        `${listed(marked)} still ${marked.length === 1 ? 'has' : 'have'} conflict markers. Edit ${
          marked.length === 1 ? 'it' : 'them'
        } first, or confirm staging as is.`
      );
    }
    // Stage each file exactly as it is now; a file deleted in the worktree is staged as deleted.
    const run = await runWriteGit(cwd, ['add', '-A', '--', ...paths], deadline.remaining());
    if (run.timedOut) return timedOut();
    const after = await readHead(cwd, deadline);
    if (run.exitCode !== 0) {
      return answer(
        'failed',
        failureText(run, cwd, 'Git could not mark these files resolved.'),
        after
      );
    }
    return answer('ok', `Marked ${plural(paths.length, 'file')} resolved.`, after);
  }

  if (operation !== input.expectedOperation) {
    return answer(
      'precondition_failed',
      `A ${label} is in progress, not the ${LABELS[input.expectedOperation]} you reviewed. Review the refreshed state.`
    );
  }
  const worktrees = parseWorktreeRecords(
    (await gitText(cwd, ['worktree', 'list', '--porcelain'], deadline, 512 * 1024)) ?? ''
  );
  const using = agentOwnersByWorktree(worktrees, input.agentWorktrees ?? [], cwd).get(cwd);
  if (using?.length) {
    return answer(
      'rejected',
      `An agent session (${using.slice(0, 3).join(', ')}${using.length > 3 ? ` and ${using.length - 3} more` : ''}) is working in this checkout. ${
        input.operation === 'conflict_abort' ? 'Aborting' : 'Continuing'
      } would change files under it, so nothing was changed.`
    );
  }

  if (input.operation === 'conflict_abort') {
    const run = await runWriteGit(cwd, [GIT_COMMAND[operation], '--abort'], deadline.remaining());
    if (run.timedOut) return timedOut();
    const after = await readHead(cwd, deadline);
    if (run.exitCode !== 0) {
      return answer('failed', failureText(run, cwd, `Git could not abort the ${label}.`), after);
    }
    return answer('ok', `Aborted the ${label}. The checkout is back where it started.`, after);
  }

  // conflict_continue
  const status = await readStatus(cwd, null, deadline);
  if (!status) return answer('failed', 'Git status could not be read on the target.');
  if (status.data.conflicted.length > 0) {
    return answer(
      'rejected',
      `${plural(status.data.conflicted.length, 'file')} still ${
        status.data.conflicted.length === 1 ? 'has' : 'have'
      } conflicts. Mark every conflict resolved first.`
    );
  }
  const args =
    operation === 'merge'
      ? ['commit', '--no-edit', '--quiet']
      : [GIT_COMMAND[operation], '--continue'];
  const run = await runWriteGit(cwd, args, deadline.remaining());
  if (run.timedOut) return timedOut();
  const after = await readHead(cwd, deadline);
  if (run.exitCode !== 0) {
    const still = await operationInProgress(cwd, deadline);
    const now = still ? await readStatus(cwd, null, deadline) : null;
    if (still && now && now.data.conflicted.length > 0) {
      return answer(
        'ok',
        `The ${LABELS[still]} continued and stopped at another conflict in ${plural(
          now.data.conflicted.length,
          'file'
        )}.`,
        after
      );
    }
    return answer('failed', failureText(run, cwd, `Git could not continue the ${label}.`), after);
  }
  if (operation === 'merge') {
    if (!after.head || after.head === root.head) {
      return answer('failed', 'Git did not record the merge commit.', after);
    }
    const subject = (await commitSubject(cwd, after.head, deadline)) ?? 'Merge';
    return answer('ok', `Committed the merge ${after.head.slice(0, 8)}.`, after, {
      sha: after.head,
      subject
    });
  }
  return answer('ok', `Finished the ${label}.`, after);
}

// ---- Mission attribution -------------------------------------------------

/** An objective the change ledger ties to a path on this resource (attached by the backend). */
export interface LedgerAttributionCandidate {
  path: string;
  owner: Omit<ProjectResourceMissionOwner, 'evidence'>;
  /** The session's working directory on this machine; null when Overlord did not launch it. */
  workingDirectory: string | null;
  /** When the ledger last observed the change (ISO 8601). */
  observedAt: string;
}

/** A branch Overlord prepared for an objective (attached by the backend). */
export interface BranchAttributionCandidate {
  branch: string;
  owner: Omit<ProjectResourceMissionOwner, 'evidence'>;
  /** Commits before this time (ISO 8601) are never attributed to the objective. */
  since: string;
}

export interface AttributionCandidates {
  ledger: LedgerAttributionCandidate[];
  branches: BranchAttributionCandidate[];
}

export type ChangeAttributionInput = {
  repoPath: string;
  paths: string[];
  commits: string[];
  attribution?: AttributionCandidates;
};

function inside(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** The resolved worktree containing `dir` most specifically, or null. */
export function worktreeOf(
  worktrees: readonly WorktreeRecord[],
  dir: string,
  realpath: (value: string) => string = resolveRealPath
): string | null {
  const where = realpath(dir);
  let best: string | null = null;
  for (const worktree of worktrees) {
    const candidate = realpath(worktree.path);
    if (inside(candidate, where) && (best === null || candidate.length > best.length)) {
      best = candidate;
    }
  }
  return best;
}

function addOwner(
  map: Map<string, ProjectResourceMissionOwner[]>,
  key: string,
  owner: ProjectResourceMissionOwner
) {
  const list = map.get(key) ?? [];
  if (
    list.length < OWNERS_PER_ITEM &&
    !list.some(entry => entry.objectiveId === owner.objectiveId)
  ) {
    list.push(owner);
  }
  map.set(key, list);
}

/**
 * The oldest reflog entry of a local branch when it records the branch's
 * creation, else null (no reflog, or it expired, so creation cannot be shown).
 */
async function branchCreation(cwd: string, branch: string, deadline: ReadDeadline) {
  const text = await gitText(
    cwd,
    [
      'log',
      '--walk-reflogs',
      '--no-color',
      '--format=%H%x1f%gs',
      '--end-of-options',
      `refs/heads/${branch}`
    ],
    deadline,
    1024 * 1024
  );
  const lines = (text ?? '').trim().split('\n').filter(Boolean);
  const [sha, subject] = (lines.at(-1) ?? '').split('\x1f');
  if (!sha || !subject || !/^branch: Created from /.test(subject)) return null;
  return shaOrNull(sha);
}

/** Verified mission attribution for the listed changed files and commits. */
export async function readChangeAttributionGit(
  input: ChangeAttributionInput,
  signal?: AbortSignal
): Promise<
  RepositoryReadTargetValue<RepositoryChangeAttributionData | null> | RepositoryReadFailure
> {
  const deadline = new ReadDeadline(REPOSITORY_READ_TARGET_BOUNDS.commandTimeoutMs, signal);
  const root = await exactRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  const cwd = root.realRoot;
  const candidates = input.attribution ?? { ledger: [], branches: [] };
  const fileOwners = new Map<string, ProjectResourceMissionOwner[]>();
  const commitOwners = new Map<string, ProjectResourceMissionOwner[]>();

  const requestedPaths = new Set(
    input.paths.filter(entry => exactWritePath(entry, { folder: true }))
  );
  if (requestedPaths.size > 0 && candidates.ledger.length > 0) {
    const [status, worktreeText, headTime] = await Promise.all([
      readStatus(cwd, null, deadline),
      gitText(cwd, ['worktree', 'list', '--porcelain'], deadline, 512 * 1024),
      gitText(cwd, ['log', '-1', '--no-color', '--format=%ct', 'HEAD', '--'], deadline)
    ]);
    const changed = new Set<string>();
    if (status) {
      for (const entry of [
        ...status.data.staged,
        ...status.data.unstaged,
        ...status.data.conflicted
      ]) {
        changed.add(entry.path);
      }
      for (const entry of status.data.untracked) changed.add(entry);
    }
    const worktrees = parseWorktreeRecords(worktreeText ?? '');
    const onlyWorktree = worktrees.length <= 1;
    // Seconds since the epoch of the HEAD commit; an unborn branch has none.
    const headSeconds = Number((headTime ?? '').trim()) || 0;
    for (const candidate of candidates.ledger) {
      if (!requestedPaths.has(candidate.path) || !changed.has(candidate.path)) continue;
      const observed = Date.parse(candidate.observedAt);
      if (!Number.isFinite(observed) || observed < headSeconds * 1000) continue;
      const here =
        candidate.workingDirectory === null
          ? onlyWorktree
          : worktreeOf(worktrees, candidate.workingDirectory) === cwd;
      if (!here) continue;
      addOwner(fileOwners, candidate.path, { ...candidate.owner, evidence: 'change_ledger' });
    }
  }

  const requestedCommits = new Set(
    input.commits.filter(sha => isCommitId(sha) && sha.length >= 40)
  );
  if (requestedCommits.size > 0 && candidates.branches.length > 0) {
    const byBranch = new Map<string, BranchAttributionCandidate[]>();
    for (const candidate of candidates.branches) {
      if (!isSafeRefName(candidate.branch)) continue;
      const list = byBranch.get(candidate.branch) ?? [];
      list.push(candidate);
      byBranch.set(candidate.branch, list);
    }
    for (const [branch, owners] of byBranch) {
      if (deadline.remaining() <= 1) break;
      const tip = (
        await gitText(
          cwd,
          ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`],
          deadline
        )
      )?.trim();
      if (!tip) continue;
      const creation = await branchCreation(cwd, branch, deadline);
      if (!creation || creation === tip) continue;
      const text = await gitText(
        cwd,
        [
          'log',
          '--no-color',
          '--format=%H%x1f%ct',
          `--max-count=${BRANCH_COMMIT_LIMIT}`,
          '--end-of-options',
          tip,
          `^${creation}`,
          '--'
        ],
        deadline,
        1024 * 1024
      );
      const ordered = [...owners].sort((a, b) => Date.parse(b.since) - Date.parse(a.since));
      for (const line of (text ?? '').split('\n')) {
        const [sha, seconds] = line.split('\x1f');
        if (!sha || !requestedCommits.has(sha)) continue;
        const at = Number(seconds) * 1000;
        // The objective that was already working on the branch when the commit was made.
        const owner = ordered.find(candidate => Date.parse(candidate.since) <= at);
        if (owner) addOwner(commitOwners, sha, { ...owner.owner, evidence: 'mission_branch' });
      }
    }
  }

  return {
    outcome: 'ok',
    head: root.head,
    branch: root.branch,
    observedAt: new Date().toISOString(),
    truncated: false,
    data: {
      files: [...fileOwners].map(([filePath, owners]) => ({ path: filePath, owners })),
      commits: [...commitOwners].map(([sha, owners]) => ({ sha, owners }))
    }
  };
}
