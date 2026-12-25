import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { readPrimaryCheckoutBranch } from './branch-status-git.ts';
import { inside, parseWorktreePorcelain, plural } from './local-git-helpers.ts';
import { parseWorktreeList } from './project-history-git.ts';
import { parseWorktreeRecords } from './project-resource-branch-git.ts';
import { collectManagedWorktrees, worktreePathForBranch } from './worktree-git.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.email=test@example.com', '-c', 'user.name=Test User', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  );
}

describe('parseWorktreePorcelain on real Git output', () => {
  let dir = '';
  let repo = '';
  let bare = '';
  let head = '';
  const at = (name: string) => path.join(dir, 'trees', name);

  before(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ovld-porcelain-')));
    repo = path.join(dir, 'main repo');
    bare = path.join(dir, 'bare.git');
    mkdirSync(repo);
    git(repo, ['init', '-b', 'main']);
    git(repo, ['commit', '--allow-empty', '-m', 'init']);
    head = git(repo, ['rev-parse', 'HEAD']).trim();

    git(repo, ['worktree', 'add', '-b', 'feature/spaced', at('with a space')]);
    git(repo, ['worktree', 'add', '--detach', at('detached')]);
    git(repo, ['worktree', 'add', '-b', 'locked-plain', at('locked-plain')]);
    git(repo, ['worktree', 'lock', at('locked-plain')]);
    git(repo, ['worktree', 'add', '-b', 'locked-reason', at('locked-reason')]);
    // Git quotes a multi-line reason onto one line, so it cannot split the block.
    git(repo, ['worktree', 'lock', '--reason', 'on usb\n\nbare', at('locked-reason')]);
    git(repo, ['worktree', 'add', '-b', 'gone', at('gone')]);
    rmSync(at('gone'), { recursive: true });
    git(repo, ['worktree', 'add', '--detach', at('other-ref')]);
    git(at('other-ref'), ['update-ref', 'refs/custom/topic', 'HEAD']);
    git(at('other-ref'), ['symbolic-ref', 'HEAD', 'refs/custom/topic']);

    git(dir, ['clone', '--bare', repo, bare]);
    git(bare, ['worktree', 'add', at('from-bare'), 'main']);
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  it('reads branches, detached HEADs, locks, prunable entries and unusual refs', () => {
    const output = git(repo, ['worktree', 'list', '--porcelain']);
    assert.match(output, /^locked "on usb/m);
    assert.match(output, /^prunable \S/m);

    const entries = parseWorktreePorcelain(output);
    // Git's listing order of linked worktrees is not specified, so look them up by path.
    const byPath = new Map(entries.map(entry => [entry.path, entry]));
    assert.equal(entries.length, 7);
    assert.equal(entries[0]?.path, repo);
    const plain = { head, bare: false, detached: false, locked: false, prunable: false };
    const on = (branch: string) => ({ branch, branchRef: `refs/heads/${branch}` });
    assert.deepEqual(byPath.get(repo), { path: repo, ...plain, ...on('main') });
    assert.deepEqual(byPath.get(at('with a space')), {
      path: at('with a space'),
      ...plain,
      ...on('feature/spaced')
    });
    assert.deepEqual(byPath.get(at('detached')), {
      path: at('detached'),
      ...plain,
      branch: null,
      branchRef: null,
      detached: true
    });
    for (const name of ['locked-plain', 'locked-reason']) {
      assert.deepEqual(byPath.get(at(name)), {
        path: at(name),
        ...plain,
        ...on(name),
        locked: true
      });
    }
    assert.deepEqual(byPath.get(at('gone')), {
      path: at('gone'),
      ...plain,
      ...on('gone'),
      prunable: true
    });
    // Only `refs/heads/` is stripped; any other ref stays whole.
    assert.deepEqual(byPath.get(at('other-ref')), {
      path: at('other-ref'),
      ...plain,
      branch: 'refs/custom/topic',
      branchRef: 'refs/custom/topic'
    });
  });

  it('keeps a bare main worktree flagged, and each caller treats it its own way', () => {
    const output = git(bare, ['worktree', 'list', '--porcelain']);
    const [main, linked, ...rest] = parseWorktreePorcelain(output);
    assert.deepEqual(rest, []);
    assert.deepEqual(main, {
      path: bare,
      head: null,
      branch: null,
      branchRef: null,
      bare: true,
      detached: false,
      locked: false,
      prunable: false
    });
    assert.equal(linked?.path, at('from-bare'));
    assert.equal(linked?.branch, 'main');

    // Writes treat the first checkout as main; the worktree list reserves "main" for the bare repo.
    assert.deepEqual(
      parseWorktreeRecords(output).map(entry => [entry.path, entry.isMain]),
      [[at('from-bare'), true]]
    );
    assert.deepEqual(
      parseWorktreeList(output, at('from-bare')).map(entry => [
        entry.name,
        entry.isMain,
        entry.isCurrent
      ]),
      [['from-bare', false, true]]
    );
  });

  it('backs the synchronous branch and managed-worktree lookups', () => {
    assert.equal(worktreePathForBranch(repo, 'feature/spaced'), at('with a space'));
    assert.equal(worktreePathForBranch(repo, 'missing'), null);
    // Read from a linked worktree, the answer is still the primary checkout's branch.
    assert.equal(readPrimaryCheckoutBranch(at('with a space')), 'main');

    const managed = collectManagedWorktrees({
      worktreeRoot: path.join(dir, 'trees'),
      projects: [{ primaryRepoPath: repo }]
    });
    const branches = new Map(managed.map(entry => [entry.path, entry.branch]));
    assert.equal(branches.size, 6);
    assert.equal(branches.has(repo), false);
    assert.equal(branches.get(at('with a space')), 'feature/spaced');
    assert.equal(branches.get(at('detached')), null);
    assert.equal(branches.get(at('other-ref')), 'refs/custom/topic');
  });

  it('returns nothing for empty output', () => {
    assert.deepEqual(parseWorktreePorcelain(''), []);
    assert.deepEqual(parseWorktreePorcelain('\n\n'), []);
  });
});

describe('inside and plural', () => {
  it('compares whole path segments', () => {
    assert.equal(inside('/r/a', '/r/a'), true);
    assert.equal(inside('/r/a', '/r/a/b'), true);
    assert.equal(inside('/r/a', '/r/ab'), false);
    assert.equal(inside('/r/a', '/r'), false);
  });

  it('pluralises every count except one', () => {
    assert.deepEqual(
      [0, 1, 2].map(count => plural(count, 'file')),
      ['0 files', '1 file', '2 files']
    );
  });
});
