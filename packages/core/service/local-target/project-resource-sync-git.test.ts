import type { RepositorySyncStatusData } from '@overlord/contract';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  type ProjectResourceSyncInput,
  readSyncStatusGit,
  syncProjectResourceGit
} from './project-resource-sync-git.ts';
import type { ProjectResourceWriteValue } from './project-resource-write-git.ts';

// Disposable repositories and file:// remotes only. Identity is pinned and the
// developer's global and system Git config (signing, hooks, credentials) are isolated.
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

/** A bare remote, the user's checkout tracking it, and a second clone acting as a teammate. */
function setup() {
  const remote = tempDir('ovld-sync-remote-');
  git(remote, ['init', '-q', '--bare', '-b', 'main']);
  const seed = tempDir('ovld-sync-seed-');
  git(seed, ['init', '-q', '-b', 'main']);
  commitFile(seed, 'a.txt', 'a\n', 'base');
  commitFile(seed, 'b.txt', 'b\n', 'base b');
  git(seed, ['remote', 'add', 'origin', remote]);
  git(seed, ['push', '-q', '-u', 'origin', 'main']);
  const local = tempDir('ovld-sync-local-');
  git(local, ['clone', '-q', remote, '.']);
  const teammate = tempDir('ovld-sync-mate-');
  git(teammate, ['clone', '-q', remote, '.']);
  return { remote, local, teammate };
}

async function status(repoPath: string): Promise<RepositorySyncStatusData> {
  const read = await readSyncStatusGit({ repoPath });
  assert.ok(!('ok' in read && read.ok === false), JSON.stringify(read));
  const value = read as { outcome: string; data: RepositorySyncStatusData };
  assert.equal(value.outcome, 'ok');
  return value.data;
}

const binding = {
  resourceKey: 'primary',
  sourceId: '00000000-0000-4000-8000-000000000001',
  sourceRevision: 1,
  executionTargetId: '00000000-0000-4000-8000-000000000002',
  resourceId: 'resource-1'
};

async function sync(input: Record<string, unknown>): Promise<ProjectResourceWriteValue> {
  const result = await syncProjectResourceGit({
    ...binding,
    operationId: 'git-write-test-0001',
    ...input
  } as ProjectResourceSyncInput);
  assert.ok(!('ok' in result), JSON.stringify(result));
  return result as ProjectResourceWriteValue;
}

async function pushIntent(repoPath: string) {
  const data = await status(repoPath);
  return {
    repoPath,
    operation: 'push',
    expectedHead: data.head,
    branch: data.branch,
    remote: data.upstream!.remote,
    remoteRef: data.upstream!.remoteRef,
    expectedRemoteHead: data.upstream!.head
  };
}

describe('readSyncStatusGit', () => {
  it('reports upstream, outgoing and incoming commits, worktree and uncommitted count', async () => {
    const { local, teammate } = setup();
    commitFile(local, 'a.txt', 'a local\n', 'local work');
    commitFile(teammate, 'b.txt', 'b mate\n', 'mate work');
    git(teammate, ['push', '-q']);
    git(local, ['fetch', '-q']);
    writeFileSync(path.join(local, 'scratch.txt'), 'x\n');
    const data = await status(local);
    assert.equal(data.branch, 'main');
    assert.deepEqual(data.worktree, { name: path.basename(local), isMain: true });
    assert.equal(data.upstream?.name, 'origin/main');
    assert.equal(data.upstream?.remote, 'origin');
    assert.equal(data.upstream?.remoteRef, 'refs/heads/main');
    assert.equal(data.upstream?.trackingRef, 'refs/remotes/origin/main');
    assert.equal(data.ahead, 1);
    assert.equal(data.behind, 1);
    assert.equal(data.fastForward, false);
    assert.deepEqual(
      data.outgoing.map(commit => commit.subject),
      ['local work']
    );
    assert.deepEqual(
      data.incoming.map(commit => commit.subject),
      ['mate work']
    );
    assert.equal(data.uncommittedCount, 1);
    assert.equal(data.operationInProgress, null);
    assert.ok(data.lastFetchedAt);
  });

  it('has no upstream for a branch that tracks nothing', async () => {
    const { local } = setup();
    git(local, ['switch', '-q', '-c', 'topic']);
    const data = await status(local);
    assert.equal(data.upstream, null);
    assert.equal(data.ahead, null);
    assert.deepEqual(data.outgoing, []);
  });
});

