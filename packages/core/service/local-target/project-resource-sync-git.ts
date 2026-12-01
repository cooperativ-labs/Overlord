// Target-side bodies for project resource sync (ADR 0118): the read-only
// `sync_status` read behind the push review and the "behind remote" panel, and
// the reviewed `fetch`, `pull` and `push` writes. Network operations run
// ordinary Git with this machine's own credential helpers, SSH agent and hooks;
// nothing credential-shaped ever leaves the runner. Prompts are disabled and
// every call has a hard timeout.
//
// Pull integrates exactly the remote-tracking commit the user reviewed (it
// never fetches again), keeps uncommitted changes, and stops before it would
// touch a path an active agent session is editing. Push sends exactly the
// reviewed local commit to the exact reviewed remote ref, and only while the
// remote still holds the commit the user saw (`--force-with-lease` over a
// fast-forward the runner verified first), so it can neither overwrite remote
// work nor send commits nobody reviewed.

import type {
  ProjectResourceWriteRequest,
  RepositoryCommitSummary,
  RepositorySyncStatusData
} from '@overlord/contract';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { runInspectionGit } from './git-run.ts';
import { isSafeRefName, parseCommitLog } from './project-history-git.ts';
import {
  excerpt,
  type ProjectResourceWriteInput,
  type ProjectResourceWriteOutcome,
  type ProjectResourceWriteValue,
  readHead,
  readStatus,
  runWriteGit,
  sameHead,
  type WriteRun
} from './project-resource-write-git.ts';
import {
  inspectRepositoryRoot,
  ReadDeadline,
  REPOSITORY_READ_TARGET_BOUNDS,
  type RepositoryReadFailure,
  type RepositoryRootInfo
} from './repository-read-git.ts';
import type { RepositoryReadTargetValue } from './types.ts';

export type SyncOperation = 'fetch' | 'pull' | 'push';
export const SYNC_OPERATIONS: ReadonlySet<string> = new Set<SyncOperation>([
  'fetch',
  'pull',
  'push'
]);

/** Budget for one whole sync write, network and hooks included. */
export const PROJECT_RESOURCE_SYNC_TARGET_BUDGET_MS = 110_000;
const COMMIT_LIST_LIMIT = 50;
const REMOTE_LIMIT = 50;
const AGENT_PATHS_SHOWN = 5;
export const SUMMARY_FORMAT = ['%H', '%P', '%an', '%aI', '%s', '%D'].join('%x1f');
/** Network calls never prompt and never wait on an interactive credential helper. */
export const NETWORK_CONFIG = [
  '-c',
  'credential.interactive=false',
  '-c',
  'fetch.recurseSubmodules=false'
];

/** A path an active agent session on this resource has edited, and who. */
export interface AgentEditedPath {
  path: string;
  owner: string;
}

export type ProjectResourceSyncInput = Extract<
  ProjectResourceWriteRequest,
  { operation: SyncOperation }
> & {
  repoPath: string;
  resourceId: string;
  agentPaths?: AgentEditedPath[];
};

/** A remote name Git could not read as an option or a URL. */
export function isSafeRemoteName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !name.endsWith('.lock');
}

/** An exact branch ref on a remote: `refs/heads/<safe name>`. */
export function isRemoteBranchRef(ref: string): boolean {
  return ref.startsWith('refs/heads/') && isSafeRefName(ref.slice('refs/heads/'.length));
}

