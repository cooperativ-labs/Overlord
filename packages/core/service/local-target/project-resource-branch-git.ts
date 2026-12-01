// Target-side bodies for project branch and worktree changes (ADR 0119): create,
// switch, publish and delete a local branch, add a worktree and remove the
// record of a worktree whose folder is gone, plus the read-only
// `publish_review` read behind the publish dialog.
//
// Every change re-checks the state the user reviewed (branch tips, the
// checked-out branch and HEAD) and refuses with `precondition_failed` on any
// difference. Nothing here moves or disturbs a worktree an active Overlord
// agent session is using: the backend attaches those sessions' working
// directories and branches, and the runner refuses to switch, prune or delete
// anything they occupy. Publishing pushes only to a remote branch that does not
// exist yet (`--force-with-lease=<ref>:`), so it never overwrites remote work.
// Credentials, hooks and signing stay on this machine.

import type { ProjectResourceWriteRequest, RepositoryPublishReviewData } from '@overlord/contract';
import { lstatSync } from 'node:fs';
import path from 'node:path';

import { runInspectionGit } from './git-run.ts';
import { isSafeRefName, parseCommitLog, worktreeLocation } from './project-history-git.ts';
import {
  exactRoot,
  failureText,
  gitPathExists,
  gitText,
  isSafeRemoteName,
  NETWORK_CONFIG,
  networkFailure,
  operationInProgress,
  readRemotes,
  SUMMARY_FORMAT
} from './project-resource-sync-git.ts';
import {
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

export type BranchOperation =
  | 'branch_create'
  | 'branch_switch'
  | 'branch_publish'
  | 'branch_delete'
  | 'worktree_create'
  | 'worktree_prune';

export const BRANCH_OPERATIONS: ReadonlySet<string> = new Set<BranchOperation>([
  'branch_create',
  'branch_switch',
  'branch_publish',
  'branch_delete',
  'worktree_create',
  'worktree_prune'
]);

/** Budget for a publish, which reaches the network; local changes use the write budget. */
export const PROJECT_RESOURCE_BRANCH_TARGET_BUDGET_MS = 110_000;
const PUBLISH_COMMIT_LIMIT = 50;
const OWNERS_SHOWN = 3;

/**
 * Where an active agent session works, as the backend knows it. `path` is the
 * session's working directory on this machine, or null when only the change
 * ledger ties the session to this resource (then it is taken to be using the
 * resource's own checkout). `branch` is the branch Overlord prepared for it.
 */
export interface AgentWorktree {
  path: string | null;
  branch: string | null;
  owner: string;
}

export type ProjectResourceBranchInput = Extract<
  ProjectResourceWriteRequest,
  { operation: BranchOperation }
> & {
  repoPath: string;
  resourceId: string;
  agentWorktrees?: AgentWorktree[];
};

/** One worktree folder name: never a path, never hidden, never an option. */
export function isWorktreeFolderName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) && !name.endsWith('.lock');
}

export interface WorktreeRecord {
  path: string;
  head: string | null;
  branch: string | null;
  isMain: boolean;
  locked: boolean;
  prunable: boolean;
}