describe('syncProjectResourceGit fetch', () => {
  it('fetches the upstream remote and updates the tracking ref', async () => {
    const { local, teammate } = setup();
    const mate = commitFile(teammate, 'b.txt', 'b2\n', 'mate');
    git(teammate, ['push', '-q']);
    const result = await sync({ repoPath: local, operation: 'fetch' });
    assert.equal(result.outcome, 'ok');
    assert.equal(git(local, ['rev-parse', 'refs/remotes/origin/main']), mate);
  });

  it('reports a failed fetch without credentials or paths', async () => {
    const { local } = setup();
    git(local, ['remote', 'set-url', 'origin', path.join(tmpdir(), 'ovld-missing-remote-x')]);
    const result = await sync({ repoPath: local, operation: 'fetch' });
    assert.equal(result.outcome, 'failed');
    assert.ok(!result.message?.includes(local));
  });
});

describe('syncProjectResourceGit push', () => {
  it('pushes exactly the reviewed commit to the reviewed remote ref', async () => {
    const { local, remote } = setup();
    const head = commitFile(local, 'a.txt', 'a2\n', 'local');
    const intent = await pushIntent(local);
    const result = await sync(intent);
    assert.equal(result.outcome, 'ok', result.message ?? '');
    assert.equal(git(remote, ['rev-parse', 'refs/heads/main']), head);
    assert.equal(git(local, ['rev-parse', 'refs/remotes/origin/main']), head);
  });

  it('refuses when HEAD moved after review and sends nothing', async () => {
    const { local, remote } = setup();
    commitFile(local, 'a.txt', 'a2\n', 'reviewed');
    const intent = await pushIntent(local);
    commitFile(local, 'a.txt', 'a3\n', 'not reviewed');
    const before = git(remote, ['rev-parse', 'refs/heads/main']);
    const result = await sync(intent);
    assert.equal(result.outcome, 'precondition_failed');
    assert.equal(git(remote, ['rev-parse', 'refs/heads/main']), before);
  });

  it('refuses when the remote moved since the last fetch (lease), never overwriting it', async () => {
    const { local, remote, teammate } = setup();
    commitFile(local, 'a.txt', 'a2\n', 'local');
    const intent = await pushIntent(local);
    const mate = commitFile(teammate, 'b.txt', 'b2\n', 'mate');
    git(teammate, ['push', '-q']);
    const result = await sync(intent);
    assert.equal(result.outcome, 'precondition_failed');
    assert.match(result.message ?? '', /moved on the remote/);
    assert.equal(git(remote, ['rev-parse', 'refs/heads/main']), mate);
  });

  it('refuses a non-fast-forward after a fetch', async () => {
    const { local, remote, teammate } = setup();
    commitFile(local, 'a.txt', 'a2\n', 'local');
    const mate = commitFile(teammate, 'b.txt', 'b2\n', 'mate');
    git(teammate, ['push', '-q']);
    git(local, ['fetch', '-q']);
    const result = await sync(await pushIntent(local));
    assert.equal(result.outcome, 'rejected');
    assert.equal(git(remote, ['rev-parse', 'refs/heads/main']), mate);
  });

  it('refuses a remote ref other than the branch upstream', async () => {
    const { local, remote } = setup();
    commitFile(local, 'a.txt', 'a2\n', 'local');
    const intent = { ...(await pushIntent(local)), remoteRef: 'refs/heads/release' };
    const result = await sync(intent);
    assert.equal(result.outcome, 'precondition_failed');
    assert.throws(() => git(remote, ['rev-parse', '--verify', 'refs/heads/release']));
  });

  it('replaying the same push after it landed changes nothing on the remote', async () => {
    const { local, remote } = setup();
    const head = commitFile(local, 'a.txt', 'a2\n', 'local');
    const intent = await pushIntent(local);
    assert.equal((await sync(intent)).outcome, 'ok');
    // A resubmission of the reviewed request is refused: the remote no longer holds
    // the reviewed commit, so the lease and the precondition both stop it.
    const replay = await sync(intent);
    assert.equal(replay.outcome, 'precondition_failed');
    assert.equal(git(remote, ['rev-parse', 'refs/heads/main']), head);
  });
});

