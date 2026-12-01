// Target-side bodies for project resource writes (ADR 0117): whole-file stage,
// unstage and discard, and a commit of the staged set. Every write first
// re-reads HEAD and the status of exactly the paths the user reviewed through
// the read-only inspection runner and refuses with `precondition_failed` on
// any difference, so a write never acts on a state nobody looked at. Paths are
// passed after `--` with literal pathspecs, so no path can act as an option or
// a glob. Writes then run ordinary Git (filters and commit hooks included)
// with the steering environment removed, a hard timeout and no prompts; any
// credentials, signing keys and hooks stay on this machine.

import type { ProjectResourceWriteEntry, ProjectResourceWriteRequest } from '@overlord/contract';
import { spawn } from 'node:child_process';
import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';

import { inspectionGitEnv, runInspectionGit } from './git-run.ts';
import { normalizeRepositoryRelativePath } from './repository-paths.ts';
import {
  inspectRepositoryRoot,
  parseStatusV2,
  ReadDeadline,
  type RepositoryReadFailure
} from './repository-read-git.ts';
import type { GitStatusData } from './types.ts';

export type ProjectResourceWriteInput = ProjectResourceWriteRequest & {
  repoPath: string;
  resourceId: string;
  /** Paths active agent sessions on this resource are editing (pull only; added by the backend). */
  agentPaths?: Array<{ path: string; owner: string }>;
  /** Where active agent sessions work (branch and worktree changes; added by the backend, ADR 0119). */
  agentWorktrees?: Array<{ path: string | null; branch: string | null; owner: string }>;
};

/** The whole-file writes this module performs; sync writes live in project-resource-sync-git.ts. */
type FileWriteInput = Extract<
  ProjectResourceWriteInput,
  { operation: 'stage' | 'unstage' | 'discard' | 'commit' }
>;

export type ProjectResourceWriteOutcome =
  | 'ok'
  | 'precondition_failed'
  | 'rejected'
  | 'failed'
  | 'denied';

export interface ProjectResourceWriteValue {
  outcome: ProjectResourceWriteOutcome;
  message: string | null;
  head: string | null;
  branch: string | null;
  observedAt: string;
  commit: { sha: string; subject: string } | null;
}

/** Budget for one whole write, checks and hooks included. */
export const PROJECT_RESOURCE_WRITE_TARGET_BUDGET_MS = 45_000;
const STATUS_ENTRY_LIMIT = 2_000;
const STATUS_OUTPUT_BYTES = 1024 * 1024;
const MESSAGE_EXCERPT_CHARS = 600;
const STATUS_CODES = new Set(['.', 'M', 'T', 'A', 'D', 'R', 'C', 'U', '?']);

/**
 * The exact repository-relative form of one reviewed path, or null. Only an
 * untracked entry may name a folder, which `git status` reports with a
 * trailing `/`. Shared with the backend so both ends reject the same paths.
 */
export function exactWritePath(value: string, { folder = false } = {}): string | null {
  const bare = folder && value.endsWith('/') ? value.slice(0, -1) : value;
  const checked = normalizeRepositoryRelativePath(bare);
  if (!checked.ok || !checked.relativePath || checked.relativePath !== bare) return null;
  return value;
}

/** Shape checks both ends apply before anything touches the checkout. */
export function invalidWriteEntries(entries: readonly ProjectResourceWriteEntry[]): string | null {
  const seen = new Set<string>();
  for (const entry of entries) {
    const untracked = entry.index === '?' || entry.worktree === '?';
    if (!STATUS_CODES.has(entry.index) || !STATUS_CODES.has(entry.worktree)) {
      return 'Use the index and worktree status columns from Git status.';
    }
    if (untracked && (entry.index !== '?' || entry.worktree !== '?' || entry.originalPath)) {
      return 'An untracked entry has the status ?? and no original path.';
    }
    if (!exactWritePath(entry.path, { folder: untracked })) {
      return 'Use exact resource-relative paths.';
    }
    if (entry.originalPath !== null && !exactWritePath(entry.originalPath)) {
      return 'Use exact resource-relative paths.';
    }
    if (seen.has(entry.path)) return 'Each path may appear once.';
    seen.add(entry.path);
  }
  return null;
}

interface CurrentEntry {
  index: string;
  worktree: string;
  originalPath: string | null;
}

function currentEntries(status: GitStatusData) {
  const entries = new Map<string, CurrentEntry>();
  for (const entry of [...status.staged, ...status.unstaged]) {
    entries.set(entry.path, {
      index: entry.index,
      worktree: entry.worktree,
      originalPath: entry.originalPath
    });
  }
  for (const untracked of status.untracked) {
    entries.set(untracked, { index: '?', worktree: '?', originalPath: null });
  }
  return entries;
}

export function sameHead(expected: string | null, current: string | null) {
  if (expected === null || current === null) return expected === current;
  return current === expected || (expected.length >= 7 && current.startsWith(expected));
}

function pathspecs(entries: readonly ProjectResourceWriteEntry[]) {
  const specs = new Set<string>();
  for (const entry of entries) {
    specs.add(entry.path);
    if (entry.originalPath) specs.add(entry.originalPath);
  }
  return [...specs];
}

