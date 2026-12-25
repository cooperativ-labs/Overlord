import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  withLocalFileLock,
  writeFileAtomicallyPreservingMode,
  writeOwnerOnlyFileAtomically
} from '../src/local-file-storage.ts';
import { resolveRunnerInstanceId, runnerInstanceStatePath } from '../src/runner-identity.ts';

test('recovers an abandoned lock and leaves only owner-readable atomic state', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ovld-local-storage-'));
  const directory = path.join(root, 'private-state');
  const target = path.join(directory, 'state.json');
  const lockPath = `${target}.lock`;
  mkdirSync(directory, { recursive: true });
  writeFileSync(lockPath, '{unreadable owner payload}', { mode: 0o644 });
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockPath, old, old);

  withLocalFileLock(
    target,
    () => writeOwnerOnlyFileAtomically(target, JSON.stringify({ complete: true })),
    { timeoutMs: 200, staleAfterMs: 10 }
  );

  assert.equal(existsSync(lockPath), false);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { complete: true });
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(target).mode & 0o777, 0o600);
});

test('recovers a lock whose recorded owner process no longer exists', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ovld-dead-lock-'));
  const target = path.join(root, 'private-state', 'state.json');
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(`${target}.lock`, JSON.stringify({ pid: 2_147_483_647 }));

  const result = withLocalFileLock(target, () => 'acquired', {
    timeoutMs: 200,
    staleAfterMs: 60_000
  });

  assert.equal(result, 'acquired');
  assert.equal(existsSync(`${target}.lock`), false);
});

test('writes through a symlinked config and keeps its permission bits', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ovld-preserving-mode-'));
  const real = path.join(root, 'dotfiles-config.toml');
  const link = path.join(root, 'config.toml');
  writeFileSync(real, 'old\n', { mode: 0o640 });
  chmodSync(real, 0o640);
  symlinkSync(real, link);

  writeFileAtomicallyPreservingMode(link, 'new\n');

  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(readFileSync(real, 'utf8'), 'new\n');
  assert.equal(statSync(real).mode & 0o777, 0o640);
});

test('writes through a chain of links whose final file does not exist yet', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ovld-dangling-link-'));
  const dotfiles = path.join(root, 'dotfiles');
  mkdirSync(dotfiles);
  const real = path.join(dotfiles, 'config.toml');
  const middle = path.join(dotfiles, 'middle.toml');
  const link = path.join(root, 'config.toml');
  symlinkSync('config.toml', middle);
  symlinkSync(path.join('dotfiles', 'middle.toml'), link);

  writeFileAtomicallyPreservingMode(link, 'new\n');

  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(lstatSync(middle).isSymbolicLink(), true);
  assert.equal(readFileSync(real, 'utf8'), 'new\n');
  assert.equal(statSync(real).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dotfiles).sort(), ['config.toml', 'middle.toml']);
});

test('persisting the runner identity leaves the data directory mode alone', () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'ovld-runner-data-'));
  chmodSync(dataDir, 0o755);
  const previous = process.env.OVERLORD_RUNNER_INSTANCE_ID;
  delete process.env.OVERLORD_RUNNER_INSTANCE_ID;
  try {
    const id = resolveRunnerInstanceId(dataDir);

    assert.equal(resolveRunnerInstanceId(dataDir), id);
    assert.equal(statSync(dataDir).mode & 0o777, 0o755);
    assert.equal(statSync(runnerInstanceStatePath(dataDir)).mode & 0o777, 0o600);
  } finally {
    if (previous !== undefined) process.env.OVERLORD_RUNNER_INSTANCE_ID = previous;
  }
});
