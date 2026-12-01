import {
  PROJECT_RESOURCE_READ_CAPABILITY,
  PROJECT_RESOURCE_WRITE_CAPABILITY,
  type ProjectResourceReadCatalog,
  type ProjectResourceWriteRequest,
  type ProjectResourceWriteResult,
  type RunnerClaimResponse
} from '@overlord/contract';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { claimNextExecutionRequest } from '../packages/core/service/execution-requests.ts';
import { recordRunnerHeartbeat } from '../packages/core/service/execution-target-runners.ts';
import { executeLocalTargetMutation } from '../packages/core/service/local-target-mutation-runner.ts';
import { parseLocalTargetMutation } from '../packages/core/service/local-target-mutations.ts';

import { listenForTest } from './http/test-app-fixture.ts';
import { createIntegrationTestDb } from './test-helpers.ts';

const { db, tempDir } = await createIntegrationTestDb('ovld-project-writes-');
const { app } = await import('./app.ts');
const { buildWebappServiceContext } = await import('./db.ts');
const { createProject, createProjectResource, createUserToken } = await import('./repository.ts');
const ctx = buildWebappServiceContext();
const readOnly = { [PROJECT_RESOURCE_READ_CAPABILITY]: true };
const capabilities = { ...readOnly, [PROJECT_RESOURCE_WRITE_CAPABILITY]: true };
const runner = { runnerInstanceId: 'project-write-native', capabilities };
const isolatedGit = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.test',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.test',
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1'
};
const savedEnv = Object.fromEntries(Object.keys(isolatedGit).map(key => [key, process.env[key]]));
Object.assign(process.env, isolatedGit);

