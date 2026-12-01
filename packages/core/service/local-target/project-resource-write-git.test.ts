import type { ProjectResourceWriteEntry } from '@overlord/contract';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  invalidWriteEntries,
  type ProjectResourceWriteInput,
  writeProjectResourceGit
} from './project-resource-write-git.ts';
import { readGitStatusGit } from './repository-read-git.ts';
import type { GitStatusData, RepositoryReadTargetValue } from './types.ts';

// The runner writes with the process environment; pin identity and isolate
// the developer's global and system Git config (signing, hooks, templates).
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

function repo({ commit = true } = {}): string {
  const dir = tempDir('ovld-write-');
  git(dir, ['init', '-q', '-b', 'main']);
  if (commit) {
    writeFileSync(path.join(dir, 'tracked.txt'), 'base\n');
    writeFileSync(path.join(dir, 'other.txt'), 'other\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-qm', 'base']);
  }
  return dir;
}

async function status(dir: string): Promise<GitStatusData> {
  const read = (await readGitStatusGit({
    repoPath: dir,
    requireExactRoot: true
  })) as RepositoryReadTargetValue<GitStatusData>;
  assert.equal(read.outcome, 'ok');
  return read.data;
}

function entry(data: GitStatusData, file: string): ProjectResourceWriteEntry {
  const found = [...data.staged, ...data.unstaged].find(candidate => candidate.path === file);
  if (found) return { ...found };
  assert.ok(data.untracked.includes(file), `${file} is not in status`);
  return { path: file, originalPath: null, index: '?', worktree: '?' };
}

const BINDING = {
  resourceKey: 'primary',
  sourceId: '00000000-0000-4000-8000-000000000001',
  sourceRevision: 1,
  executionTargetId: '00000000-0000-4000-8000-000000000002',
  resourceId: 'resource'
};
let op = 0;

function write(
  dir: string,
  request: Omit<ProjectResourceWriteInput, keyof typeof BINDING | 'repoPath' | 'operationId'>
) {
  op += 1;
  return writeProjectResourceGit({
    ...BINDING,
    repoPath: dir,
    operationId: `test-operation-${op}`,
    ...request
  } as ProjectResourceWriteInput);
}