export async function exactRoot(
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

export async function gitText(
  cwd: string,
  args: string[],
  deadline: ReadDeadline,
  maxBytes = 64 * 1024
): Promise<string | null> {
  const run = await runInspectionGit({
    cwd,
    args,
    timeoutMs: deadline.remaining(),
    maxBytes,
    signal: deadline.signal
  });
  return run.exitCode === 0 && !run.truncated ? run.stdout.toString('utf8') : null;
}

interface Upstream {
  /** `origin/main` */
  name: string;
  remote: string;
  /** `refs/heads/main` on the remote */
  remoteRef: string;
  /** `refs/remotes/origin/main` here */
  trackingRef: string;
  /** The remote-tracking commit as of the last fetch, null when it is gone. */
  head: string | null;
}

export async function readRemotes(cwd: string, deadline: ReadDeadline): Promise<string[]> {
  const text = await gitText(cwd, ['remote'], deadline);
  return (text ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(isSafeRemoteName)
    .slice(0, REMOTE_LIMIT);
}

export async function readUpstream(
  cwd: string,
  branch: string | null,
  deadline: ReadDeadline
): Promise<Upstream | null> {
  if (!branch || !isSafeRefName(branch)) return null;
  const text = await gitText(
    cwd,
    [
      'for-each-ref',
      '--format=%(upstream)%1f%(upstream:remotename)%1f%(upstream:remoteref)%1f%(upstream:short)',
      `refs/heads/${branch}`
    ],
    deadline
  );
  const [trackingRef, remote, remoteRef, name] = (text ?? '').trim().split('\x1f');
  // A local upstream (remote ".") or an unusual mapping is not a remote push target here.
  if (
    !trackingRef?.startsWith('refs/remotes/') ||
    !remote ||
    !isSafeRemoteName(remote) ||
    !remoteRef ||
    !isRemoteBranchRef(remoteRef)
  ) {
    return null;
  }
  const head = await gitText(
    cwd,
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${trackingRef}^{commit}`],
    deadline
  );
  return {
    name: name || trackingRef.slice('refs/remotes/'.length),
    remote,
    remoteRef,
    trackingRef,
    head: head?.trim() || null
  };
}

async function readCommitRange(
  cwd: string,
  range: string,
  deadline: ReadDeadline
): Promise<{ commits: RepositoryCommitSummary[]; truncated: boolean }> {
  const text = await gitText(
    cwd,
    [
      'log',
      '--no-color',
      '--decorate=full',
      `--format=${SUMMARY_FORMAT}%x1e`,
      `--max-count=${COMMIT_LIST_LIMIT + 1}`,
      '--end-of-options',
      range,
      '--'
    ],
    deadline,
    256 * 1024
  );
  const commits = text === null ? [] : parseCommitLog(text);
  return {
    commits: commits.slice(0, COMMIT_LIST_LIMIT),
    truncated: commits.length > COMMIT_LIST_LIMIT
  };
}

async function countRange(cwd: string, a: string, b: string, deadline: ReadDeadline) {
  const text = await gitText(
    cwd,
    ['rev-list', '--left-right', '--count', '--end-of-options', `${a}...${b}`, '--'],
    deadline
  );
  const [ahead, behind] = (text ?? '').trim().split(/\s+/).map(Number);
  return Number.isInteger(ahead) && Number.isInteger(behind)
    ? { ahead: ahead!, behind: behind! }
    : { ahead: null, behind: null };
}

export async function gitPathExists(cwd: string, name: string, deadline: ReadDeadline) {
  const relative = (await gitText(cwd, ['rev-parse', '--git-path', name], deadline))?.trim();
  if (!relative) return null;
  try {
    return statSync(path.resolve(cwd, relative));
  } catch {
    return null;
  }
}

export async function operationInProgress(
  cwd: string,
  deadline: ReadDeadline
): Promise<RepositorySyncStatusData['operationInProgress']> {
  const checks: Array<[string, NonNullable<RepositorySyncStatusData['operationInProgress']>]> = [
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry_pick'],
    ['REVERT_HEAD', 'revert']
  ];
  for (const [name, kind] of checks) {
    if (await gitPathExists(cwd, name, deadline)) return kind;
  }
  return null;
}

/** The changed paths `git status` reports: staged, unstaged and conflicted (not untracked). */
export function dirtyPaths(status: Awaited<ReturnType<typeof readStatus>>): Set<string> {
  const paths = new Set<string>();
  if (!status) return paths;
  for (const entry of [...status.data.staged, ...status.data.unstaged, ...status.data.conflicted]) {
    paths.add(entry.path);
    if (entry.originalPath) paths.add(entry.originalPath);
  }
  return paths;
}

function resolveDir(dir: string) {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** Bounded, read-only sync state for one checkout's current branch. */
export async function readSyncStatusGit(
  input: { repoPath: string },
  signal?: AbortSignal
): Promise<RepositoryReadTargetValue<RepositorySyncStatusData | null> | RepositoryReadFailure> {
  const deadline = new ReadDeadline(REPOSITORY_READ_TARGET_BOUNDS.commandTimeoutMs, signal);
  const root = await exactRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  const cwd = root.realRoot;
  const [remotes, upstream, status, inProgress, fetchHead, dirs] = await Promise.all([
    readRemotes(cwd, deadline),
    readUpstream(cwd, root.branch, deadline),
    readStatus(cwd, null, deadline),
    operationInProgress(cwd, deadline),
    gitPathExists(cwd, 'FETCH_HEAD', deadline),
    gitText(cwd, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], deadline)
  ]);
  const [gitDir, commonDir] = (dirs ?? '').trim().split('\n');
  let ahead: number | null = null;
  let behind: number | null = null;
  let outgoing = { commits: [] as RepositoryCommitSummary[], truncated: false };
  let incoming = { commits: [] as RepositoryCommitSummary[], truncated: false };
  if (upstream?.head && root.head) {
    ({ ahead, behind } = await countRange(cwd, 'HEAD', upstream.head, deadline));
    [outgoing, incoming] = await Promise.all([
      readCommitRange(cwd, `${upstream.head}..HEAD`, deadline),
      readCommitRange(cwd, `HEAD..${upstream.head}`, deadline)
    ]);
  }
  const uncommitted = status ? new Set([...dirtyPaths(status), ...status.data.untracked]).size : 0;
  return {
    outcome: 'ok',
    head: root.head,
    branch: root.branch,
    observedAt: new Date().toISOString(),
    truncated: Boolean(status?.truncated),
    data: {
      branch: root.branch,
      head: root.head,
      worktree: {
        name: path.basename(cwd),
        isMain: Boolean(gitDir) && resolveDir(gitDir!) === resolveDir(commonDir ?? '')
      },
      upstream,
      remotes,
      ahead,
      behind,
      fastForward: behind === null ? null : behind === 0,
      outgoing: outgoing.commits,
      outgoingTruncated: outgoing.truncated,
      incoming: incoming.commits,
      incomingTruncated: incoming.truncated,
      lastFetchedAt: fetchHead ? fetchHead.mtime.toISOString() : null,
      uncommittedCount: uncommitted,
      operationInProgress: inProgress
    }
  };
}

async function changedNames(cwd: string, a: string, b: string, deadline: ReadDeadline) {
  const text = await gitText(
    cwd,
    ['diff', '--no-renames', '--name-only', '-z', '--end-of-options', a, b, '--'],
    deadline,
    1024 * 1024
  );
  if (text === null) return null;
  return new Set(text.split('\0').filter(Boolean));
}

/** Which of `paths` an active agent is editing, as a bounded sentence. */
function agentConflict(paths: Set<string>, agentPaths: readonly AgentEditedPath[]) {
  const hits = agentPaths.filter(entry => paths.has(entry.path));
  if (hits.length === 0) return null;
  const shown = hits
    .slice(0, AGENT_PATHS_SHOWN)
    .map(entry => `${entry.path} (${entry.owner})`)
    .join(', ');
  const more =
    hits.length > AGENT_PATHS_SHOWN ? ` and ${hits.length - AGENT_PATHS_SHOWN} more` : '';
  return `Stopped before touching files an agent is editing: ${shown}${more}. Nothing was changed.`;
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export async function syncProjectResourceGit(
  input: ProjectResourceSyncInput
): Promise<ProjectResourceWriteValue | RepositoryReadFailure> {
  const deadline = new ReadDeadline(PROJECT_RESOURCE_SYNC_TARGET_BUDGET_MS);
  const root = await exactRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  const cwd = root.realRoot;
  const answer = (
    outcome: ProjectResourceWriteOutcome,
    message: string | null,
    at: { head: string | null; branch: string | null } = root
  ): ProjectResourceWriteValue => ({
    outcome,
    message,
    head: at.head,
    branch: at.branch,
    observedAt: new Date().toISOString(),
    commit: null
  });
  const timedOut = (): RepositoryReadFailure => ({
    ok: false,
    code: 'LOCAL_TARGET_TIMEOUT',
    message: 'The operation timed out on the target. Refresh status before trying again.'
  });

  const remotes = await readRemotes(cwd, deadline);
  const upstream = await readUpstream(cwd, root.branch, deadline);

  if (input.operation === 'fetch') {
    const remote =
      upstream?.remote ??
      (remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0]! : null);
    if (!remote) return answer('rejected', 'This checkout has no remote to fetch from.');
    const run = await runWriteGit(
      cwd,
      ['fetch', '--quiet', '--no-recurse-submodules', '--end-of-options', remote],
      deadline.remaining(),
      NETWORK_CONFIG
    );
    if (run.timedOut) return timedOut();
    if (run.exitCode !== 0) return answer('failed', networkFailure(run, cwd, `fetch ${remote}`));
    return answer('ok', `Fetched ${remote}.`, await readHead(cwd, deadline));
  }

  // Pull and push act on the reviewed branch at the reviewed commit only.
  if (root.branch !== input.branch) {
    return answer(
      'precondition_failed',
      'The checked-out branch changed since you reviewed it. Review the refreshed status.'
    );
  }
  if (!sameHead(input.expectedHead, root.head)) {
    return answer(
      'precondition_failed',
      'HEAD moved since you reviewed it. Review the refreshed status.'
    );
  }
  if (!upstream) {
    return answer('rejected', `${input.branch} has no upstream branch on a remote.`);
  }
  const inProgress = await operationInProgress(cwd, deadline);
  if (inProgress) {
    return answer(
      'rejected',
      `A ${inProgress.replace('_', '-')} is in progress. Finish or abort it first.`
    );
  }

  if (input.operation === 'push') {
    if (
      input.remote !== upstream.remote ||
      input.remoteRef !== upstream.remoteRef ||
      !remotes.includes(input.remote)
    ) {
      return answer(
        'precondition_failed',
        `${input.branch} no longer pushes to ${input.remote} ${input.remoteRef}. Review again.`
      );
    }
    if (upstream.head !== input.expectedRemoteHead) {
      return answer(
        'precondition_failed',
        `${upstream.name} moved since you reviewed this push. Review the refreshed commits.`
      );
    }
    const ancestor = await runInspectionGit({
      cwd,
      args: ['merge-base', '--is-ancestor', '--end-of-options', input.expectedRemoteHead, 'HEAD'],
      timeoutMs: deadline.remaining(),
      maxBytes: 1024,
      signal: deadline.signal
    });
    if (ancestor.exitCode !== 0) {
      return answer(
        'rejected',
        `This is not a fast-forward of ${upstream.name}. Pull its commits first.`
      );
    }
    const head = root.head!;
    // The lease makes the push conditional on the remote still holding exactly
    // the reviewed commit; the ancestry check above keeps it a fast-forward.
    const run = await runWriteGit(
      cwd,
      [
        'push',
        '--porcelain',
        '--no-progress',
        `--force-with-lease=${input.remoteRef}:${input.expectedRemoteHead}`,
        '--end-of-options',
        input.remote,
        `${head}:${input.remoteRef}`
      ],
      deadline.remaining(),
      NETWORK_CONFIG
    );
    if (run.timedOut) return timedOut();
    const after = await readHead(cwd, deadline);
    if (run.exitCode !== 0) {
      if (/\[rejected\]\s*\(stale info\)/.test(run.stdout)) {
        return answer(
          'precondition_failed',
          `${upstream.name} moved on the remote since your last fetch. Fetch and review again. Nothing was sent.`,
          after
        );
      }
      if (/\[rejected\]/.test(run.stdout)) {
        return answer(
          'rejected',
          `The remote refused a non-fast-forward update. Fetch and pull first. Nothing was sent.`,
          after
        );
      }
      return answer('failed', networkFailure(run, cwd, `push to ${upstream.name}`), after);
    }
    return answer('ok', `${upstream.name} is now at ${head.slice(0, 8)}.`, after);
  }

  // Pull: integrate exactly the remote-tracking commit the user reviewed.
  if (!upstream.head || upstream.head !== input.expectedUpstreamHead) {
    return answer(
      'precondition_failed',
      `${upstream.name} changed since you reviewed the incoming commits. Review again.`
    );
  }
  const counts = await countRange(cwd, 'HEAD', upstream.head, deadline);
  if (counts.behind === 0) return answer('ok', `${input.branch} already has every commit.`);
  const status = await readStatus(cwd, null, deadline);
  if (!status) return answer('failed', 'Git status could not be read on the target.');
  if (status.data.conflicted.length > 0) {
    return answer('rejected', 'Resolve the merge conflicts before pulling.');
  }
  const base = (
    await gitText(cwd, ['merge-base', '--end-of-options', 'HEAD', upstream.head], deadline)
  )?.trim();
  if (!base) return answer('failed', 'Git could not find a common ancestor with the remote.');
  const incoming = await changedNames(cwd, base, upstream.head, deadline);
  const outgoing =
    input.mode === 'rebase' ? await changedNames(cwd, base, 'HEAD', deadline) : new Set<string>();
  if (!incoming || !outgoing) return answer('failed', 'Git could not list the incoming changes.');
  const dirty = dirtyPaths(status);
  const touched = new Set([...incoming, ...outgoing]);
  // A rebase sets every uncommitted change aside and restores it afterwards.
  if (input.mode === 'rebase') for (const entry of dirty) touched.add(entry);
  const agentStop = agentConflict(touched, input.agentPaths ?? []);
  if (agentStop) return answer('rejected', agentStop);
  const overlap = [...incoming].filter(entry => dirty.has(entry));
  if (input.mode === 'merge' && overlap.length > 0) {
    return answer(
      'rejected',
      `The incoming commits change ${plural(overlap.length, 'file')} with uncommitted changes (${overlap
        .slice(0, AGENT_PATHS_SHOWN)
        .join(', ')}). Commit or discard them first. Nothing was changed.`
    );
  }
  let run: WriteRun;
  if (input.mode === 'merge') {
    run = await runWriteGit(
      cwd,
      counts.ahead === 0
        ? ['merge', '--ff-only', '--no-stat', '--end-of-options', upstream.head]
        : [
            'merge',
            '--no-stat',
            '--no-edit',
            '-m',
            `Merge ${upstream.name} into ${input.branch}`,
            '--end-of-options',
            upstream.head
          ],
      deadline.remaining()
    );
  } else {
    run = await runWriteGit(
      cwd,
      [
        'rebase',
        '--no-autosquash',
        ...(dirty.size > 0 ? ['--autostash'] : ['--no-autostash']),
        '--end-of-options',
        upstream.head
      ],
      deadline.remaining()
    );
  }
  if (run.timedOut) return timedOut();
  const after = await readHead(cwd, deadline);
  if (run.exitCode !== 0) {
    const stopped = await operationInProgress(cwd, deadline);
    if (stopped) {
      return answer(
        'failed',
        `The ${stopped} stopped with conflicts. Resolve them in your editor, then continue or abort the ${stopped}.`,
        after
      );
    }
    return answer('failed', failureText(run, cwd, 'Git could not pull these commits.'), after);
  }
  const verb = input.mode === 'rebase' ? 'Rebased onto' : 'Merged';
  return answer(
    'ok',
    `${verb} ${plural(counts.behind ?? 0, 'commit')} from ${upstream.name}.${
      dirty.size > 0 ? ' Uncommitted changes were kept.' : ''
    }`,
    after
  );
}

export function failureText(run: WriteRun, root: string, fallback: string) {
  if (/index\.lock/.test(run.stderr)) {
    return 'Another Git process is using this checkout. Try again when it finishes.';
  }
  const detail = excerpt(run.stderr || run.stdout, root);
  return detail ? `${fallback}\n${detail}` : fallback;
}

export function networkFailure(run: WriteRun, root: string, action: string) {
  const text = `${run.stderr}\n${run.stdout}`;
  if (
    /terminal prompts disabled|could not read Username|Authentication failed|Permission denied \(publickey/i.test(
      text
    )
  ) {
    return `Git on this machine has no usable credentials to ${action}. Sign in to the remote on that machine; Overlord never handles Git credentials.`;
  }
  if (
    /Could not resolve host|unable to access|Connection (timed out|refused)|Network is unreachable/i.test(
      text
    )
  ) {
    return `The remote could not be reached to ${action}.`;
  }
  return failureText(run, root, `Git could not ${action}.`);
}

export function isSyncInput(
  input: ProjectResourceWriteInput
): input is ProjectResourceWriteInput & ProjectResourceSyncInput {
  return SYNC_OPERATIONS.has(input.operation);
}
