import assert from 'node:assert/strict';
import {
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runCli } from '../src/index.ts';
import {
  claudeCodeTmpDir,
  ensureHarnessTmpDir,
  ensureProjectTmpDir,
  PROJECT_TMP_HARNESS_DIRNAME,
  PROJECT_TMP_RETENTION_MS,
  PROJECT_TMP_SESSIONS_DIRNAME,
  projectHarnessTmpDir,
  projectTmpDir,
  pruneProjectTmpContents,
  pruneStaleProjectTmp,
  removeLaunchBriefing,
  sessionScratchName
} from '../src/project-tmp.ts';

function makeProjectDir(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ovld-project-tmp-'));
  mkdirSync(path.join(directory, '.overlord'), { recursive: true });
  return directory;
}

test('ensureProjectTmpDir creates the shared project tmp directory', () => {
  const workingDirectory = makeProjectDir();
  const tmpDir = ensureProjectTmpDir(workingDirectory);
  assert.equal(tmpDir, projectTmpDir(workingDirectory));
  assert.equal(statSync(tmpDir).isDirectory(), true);
});

test('pruneStaleProjectTmp removes only entries older than the retention window', () => {
  const workingDirectory = makeProjectDir();
  const tmpDir = ensureProjectTmpDir(workingDirectory);
  const staleFile = path.join(tmpDir, 'stale.md');
  const freshFile = path.join(tmpDir, 'fresh.md');

  writeFileSync(staleFile, 'stale\n');
  writeFileSync(freshFile, 'fresh\n');

  const staleTime = new Date(Date.now() - PROJECT_TMP_RETENTION_MS - 60_000);
  utimesSync(staleFile, staleTime, staleTime);

  pruneStaleProjectTmp({ workingDirectory });

  assert.deepEqual(readdirSync(tmpDir).sort(), ['fresh.md']);
});

test('pruneStaleProjectTmp removes stale empty subdirectories and keeps fresh ones', () => {
  const workingDirectory = makeProjectDir();
  const tmpDir = ensureProjectTmpDir(workingDirectory);
  const staleDir = path.join(tmpDir, 'stale-dir');
  const freshDir = path.join(tmpDir, 'fresh-dir');

  mkdirSync(staleDir, { recursive: true });
  mkdirSync(freshDir, { recursive: true });

  const staleTime = new Date(Date.now() - PROJECT_TMP_RETENTION_MS - 60_000);
  utimesSync(staleDir, staleTime, staleTime);

  pruneStaleProjectTmp({ workingDirectory });

  assert.deepEqual(readdirSync(tmpDir).sort(), ['fresh-dir']);
});

test('pruneStaleProjectTmp removes stale dangling symlinks by the link mtime', () => {
  const workingDirectory = makeProjectDir();
  const tmpDir = ensureProjectTmpDir(workingDirectory);
  const staleLink = path.join(tmpDir, 'stale-alias');
  const freshLink = path.join(tmpDir, 'fresh-alias');

  symlinkSync(path.join(tmpDir, 'missing-target'), staleLink);
  symlinkSync(path.join(tmpDir, 'missing-target'), freshLink);

  const staleTime = new Date(Date.now() - PROJECT_TMP_RETENTION_MS - 60_000);
  lutimesSync(staleLink, staleTime, staleTime);

  pruneStaleProjectTmp({ workingDirectory });

  assert.deepEqual(readdirSync(tmpDir).sort(), ['fresh-alias']);
});

test('pruneStaleProjectTmp does not create .overlord/tmp', () => {
  const workingDirectory = mkdtempSync(path.join(os.tmpdir(), 'ovld-project-no-tmp-'));
  pruneStaleProjectTmp({ workingDirectory });
  assert.equal(readdirSync(workingDirectory).length, 0);
});

