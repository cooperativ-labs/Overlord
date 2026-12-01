// Target-side bodies for the project Git workspace's history reads: a commit
// log page, one commit's detail and diff, the branch list and the worktree
// list. Like the other repository reads these are read-only: Git runs through
// the hardened inspection runner, nothing is fetched, checked out or locked,
// and diff content for sensitive paths is withheld before it leaves the target.

import type {
  RepositoryBranchListData,
  RepositoryCommitData,
  RepositoryCommitLogData,
  RepositoryCommitSummary,
  RepositoryWorktreeListData
} from '@overlord/contract';
import { homedir } from 'node:os';
import path from 'node:path';

import { withholdSensitiveDiffSections } from './current-diff-git.ts';
import { runInspectionGit } from './git-run.ts';
import {
  inspectRepositoryRoot,
  ReadDeadline,
  REPOSITORY_READ_TARGET_BOUNDS,
  type RepositoryReadFailure,
  type RepositoryRootInfo
} from './repository-read-git.ts';
import type { RepositoryReadTargetValue } from './types.ts';
import { resolveRealPath } from './worktree-git.ts';

export const COMMIT_LOG_PAGE_SIZE = 50;
const COMMIT_FILES_LIMIT = 500;
const BRANCH_LIMIT = 500;
const WORKTREE_LIMIT = 200;
const LOG_OUTPUT_BYTES = 256 * 1024;
const LIST_OUTPUT_BYTES = 512 * 1024;
const FIELD = '\x1f';
const RECORD = '\x1e';

/** A branch name that Git cannot read as an option, range, or revision expression. */
export function isSafeRefName(ref: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(ref) &&
    !ref.includes('..') &&
    !ref.includes('//') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.lock')
  );
}

export function isCommitId(value: string): boolean {
  return /^[0-9a-f]{7,64}$/.test(value);
}

type HistoryRead<T> = Promise<RepositoryReadTargetValue<T | null> | RepositoryReadFailure>;

function ok<T>(
  root: Pick<RepositoryRootInfo, 'head' | 'branch'>,
  data: T,
  truncated = false
): RepositoryReadTargetValue<T> {
  return {
    outcome: 'ok',
    head: root.head,
    branch: root.branch,
    observedAt: new Date().toISOString(),
    truncated,
    data
  };
}

function outcome(
  root: Pick<RepositoryRootInfo, 'head' | 'branch'>,
  kind: 'timeout' | 'not_found' | 'denied',
  message: string
): RepositoryReadTargetValue<null> {
  return {
    outcome: kind,
    head: root.head,
    branch: root.branch,
    observedAt: new Date().toISOString(),
    truncated: false,
    message,
    data: null
  };
}

async function exactRoot(
  repoPath: string,
  deadline: ReadDeadline
): Promise<RepositoryRootInfo | RepositoryReadFailure> {
  const root = await inspectRepositoryRoot(repoPath, deadline);
  if (!root.ok) return root;
  if (!root.isGitRepository || root.prefix !== '') {
    return {
      ok: false,
      code: 'NOT_GIT_REPOSITORY',
      message: 'The resource is not a Git checkout.'
    };
  }
  return root;
}

async function git(
  root: RepositoryRootInfo,
  args: string[],
  deadline: ReadDeadline,
  maxBytes: number
) {
  return runInspectionGit({
    cwd: root.realRoot,
    args,
    timeoutMs: deadline.remaining(),
    maxBytes,
    signal: deadline.signal,
    filterArgs: root.filterArgs
  });
}

function failed(message: string): RepositoryReadFailure {
  return { ok: false, code: 'GIT_COMMAND_FAILED', message };
}