/** Environment for a write: the inspection hardening minus the read-only lock opt-out. */
export function writeGitEnv(): NodeJS.ProcessEnv {
  const env = inspectionGitEnv();
  delete env.GIT_OPTIONAL_LOCKS;
  delete env.GIT_NO_LAZY_FETCH;
  // No editor ever opens: merge and rebase run non-interactively.
  env.GIT_EDITOR = 'true';
  env.GIT_SEQUENCE_EDITOR = 'true';
  env.GIT_MERGE_AUTOEDIT = 'no';
  return env;
}

const WRITE_GIT_CONFIG_ARGS = [
  '-c',
  'core.quotePath=false',
  '-c',
  'color.ui=false',
  '-c',
  'maintenance.auto=false',
  '-c',
  'gc.auto=0',
  '--no-pager',
  '--literal-pathspecs'
];

export interface WriteRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function runWriteGit(
  cwd: string,
  args: string[],
  timeoutMs: number,
  extraConfig: string[] = []
): Promise<WriteRun> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const child = spawn('git', [...WRITE_GIT_CONFIG_ARGS, ...extraConfig, ...args], {
      cwd,
      env: writeGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true
    });
    const timer = setTimeout(
      () => {
        timedOut = true;
        if (child.exitCode === null) child.kill('SIGKILL');
      },
      Math.max(1, timeoutMs)
    );
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 16 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 8 * 1024) stderr += chunk.toString('utf8');
    });
    const done = (exitCode: number | null) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut });
    };
    child.on('error', () => done(null));
    child.on('close', code => done(code));
  });
}

/** A short, path-free excerpt of Git or hook output for the user. */
export function excerpt(stderr: string, root: string): string | null {
  const text = stderr.split(root).join('.').trim();
  if (!text) return null;
  return text.length > MESSAGE_EXCERPT_CHARS ? `${text.slice(0, MESSAGE_EXCERPT_CHARS)}…` : text;
}

export function failureMessage(run: WriteRun, root: string, fallback: string) {
  if (/index\.lock/.test(run.stderr)) {
    return 'Another Git process is using this checkout. Try again when it finishes.';
  }
  const detail = excerpt(run.stderr, root);
  return detail ? `${fallback}\n${detail}` : fallback;
}

export async function readStatus(
  root: string,
  specs: string[] | null,
  deadline: ReadDeadline
): Promise<{ data: GitStatusData; truncated: boolean } | null> {
  const run = await runInspectionGit({
    cwd: root,
    args: [
      '--literal-pathspecs',
      'status',
      '--porcelain=v2',
      '--branch',
      '-z',
      '--untracked-files=normal',
      '--ignore-submodules=all',
      '--',
      ...(specs ?? ['.'])
    ],
    timeoutMs: deadline.remaining(),
    maxBytes: STATUS_OUTPUT_BYTES,
    signal: deadline.signal
  });
  if (run.exitCode !== 0) return null;
  const parsed = parseStatusV2(run.stdout, STATUS_ENTRY_LIMIT, '');
  return { data: parsed.data, truncated: parsed.truncated || run.truncated };
}

export async function readHead(root: string, deadline: ReadDeadline) {
  const line = async (args: string[]) => {
    const run = await runInspectionGit({
      cwd: root,
      args,
      timeoutMs: deadline.remaining(),
      maxBytes: 4096,
      signal: deadline.signal
    });
    const text = run.exitCode === 0 ? run.stdout.toString('utf8').trim() : '';
    return text || null;
  };
  const [head, branch] = await Promise.all([
    line(['rev-parse', '--verify', '--quiet', 'HEAD']),
    line(['branch', '--show-current'])
  ]);
  return { head, branch };
}

/** Delete one untracked regular file or symlink that resolves inside the checkout. */
function removeUntrackedFile(root: string, relativePath: string): 'ok' | 'denied' | 'rejected' {
  const absolute = path.resolve(root, relativePath);
  let parent: string;
  try {
    parent = realpathSync(path.dirname(absolute));
  } catch {
    return 'denied';
  }
  if (parent !== root && !parent.startsWith(root + path.sep)) return 'denied';
  const target = path.join(parent, path.basename(absolute));
  let stat;
  try {
    stat = lstatSync(target);
  } catch {
    return 'denied';
  }
  if (!stat.isFile() && !stat.isSymbolicLink()) return 'rejected';
  unlinkSync(target);
  return 'ok';
}