test.after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test('resource writes need update permission, a read-write resource and a capable owner runner, and replay by operation ID', async t => {
  const repo = path.join(tempDir, 'repo');
  const docs = path.join(tempDir, 'docs');
  for (const dir of [repo, docs]) {
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'file.txt'), 'base\n');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-qm', 'base'], { cwd: dir });
  }
  const project = await createProject({ name: 'Project write workspace' });
  const repoResource = await createProjectResource(project.id, {
    resourceKey: 'repo',
    directoryPath: repo
  });
  await createProjectResource(project.id, {
    resourceKey: 'docs',
    directoryPath: docs,
    isPrimary: false
  });
  const ownerTargetId = repoResource.sources[0]!.executionTargetId!;
  await recordRunnerHeartbeat({
    ctx,
    executionTargetId: ownerTargetId,
    runnerInstanceId: 'read-only-runner',
    capabilities: readOnly,
    relation: 'native'
  });

  const { secret } = await createUserToken({ label: 'Project resource writes test' });
  const server = await listenForTest(app);
  t.after(server.close);
  const headers = { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' };
  const base = `${server.baseUrl}/api/projects/${project.id}`;
  const catalog = async () =>
    (await (
      await fetch(`${base}/resource-reads`, { headers })
    ).json()) as ProjectResourceReadCatalog;
  const post = (body: unknown, requestHeaders: Record<string, string> = headers) =>
    fetch(`${base}/resource-writes`, {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify(body)
    });
  const queuedCount = () =>
    (
      db
        .prepare('SELECT count(*) AS total FROM execution_requests WHERE project_id = ?')
        .get(project.id) as { total: number }
    ).total;

  let listed = await catalog();
  const repoEntry = listed.find(resource => resource.resourceKey === 'repo')!;
  const docsEntry = listed.find(resource => resource.resourceKey === 'docs')!;
  assert.equal(repoEntry.accessMode, 'read_write');
  assert.equal(repoEntry.canWrite, true);
  assert.equal(docsEntry.accessMode, 'read');
  assert.equal(docsEntry.canWrite, false);
  assert.equal(repoEntry.sources[0]!.supportsWrites, false);
  const source = (entry: ProjectResourceReadCatalog[number]) => ({
    resourceKey: entry.resourceKey,
    executionTargetId: entry.sources[0]!.executionTargetId,
    sourceId: entry.sources[0]!.sourceId,
    sourceRevision: entry.sources[0]!.sourceRevision
  });

  writeFileSync(path.join(repo, 'file.txt'), 'changed\n');
  writeFileSync(path.join(repo, 'new.txt'), 'new\n');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const stage = (operationId: string): ProjectResourceWriteRequest => ({
    ...source(repoEntry),
    operation: 'stage',
    operationId,
    expectedHead: head,
    entries: [{ path: 'file.txt', originalPath: null, index: '.', worktree: 'M' }]
  });

  assert.equal((await fetch(`${base}/resource-writes`, { method: 'POST' })).status, 401);
  assert.equal((await post({ ...stage('bad id') })).status, 400);
  assert.equal(
    (
      await post({
        ...stage('discard-unconfirmed'),
        operation: 'discard',
        entries: [{ path: 'new.txt', originalPath: null, index: '?', worktree: '?' }]
      })
    ).status,
    400
  );
  assert.equal(
    (
      await post({
        ...stage('escape-path'),
        entries: [{ path: '../x', originalPath: null, index: '.', worktree: 'M' }]
      })
    ).status,
    400
  );
  assert.equal(
    (
      await post({
        ...stage('changed-revision'),
        sourceRevision: repoEntry.sources[0]!.sourceRevision + 1
      })
    ).status,
    404
  );
  // Read-only resource: forbidden, never queued.
  assert.equal((await post({ ...stage('read-only'), ...source(docsEntry) })).status, 403);
  // A runner without the write capability: answered `unsupported`, never queued.
  const old = (await (await post(stage('old-runner'))).json()) as ProjectResourceWriteResult;
  assert.equal(old.outcome, 'unsupported');
  assert.equal(queuedCount(), 0);

  // A member without project:update sees no write controls and is refused.
  db.prepare(`UPDATE role_assignments SET role_key = 'MEMBER' WHERE workspace_user_id = ?`).run(
    ctx.actorWorkspaceUserId
  );
  assert.equal((await catalog()).find(entry => entry.resourceKey === 'repo')?.canWrite, false);
  assert.equal((await post(stage('member'))).status, 403);
  db.prepare(`UPDATE role_assignments SET role_key = 'ADMIN' WHERE workspace_user_id = ?`).run(
    ctx.actorWorkspaceUserId
  );

  await recordRunnerHeartbeat({
    ctx,
    executionTargetId: ownerTargetId,
    ...runner,
    relation: 'native'
  });
  listed = await catalog();
  assert.equal(
    listed.find(entry => entry.resourceKey === 'repo')!.sources[0]!.supportsWrites,
    true
  );

  async function claimPending(beforeClaim?: () => void) {
    const queued = db.prepare(
      "SELECT id FROM execution_requests WHERE project_id = ? AND status = 'queued'"
    );
    const deadline = Date.now() + 3000;
    while (!queued.get(project.id)) {
      assert.ok(Date.now() < deadline, 'expected a queued resource write');
      await setTimeout(10);
    }
    beforeClaim?.();
    // A runner that does not advertise writes never claims one.
    assert.equal(
      await claimNextExecutionRequest({
        ctx,
        projectId: project.id,
        runner: { runnerInstanceId: 'read-only-runner', capabilities: readOnly, relation: 'native' }
      }),
      null
    );
    const response = await fetch(`${server.baseUrl}/api/runner/claim`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ projectId: project.id, ...runner })
    });
    assert.equal(response.status, 200);
    return ((await response.json()) as RunnerClaimResponse).request;
  }

  async function runWrite(body: ProjectResourceWriteRequest, beforeClaim?: () => void) {
    const response = post(body);
    const request = await claimPending(beforeClaim);
    if (!request) return { response: await response, request: null };
    const mutation = parseLocalTargetMutation(request.metadata);
    assert.equal(mutation?.capability, 'writeProjectResource');
    assert.equal(mutation.input.repoPath, '');
    const result = await executeLocalTargetMutation({
      mutation,
      workingDirectory: request.workingDirectory
    });
    const completed = await fetch(`${server.baseUrl}/api/runner/requests/${request.id}/completed`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mutationResult: result })
    });
    assert.equal(completed.status, 200);
    const dto = await completed.json();
    assert.deepEqual(dto.metadata, {});
    assert.equal(dto.workingDirectory, null);
    return { response: await response, request };
  }

  const staged = await runWrite(stage('stage-file-1'));
  assert.equal(staged.response.status, 200);
  assert.equal(staged.response.headers.get('cache-control'), 'private, no-store');
  const stagedBody = (await staged.response.json()) as ProjectResourceWriteResult;
  assert.equal(stagedBody.outcome, 'ok');
  assert.equal(stagedBody.operationId, 'stage-file-1');
  assert.equal(
    execFileSync('git', ['diff', '--cached', '--name-only'], {
      cwd: repo,
      encoding: 'utf8'
    }).trim(),
    'file.txt'
  );
  const stored = db
    .prepare('SELECT resolved_working_directory FROM execution_requests WHERE id = ?')
    .get(staged.request!.id) as { resolved_working_directory: string | null };
  assert.equal(stored.resolved_working_directory, null);

  // The same operation ID and body replays the stored answer and writes nothing new.
  const before = queuedCount();
  const replay = (await (await post(stage('stage-file-1'))).json()) as ProjectResourceWriteResult;
  assert.equal(replay.outcome, 'ok');
  assert.equal(queuedCount(), before);
  // The same ID for a different change is a conflict.
  assert.equal(
    (
      await post({
        ...stage('stage-file-1'),
        entries: [{ path: 'new.txt', originalPath: null, index: '?', worktree: '?' }]
      })
    ).status,
    409
  );

  // Re-sending the original review after the index changed is refused on the runner.
  const stale = await runWrite(stage('stage-file-2'));
  assert.equal(
    ((await stale.response.json()) as ProjectResourceWriteResult).outcome,
    'precondition_failed'
  );

  const committed = await runWrite({
    ...source(repoEntry),
    operation: 'commit',
    operationId: 'commit-file-1',
    expectedHead: head,
    entries: [{ path: 'file.txt', originalPath: null, index: 'M', worktree: '.' }],
    subject: 'Commit from the Git workspace'
  });
  const commitBody = (await committed.response.json()) as ProjectResourceWriteResult;
  assert.equal(commitBody.outcome, 'ok');
  assert.equal(commitBody.commit?.subject, 'Commit from the Git workspace');
  assert.equal(
    commitBody.commit?.sha,
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  );
  assert.equal(readFileSync(path.join(repo, 'new.txt'), 'utf8'), 'new\n');

  // Losing project:update after queueing fails the claim; nothing is written.
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
  const revoked = await runWrite(
    {
      ...source(repoEntry),
      operation: 'stage',
      operationId: 'stage-new-revoked',
      expectedHead: commitBody.commit!.sha,
      entries: [{ path: 'new.txt', originalPath: null, index: '?', worktree: '?' }]
    },
    () => {
      db.prepare(`UPDATE role_assignments SET role_key = 'MEMBER' WHERE workspace_user_id = ?`).run(
        ctx.actorWorkspaceUserId
      );
    }
  );
  db.prepare(`UPDATE role_assignments SET role_key = 'ADMIN' WHERE workspace_user_id = ?`).run(
    ctx.actorWorkspaceUserId
  );
  assert.equal(revoked.request, null);
  assert.notEqual(((await revoked.response.json()) as ProjectResourceWriteResult).outcome, 'ok');
  assert.equal(
    execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }),
    status
  );
});
