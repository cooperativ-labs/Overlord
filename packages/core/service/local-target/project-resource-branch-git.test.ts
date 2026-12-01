import type { RepositoryBranchListData, RepositoryPublishReviewData } from '@overlord/contract';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { readBranchesGit, worktreeLocation } from './project-history-git.ts';
import {
  agentOwnersByWorktree,
  type AgentWorktree,
  branchProjectResourceGit,
  isWorktreeFolderName,
  type ProjectResourceBranchInput,
  readPublishReviewGit
} from './project-resource-branch-git.ts';
import type { ProjectResourceWriteValue } from './project-resource-write-git.ts';

// Disposable repositories and file:// remotes only, with the developer's global
// and system Git config (signing, hooks, credentials) isolated.
const ISOLATED_ENV = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1'
};
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];
before(() => {
  for (const [key, value] of Object.entries(ISOLATED_ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});
after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: process.env }).trim();
}

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function commitFile(cwd: string, file: string, content: string, message: string) {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, ['add', '--', file]);
  git(cwd, ['commit', '-qm', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

/** A bare remote and a checkout tracking it on `main`. The checkout sits in its own parent folder. */
function setup() {
  const remote = tempDir('ovld-branch-remote-');
  git(remote, ['init', '-q', '--bare', '-b', 'main']);
  const parent = tempDir('ovld-branch-parent-');
  const local = path.join(parent, 'repo');
  execFileSync('git', ['clone', '-q', remote, local], { env: process.env });
  git(local, ['switch', '-q', '-c', 'main']);
  const base = commitFile(local, 'a.txt', 'a\n', 'base');
  git(local, ['push', '-q', '-u', 'origin', 'main']);
  return { remote, parent, local, base };
}

const binding = {
  resourceKey: 'primary',
  sourceId: '00000000-0000-4000-8000-000000000001',
  sourceRevision: 1,
  executionTargetId: '00000000-0000-4000-8000-000000000002',
  resourceId: 'resource-1'
};
let counter = 0;

type BranchRequest = ProjectResourceBranchInput extends infer T
  ? T extends unknown
    ? Omit<T, keyof typeof binding | 'repoPath' | 'operationId'>
    : never
  : never;

async function change(
  repoPath: string,
  request: BranchRequest
): Promise<ProjectResourceWriteValue> {
  counter += 1;
  const result = await branchProjectResourceGit({
    ...binding,
    ...request,
    repoPath,
    operationId: `test-branch-${counter}`
  } as ProjectResourceBranchInput);
  assert.ok(!('ok' in result && result.ok === false), JSON.stringify(result));
  return result as ProjectResourceWriteValue;
}

async function branches(repoPath: string) {
  const read = await readBranchesGit({ repoPath });
  return (read as { data: RepositoryBranchListData }).data.branches;
}

function head(cwd: string, ref = 'HEAD') {
  return git(cwd, ['rev-parse', ref]);
}

describe('branch create', () => {
  it('creates a branch at the exact commit without switching or tracking', async () => {
    const { local, base } = setup();
    const second = commitFile(local, 'b.txt', 'b\n', 'second');
    const result = await change(local, {
      operation: 'branch_create',
      name: 'feature/from-base',
      startPoint: base
    });
    assert.equal(result.outcome, 'ok', result.message ?? '');
    assert.equal(head(local, 'refs/heads/feature/from-base'), base);
    assert.equal(git(local, ['branch', '--show-current']), 'main');
    assert.equal(head(local), second);
    assert.throws(() => git(local, ['config', 'branch.feature/from-base.remote']));
  });

  it('refuses an existing name, an invalid name and an unknown commit', async () => {
    const { local, base } = setup();
    git(local, ['branch', 'taken']);
    const taken = await change(local, {
      operation: 'branch_create',
      name: 'taken',
      startPoint: base
    });
    assert.equal(taken.outcome, 'rejected');
    assert.equal(head(local, 'refs/heads/taken'), base);
    const invalid = await change(local, {
      operation: 'branch_create',
      name: 'bad name',
      startPoint: base
    });
    assert.equal(invalid.outcome, 'rejected');
    const missing = await change(local, {
      operation: 'branch_create',
      name: 'nowhere',
      startPoint: 'f'.repeat(40)
    });
    assert.equal(missing.outcome, 'rejected');
    assert.throws(() => git(local, ['rev-parse', '--verify', 'refs/heads/nowhere']));
  });
});

describe('branch switch', () => {
  it('switches a clean checkout and refuses a changed review', async () => {
    const { local, base } = setup();
    git(local, ['branch', 'other']);
    const stale = await change(local, {
      operation: 'branch_switch',
      branch: 'other',
      expectedBranch: 'other',
      expectedHead: base,
      keepChanges: false
    });
    assert.equal(stale.outcome, 'precondition_failed');
    const result = await change(local, {
      operation: 'branch_switch',
      branch: 'other',
      expectedBranch: 'main',
      expectedHead: base,
      keepChanges: false
    });
    assert.equal(result.outcome, 'ok', result.message ?? '');
    assert.equal(result.branch, 'other');
    assert.equal(git(local, ['branch', '--show-current']), 'other');
  });

  it('refuses uncommitted changes unless the user chooses to bring them', async () => {
    const { local, base } = setup();
    git(local, ['branch', 'other']);
    writeFileSync(path.join(local, 'a.txt'), 'edited\n');
    const refused = await change(local, {
      operation: 'branch_switch',
      branch: 'other',
      expectedBranch: 'main',
      expectedHead: base,
      keepChanges: false
    });
    assert.equal(refused.outcome, 'rejected');
    assert.match(refused.message ?? '', /1 uncommitted change/);
    assert.equal(git(local, ['branch', '--show-current']), 'main');
    const kept = await change(local, {
      operation: 'branch_switch',
      branch: 'other',
      expectedBranch: 'main',
      expectedHead: base,
      keepChanges: true
    });
    assert.equal(kept.outcome, 'ok', kept.message ?? '');
    assert.equal(git(local, ['branch', '--show-current']), 'other');
    assert.equal(git(local, ['status', '--porcelain']), 'M a.txt');
  });

  it('never overwrites uncommitted changes that conflict with the other branch', async () => {
    const { local, base } = setup();
    git(local, ['switch', '-q', '-c', 'diverged']);
    commitFile(local, 'a.txt', 'theirs\n', 'diverge');
    git(local, ['switch', '-q', 'main']);
    writeFileSync(path.join(local, 'a.txt'), 'mine\n');
    const result = await change(local, {
      operation: 'branch_switch',
      branch: 'diverged',
      expectedBranch: 'main',
      expectedHead: base,
      keepChanges: true
    });
    assert.equal(result.outcome, 'rejected');
    assert.equal(git(local, ['branch', '--show-current']), 'main');
    assert.equal(git(local, ['diff', '--', 'a.txt']).includes('+mine'), true);
  });

  it('refuses to move a worktree an agent session is using', async () => {
    const { local, base } = setup();
    git(local, ['branch', 'other']);
    const nested = path.join(local, 'packages');
    const agents: AgentWorktree[] = [{ path: nested, branch: null, owner: 'coo:1.abcd' }];
    const located = await change(local, {
      operation: 'branch_switch',
      branch: 'other',
      expectedBranch: 'main',
      expectedHead: base,
      keepChanges: false,
      agentWorktrees: agents
    });
    assert.equal(located.outcome, 'rejected');
    assert.match(located.message ?? '', /coo:1\.abcd/);
    const unknown = await change(local, {
      operation: 'branch_switch',
      branch: 'other',
      expectedBranch: 'main',
      expectedHead: base,
      keepChanges: false,
      agentWorktrees: [{ path: null, branch: null, owner: 'coo:2.efgh' }]
    });
    assert.equal(unknown.outcome, 'rejected');
    assert.equal(git(local, ['branch', '--show-current']), 'main');
  });

  it('lets an agent in a nested mission worktree keep working while the main checkout switches', async () => {
    const { local, base } = setup();
    git(local, ['branch', 'other']);
    const mission = path.join(local, '.overlord', 'tmp', 'sessions', 'mission');
    git(local, ['worktree', 'add', '-q', '-b', 'mission-branch', mission]);
    const result = await change(local, {
      operation: 'branch_switch',
      branch: 'other',
      expectedBranch: 'main',
      expectedHead: base,
      keepChanges: true,
      agentWorktrees: [{ path: mission, branch: 'mission-branch', owner: 'coo:3.ijkl' }]
    });
    assert.equal(result.outcome, 'ok', result.message ?? '');
    assert.equal(git(mission, ['branch', '--show-current']), 'mission-branch');
  });

  it('refuses a branch checked out in another worktree', async () => {
    const { local, parent, base } = setup();
    git(local, ['worktree', 'add', '-q', '-b', 'elsewhere', path.join(parent, 'wt')]);
    const result = await change(local, {
      operation: 'branch_switch',
      branch: 'elsewhere',
      expectedBranch: 'main',
      expectedHead: base,
      keepChanges: false
    });
    assert.equal(result.outcome, 'rejected');
    assert.match(result.message ?? '', /worktree wt/);
  });
});

describe('branch publish', () => {
  it('reviews, publishes the exact commit and sets the upstream', async () => {
    const { local, remote, base } = setup();
    git(local, ['switch', '-q', '-c', 'feature']);
    const tip = commitFile(local, 'f.txt', 'f\n', 'feature work');
    git(local, ['switch', '-q', 'main']);
    const review = (await readPublishReviewGit({ repoPath: local, branch: 'feature' })) as {
      outcome: string;
      data: RepositoryPublishReviewData;
    };
    assert.equal(review.outcome, 'ok');
    assert.equal(review.data.head, tip);
    assert.equal(review.data.remote, 'origin');
    assert.equal(review.data.upstream, null);
    assert.equal(review.data.remoteBranchExists, false);
    assert.deepEqual(
      review.data.commits.map(commit => commit.subject),
      ['feature work']
    );
    const result = await change(local, {
      operation: 'branch_publish',
      branch: 'feature',
      expectedHead: tip,
      remote: 'origin'
    });
    assert.equal(result.outcome, 'ok', result.message ?? '');
    assert.equal(git(remote, ['rev-parse', 'refs/heads/feature']), tip);
    assert.equal(git(local, ['rev-parse', '--abbrev-ref', 'feature@{upstream}']), 'origin/feature');
    assert.equal(head(local), base);
    const again = await change(local, {
      operation: 'branch_publish',
      branch: 'feature',
      expectedHead: tip,
      remote: 'origin'
    });
    assert.equal(again.outcome, 'rejected');
  });

  it('never overwrites a remote branch of the same name', async () => {
    const { local, remote } = setup();
    const other = tempDir('ovld-branch-other-');
    git(other, ['clone', '-q', remote, '.']);
    git(other, ['switch', '-q', '-c', 'feature']);
    const theirs = commitFile(other, 'theirs.txt', 't\n', 'theirs');
    git(other, ['push', '-q', 'origin', 'feature']);
    git(local, ['switch', '-q', '-c', 'feature']);
    const mine = commitFile(local, 'mine.txt', 'm\n', 'mine');
    const result = await change(local, {
      operation: 'branch_publish',
      branch: 'feature',
      expectedHead: mine,
      remote: 'origin'
    });
    assert.equal(result.outcome, 'rejected');
    assert.match(result.message ?? '', /already has a branch named feature/);
    assert.equal(git(remote, ['rev-parse', 'refs/heads/feature']), theirs);
    assert.throws(() => git(local, ['config', 'branch.feature.remote']));
  });

  it('refuses a branch that moved since the review', async () => {
    const { local, remote, base } = setup();
    git(local, ['branch', 'feature']);
    git(local, ['switch', '-q', 'feature']);
    commitFile(local, 'later.txt', 'l\n', 'later');
    const result = await change(local, {
      operation: 'branch_publish',
      branch: 'feature',
      expectedHead: base,
      remote: 'origin'
    });
    assert.equal(result.outcome, 'precondition_failed');
    assert.throws(() => git(remote, ['rev-parse', '--verify', 'refs/heads/feature']));
  });
});

describe('branch delete and stale review', () => {
  it('marks merged branches and deletes a merged one against its reviewed tip', async () => {
    const { local, base } = setup();
    git(local, ['branch', 'merged-one']);
    git(local, ['switch', '-q', '-c', 'unmerged']);
    const unmergedTip = commitFile(local, 'u.txt', 'u\n', 'unmerged work');
    git(local, ['switch', '-q', 'main']);
    const list = await branches(local);
    assert.equal(list.find(branch => branch.name === 'merged-one')?.merged, true);
    assert.equal(list.find(branch => branch.name === 'unmerged')?.merged, false);
    assert.equal(list.find(branch => branch.name === 'origin/main')?.merged, undefined);

    const refused = await change(local, {
      operation: 'branch_delete',
      branch: 'unmerged',
      expectedHead: unmergedTip
    });
    assert.equal(refused.outcome, 'rejected');
    assert.equal(head(local, 'refs/heads/unmerged'), unmergedTip);

    const stale = await change(local, {
      operation: 'branch_delete',
      branch: 'merged-one',
      expectedHead: 'a'.repeat(40)
    });
    assert.equal(stale.outcome, 'precondition_failed');
    const deleted = await change(local, {
      operation: 'branch_delete',
      branch: 'merged-one',
      expectedHead: base
    });
    assert.equal(deleted.outcome, 'ok', deleted.message ?? '');
    assert.match(deleted.message ?? '', new RegExp(base.slice(0, 8)));
    assert.throws(() => git(local, ['rev-parse', '--verify', 'refs/heads/merged-one']));

    const forced = await change(local, {
      operation: 'branch_delete',
      branch: 'unmerged',
      expectedHead: unmergedTip,
      allowUnmerged: true
    });
    assert.equal(forced.outcome, 'ok', forced.message ?? '');
  });

  it('refuses the checked-out branch, a worktree branch and an agent branch', async () => {
    const { local, parent, base } = setup();
    const current = await change(local, {
      operation: 'branch_delete',
      branch: 'main',
      expectedHead: base
    });
    assert.equal(current.outcome, 'rejected');
    git(local, ['worktree', 'add', '-q', '-b', 'in-worktree', path.join(parent, 'wt')]);
    const inWorktree = await change(local, {
      operation: 'branch_delete',
      branch: 'in-worktree',
      expectedHead: base
    });
    assert.equal(inWorktree.outcome, 'rejected');
    git(local, ['branch', 'agent-branch']);
    const agent = await change(local, {
      operation: 'branch_delete',
      branch: 'agent-branch',
      expectedHead: base,
      agentWorktrees: [{ path: '/elsewhere', branch: 'agent-branch', owner: 'coo:9.wxyz' }]
    });
    assert.equal(agent.outcome, 'rejected');
    assert.match(agent.message ?? '', /coo:9\.wxyz/);
    assert.equal(head(local, 'refs/heads/agent-branch'), base);
  });
});

describe('worktrees', () => {
  it('adds a worktree beside the main one on a new or existing branch', async () => {
    const { local, parent, base } = setup();
    const created = await change(local, {
      operation: 'worktree_create',
      name: 'spike',
      branch: 'spike',
      newBranch: true,
      startPoint: base
    });
    assert.equal(created.outcome, 'ok', created.message ?? '');
    const location = path.join(parent, 'repo-worktrees', 'spike');
    assert.equal(git(location, ['branch', '--show-current']), 'spike');
    git(local, ['branch', 'existing']);
    const onExisting = await change(local, {
      operation: 'worktree_create',
      name: 'existing',
      branch: 'existing'
    });
    assert.equal(onExisting.outcome, 'ok', onExisting.message ?? '');
    const taken = await change(local, {
      operation: 'worktree_create',
      name: 'again',
      branch: 'existing'
    });
    assert.equal(taken.outcome, 'rejected');
    const sameFolder = await change(local, {
      operation: 'worktree_create',
      name: 'spike',
      branch: 'another',
      newBranch: true,
      startPoint: base
    });
    assert.equal(sameFolder.outcome, 'rejected');
    assert.equal(git(local, ['branch', '--show-current']), 'main');
  });

  it('prunes only the record of a missing, unused, unlocked worktree', async () => {
    const { local, parent } = setup();
    const gone = path.join(parent, 'gone');
    const kept = path.join(parent, 'kept');
    const locked = path.join(parent, 'locked');
    git(local, ['worktree', 'add', '-q', '-b', 'gone', gone]);
    git(local, ['worktree', 'add', '-q', '-b', 'kept', kept]);
    git(local, ['worktree', 'add', '-q', '-b', 'locked', locked]);
    git(local, ['worktree', 'lock', locked]);
    rmSync(gone, { recursive: true, force: true });
    rmSync(locked, { recursive: true, force: true });
    // The location exactly as the `worktrees` read lists it.
    const location = (folder: string) => worktreeLocation(path.join(parent, folder), local);

    const present = await change(local, {
      operation: 'worktree_prune',
      location: location('kept')
    });
    assert.equal(present.outcome, 'rejected');
    const lockedResult = await change(local, {
      operation: 'worktree_prune',
      location: location('locked')
    });
    assert.equal(lockedResult.outcome, 'rejected');
    const inUse = await change(local, {
      operation: 'worktree_prune',
      location: location('gone'),
      agentWorktrees: [{ path: gone, branch: 'gone', owner: 'coo:4.mnop' }]
    });
    assert.equal(inUse.outcome, 'rejected');
    const unknown = await change(local, {
      operation: 'worktree_prune',
      location: location('nope')
    });
    assert.equal(unknown.outcome, 'precondition_failed');
    const pruned = await change(local, { operation: 'worktree_prune', location: location('gone') });
    assert.equal(pruned.outcome, 'ok', pruned.message ?? '');
    const list = git(local, ['worktree', 'list', '--porcelain']);
    assert.equal(list.includes(gone), false);
    assert.equal(list.includes(kept), true);
    assert.equal(list.includes(locked), true);
    assert.equal(existsSync(kept), true);
  });
});

describe('agent ownership', () => {
  it('assigns each session to the most specific containing worktree', () => {
    const worktrees = [
      { path: '/r', head: null, branch: 'main', isMain: true, locked: false, prunable: false },
      {
        path: '/r/.overlord/tmp/s/m',
        head: null,
        branch: 'm',
        isMain: false,
        locked: false,
        prunable: false
      }
    ];
    const owners = agentOwnersByWorktree(
      worktrees,
      [
        { path: '/r/.overlord/tmp/s/m/src', branch: null, owner: 'a' },
        { path: '/r/src', branch: null, owner: 'b' },
        { path: '/other', branch: null, owner: 'c' },
        { path: null, branch: null, owner: 'd' }
      ],
      '/r',
      value => value
    );
    assert.deepEqual(owners.get('/r/.overlord/tmp/s/m'), ['a']);
    assert.deepEqual(owners.get('/r'), ['b', 'd']);
  });

  it('accepts only plain worktree folder names', () => {
    assert.equal(isWorktreeFolderName('spike-1.2'), true);
    for (const name of ['', '.hidden', '-opt', 'a/b', '..', 'x.lock', 'a b']) {
      assert.equal(isWorktreeFolderName(name), false, name);
    }
  });
});