export async function writeProjectResourceGit(
  input: FileWriteInput
): Promise<ProjectResourceWriteValue | RepositoryReadFailure> {
  const deadline = new ReadDeadline(PROJECT_RESOURCE_WRITE_TARGET_BUDGET_MS);
  const root = await inspectRepositoryRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  if (!root.isGitRepository || root.prefix !== '') {
    return {
      ok: false,
      code: 'NOT_GIT_REPOSITORY',
      message: 'The resource is not a Git checkout.'
    };
  }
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

  const invalid = invalidWriteEntries(input.entries);
  if (invalid) return answer('rejected', invalid);
  const commit = input.operation === 'commit';
  const status = await readStatus(cwd, commit ? null : pathspecs(input.entries), deadline);
  if (!status) return answer('failed', 'Git status could not be read on the target.');
  const head = status.data.head;
  if (!sameHead(input.expectedHead, head)) {
    return answer(
      'precondition_failed',
      'HEAD moved since you reviewed these changes. Review the refreshed status.'
    );
  }
  // A pathspec-limited status lists only the reviewed paths' conflicts.
  if (status.data.conflicted.length > 0) {
    return answer('rejected', 'Resolve the merge conflicts before this change.');
  }
  if (commit && input.entries.some(entry => entry.index === '.' || entry.index === '?')) {
    return answer('rejected', 'Only staged files can be committed.');
  }
  const current = currentEntries(status.data);
  const changed = input.entries.some(entry => {
    const now = current.get(entry.path);
    return (
      !now ||
      now.index !== entry.index ||
      // A commit records the index only; later worktree edits stay uncommitted.
      (!commit && now.worktree !== entry.worktree) ||
      now.originalPath !== entry.originalPath
    );
  });
  if (changed) {
    return answer(
      'precondition_failed',
      'These files changed since you reviewed them. Review the refreshed status.'
    );
  }

  let run: WriteRun | null = null;
  let fallback = 'Git refused the change.';
  switch (input.operation) {
    case 'stage': {
      if (input.entries.some(entry => entry.worktree === '.')) {
        return answer('rejected', 'Only files with unstaged changes can be staged.');
      }
      run = await runWriteGit(
        cwd,
        ['add', '-A', '--', ...pathspecs(input.entries)],
        deadline.remaining()
      );
      fallback = 'Git could not stage these files.';
      break;
    }
    case 'unstage': {
      if (input.entries.some(entry => entry.index === '.' || entry.index === '?')) {
        return answer('rejected', 'Only staged files can be unstaged.');
      }
      run = await runWriteGit(
        cwd,
        head === null
          ? ['rm', '--cached', '-r', '-q', '--', ...pathspecs(input.entries)]
          : ['restore', '--staged', '--', ...pathspecs(input.entries)],
        deadline.remaining()
      );
      fallback = 'Git could not unstage these files.';
      break;
    }
    case 'discard': {
      const untracked = input.entries.filter(entry => entry.worktree === '?');
      const tracked = input.entries.filter(entry => entry.worktree !== '?');
      if (tracked.some(entry => entry.worktree === '.')) {
        return answer('rejected', 'Only files with unstaged changes can be discarded.');
      }
      if (untracked.length > 0 && input.confirmUntracked !== true) {
        return answer('rejected', 'Confirm deleting untracked files before discarding them.');
      }
      if (untracked.some(entry => entry.path.endsWith('/'))) {
        return answer(
          'rejected',
          'Untracked folders cannot be discarded here. Delete the folder yourself.'
        );
      }
      if (tracked.length > 0) {
        run = await runWriteGit(
          cwd,
          ['restore', '--worktree', '--', ...tracked.map(entry => entry.path)],
          deadline.remaining()
        );
        fallback = 'Git could not discard these changes.';
        if (run.exitCode !== 0) break;
      }
      for (const entry of untracked) {
        const removed = removeUntrackedFile(cwd, entry.path);
        if (removed !== 'ok') {
          return answer(
            removed,
            removed === 'denied'
              ? 'The runner could not safely delete this path.'
              : 'Only untracked files and links can be discarded here.',
            await readHead(cwd, deadline)
          );
        }
      }
      break;
    }
    case 'commit': {
      if (status.truncated) {
        return answer('rejected', 'Too many changed files to verify the staged set.');
      }
      const staged = status.data.staged;
      if (staged.length !== input.entries.length) {
        return answer(
          'precondition_failed',
          'The staged files changed since you reviewed them. Review the refreshed status.'
        );
      }
      if (input.subject.includes('\n') || !input.subject.trim()) {
        return answer('rejected', 'The commit subject must be one non-empty line.');
      }
      const description = input.description?.trim();
      run = await runWriteGit(
        cwd,
        [
          'commit',
          '--quiet',
          '-m',
          input.subject.trim(),
          ...(description ? ['-m', description] : [])
        ],
        deadline.remaining()
      );
      fallback = 'Git or a commit hook refused the commit.';
      break;
    }
  }

  if (run?.timedOut) {
    return {
      ok: false,
      code: 'LOCAL_TARGET_TIMEOUT',
      message: 'The write timed out on the target. Refresh status before trying again.'
    };
  }
  const after = await readHead(cwd, deadline);
  if (run && run.exitCode !== 0) return answer('failed', failureMessage(run, cwd, fallback), after);
  if (input.operation === 'commit') {
    if (!after.head || after.head === head) {
      return answer('failed', 'Git did not record a new commit.', after);
    }
    return answer('ok', null, after, { sha: after.head, subject: input.subject.trim() });
  }
  return answer('ok', null, after);
}