describe('project resource writes on disposable repositories', () => {
  it('stages, unstages and commits exactly the reviewed files', async () => {
    const dir = repo();
    writeFileSync(path.join(dir, 'tracked.txt'), 'changed\n');
    writeFileSync(path.join(dir, 'new.txt'), 'new\n');
    let data = await status(dir);

    const staged = await write(dir, {
      operation: 'stage',
      expectedHead: data.head,
      entries: [entry(data, 'tracked.txt'), entry(data, 'new.txt')]
    });
    assert.equal('outcome' in staged && staged.outcome, 'ok');
    data = await status(dir);
    assert.deepEqual(data.staged.map(row => [row.path, row.index]).sort(), [
      ['new.txt', 'A'],
      ['tracked.txt', 'M']
    ]);

    const unstaged = await write(dir, {
      operation: 'unstage',
      expectedHead: data.head,
      entries: [entry(data, 'new.txt')]
    });
    assert.equal('outcome' in unstaged && unstaged.outcome, 'ok');
    data = await status(dir);
    assert.deepEqual(data.untracked, ['new.txt']);

    const before = data.head;
    const committed = await write(dir, {
      operation: 'commit',
      expectedHead: data.head,
      entries: data.staged,
      subject: 'Change tracked file',
      description: 'Body line one.\n\nBody line two.'
    });
    assert.ok('outcome' in committed);
    assert.equal(committed.outcome, 'ok');
    assert.ok(committed.commit && committed.commit.sha !== before);
    assert.equal(committed.head, committed.commit.sha);
    assert.equal(committed.branch, 'main');
    assert.equal(
      git(dir, ['log', '-1', '--format=%B']),
      'Change tracked file\n\nBody line one.\n\nBody line two.'
    );
    assert.equal(git(dir, ['show', '--name-only', '--format=', 'HEAD']), 'tracked.txt');
    data = await status(dir);
    assert.deepEqual(data.untracked, ['new.txt']);
  });

  it('refuses when HEAD or a reviewed path changed, and touches nothing', async () => {
    const dir = repo();
    writeFileSync(path.join(dir, 'tracked.txt'), 'changed\n');
    const data = await status(dir);
    const reviewed = entry(data, 'tracked.txt');

    const movedHead = await write(dir, {
      operation: 'stage',
      expectedHead: '0123456789abcdef0123456789abcdef01234567',
      entries: [reviewed]
    });
    assert.equal('outcome' in movedHead && movedHead.outcome, 'precondition_failed');

    // Someone else staged the file after it was reviewed.
    git(dir, ['add', 'tracked.txt']);
    const stale = await write(dir, {
      operation: 'stage',
      expectedHead: data.head,
      entries: [reviewed]
    });
    assert.equal('outcome' in stale && stale.outcome, 'precondition_failed');

    // A commit whose reviewed staged set is missing a file is refused.
    writeFileSync(path.join(dir, 'other.txt'), 'also changed\n');
    git(dir, ['add', 'other.txt']);
    const now = await status(dir);
    const partial = await write(dir, {
      operation: 'commit',
      expectedHead: now.head,
      entries: [entry(now, 'tracked.txt')],
      subject: 'Only one'
    });
    assert.equal('outcome' in partial && partial.outcome, 'precondition_failed');
    assert.equal(git(dir, ['rev-parse', 'HEAD']), now.head);
  });

  it('discards tracked changes and deletes untracked files only when confirmed', async () => {
    const dir = repo();
    const outside = tempDir('ovld-write-outside-');
    writeFileSync(path.join(outside, 'keep.txt'), 'outside\n');
    writeFileSync(path.join(dir, 'tracked.txt'), 'changed\n');
    writeFileSync(path.join(dir, 'scratch.txt'), 'scratch\n');
    symlinkSync(path.join(outside, 'keep.txt'), path.join(dir, 'link.txt'));
    mkdirSync(path.join(dir, 'folder'));
    writeFileSync(path.join(dir, 'folder', 'inner.txt'), 'inner\n');
    const data = await status(dir);

    const unconfirmed = await write(dir, {
      operation: 'discard',
      expectedHead: data.head,
      entries: [entry(data, 'scratch.txt')]
    });
    assert.equal('outcome' in unconfirmed && unconfirmed.outcome, 'rejected');
    assert.ok(existsSync(path.join(dir, 'scratch.txt')));

    const folder = await write(dir, {
      operation: 'discard',
      expectedHead: data.head,
      confirmUntracked: true,
      entries: [entry(data, 'folder/')]
    });
    assert.equal('outcome' in folder && folder.outcome, 'rejected');
    assert.ok(existsSync(path.join(dir, 'folder', 'inner.txt')));

    const discarded = await write(dir, {
      operation: 'discard',
      expectedHead: data.head,
      confirmUntracked: true,
      entries: [entry(data, 'tracked.txt'), entry(data, 'scratch.txt'), entry(data, 'link.txt')]
    });
    assert.equal('outcome' in discarded && discarded.outcome, 'ok');
    assert.equal(readFileSync(path.join(dir, 'tracked.txt'), 'utf8'), 'base\n');
    assert.ok(!existsSync(path.join(dir, 'scratch.txt')));
    assert.ok(!existsSync(path.join(dir, 'link.txt')));
    // Deleting the link never follows it.
    assert.equal(readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'outside\n');
  });

  it('keeps staged content when discarding worktree changes', async () => {
    const dir = repo();
    writeFileSync(path.join(dir, 'tracked.txt'), 'staged\n');
    git(dir, ['add', 'tracked.txt']);
    writeFileSync(path.join(dir, 'tracked.txt'), 'working\n');
    const data = await status(dir);
    const discarded = await write(dir, {
      operation: 'discard',
      expectedHead: data.head,
      entries: [entry(data, 'tracked.txt')]
    });
    assert.equal('outcome' in discarded && discarded.outcome, 'ok');
    assert.equal(readFileSync(path.join(dir, 'tracked.txt'), 'utf8'), 'staged\n');
    assert.equal((await status(dir)).staged[0]?.path, 'tracked.txt');
  });

  it('treats paths literally, never as globs or options', async () => {
    const dir = repo();
    writeFileSync(path.join(dir, 'a*.txt'), 'star\n');
    writeFileSync(path.join(dir, 'ab.txt'), 'plain\n');
    writeFileSync(path.join(dir, '--force.txt'), 'dash\n');
    const data = await status(dir);
    const staged = await write(dir, {
      operation: 'stage',
      expectedHead: data.head,
      entries: [entry(data, 'a*.txt'), entry(data, '--force.txt')]
    });
    assert.equal('outcome' in staged && staged.outcome, 'ok');
    const after = await status(dir);
    assert.deepEqual(after.staged.map(row => row.path).sort(), ['--force.txt', 'a*.txt']);
    assert.deepEqual(after.untracked, ['ab.txt']);
  });

  it('runs commit hooks and reports their refusal without the checkout path', async () => {
    const dir = repo();
    const hook = path.join(dir, '.git', 'hooks', 'commit-msg');
    writeFileSync(hook, `#!/bin/sh\necho "rejected by policy in $(pwd)" >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    writeFileSync(path.join(dir, 'tracked.txt'), 'changed\n');
    git(dir, ['add', 'tracked.txt']);
    const data = await status(dir);
    const refused = await write(dir, {
      operation: 'commit',
      expectedHead: data.head,
      entries: data.staged,
      subject: 'Blocked'
    });
    assert.ok('outcome' in refused);
    assert.equal(refused.outcome, 'failed');
    assert.match(refused.message ?? '', /rejected by policy/);
    assert.ok(!(refused.message ?? '').includes(dir));
    assert.equal(git(dir, ['rev-parse', 'HEAD']), data.head);
  });

  it('works on a branch with no commits yet', async () => {
    const dir = repo({ commit: false });
    writeFileSync(path.join(dir, 'first.txt'), 'first\n');
    writeFileSync(path.join(dir, 'second.txt'), 'second\n');
    let data = await status(dir);
    assert.equal(data.head, null);
    const staged = await write(dir, {
      operation: 'stage',
      expectedHead: null,
      entries: [entry(data, 'first.txt'), entry(data, 'second.txt')]
    });
    assert.equal('outcome' in staged && staged.outcome, 'ok');
    data = await status(dir);
    const unstaged = await write(dir, {
      operation: 'unstage',
      expectedHead: null,
      entries: [entry(data, 'second.txt')]
    });
    assert.equal('outcome' in unstaged && unstaged.outcome, 'ok');
    data = await status(dir);
    const committed = await write(dir, {
      operation: 'commit',
      expectedHead: null,
      entries: data.staged,
      subject: 'Initial commit'
    });
    assert.equal('outcome' in committed && committed.outcome, 'ok');
    assert.equal(git(dir, ['show', '--name-only', '--format=', 'HEAD']), 'first.txt');
  });

  it('rejects unsafe entries and non-Git directories', async () => {
    const entries = (pathValue: string, untracked = false): ProjectResourceWriteEntry[] => [
      {
        path: pathValue,
        originalPath: null,
        index: untracked ? '?' : 'M',
        worktree: untracked ? '?' : '.'
      }
    ];
    assert.ok(invalidWriteEntries(entries('../outside.txt')));
    assert.ok(invalidWriteEntries(entries('/etc/hosts')));
    assert.ok(invalidWriteEntries(entries('.git/config')));
    assert.ok(invalidWriteEntries(entries('folder/')));
    assert.equal(invalidWriteEntries(entries('folder/', true)), null);
    assert.ok(invalidWriteEntries([{ path: 'x', originalPath: null, index: 'Z', worktree: '.' }]));

    const plain = tempDir('ovld-write-plain-');
    const result = await write(plain, {
      operation: 'stage',
      expectedHead: null,
      entries: entries('x.txt', true)
    });
    assert.deepEqual(
      'ok' in result && result.ok === false ? result.code : null,
      'NOT_GIT_REPOSITORY'
    );
  });
});