/** Parse a full-name `%D` decoration list into typed refs. */
export function parseDecorations(decorations: string): RepositoryCommitSummary['refs'] {
  const refs: RepositoryCommitSummary['refs'] = [];
  for (const raw of decorations.split(', ')) {
    const item = raw.trim();
    if (!item) continue;
    if (item === 'HEAD') {
      refs.push({ name: 'HEAD', kind: 'head' });
    } else if (item.startsWith('HEAD -> ')) {
      refs.push({ name: item.slice(8).replace(/^refs\/heads\//, ''), kind: 'head' });
    } else if (item.startsWith('tag: ')) {
      refs.push({ name: item.slice(5).replace(/^refs\/tags\//, ''), kind: 'tag' });
    } else if (item.startsWith('refs/heads/')) {
      refs.push({ name: item.slice(11), kind: 'branch' });
    } else if (item.startsWith('refs/remotes/')) {
      const name = item.slice(13);
      if (!name.endsWith('/HEAD')) refs.push({ name, kind: 'remote' });
    } else if (item.startsWith('refs/tags/')) {
      refs.push({ name: item.slice(10), kind: 'tag' });
    }
  }
  return refs;
}

const SUMMARY_FORMAT = ['%H', '%P', '%an', '%aI', '%s', '%D'].join('%x1f');

function parseSummary(fields: string[]): RepositoryCommitSummary | null {
  const [sha, parents, authorName, authoredAt, subject, decorations] = fields;
  if (!sha || !/^[0-9a-f]{7,64}$/.test(sha)) return null;
  return {
    sha,
    parents: parents ? parents.split(' ').filter(Boolean) : [],
    authorName: authorName ?? '',
    authoredAt: authoredAt ?? '',
    subject: subject ?? '',
    refs: parseDecorations(decorations ?? '')
  };
}

export function parseCommitLog(output: string): RepositoryCommitSummary[] {
  const commits: RepositoryCommitSummary[] = [];
  for (const record of output.split(RECORD)) {
    const summary = parseSummary(record.replace(/^\n/, '').split(FIELD));
    if (summary) commits.push(summary);
  }
  return commits;
}

export async function readCommitLogGit(
  input: { repoPath: string; ref?: string | undefined; offset?: number | undefined },
  signal?: AbortSignal
): HistoryRead<RepositoryCommitLogData> {
  const deadline = new ReadDeadline(REPOSITORY_READ_TARGET_BOUNDS.commandTimeoutMs, signal);
  const root = await exactRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  const ref = input.ref ?? null;
  if (ref !== null && !isSafeRefName(ref)) return outcome(root, 'denied', 'Unsupported ref name.');
  const offset = Math.max(0, Math.min(9999, Math.floor(input.offset ?? 0)));
  if (ref === null && root.head === null) {
    return ok(root, { ref, commits: [], nextOffset: null });
  }
  const run = await git(
    root,
    [
      'log',
      '--no-color',
      '--decorate=full',
      `--format=${SUMMARY_FORMAT}%x1e`,
      `--max-count=${COMMIT_LOG_PAGE_SIZE + 1}`,
      `--skip=${offset}`,
      '--end-of-options',
      ref ?? 'HEAD',
      '--'
    ],
    deadline,
    LOG_OUTPUT_BYTES
  );
  if (run.timedOut || run.aborted)
    return outcome(root, 'timeout', 'The read timed out on the target.');
  if (run.exitCode !== 0 && !run.truncated) {
    return ref === null
      ? failed('git log failed on the target.')
      : outcome(root, 'not_found', 'That branch no longer exists.');
  }
  let commits = parseCommitLog(run.stdout.toString('utf8'));
  if (run.truncated) commits = commits.slice(0, -1);
  const more = commits.length > COMMIT_LOG_PAGE_SIZE || run.truncated;
  commits = commits.slice(0, COMMIT_LOG_PAGE_SIZE);
  const nextOffset = more && offset + commits.length <= 9999 ? offset + commits.length : null;
  return ok(root, { ref, commits, nextOffset }, run.truncated);
}

/** Parse `git diff --numstat -z --no-renames` and `--name-status -z --no-renames` output. */
export function parseCommitFiles(numstat: string, nameStatus: string) {
  const statuses = new Map<string, string>();
  const parts = nameStatus.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]!;
    const file = parts[i + 1]!;
    if (status && file) statuses.set(file, status.charAt(0));
  }
  const files: RepositoryCommitData['files'] = [];
  for (const entry of numstat.split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(entry);
    if (!match) continue;
    const file = match[3]!;
    files.push({
      path: file,
      status: statuses.get(file) ?? 'M',
      additions: match[1] === '-' ? null : Number(match[1]),
      deletions: match[2] === '-' ? null : Number(match[2])
    });
  }
  return files;
}

export async function readCommitGit(
  input: { repoPath: string; commit: string },
  signal?: AbortSignal
): HistoryRead<RepositoryCommitData> {
  const deadline = new ReadDeadline(REPOSITORY_READ_TARGET_BOUNDS.commandTimeoutMs, signal);
  const root = await exactRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  if (!isCommitId(input.commit)) return outcome(root, 'denied', 'Unsupported commit ID.');
  const meta = await git(
    root,
    [
      'show',
      '-s',
      '--no-color',
      '--decorate=full',
      `--format=${SUMMARY_FORMAT}%x1f%b`,
      '--end-of-options',
      `${input.commit}^{commit}`,
      '--'
    ],
    deadline,
    64 * 1024
  );
  if (meta.timedOut || meta.aborted)
    return outcome(root, 'timeout', 'The read timed out on the target.');
  if (meta.exitCode !== 0)
    return outcome(root, 'not_found', 'That commit is not in this repository.');
  const fields = meta.stdout.toString('utf8').replace(/\n$/, '').split(FIELD);
  const commit = parseSummary(fields);
  if (!commit) return failed('Could not read the commit.');
  const body = fields.slice(6).join(FIELD).trimEnd();

  let base: string | undefined = commit.parents[0];
  if (!base) {
    // Root commit: compare against Git's empty tree (stdin is empty; nothing is written).
    const tree = await git(root, ['hash-object', '-t', 'tree', '--stdin'], deadline, 256);
    base = tree.exitCode === 0 ? tree.stdout.toString('utf8').trim() : undefined;
  }
  if (!base) return failed('Could not resolve the diff base.');
  const range = ['--end-of-options', base, commit.sha, '--'];
  const common = [
    '--no-ext-diff',
    '--no-textconv',
    '--no-color',
    '--ignore-submodules=all',
    '--no-renames'
  ];
  const [numstat, nameStatus, patch] = await Promise.all([
    git(root, ['diff', ...common, '--numstat', '-z', ...range], deadline, LIST_OUTPUT_BYTES),
    git(root, ['diff', ...common, '--name-status', '-z', ...range], deadline, LIST_OUTPUT_BYTES),
    git(root, ['diff', ...common, ...range], deadline, REPOSITORY_READ_TARGET_BOUNDS.diffBytes)
  ]);
  for (const run of [numstat, nameStatus, patch]) {
    if (run.timedOut || run.aborted)
      return outcome(root, 'timeout', 'The read timed out on the target.');
    if (run.exitCode !== 0 && !run.truncated) return failed('git diff failed on the target.');
  }
  const allFiles = parseCommitFiles(
    numstat.stdout.toString('utf8'),
    nameStatus.stdout.toString('utf8')
  );
  const files = allFiles.slice(0, COMMIT_FILES_LIMIT);
  const filtered = withholdSensitiveDiffSections(patch.stdout.toString('utf8'));
  return ok(
    root,
    { commit, body, files, diff: filtered.diff, excludedPaths: filtered.excludedPaths },
    patch.truncated || numstat.truncated || allFiles.length > files.length
  );
}

export function parseTrack(track: string): { ahead: number | null; behind: number | null } {
  // Called only for a branch with an upstream: empty means in sync, `gone` means deleted.
  if (track === 'gone') return { ahead: null, behind: null };
  const ahead = /ahead (\d+)/.exec(track);
  const behind = /behind (\d+)/.exec(track);
  return { ahead: ahead ? Number(ahead[1]) : 0, behind: behind ? Number(behind[1]) : 0 };
}

export async function readBranchesGit(
  input: { repoPath: string },
  signal?: AbortSignal
): HistoryRead<RepositoryBranchListData> {
  const deadline = new ReadDeadline(REPOSITORY_READ_TARGET_BOUNDS.commandTimeoutMs, signal);
  const root = await exactRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  const format = [
    '%(refname)',
    '%(objectname)',
    '%(HEAD)',
    '%(upstream:short)',
    '%(upstream:track,nobracket)',
    '%(committerdate:iso-strict)',
    '%(contents:subject)',
    '%(worktreepath)'
  ].join('%1f');
  const run = await git(
    root,
    [
      'for-each-ref',
      `--format=${format}`,
      '--sort=-committerdate',
      `--count=${BRANCH_LIMIT + 1}`,
      'refs/heads',
      'refs/remotes'
    ],
    deadline,
    LIST_OUTPUT_BYTES
  );
  if (run.timedOut || run.aborted)
    return outcome(root, 'timeout', 'The read timed out on the target.');
  if (run.exitCode !== 0 && !run.truncated) return failed('git for-each-ref failed on the target.');
  // Local branches whose tip HEAD already contains: deleting them loses no commit.
  const mergedRun = root.head
    ? await git(
        root,
        ['for-each-ref', '--format=%(refname)', '--merged=HEAD', 'refs/heads'],
        deadline,
        LIST_OUTPUT_BYTES
      )
    : null;
  const merged =
    mergedRun && mergedRun.exitCode === 0 && !mergedRun.truncated
      ? new Set(mergedRun.stdout.toString('utf8').split('\n').filter(Boolean))
      : null;
  const branches: RepositoryBranchListData['branches'] = [];
  let truncated = run.truncated;
  for (const line of run.stdout.toString('utf8').split('\n')) {
    const [refname, head, mark, upstream, track, date, subject, worktreePath] = line.split(FIELD);
    if (!refname || !head) continue;
    const local = refname.startsWith('refs/heads/');
    const name = refname.replace(/^refs\/(heads|remotes)\//, '');
    if (!local && name.endsWith('/HEAD')) continue;
    if (branches.length === BRANCH_LIMIT) {
      truncated = true;
      break;
    }
    const counts = local && upstream ? parseTrack(track ?? '') : { ahead: null, behind: null };
    const current = mark === '*';
    branches.push({
      name,
      kind: local ? 'local' : 'remote',
      head,
      current,
      upstream: local && upstream ? upstream : null,
      ...counts,
      lastCommitAt: date || null,
      subject: subject ?? '',
      checkedOutElsewhere:
        !current && !!worktreePath && resolveRealPath(worktreePath) !== root.realRoot,
      ...(local && merged ? { merged: merged.has(refname) } : {})
    });
  }
  return ok(root, { branches }, truncated);
}

/** A display location that never reveals an absolute path outside the main worktree or home. */
export function worktreeLocation(worktreePath: string, mainPath: string, home = homedir()): string {
  const relativeToMain = path.relative(mainPath, worktreePath);
  if (relativeToMain === '') return '.';
  if (!relativeToMain.startsWith('..') && !path.isAbsolute(relativeToMain)) return relativeToMain;
  const relativeToHome = path.relative(home, worktreePath);
  if (relativeToHome && !relativeToHome.startsWith('..') && !path.isAbsolute(relativeToHome)) {
    return `~/${relativeToHome}`;
  }
  return path.basename(worktreePath);
}

export function parseWorktreeList(
  output: string,
  realRoot: string,
  realpath: (value: string) => string = resolveRealPath
): RepositoryWorktreeListData['worktrees'] {
  const blocks = output.split(/\n\n+/).filter(block => block.trim());
  const worktrees: RepositoryWorktreeListData['worktrees'] = [];
  let mainPath: string | null = null;
  for (const block of blocks) {
    const lines = block.split('\n');
    const pathLine = lines.find(line => line.startsWith('worktree '));
    if (!pathLine) continue;
    const worktreePath = pathLine.slice(9);
    if (lines.includes('bare')) {
      mainPath ??= worktreePath;
      continue;
    }
    const isMain = mainPath === null;
    mainPath ??= worktreePath;
    const head = lines.find(line => line.startsWith('HEAD '))?.slice(5) ?? null;
    const branch = lines.find(line => line.startsWith('branch '))?.slice(7) ?? null;
    worktrees.push({
      name: isMain ? 'Main worktree' : path.basename(worktreePath),
      location: worktreeLocation(worktreePath, mainPath),
      isMain,
      isCurrent: realpath(worktreePath) === realRoot,
      head,
      branch: branch ? branch.replace(/^refs\/heads\//, '') : null,
      detached: lines.includes('detached'),
      locked: lines.some(line => line === 'locked' || line.startsWith('locked ')),
      prunable: lines.some(line => line === 'prunable' || line.startsWith('prunable '))
    });
    if (worktrees.length === WORKTREE_LIMIT) break;
  }
  return worktrees;
}

export async function readWorktreesGit(
  input: { repoPath: string },
  signal?: AbortSignal
): HistoryRead<RepositoryWorktreeListData> {
  const deadline = new ReadDeadline(REPOSITORY_READ_TARGET_BOUNDS.commandTimeoutMs, signal);
  const root = await exactRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  const run = await git(root, ['worktree', 'list', '--porcelain'], deadline, LIST_OUTPUT_BYTES);
  if (run.timedOut || run.aborted)
    return outcome(root, 'timeout', 'The read timed out on the target.');
  if (run.exitCode !== 0 && !run.truncated)
    return failed('git worktree list failed on the target.');
  const worktrees = parseWorktreeList(run.stdout.toString('utf8'), root.realRoot);
  return ok(root, { worktrees }, run.truncated || worktrees.length === WORKTREE_LIMIT);
}