describe('syncProjectResourceGit pull', () => {
  async function pullIntent(repoPath: string, mode: 'merge' | 'rebase') {
    const data = await status(repoPath);
    return {
      repoPath,
      operation: 'pull',
      mode,
      branch: data.branch,
      expectedHead: data.head,
      expectedUpstreamHead: data.upstream!.head
    };
  }

  it('fast-forwards and keeps unrelated uncommitted changes', async () => {
    const { local, teammate } = setup();
    const mate = commitFile(teammate, 'b.txt', 'b2\n', 'mate');
    git(teammate, ['push', '-q']);
    git(local, ['fetch', '-q']);
    writeFileSync(path.join(local, 'a.txt'), 'a dirty\n');
    const result = await sync(await pullIntent(local, 'merge'));
    assert.equal(result.outcome, 'ok', result.message ?? '');
    assert.equal(git(local, ['rev-parse', 'HEAD']), mate);
    assert.equal(readFileSync(path.join(local, 'a.txt'), 'utf8'), 'a dirty\n');
  });

  it('merges diverged history with a merge commit', async () => {
    const { local, teammate } = setup();
    const mine = commitFile(local, 'a.txt', 'a2\n', 'mine');
    const mate = commitFile(teammate, 'b.txt', 'b2\n', 'mate');
    git(teammate, ['push', '-q']);
    git(local, ['fetch', '-q']);
    const result = await sync(await pullIntent(local, 'merge'));
    assert.equal(result.outcome, 'ok', result.message ?? '');
    const parents = git(local, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').slice(1);
    assert.deepEqual(parents.sort(), [mine, mate].sort());
  });

  it('rebases local commits and restores uncommitted changes', async () => {
    const { local, teammate } = setup();
    commitFile(local, 'a.txt', 'a2\n', 'mine');
    const mate = commitFile(teammate, 'b.txt', 'b2\n', 'mate');
    git(teammate, ['push', '-q']);
    git(local, ['fetch', '-q']);
    writeFileSync(path.join(local, 'c.txt'), 'new tracked\n');
    git(local, ['add', 'c.txt']);
    git(local, ['commit', '-qm', 'c']);
    writeFileSync(path.join(local, 'c.txt'), 'dirty c\n');
    const result = await sync(await pullIntent(local, 'rebase'));
    assert.equal(result.outcome, 'ok', result.message ?? '');
    assert.equal(git(local, ['rev-parse', 'HEAD~2']), mate);
    assert.equal(readFileSync(path.join(local, 'c.txt'), 'utf8'), 'dirty c\n');
  });

  it('stops before touching a file an agent is editing', async () => {
    const { local, teammate } = setup();
    commitFile(teammate, 'b.txt', 'b2\n', 'mate');
    git(teammate, ['push', '-q']);
    git(local, ['fetch', '-q']);
    const before = git(local, ['rev-parse', 'HEAD']);
    const result = await sync({
      ...(await pullIntent(local, 'merge')),
      agentPaths: [{ path: 'b.txt', owner: 'coo:1.abcd' }]
    });
    assert.equal(result.outcome, 'rejected');
    assert.match(result.message ?? '', /b\.txt \(coo:1\.abcd\)/);
    assert.equal(git(local, ['rev-parse', 'HEAD']), before);
  });

  it('refuses a merge that would overwrite uncommitted changes, changing nothing', async () => {
    const { local, teammate } = setup();
    commitFile(teammate, 'b.txt', 'b2\n', 'mate');
    git(teammate, ['push', '-q']);
    git(local, ['fetch', '-q']);
    writeFileSync(path.join(local, 'b.txt'), 'b dirty\n');
    const before = git(local, ['rev-parse', 'HEAD']);
    const result = await sync(await pullIntent(local, 'merge'));
    assert.equal(result.outcome, 'rejected');
    assert.equal(git(local, ['rev-parse', 'HEAD']), before);
    assert.equal(readFileSync(path.join(local, 'b.txt'), 'utf8'), 'b dirty\n');
  });

  it('refuses when the remote-tracking commit changed since review', async () => {
    const { local, teammate } = setup();
    commitFile(teammate, 'b.txt', 'b2\n', 'mate');
    git(teammate, ['push', '-q']);
    git(local, ['fetch', '-q']);
    const intent = await pullIntent(local, 'merge');
    commitFile(teammate, 'b.txt', 'b3\n', 'mate again');
    git(teammate, ['push', '-q']);
    git(local, ['fetch', '-q']);
    const result = await sync(intent);
    assert.equal(result.outcome, 'precondition_failed');
  });

  it('reports a conflicted merge as failed and leaves the merge for the user', async () => {
    const { local, teammate } = setup();
    commitFile(local, 'a.txt', 'mine\n', 'mine');
    commitFile(teammate, 'a.txt', 'theirs\n', 'mate');
    git(teammate, ['push', '-q']);
    git(local, ['fetch', '-q']);
    const result = await sync(await pullIntent(local, 'merge'));
    assert.equal(result.outcome, 'failed');
    assert.match(result.message ?? '', /conflicts/);
    assert.equal((await status(local)).operationInProgress, 'merge');
  });
});