test('pruneProjectTmpContents removes every entry regardless of age', () => {
  const workingDirectory = makeProjectDir();
  const tmpDir = ensureProjectTmpDir(workingDirectory);
  writeFileSync(path.join(tmpDir, 'fresh.md'), 'fresh\n');
  mkdirSync(path.join(tmpDir, 'fresh-dir'), { recursive: true });

  const result = pruneProjectTmpContents(workingDirectory);

  assert.equal(result.warned, false);
  assert.equal(result.removedCount, 2);
  assert.equal(result.skippedCount, 0);
  assert.deepEqual(readdirSync(tmpDir), []);
});

test('pruneProjectTmpContents is a no-op when .overlord/tmp does not exist', () => {
  const workingDirectory = makeProjectDir();
  const result = pruneProjectTmpContents(workingDirectory);
  assert.equal(result.warned, false);
  assert.equal(result.removedCount, 0);
});

test('pruneProjectTmpContents warns when there is no .overlord folder', () => {
  const workingDirectory = mkdtempSync(path.join(os.tmpdir(), 'ovld-project-no-overlord-'));
  const result = pruneProjectTmpContents(workingDirectory);
  assert.equal(result.warned, true);
  assert.equal(result.removedCount, 0);
});

test('automatic and explicit pruning preserve ambiguous launch directories', () => {
  const workingDirectory = makeProjectDir();
  const sessionsDir = path.join(
    ensureProjectTmpDir(workingDirectory),
    PROJECT_TMP_SESSIONS_DIRNAME
  );
  const legacy = path.join(sessionsDir, 'objective-coo-1-abcd-req1');
  const unmarked = path.join(sessionsDir, 'objective-coo-1-abcd-req2');
  for (const directory of [legacy, unmarked]) mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(legacy, '.overlord-harness-scratch'), '');
  const old = new Date(Date.now() - PROJECT_TMP_RETENTION_MS - 60_000);
  for (const directory of [legacy, unmarked]) {
    const file = path.join(directory, 'scratch.txt');
    writeFileSync(file, 'x\n');
    utimesSync(file, old, old);
    utimesSync(directory, old, old);
  }
  pruneStaleProjectTmp({ workingDirectory });
  assert.equal(pruneProjectTmpContents(workingDirectory).skippedCount, 2);
  for (const directory of [legacy, unmarked]) {
    assert.ok(existsSync(path.join(directory, 'scratch.txt')));
  }
});

test('briefing cleanup leaves the launch script available', () => {
  const workingDirectory = makeProjectDir();
  const tmpDir = ensureProjectTmpDir(workingDirectory);
  const briefing = path.join(tmpDir, 'objective-coo-1-abcd.md');
  writeFileSync(briefing, 'brief\n');
  const launchScript = path.join(tmpDir, 'launch-coo-1-req1.sh');
  writeFileSync(launchScript, '#!/bin/sh\n');

  removeLaunchBriefing(workingDirectory, launchScript);
  removeLaunchBriefing(workingDirectory, briefing);
  assert.equal(existsSync(briefing), false);
  assert.equal(existsSync(launchScript), true);
});

test('ordinary prune keeps launch roots and the top-level --force flag removes them', async () => {
  const workingDirectory = makeProjectDir();
  const tmpDir = ensureProjectTmpDir(workingDirectory);
  const sessionsDir = path.join(tmpDir, PROJECT_TMP_SESSIONS_DIRNAME);
  mkdirSync(path.join(sessionsDir, 'objective-coo-1-abcd-req1'), { recursive: true });
  mkdirSync(path.join(sessionsDir, 'objective-coo-2-efgh-req2'), { recursive: true });
  writeFileSync(path.join(tmpDir, 'stray.md'), 'x\n');
  const kept = pruneProjectTmpContents(workingDirectory);
  assert.equal(kept.skippedCount, 2);
  assert.ok(!existsSync(path.join(tmpDir, 'stray.md')));

  const previousDirectory = process.cwd();
  process.chdir(workingDirectory);
  try {
    await runCli({ primaryCommand: 'ovld', argv: ['prune', '--force', '--json'] });
  } finally {
    process.chdir(previousDirectory);
  }
  assert.deepEqual(readdirSync(tmpDir), []);
});