export function parseWorktreeRecords(output: string): WorktreeRecord[] {
  const records: WorktreeRecord[] = [];
  for (const block of output.split(/\n\n+/)) {
    const lines = block.split('\n');
    const pathLine = lines.find(line => line.startsWith('worktree '));
    if (!pathLine || lines.includes('bare')) continue;
    const branch = lines.find(line => line.startsWith('branch '))?.slice(7) ?? null;
    records.push({
      path: pathLine.slice(9),
      head: lines.find(line => line.startsWith('HEAD '))?.slice(5) ?? null,
      branch: branch ? branch.replace(/^refs\/heads\//, '') : null,
      isMain: records.length === 0,
      locked: lines.some(line => line === 'locked' || line.startsWith('locked ')),
      prunable: lines.some(line => line === 'prunable' || line.startsWith('prunable '))
    });
  }
  return records;
}

async function listWorktrees(cwd: string, deadline: ReadDeadline): Promise<WorktreeRecord[]> {
  const text = await gitText(cwd, ['worktree', 'list', '--porcelain'], deadline, 512 * 1024);
  return text === null ? [] : parseWorktreeRecords(text);
}

function inside(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * The owners of active agent sessions in each worktree, keyed by its resolved
 * path. A session belongs to the most specific worktree containing its working
 * directory (mission worktrees often live inside the main one). A session with
 * no known directory is counted against the resource's own checkout.
 */
export function agentOwnersByWorktree(
  worktrees: readonly WorktreeRecord[],
  agents: readonly AgentWorktree[],
  checkout: string,
  realpath: (value: string) => string = resolveRealPath
): Map<string, string[]> {
  const resolved = worktrees.map(worktree => realpath(worktree.path));
  const owners = new Map<string, string[]>();
  const add = (key: string, owner: string) => {
    const list = owners.get(key) ?? [];
    if (!list.includes(owner)) list.push(owner);
    owners.set(key, list);
  };
  for (const agent of agents) {
    if (agent.path === null) {
      add(checkout, agent.owner);
      continue;
    }
    const where = realpath(agent.path);
    let best: string | null = null;
    for (const candidate of resolved) {
      if (inside(candidate, where) && (best === null || candidate.length > best.length)) {
        best = candidate;
      }
    }
    if (best) add(best, agent.owner);
  }
  return owners;
}

function ownerText(owners: readonly string[]) {
  const shown = owners.slice(0, OWNERS_SHOWN).join(', ');
  return owners.length > OWNERS_SHOWN ? `${shown} and ${owners.length - OWNERS_SHOWN} more` : shown;
}

async function branchTip(cwd: string, branch: string, deadline: ReadDeadline) {
  return (
    (
      await gitText(
        cwd,
        ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`],
        deadline
      )
    )?.trim() || null
  );
}

async function commitExists(cwd: string, sha: string, deadline: ReadDeadline) {
  const text = await gitText(
    cwd,
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`],
    deadline
  );
  return text?.trim() || null;
}

/** Git's own branch-name rules, on top of the conservative `isSafeRefName`. */
async function validBranchName(cwd: string, name: string, deadline: ReadDeadline) {
  if (!isSafeRefName(name)) return false;
  const run = await runInspectionGit({
    cwd,
    args: ['check-ref-format', '--branch', name],
    timeoutMs: deadline.remaining(),
    maxBytes: 4096,
    signal: deadline.signal
  });
  return run.exitCode === 0;
}

async function isAncestor(cwd: string, commit: string, of: string, deadline: ReadDeadline) {
  const run = await runInspectionGit({
    cwd,
    args: ['merge-base', '--is-ancestor', '--end-of-options', commit, of],
    timeoutMs: deadline.remaining(),
    maxBytes: 1024,
    signal: deadline.signal
  });
  return run.exitCode === 0;
}

function pathExists(value: string) {
  try {
    lstatSync(value);
    return true;
  } catch {
    return false;
  }
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function short(sha: string | null) {
  return sha ? sha.slice(0, 8) : 'unknown';
}

/** The remote a publish defaults to: `origin`, else the only remote. */
export function defaultRemote(remotes: readonly string[]): string | null {
  if (remotes.includes('origin')) return 'origin';
  return remotes.length === 1 ? remotes[0]! : null;
}

/** What publishing one local branch would send, as of the last fetch. */
export async function readPublishReviewGit(
  input: { repoPath: string; branch: string },
  signal?: AbortSignal
): Promise<RepositoryReadTargetValue<RepositoryPublishReviewData | null> | RepositoryReadFailure> {
  const deadline = new ReadDeadline(REPOSITORY_READ_TARGET_BOUNDS.commandTimeoutMs, signal);
  const root = await exactRoot(input.repoPath, deadline);
  if (!root.ok) return root;
  const cwd = root.realRoot;
  const base = { head: root.head, branch: root.branch, observedAt: new Date().toISOString() };
  if (!isSafeRefName(input.branch)) {
    return {
      ...base,
      outcome: 'not_found',
      truncated: false,
      message: 'No such branch.',
      data: null
    };
  }
  const head = await branchTip(cwd, input.branch, deadline);
  if (!head) {
    return {
      ...base,
      outcome: 'not_found',
      truncated: false,
      message: `${input.branch} is not a local branch.`,
      data: null
    };
  }
  const [remotes, upstreamText, worktrees, fetchHead] = await Promise.all([
    readRemotes(cwd, deadline),
    gitText(
      cwd,
      ['for-each-ref', '--format=%(upstream:short)', `refs/heads/${input.branch}`],
      deadline
    ),
    listWorktrees(cwd, deadline),
    gitPathExists(cwd, 'FETCH_HEAD', deadline)
  ]);
  const remote = defaultRemote(remotes);
  const tracking = remote
    ? await gitText(
        cwd,
        [
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          `refs/remotes/${remote}/${input.branch}`
        ],
        deadline
      )
    : null;
  const log = await gitText(
    cwd,
    [
      'log',
      '--no-color',
      '--decorate=full',
      `--format=${SUMMARY_FORMAT}%x1e`,
      `--max-count=${PUBLISH_COMMIT_LIMIT + 1}`,
      // `head` is the full commit ID rev-parse returned, never an option.
      head,
      ...(remote ? ['--not', `--remotes=${remote}`] : []),
      '--'
    ],
    deadline,
    256 * 1024
  );
  const commits = log === null ? [] : parseCommitLog(log);
  const holder = worktrees.find(worktree => worktree.branch === input.branch);
  return {
    ...base,
    outcome: 'ok',
    truncated: false,
    data: {
      branch: input.branch,
      head,
      upstream: upstreamText?.trim() || null,
      remotes,
      remote,
      remoteBranchExists: Boolean(tracking?.trim()),
      commits: commits.slice(0, PUBLISH_COMMIT_LIMIT),
      commitsTruncated: commits.length > PUBLISH_COMMIT_LIMIT,
      worktree: holder ? (holder.isMain ? 'main worktree' : path.basename(holder.path)) : null,
      lastFetchedAt: fetchHead ? fetchHead.mtime.toISOString() : null
    }
  };
}

export function isBranchInput(input: { operation: string }): input is ProjectResourceBranchInput {
  return BRANCH_OPERATIONS.has(input.operation);
}

export async function branchProjectResourceGit(
  input: ProjectResourceBranchInput
): Promise<ProjectResourceWriteValue | RepositoryReadFailure> {
  const deadline = new ReadDeadline(
    input.operation === 'branch_publish'
      ? PROJECT_RESOURCE_BRANCH_TARGET_BUDGET_MS
      : PROJECT_RESOURCE_WRITE_TARGET_BUDGET_MS
  );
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
    message: 'The operation timed out on the target. Refresh before trying again.'
  });
  const worktrees = await listWorktrees(cwd, deadline);
  const agents = input.agentWorktrees ?? [];
  const owners = agentOwnersByWorktree(worktrees, agents, cwd);
  const worktreeName = (record: WorktreeRecord) =>
    record.isMain ? 'the main worktree' : `worktree ${path.basename(record.path)}`;

  switch (input.operation) {
    case 'branch_create': {
      if (!(await validBranchName(cwd, input.name, deadline))) {
        return answer('rejected', `${input.name} is not a valid branch name.`);
      }
      if (await branchTip(cwd, input.name, deadline)) {
        return answer('rejected', `A branch named ${input.name} already exists.`);
      }
      const start = await commitExists(cwd, input.startPoint, deadline);
      if (!start) return answer('rejected', 'That commit is not in this repository.');
      // An empty old value makes the update fail if the branch appeared meanwhile.
      const run = await runWriteGit(
        cwd,
        [
          'update-ref',
          '-m',
          `branch: Created from ${start}`,
          `refs/heads/${input.name}`,
          start,
          ''
        ],
        deadline.remaining()
      );
      if (run.timedOut) return timedOut();
      if (run.exitCode !== 0) {
        return answer('failed', failureText(run, cwd, `Git could not create ${input.name}.`));
      }
      return answer('ok', `Created ${input.name} at ${short(start)}.`);
    }

    case 'branch_switch': {
      if (root.branch !== input.expectedBranch || !sameHead(input.expectedHead, root.head)) {
        return answer(
          'precondition_failed',
          'The checkout changed since you reviewed it. Review the refreshed branches.'
        );
      }
      if (input.branch === root.branch) return answer('ok', `Already on ${input.branch}.`);
      if (!isSafeRefName(input.branch) || !(await branchTip(cwd, input.branch, deadline))) {
        return answer('rejected', `${input.branch} is not a local branch.`);
      }
      const using = owners.get(cwd);
      if (using?.length) {
        return answer(
          'rejected',
          `An agent session (${ownerText(using)}) is using this worktree. Switching would move it, so nothing was changed.`
        );
      }
      const inProgress = await operationInProgress(cwd, deadline);
      if (inProgress) {
        return answer(
          'rejected',
          `A ${inProgress.replace('_', '-')} is in progress. Finish or abort it first.`
        );
      }
      const holder = worktrees.find(
        worktree => worktree.branch === input.branch && resolveRealPath(worktree.path) !== cwd
      );
      if (holder) {
        return answer(
          'rejected',
          `${input.branch} is checked out in ${worktreeName(holder)}. A branch can be checked out in one worktree at a time.`
        );
      }
      const status = await readStatus(cwd, null, deadline);
      if (!status) return answer('failed', 'Git status could not be read on the target.');
      if (status.data.conflicted.length > 0) {
        return answer('rejected', 'Resolve the merge conflicts before switching.');
      }
      const tracked = new Set(
        [...status.data.staged, ...status.data.unstaged].map(entry => entry.path)
      ).size;
      if (tracked > 0 && !input.keepChanges) {
        return answer(
          'rejected',
          `This worktree has ${plural(tracked, 'uncommitted change')}. Commit or discard ${tracked === 1 ? 'it' : 'them'}, or choose to bring ${tracked === 1 ? 'it' : 'them'} to ${input.branch}.`
        );
      }
      const run = await runWriteGit(
        cwd,
        ['switch', '--no-guess', '--end-of-options', input.branch],
        deadline.remaining()
      );
      if (run.timedOut) return timedOut();
      const after = await readHead(cwd, deadline);
      if (run.exitCode !== 0) {
        if (/would be overwritten|untracked working tree files/i.test(run.stderr)) {
          return answer(
            'rejected',
            `Your uncommitted or untracked files conflict with ${input.branch}. Nothing was changed.`,
            after
          );
        }
        return answer(
          'failed',
          failureText(run, cwd, `Git could not switch to ${input.branch}.`),
          after
        );
      }
      return answer(
        'ok',
        `Switched to ${input.branch}.${tracked > 0 ? ' Uncommitted changes came along.' : ''}`,
        after
      );
    }

    case 'branch_publish': {
      if (!isSafeRefName(input.branch)) return answer('rejected', 'Use a plain branch name.');
      if (!isSafeRemoteName(input.remote)) return answer('rejected', 'Use a plain remote name.');
      const remotes = await readRemotes(cwd, deadline);
      if (!remotes.includes(input.remote)) {
        return answer('precondition_failed', `This checkout has no remote named ${input.remote}.`);
      }
      const tip = await branchTip(cwd, input.branch, deadline);
      if (!tip) return answer('rejected', `${input.branch} is not a local branch.`);
      if (tip !== input.expectedHead) {
        return answer(
          'precondition_failed',
          `${input.branch} moved since you reviewed it. Review the refreshed commits.`
        );
      }
      const upstream = (
        await gitText(
          cwd,
          ['for-each-ref', '--format=%(upstream:short)', `refs/heads/${input.branch}`],
          deadline
        )
      )?.trim();
      if (upstream) {
        return answer('rejected', `${input.branch} already tracks ${upstream}. Push it instead.`);
      }
      const remoteRef = `refs/heads/${input.branch}`;
      // An empty lease value: the push is refused if the remote already has this branch.
      const run = await runWriteGit(
        cwd,
        [
          'push',
          '--porcelain',
          '--no-progress',
          `--force-with-lease=${remoteRef}:`,
          '--end-of-options',
          input.remote,
          `${tip}:${remoteRef}`
        ],
        deadline.remaining(),
        NETWORK_CONFIG
      );
      if (run.timedOut) return timedOut();
      if (run.exitCode !== 0) {
        if (/\[rejected\]/.test(run.stdout)) {
          return answer(
            'rejected',
            `${input.remote} already has a branch named ${input.branch}. Nothing was sent.`
          );
        }
        return answer('failed', networkFailure(run, cwd, `publish to ${input.remote}`));
      }
      const configure = async (key: string, value: string) =>
        runWriteGit(
          cwd,
          ['config', '--local', `branch.${input.branch}.${key}`, value],
          deadline.remaining()
        );
      const setRemote = await configure('remote', input.remote);
      const setMerge = setRemote.exitCode === 0 ? await configure('merge', remoteRef) : setRemote;
      if (setMerge.exitCode !== 0) {
        return answer(
          'failed',
          `Published ${input.branch} to ${input.remote}, but Git could not record it as the upstream.`
        );
      }
      return answer(
        'ok',
        `Published ${input.branch} to ${input.remote}/${input.branch} at ${short(tip)} and set it as the upstream.`
      );
    }

    case 'branch_delete': {
      if (!isSafeRefName(input.branch)) return answer('rejected', 'Use a plain branch name.');
      const tip = await branchTip(cwd, input.branch, deadline);
      if (!tip) return answer('precondition_failed', `${input.branch} no longer exists.`);
      if (tip !== input.expectedHead) {
        return answer(
          'precondition_failed',
          `${input.branch} moved since you reviewed it. Nothing was deleted.`
        );
      }
      if (input.branch === root.branch) {
        return answer(
          'rejected',
          `${input.branch} is checked out here. Switch away from it first.`
        );
      }
      const holder = worktrees.find(worktree => worktree.branch === input.branch);
      if (holder) {
        return answer(
          'rejected',
          holder.prunable
            ? `${input.branch} belongs to a missing worktree record. Prune that record first.`
            : `${input.branch} is checked out in ${worktreeName(holder)}.`
        );
      }
      const agentOwners = agents
        .filter(agent => agent.branch === input.branch)
        .map(agent => agent.owner);
      if (agentOwners.length > 0) {
        return answer(
          'rejected',
          `An agent session (${ownerText(agentOwners)}) is working on ${input.branch}. Nothing was deleted.`
        );
      }
      if (input.allowUnmerged !== true) {
        const upstream = (
          await gitText(
            cwd,
            ['for-each-ref', '--format=%(upstream)', `refs/heads/${input.branch}`],
            deadline
          )
        )?.trim();
        const merged =
          (root.head !== null && (await isAncestor(cwd, tip, 'HEAD', deadline))) ||
          (Boolean(upstream) && (await isAncestor(cwd, tip, upstream!, deadline)));
        if (!merged) {
          return answer(
            'rejected',
            `${input.branch} has commits that are not in ${root.branch ?? 'HEAD'} or its upstream. Nothing was deleted.`
          );
        }
      }
      // Deleting against the reviewed tip fails if the branch moved meanwhile.
      const run = await runWriteGit(
        cwd,
        ['update-ref', '-m', 'branch: deleted', '-d', `refs/heads/${input.branch}`, tip],
        deadline.remaining()
      );
      if (run.timedOut) return timedOut();
      if (run.exitCode !== 0) {
        return answer('failed', failureText(run, cwd, `Git could not delete ${input.branch}.`));
      }
      // Its tracking settings go with it; there may be none.
      await runWriteGit(
        cwd,
        ['config', '--local', '--remove-section', `branch.${input.branch}`],
        deadline.remaining()
      );
      return answer(
        'ok',
        `Deleted ${input.branch} (was ${short(tip)}). To restore it, create a branch at ${short(tip)}.`
      );
    }

    case 'worktree_create': {
      if (!isWorktreeFolderName(input.name)) {
        return answer('rejected', 'Use a folder name of letters, digits, `.`, `_` and `-`.');
      }
      const main = worktrees.find(worktree => worktree.isMain);
      if (!main) return answer('failed', 'Git could not list the worktrees on the target.');
      const location = path.join(
        path.dirname(main.path),
        `${path.basename(main.path)}-worktrees`,
        input.name
      );
      if (pathExists(location)) {
        return answer('rejected', `A folder named ${input.name} already exists there.`);
      }
      let args: string[];
      if (input.newBranch) {
        if (!(await validBranchName(cwd, input.branch, deadline))) {
          return answer('rejected', `${input.branch} is not a valid branch name.`);
        }
        if (await branchTip(cwd, input.branch, deadline)) {
          return answer('rejected', `A branch named ${input.branch} already exists.`);
        }
        const start = input.startPoint ? await commitExists(cwd, input.startPoint, deadline) : null;
        if (!start) return answer('rejected', 'Choose a commit to start the new branch from.');
        args = ['worktree', 'add', '--no-track', '-b', input.branch, '--', location, start];
      } else {
        if (!isSafeRefName(input.branch) || !(await branchTip(cwd, input.branch, deadline))) {
          return answer('rejected', `${input.branch} is not a local branch.`);
        }
        const holder = worktrees.find(worktree => worktree.branch === input.branch);
        if (holder) {
          return answer(
            'rejected',
            `${input.branch} is already checked out in ${worktreeName(holder)}.`
          );
        }
        args = ['worktree', 'add', '--', location, input.branch];
      }
      const run = await runWriteGit(cwd, args, deadline.remaining());
      if (run.timedOut) return timedOut();
      if (run.exitCode !== 0) {
        return answer('failed', failureText(run, cwd, 'Git could not add the worktree.'));
      }
      return answer(
        'ok',
        `Added worktree ${input.name} at ${worktreeLocation(location, main.path)} on ${input.branch}.`
      );
    }

    case 'worktree_prune': {
      const main = worktrees.find(worktree => worktree.isMain);
      const record = main
        ? worktrees.find(worktree => worktreeLocation(worktree.path, main.path) === input.location)
        : undefined;
      if (!record || !main) {
        return answer(
          'precondition_failed',
          'That worktree is no longer listed. Review the refreshed worktrees.'
        );
      }
      if (record.isMain || resolveRealPath(record.path) === cwd) {
        return answer('rejected', 'The main worktree and this checkout cannot be pruned.');
      }
      if (pathExists(record.path)) {
        return answer(
          'rejected',
          'The worktree folder still exists. Only records of missing folders are pruned here.'
        );
      }
      if (record.locked) {
        return answer(
          'rejected',
          'This worktree record is locked. Unlock it on the machine first.'
        );
      }
      const using = owners.get(resolveRealPath(record.path));
      if (using?.length) {
        return answer(
          'rejected',
          `An agent session (${ownerText(using)}) is using this worktree. Nothing was pruned.`
        );
      }
      // Without --force, Git removes only an unlocked record whose folder is gone.
      const run = await runWriteGit(
        cwd,
        ['worktree', 'remove', '--', record.path],
        deadline.remaining()
      );
      if (run.timedOut) return timedOut();
      if (run.exitCode !== 0) {
        return answer('failed', failureText(run, cwd, 'Git could not prune the worktree record.'));
      }
      return answer('ok', `Removed the record of ${path.basename(record.path)}.`);
    }
  }
}
