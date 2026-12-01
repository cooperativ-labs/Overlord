import type {
  ProjectResourceMissionOwner,
  RepositoryChangeAttributionData,
  RepositoryConflictStateData
} from '@overlord/contract';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  conflictProjectResourceGit,
  hasConflictMarkers,
  mergeLabel,
  type ProjectResourceConflictInput,
  readChangeAttributionGit,
  readConflictStateGit
} from './project-resource-conflict-git.ts';
import type { ProjectResourceWriteValue } from './project-resource-write-git.ts';

// Disposable repositories only. Identity is pinned and the developer's global
// and system Git config (signing, hooks, credentials) are isolated.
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

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function tryGit(cwd: string, args: string[]) {
  try {
    git(cwd, args);
    return true;
  } catch {
    return false;
  }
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

/** main and topic both change a.txt; b.txt changes only on topic. */
function divergent() {
  const repo = tempDir('ovld-conflict-');
  git(repo, ['init', '-q', '-b', 'main']);
  commitFile(repo, 'a.txt', 'base\n', 'base');
  commitFile(repo, 'b.txt', 'b\n', 'base b');
  git(repo, ['branch', 'topic']);
  commitFile(repo, 'a.txt', 'main side\n', 'main change');
  git(repo, ['checkout', '-q', 'topic']);
  commitFile(repo, 'a.txt', 'topic side\n', 'topic change');
  commitFile(repo, 'b.txt', 'b topic\n', 'topic b');
  git(repo, ['checkout', '-q', 'main']);
  return repo;
}

async function state(repoPath: string): Promise<RepositoryConflictStateData> {
  const read = await readConflictStateGit({ repoPath });
  assert.ok(!('ok' in read && read.ok === false), JSON.stringify(read));
  const value = read as { outcome: string; data: RepositoryConflictStateData };
  assert.equal(value.outcome, 'ok');
  return value.data;
}

async function write(
  repoPath: string,
  input: Record<string, unknown>
): Promise<ProjectResourceWriteValue> {
  const result = await conflictProjectResourceGit({
    repoPath,
    resourceKey: 'primary',
    sourceId: '00000000-0000-4000-8000-000000000001',
    sourceRevision: 1,
    executionTargetId: '00000000-0000-4000-8000-000000000002',
    operationId: 'conflict-test-1',
    resourceId: 'resource',
    ...input
  } as ProjectResourceConflictInput);
  assert.ok(!('ok' in result && result.ok === false), JSON.stringify(result));
  return result as ProjectResourceWriteValue;
}

describe('conflict state', () => {
  it('reports no operation on a clean checkout', async () => {
    const repo = divergent();
    const data = await state(repo);
    assert.equal(data.operation, null);
    assert.deepEqual(data.conflicted, []);
  });

  it('describes a stopped merge with its conflicted files and markers', async () => {
    const repo = divergent();
    assert.equal(tryGit(repo, ['merge', '--no-edit', 'topic']), false);
    const data = await state(repo);
    assert.equal(data.operation, 'merge');
    assert.equal(data.branch, 'main');
    assert.equal(data.incoming?.sha, git(repo, ['rev-parse', 'topic']));
    assert.equal(data.incoming?.label, 'topic');
    assert.match(data.message ?? '', /^Merge branch 'topic'/);
    assert.deepEqual(
      data.conflicted.map(entry => [entry.path, entry.index, entry.worktree, entry.markers]),
      [['a.txt', 'U', 'U', true]]
    );
    // b.txt merged cleanly and is staged for the merge commit.
    assert.equal(data.stagedCount, 1);
  });

  it('describes a stopped rebase with its branch, onto and step', async () => {
    const repo = divergent();
    git(repo, ['checkout', '-q', 'topic']);
    assert.equal(tryGit(repo, ['rebase', 'main']), false);
    const data = await state(repo);
    assert.equal(data.operation, 'rebase');
    assert.equal(data.branch, 'topic');
    assert.equal(data.onto, git(repo, ['rev-parse', 'main']));
    assert.deepEqual(data.step, { current: 1, total: 2 });
    assert.equal(data.message, 'topic change');
    assert.equal(data.conflicted[0]?.path, 'a.txt');
  });
});

describe('conflict writes', () => {
  it('refuses to stage a file with markers unless confirmed, then marks it resolved', async () => {
    const repo = divergent();
    tryGit(repo, ['merge', '--no-edit', 'topic']);
    const head = git(repo, ['rev-parse', 'HEAD']);
    const entry = { path: 'a.txt', originalPath: null, index: 'U', worktree: 'U' };
    const refused = await write(repo, {
      operation: 'conflict_resolve',
      expectedHead: head,
      entries: [entry]
    });
    assert.equal(refused.outcome, 'rejected');
    assert.match(refused.message ?? '', /conflict markers/);

    writeFileSync(path.join(repo, 'a.txt'), 'resolved\n');
    const ok = await write(repo, {
      operation: 'conflict_resolve',
      expectedHead: head,
      entries: [entry]
    });
    assert.equal(ok.outcome, 'ok', ok.message ?? '');
    assert.deepEqual((await state(repo)).conflicted, []);
    assert.equal(git(repo, ['show', ':a.txt']), 'resolved');
  });

  it('stages a file with markers when the user confirms', async () => {
    const repo = divergent();
    tryGit(repo, ['merge', '--no-edit', 'topic']);
    const result = await write(repo, {
      operation: 'conflict_resolve',
      expectedHead: git(repo, ['rev-parse', 'HEAD']),
      entries: [{ path: 'a.txt', originalPath: null, index: 'U', worktree: 'U' }],
      allowMarkers: true
    });
    assert.equal(result.outcome, 'ok');
  });

  it('refuses stale entries and a moved HEAD', async () => {
    const repo = divergent();
    tryGit(repo, ['merge', '--no-edit', 'topic']);
    const head = git(repo, ['rev-parse', 'HEAD']);
    const stale = await write(repo, {
      operation: 'conflict_resolve',
      expectedHead: head,
      entries: [{ path: 'b.txt', originalPath: null, index: 'U', worktree: 'U' }]
    });
    assert.equal(stale.outcome, 'precondition_failed');
    const moved = await write(repo, {
      operation: 'conflict_abort',
      expectedOperation: 'merge',
      expectedHead: 'f'.repeat(40)
    });
    assert.equal(moved.outcome, 'precondition_failed');
  });

  it('refuses a different operation than the one reviewed and when none is in progress', async () => {
    const repo = divergent();
    const none = await write(repo, {
      operation: 'conflict_abort',
      expectedOperation: 'merge',
      expectedHead: git(repo, ['rev-parse', 'HEAD'])
    });
    assert.equal(none.outcome, 'rejected');
    tryGit(repo, ['merge', '--no-edit', 'topic']);
    const other = await write(repo, {
      operation: 'conflict_abort',
      expectedOperation: 'rebase',
      expectedHead: git(repo, ['rev-parse', 'HEAD'])
    });
    assert.equal(other.outcome, 'precondition_failed');
  });

  it('aborts a merge back to where it started', async () => {
    const repo = divergent();
    const head = git(repo, ['rev-parse', 'HEAD']);
    tryGit(repo, ['merge', '--no-edit', 'topic']);
    const result = await write(repo, {
      operation: 'conflict_abort',
      expectedOperation: 'merge',
      expectedHead: head
    });
    assert.equal(result.outcome, 'ok', result.message ?? '');
    assert.equal((await state(repo)).operation, null);
    assert.equal(git(repo, ['rev-parse', 'HEAD']), head);
    assert.equal(readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'main side\n');
  });

  it('refuses abort and continue while an agent session works in the checkout', async () => {
    const repo = divergent();
    const head = git(repo, ['rev-parse', 'HEAD']);
    tryGit(repo, ['merge', '--no-edit', 'topic']);
    const result = await write(repo, {
      operation: 'conflict_abort',
      expectedOperation: 'merge',
      expectedHead: head,
      agentWorktrees: [{ path: repo, branch: null, owner: 'coo:1.abcd' }]
    });
    assert.equal(result.outcome, 'rejected');
    assert.match(result.message ?? '', /coo:1\.abcd/);
    assert.equal((await state(repo)).operation, 'merge');
  });

  it('refuses to continue while conflicts remain, then commits the merge', async () => {
    const repo = divergent();
    const head = git(repo, ['rev-parse', 'HEAD']);
    tryGit(repo, ['merge', '--no-edit', 'topic']);
    const early = await write(repo, {
      operation: 'conflict_continue',
      expectedOperation: 'merge',
      expectedHead: head
    });
    assert.equal(early.outcome, 'rejected');
    writeFileSync(path.join(repo, 'a.txt'), 'resolved\n');
    git(repo, ['add', 'a.txt']);
    const done = await write(repo, {
      operation: 'conflict_continue',
      expectedOperation: 'merge',
      expectedHead: head
    });
    assert.equal(done.outcome, 'ok', done.message ?? '');
    assert.ok(done.commit);
    assert.match(done.commit.subject, /^Merge branch 'topic'/);
    assert.equal(git(repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length, 3);
    assert.equal((await state(repo)).operation, null);
  });

  it('continues a rebase through to the end', async () => {
    const repo = divergent();
    git(repo, ['checkout', '-q', 'topic']);
    tryGit(repo, ['rebase', 'main']);
    writeFileSync(path.join(repo, 'a.txt'), 'resolved\n');
    git(repo, ['add', 'a.txt']);
    const head = git(repo, ['rev-parse', 'HEAD']);
    const result = await write(repo, {
      operation: 'conflict_continue',
      expectedOperation: 'rebase',
      expectedHead: head
    });
    assert.equal(result.outcome, 'ok', result.message ?? '');
    assert.equal((await state(repo)).operation, null);
    assert.equal(git(repo, ['branch', '--show-current']), 'topic');
    assert.equal(git(repo, ['rev-list', '--count', 'main..topic']), '2');
  });
});

describe('helpers', () => {
  it('reads merge labels from Git and Overlord merge messages', () => {
    assert.equal(mergeLabel("Merge branch 'feature/x' into main"), 'feature/x');
    assert.equal(mergeLabel("Merge remote-tracking branch 'origin/main'"), 'origin/main');
    assert.equal(mergeLabel('Merge origin/main into main'), 'origin/main');
    assert.equal(mergeLabel('Revert "x"'), null);
  });

  it('finds markers only at line starts and never outside the checkout', () => {
    const repo = tempDir('ovld-markers-');
    writeFileSync(path.join(repo, 'm.txt'), 'a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> topic\n');
    writeFileSync(path.join(repo, 'n.txt'), 'see <<<<<<< inline\n=======\n');
    assert.equal(hasConflictMarkers(repo, 'm.txt'), true);
    assert.equal(hasConflictMarkers(repo, 'n.txt'), false);
    assert.equal(hasConflictMarkers(repo, '../m.txt'), false);
  });
});

const OWNER = {
  missionId: 'mission-1',
  missionDisplayId: 'coo:1',
  missionTitle: 'Mission one',
  objectiveId: 'objective-1',
  objectiveDisplayId: 'coo:1.abcd',
  objectiveTitle: 'Objective one'
};
const OTHER = { ...OWNER, objectiveId: 'objective-2', objectiveDisplayId: 'coo:1.efgh' };

async function attribution(
  input: Parameters<typeof readChangeAttributionGit>[0]
): Promise<RepositoryChangeAttributionData> {
  const read = await readChangeAttributionGit(input);
  assert.ok(!('ok' in read && read.ok === false), JSON.stringify(read));
  return (read as { data: RepositoryChangeAttributionData }).data;
}

function owners(list: Array<{ owners: ProjectResourceMissionOwner[] }>) {
  return list.map(item =>
    item.owners.map(owner => `${owner.objectiveDisplayId}:${owner.evidence}`)
  );
}

describe('change attribution', () => {
  it('attributes a changed file only to a ledger entry from this checkout after HEAD', async () => {
    const repo = tempDir('ovld-attr-');
    git(repo, ['init', '-q', '-b', 'main']);
    commitFile(repo, 'a.txt', 'a\n', 'base');
    commitFile(repo, 'b.txt', 'b\n', 'base b');
    writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
    writeFileSync(path.join(repo, 'b.txt'), 'changed\n');
    const future = new Date(Date.now() + 60_000).toISOString();
    const past = '2000-01-01T00:00:00.000Z';
    const data = await attribution({
      repoPath: repo,
      paths: ['a.txt', 'b.txt', 'clean.txt'],
      commits: [],
      attribution: {
        ledger: [
          { path: 'a.txt', owner: OWNER, workingDirectory: repo, observedAt: future },
          // Observed before HEAD: the change may already be committed.
          { path: 'b.txt', owner: OWNER, workingDirectory: repo, observedAt: past },
          // Another checkout of the resource.
          {
            path: 'b.txt',
            owner: OTHER,
            workingDirectory: tempDir('ovld-elsewhere-'),
            observedAt: future
          },
          // Not changed here.
          { path: 'clean.txt', owner: OWNER, workingDirectory: null, observedAt: future }
        ],
        branches: []
      }
    });
    assert.deepEqual(
      data.files.map(item => item.path),
      ['a.txt']
    );
    assert.deepEqual(owners(data.files), [['coo:1.abcd:change_ledger']]);
  });

  it('accepts an unknown working directory only when the repository has one worktree', async () => {
    const repo = tempDir('ovld-attr-wt-');
    git(repo, ['init', '-q', '-b', 'main']);
    commitFile(repo, 'a.txt', 'a\n', 'base');
    writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
    const candidates = {
      ledger: [
        {
          path: 'a.txt',
          owner: OWNER,
          workingDirectory: null,
          observedAt: new Date(Date.now() + 60_000).toISOString()
        }
      ],
      branches: []
    };
    const single = await attribution({
      repoPath: repo,
      paths: ['a.txt'],
      commits: [],
      attribution: candidates
    });
    assert.equal(single.files.length, 1);
    git(repo, ['worktree', 'add', '-q', '-b', 'other', path.join(tempDir('ovld-attr-wt2-'), 'w')]);
    const several = await attribution({
      repoPath: repo,
      paths: ['a.txt'],
      commits: [],
      attribution: candidates
    });
    assert.equal(several.files.length, 0);
  });

  it('attributes commits made on a prepared mission branch after its creation', async () => {
    const repo = tempDir('ovld-attr-branch-');
    git(repo, ['init', '-q', '-b', 'main']);
    const base = commitFile(repo, 'a.txt', 'a\n', 'base');
    git(repo, ['checkout', '-q', '-b', 'ovld/coo-1']);
    const first = commitFile(repo, 'b.txt', 'b\n', 'mission work');
    const second = commitFile(repo, 'c.txt', 'c\n', 'more mission work');
    git(repo, ['checkout', '-q', 'main']);
    git(repo, ['merge', '-q', '--no-ff', '--no-edit', 'ovld/coo-1']);
    const merge = git(repo, ['rev-parse', 'HEAD']);
    // A branch with the same name pattern but no creation reflog is never trusted.
    git(repo, ['update-ref', 'refs/heads/no-reflog', base]);
    const data = await attribution({
      repoPath: repo,
      paths: [],
      commits: [base, first, second, merge],
      attribution: {
        ledger: [],
        branches: [
          { branch: 'ovld/coo-1', owner: OWNER, since: '2000-01-01T00:00:00.000Z' },
          {
            branch: 'ovld/coo-1',
            owner: OTHER,
            since: new Date(Date.now() + 3_600_000).toISOString()
          },
          { branch: 'no-reflog', owner: OTHER, since: '2000-01-01T00:00:00.000Z' },
          { branch: 'missing', owner: OTHER, since: '2000-01-01T00:00:00.000Z' }
        ]
      }
    });
    assert.deepEqual(data.commits.map(item => item.sha).sort(), [first, second].sort());
    assert.deepEqual(owners(data.commits), [
      ['coo:1.abcd:mission_branch'],
      ['coo:1.abcd:mission_branch']
    ]);
  });
});
