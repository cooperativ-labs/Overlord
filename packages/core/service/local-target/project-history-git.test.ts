import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import {
  isSafeRefName,
  parseDecorations,
  parseTrack,
  parseWorktreeList,
  readBranchesGit,
  readCommitGit,
  readCommitLogGit,
  readWorktreesGit,
  worktreeLocation
} from './project-history-git.ts';
import { readProjectResource } from './project-resource-read.ts';
import type { RepositoryReadTargetValue } from './types.ts';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com'
};

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();
}

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function commit(dir: string, file: string, content: string, message: string) {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
  git(dir, ['add', '--', file]);
  git(dir, ['commit', '-q', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

function repo() {
  const dir = tempDir('ovld-history-');
  git(dir, ['init', '-q', '-b', 'main']);
  const first = commit(dir, 'a.txt', 'alpha\n', 'base');
  const second = commit(dir, 'a.txt', 'alpha\nbeta\n', 'feat: add beta');
  return { dir, first, second };
}

function ok<T>(value: RepositoryReadTargetValue<T | null> | { ok: false }): T {
  assert.ok(!('ok' in value && value.ok === false), JSON.stringify(value));
  const read = value as RepositoryReadTargetValue<T | null>;
  assert.equal(read.outcome, 'ok', read.message);
  assert.ok(read.data);
  return read.data;
}

describe('project history reads', () => {
  it('pages the commit log newest first with decorations', async () => {
    const { dir, second } = repo();
    git(dir, ['tag', 'v1']);
    const log = ok(await readCommitLogGit({ repoPath: dir }));
    assert.equal(log.ref, null);
    assert.equal(log.nextOffset, null);
    assert.deepEqual(
      log.commits.map(entry => entry.subject),
      ['feat: add beta', 'base']
    );
    assert.equal(log.commits[0]!.sha, second);
    assert.deepEqual(log.commits[0]!.refs, [
      { name: 'main', kind: 'head' },
      { name: 'v1', kind: 'tag' }
    ]);
    assert.equal(log.commits[1]!.parents.length, 0);

    const page = ok(await readCommitLogGit({ repoPath: dir, offset: 1 }));
    assert.deepEqual(
      page.commits.map(entry => entry.subject),
      ['base']
    );
  });

  it('reports a next offset when more commits exist', async () => {
    const { dir } = repo();
    for (let index = 0; index < 50; index += 1) commit(dir, 'n.txt', `${index}\n`, `c${index}`);
    const log = ok(await readCommitLogGit({ repoPath: dir }));
    assert.equal(log.commits.length, 50);
    assert.equal(log.nextOffset, 50);
  });

  it('reads another branch and refuses unsafe refs', async () => {
    const { dir } = repo();
    git(dir, ['switch', '-q', '-c', 'topic/x']);
    commit(dir, 'b.txt', 'b\n', 'topic work');
    git(dir, ['switch', '-q', 'main']);
    const log = ok(await readCommitLogGit({ repoPath: dir, ref: 'topic/x' }));
    assert.equal(log.commits[0]!.subject, 'topic work');
    const missing = await readCommitLogGit({ repoPath: dir, ref: 'nope' });
    assert.equal((missing as RepositoryReadTargetValue<null>).outcome, 'not_found');
    const unsafe = await readCommitLogGit({ repoPath: dir, ref: '--all' });
    assert.equal((unsafe as RepositoryReadTargetValue<null>).outcome, 'denied');
  });

  it('answers an empty log for an unborn branch', async () => {
    const dir = tempDir('ovld-history-empty-');
    git(dir, ['init', '-q', '-b', 'main']);
    const log = ok(await readCommitLogGit({ repoPath: dir }));
    assert.deepEqual(log.commits, []);
  });

  it('reads a commit with files and a diff, withholding sensitive content', async () => {
    const { dir } = repo();
    writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
    writeFileSync(path.join(dir, 'a.txt'), 'alpha\nbeta\ngamma\n');
    git(dir, ['add', '-f', '.env', 'a.txt']);
    git(dir, ['commit', '-q', '-m', 'subject line', '-m', 'Body text.']);
    const sha = git(dir, ['rev-parse', 'HEAD']);
    const detail = ok(await readCommitGit({ repoPath: dir, commit: sha.slice(0, 12) }));
    assert.equal(detail.commit.sha, sha);
    assert.equal(detail.commit.subject, 'subject line');
    assert.equal(detail.body, 'Body text.');
    assert.deepEqual(
      detail.files.map(file => [file.path, file.status, file.additions, file.deletions]),
      [
        ['.env', 'A', 1, 0],
        ['a.txt', 'M', 1, 0]
      ]
    );
    assert.match(detail.diff, /\+gamma/);
    assert.doesNotMatch(detail.diff, /SECRET/);
    assert.deepEqual(detail.excludedPaths, ['.env']);
  });

  it('reads the root commit against the empty tree', async () => {
    const { dir, first } = repo();
    const detail = ok(await readCommitGit({ repoPath: dir, commit: first }));
    assert.deepEqual(
      detail.files.map(file => file.status),
      ['A']
    );
    assert.match(detail.diff, /\+alpha/);
  });

  it('answers not_found for an unknown commit and denied for a non-hex one', async () => {
    const { dir } = repo();
    const missing = await readCommitGit({ repoPath: dir, commit: 'deadbeefdeadbeef' });
    assert.equal((missing as RepositoryReadTargetValue<null>).outcome, 'not_found');
    const bad = await readCommitGit({ repoPath: dir, commit: 'HEAD~1' });
    assert.equal((bad as RepositoryReadTargetValue<null>).outcome, 'denied');
  });

  it('lists local and remote branches with tracking and worktree use', async () => {
    const { dir } = repo();
    const remote = tempDir('ovld-history-remote-');
    git(remote, ['init', '-q', '--bare', '-b', 'main']);
    git(dir, ['remote', 'add', 'origin', remote]);
    git(dir, ['push', '-q', '-u', 'origin', 'main']);
    commit(dir, 'c.txt', 'c\n', 'ahead by one');
    git(dir, ['branch', 'side']);
    const linked = path.join(tempDir('ovld-history-wt-'), 'side');
    git(dir, ['worktree', 'add', '-q', linked, 'side']);

    const { branches } = ok(await readBranchesGit({ repoPath: dir }));
    const main = branches.find(branch => branch.name === 'main' && branch.kind === 'local')!;
    assert.equal(main.current, true);
    assert.equal(main.upstream, 'origin/main');
    assert.equal(main.ahead, 1);
    assert.equal(main.behind, 0);
    assert.equal(main.checkedOutElsewhere, false);
    const side = branches.find(branch => branch.name === 'side')!;
    assert.equal(side.current, false);
    assert.equal(side.upstream, null);
    assert.equal(side.checkedOutElsewhere, true);
    assert.ok(branches.some(branch => branch.name === 'origin/main' && branch.kind === 'remote'));
    assert.ok(!branches.some(branch => branch.name.endsWith('/HEAD')));
  });

  it('lists worktrees without leaking absolute paths', async () => {
    const { dir } = repo();
    git(dir, ['branch', 'side']);
    const linked = path.join(dir, '.overlord', 'tmp', 'side');
    git(dir, ['worktree', 'add', '-q', linked, 'side']);
    const { worktrees } = ok(await readWorktreesGit({ repoPath: dir }));
    assert.equal(worktrees.length, 2);
    assert.deepEqual(
      worktrees.map(entry => [
        entry.name,
        entry.location,
        entry.isMain,
        entry.isCurrent,
        entry.branch
      ]),
      [
        ['Main worktree', '.', true, true, 'main'],
        ['side', path.join('.overlord', 'tmp', 'side'), false, false, 'side']
      ]
    );
    for (const entry of worktrees) assert.ok(!path.isAbsolute(entry.location));
  });

  it('dispatches the new operations through readProjectResource', async () => {
    const { dir } = repo();
    const base = {
      repoPath: dir,
      resourceId: 'r',
      resourceKey: 'primary',
      sourceId: '00000000-0000-4000-8000-000000000001',
      sourceRevision: 1,
      executionTargetId: '00000000-0000-4000-8000-000000000002'
    };
    for (const operation of ['log', 'branches', 'worktrees'] as const) {
      const read = await readProjectResource({ ...base, operation });
      assert.equal((read as RepositoryReadTargetValue<unknown>).outcome, 'ok', operation);
    }
  });

  it('rejects a subdirectory resource as not a Git worktree root', async () => {
    const { dir } = repo();
    mkdirSync(path.join(dir, 'sub'));
    const read = await readCommitLogGit({ repoPath: path.join(dir, 'sub') });
    assert.equal((read as { code?: string }).code, 'NOT_GIT_REPOSITORY');
  });
});

describe('project history parsers', () => {
  it('validates ref names', () => {
    for (const ref of ['main', 'origin/main', 'codex/coo-1345-x', 'v1.2'])
      assert.ok(isSafeRefName(ref), ref);
    for (const ref of ['-x', '--all', 'a..b', 'a b', 'HEAD~1', 'a@{1}', 'x/', 'x.lock', 'a//b', ''])
      assert.ok(!isSafeRefName(ref), ref);
  });

  it('parses decorations, tracking and worktree blocks', () => {
    assert.deepEqual(
      parseDecorations(
        'HEAD -> refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD, tag: refs/tags/v1'
      ),
      [
        { name: 'main', kind: 'head' },
        { name: 'origin/main', kind: 'remote' },
        { name: 'v1', kind: 'tag' }
      ]
    );
    assert.deepEqual(parseTrack('ahead 2, behind 3'), { ahead: 2, behind: 3 });
    assert.deepEqual(parseTrack(''), { ahead: 0, behind: 0 });
    assert.deepEqual(parseTrack('gone'), { ahead: null, behind: null });
    const list = parseWorktreeList(
      'worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /elsewhere/w\nHEAD def\ndetached\nprunable gitdir file points to non-existent location\n',
      '/r',
      value => value
    );
    assert.deepEqual(
      list.map(entry => [entry.location, entry.detached, entry.prunable, entry.isCurrent]),
      [
        ['.', false, false, true],
        ['w', true, true, false]
      ]
    );
    assert.equal(worktreeLocation('/home/u/x/y', '/repo', '/home/u'), '~/x/y');
  });
});