test('prune keeps legacy aliases for the session and shared harness roots', () => {
  const workingDirectory = makeProjectDir();
  const tmpDir = ensureProjectTmpDir(workingDirectory);
  const backingDirectory = path.join(workingDirectory, 'scratch');
  mkdirSync(backingDirectory);
  const file = path.join(backingDirectory, 'keep');
  writeFileSync(file, 'data');
  symlinkSync(backingDirectory, path.join(tmpDir, PROJECT_TMP_SESSIONS_DIRNAME));
  symlinkSync(backingDirectory, path.join(tmpDir, PROJECT_TMP_HARNESS_DIRNAME));

  const result = pruneProjectTmpContents(workingDirectory);
  assert.equal(result.skippedCount, 1);
  assert.equal(result.keptSharedHarness, true);
  assert.equal(readdirSync(tmpDir).length, 2);

  pruneProjectTmpContents(workingDirectory, { force: true });
  assert.deepEqual(readdirSync(tmpDir), []);
  assert.ok(existsSync(file));
});

test('claudeCodeTmpDir points at the checkout harness root when the socket path fits', () => {
  assert.equal(
    claudeCodeTmpDir('/Users/you/src/overlord'),
    '/Users/you/src/overlord/.overlord/tmp/harness'
  );
  // `<dir>/cc-socks/<pid>.sock` must stay under the 104-byte Unix socket limit.
  const deep = `/Users/you/${'nested/'.repeat(10)}overlord`;
  assert.equal(claudeCodeTmpDir(deep), null);
});

test('ensureHarnessTmpDir creates a private harness root', () => {
  const workingDirectory = makeProjectDir();
  ensureHarnessTmpDir(workingDirectory);
  const harnessDir = projectHarnessTmpDir(workingDirectory);
  if (claudeCodeTmpDir(workingDirectory) === null) {
    assert.equal(existsSync(harnessDir), false);
    return;
  }
  assert.equal(statSync(harnessDir).mode & 0o777, 0o700);
});

test('automatic and explicit pruning keep shared harness files unless forced', () => {
  const workingDirectory = makeProjectDir();
  const tmpDir = ensureProjectTmpDir(workingDirectory);
  const sessionDir = path.join(tmpDir, PROJECT_TMP_HARNESS_DIRNAME, 'claude-501', 'proj', 'sess');
  mkdirSync(sessionDir, { recursive: true });
  const staleFile = path.join(sessionDir, 'stale.output');
  writeFileSync(staleFile, 'x\n');
  writeFileSync(path.join(sessionDir, 'fresh.output'), 'x\n');
  const staleTime = new Date(Date.now() - PROJECT_TMP_RETENTION_MS - 60_000);
  utimesSync(staleFile, staleTime, staleTime);

  pruneStaleProjectTmp({ workingDirectory });
  assert.equal(pruneProjectTmpContents(workingDirectory).keptSharedHarness, true);
  assert.deepEqual(readdirSync(sessionDir).sort(), ['fresh.output', 'stale.output']);

  pruneProjectTmpContents(workingDirectory, { force: true });
  assert.deepEqual(readdirSync(tmpDir), []);
});

test('sessionScratchName is keyed to objective and execution request', () => {
  assert.equal(
    sessionScratchName({
      missionDisplayId: 'coo:1',
      objectiveDisplayId: 'coo:1.ab_cd',
      executionRequestId: 'req/1'
    }),
    'objective-coo-1-ab_cd-req-1'
  );
  assert.equal(
    sessionScratchName({ missionDisplayId: 'coo:1', executionRequestId: 'r' }),
    'mission-coo-1-r'
  );
});
