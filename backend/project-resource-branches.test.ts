import {
  PROJECT_RESOURCE_BRANCH_CAPABILITY,
  PROJECT_RESOURCE_READ_CAPABILITY,
  PROJECT_RESOURCE_SYNC_CAPABILITY,
  PROJECT_RESOURCE_WRITE_CAPABILITY,
  type ProjectResourceReadCatalog,
  type ProjectResourceReadResult,
  type ProjectResourceWriteRequest,
  type ProjectResourceWriteResult,
  type RepositoryPublishReviewData,
  type RunnerClaimResponse
} from '@overlord/contract';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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

// Branch and worktree changes through the backend route and the runner queue (ADR
// 0119), on disposable repositories with a file:// remote. Covers capability
// gating, claim filtering, publish and the active-agent worktree guard.
const { db, tempDir } = await createIntegrationTestDb('ovld-project-branches-');
const { app } = await import('./app.ts');
const { buildWebappServiceContext } = await import('./db.ts');
const { createMission, createProject, createProjectResource, createUserToken, updateObjective } =
  await import('./repository.ts');
const ctx = buildWebappServiceContext();
const syncOnly = {
  [PROJECT_RESOURCE_READ_CAPABILITY]: true,
  [PROJECT_RESOURCE_WRITE_CAPABILITY]: true,
  [PROJECT_RESOURCE_SYNC_CAPABILITY]: true
};
const branchCapable = { ...syncOnly, [PROJECT_RESOURCE_BRANCH_CAPABILITY]: true };
const runner = { runnerInstanceId: 'project-branch-native', capabilities: branchCapable };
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

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function commitFile(cwd: string, file: string, content: string, message: string) {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, ['add', '--', file]);
  git(cwd, ['commit', '-qm', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

test('branch and worktree changes run only on a branch-capable owner runner and never move an agent', async t => {
  const remote = path.join(tempDir, 'remote.git');
  const repo = path.join(tempDir, 'repo');
  mkdirSync(remote);
  git(remote, ['init', '-q', '--bare', '-b', 'main']);
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  const base = commitFile(repo, 'a.txt', 'a\n', 'base');
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);

  const project = await createProject({ name: 'Project branch workspace' });
  const resource = await createProjectResource(project.id, {
    resourceKey: 'repo',
    directoryPath: repo
  });
  const ownerTargetId = resource.sources[0]!.executionTargetId!;
  await recordRunnerHeartbeat({
    ctx,
    executionTargetId: ownerTargetId,
    runnerInstanceId: 'sync-only-runner',
    capabilities: syncOnly,
    relation: 'native'
  });

  const { secret } = await createUserToken({ label: 'Project resource branch test' });
  const server = await listenForTest(app);
  t.after(server.close);
  const headers = { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' };
  const projectBase = `${server.baseUrl}/api/projects/${project.id}`;
  const catalog = async () =>
    (await (
      await fetch(`${projectBase}/resource-reads`, { headers })
    ).json()) as ProjectResourceReadCatalog;
  const post = (body: unknown) =>
    fetch(`${projectBase}/resource-writes`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
  const queuedCount = () =>
    (
      db
        .prepare('SELECT count(*) AS total FROM execution_requests WHERE project_id = ?')
        .get(project.id) as { total: number }
    ).total;

  let entry = (await catalog()).find(item => item.resourceKey === 'repo')!;
  assert.equal(entry.sources[0]!.supportsSync, true);
  assert.equal(entry.sources[0]!.supportsBranches, false);
  const binding = {
    resourceKey: 'repo',
    executionTargetId: entry.sources[0]!.executionTargetId,
    sourceId: entry.sources[0]!.sourceId,
    sourceRevision: entry.sources[0]!.sourceRevision
  };
  const create = (operationId: string, name: string): ProjectResourceWriteRequest => ({
    ...binding,
    operation: 'branch_create',
    operationId,
    name,
    startPoint: base
  });

  // A runner without branch support: answered `unsupported`, never queued.
  const old = (await (
    await post(create('create-old-runner', 'feature'))
  ).json()) as ProjectResourceWriteResult;
  assert.equal(old.outcome, 'unsupported');
  assert.equal(queuedCount(), 0);
  // Shape rules are checked before anything is queued.
  for (const body of [
    { ...create('create-bad-name', '-x') },
    { ...create('create-bad-start', 'ok'), startPoint: 'HEAD~1'.padEnd(40, 'x') },
    {
      ...binding,
      operation: 'worktree_create',
      operationId: 'worktree-no-start',
      name: 'spike',
      branch: 'spike',
      newBranch: true
    },
    {
      ...binding,
      operation: 'worktree_create',
      operationId: 'worktree-bad-folder',
      name: '../escape',
      branch: 'main'
    }
  ]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(queuedCount(), 0);

  await recordRunnerHeartbeat({
    ctx,
    executionTargetId: ownerTargetId,
    ...runner,
    relation: 'native'
  });
  entry = (await catalog()).find(item => item.resourceKey === 'repo')!;
  assert.equal(entry.sources[0]!.supportsBranches, true);

  async function waitQueued() {
    const queued = db.prepare(
      "SELECT id FROM execution_requests WHERE project_id = ? AND status = 'queued'"
    );
    const deadline = Date.now() + 3000;
    while (!queued.get(project.id)) {
      assert.ok(Date.now() < deadline, 'expected a queued resource write');
      await setTimeout(10);
    }
  }

  async function claimAndRun(capability = 'writeProjectResource') {
    // A sync-capable runner that does not advertise branch changes never claims one.
    if (capability === 'writeProjectResource') {
      assert.equal(
        await claimNextExecutionRequest({
          ctx,
          projectId: project.id,
          runner: {
            runnerInstanceId: 'sync-only-runner',
            capabilities: syncOnly,
            relation: 'native'
          }
        }),
        null
      );
    }
    const response = await fetch(`${server.baseUrl}/api/runner/claim`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ projectId: project.id, ...runner })
    });
    assert.equal(response.status, 200);
    const request = ((await response.json()) as RunnerClaimResponse).request!;
    const mutation = parseLocalTargetMutation(request.metadata)!;
    assert.equal(mutation.capability, capability);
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
    return mutation;
  }

  async function run(body: ProjectResourceWriteRequest) {
    const response = post(body);
    await waitQueued();
    const mutation = await claimAndRun();
    return {
      result: (await (await response).json()) as ProjectResourceWriteResult,
      input: mutation.input
    };
  }

  const created = await run(create('create-feature-1', 'feature'));
  assert.equal(created.result.outcome, 'ok', created.result.message ?? '');
  assert.equal(git(repo, ['rev-parse', 'refs/heads/feature']), base);

  // An agent session the change ledger ties to this resource, with no known
  // directory, is taken to be using the checkout: switching is refused.
  const mission = await createMission({ projectId: project.id, firstObjective: 'Edit a' });
  const objective = mission.objectives[0]!;
  await updateObjective(objective.id, { state: 'executing' });
  const now = new Date().toISOString();
  const insertSession = (id: string) =>
    db
      .prepare(
        `INSERT INTO agent_sessions
           (id, session_key_prefix, workspace_id, project_id, mission_id, objective_id,
            session_key_hash, agent_identifier, connection_method, phase, delivery_state,
            started_at, last_heartbeat_at, created_at, updated_at, revision, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, 'hash', 'claude', 'cli', 'execute', 'not_delivered',
                 ?, ?, ?, ?, 1, '{}')`
      )
      .run(
        id,
        `sess_${id.slice(0, 8)}`,
        mission.workspaceId,
        project.id,
        mission.id,
        objective.id,
        now,
        now,
        now,
        now
      );
  const ledgerSession = randomUUID();
  insertSession(ledgerSession);
  db.prepare(
    `INSERT INTO changed_files
       (id, workspace_id, project_id, mission_id, objective_id, session_id, resource_id,
        file_path, source, first_observed_at, last_observed_at, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'a.txt', 'declared_edit', ?, ?, ?, ?, 1)`
  ).run(
    randomUUID(),
    mission.workspaceId,
    project.id,
    mission.id,
    objective.id,
    ledgerSession,
    resource.id,
    now,
    now,
    now,
    now
  );
  const owner = `${mission.displayId}.${objective.displayKey}`;
  const switchTo = (operationId: string, branch: string): ProjectResourceWriteRequest => ({
    ...binding,
    operation: 'branch_switch',
    operationId,
    branch,
    expectedBranch: 'main',
    expectedHead: base,
    keepChanges: false
  });
  const guarded = await run(switchTo('switch-guarded-1', 'feature'));
  assert.equal(guarded.result.outcome, 'rejected');
  assert.ok(guarded.result.message?.includes(owner), guarded.result.message ?? '');
  assert.deepEqual(guarded.input.agentWorktrees, [{ path: null, branch: null, owner }]);
  assert.equal(git(repo, ['branch', '--show-current']), 'main');
  db.prepare('UPDATE agent_sessions SET ended_at = ? WHERE id = ?').run(now, ledgerSession);

  // A launched session is located by its working directory and branch: its
  // branch cannot be deleted. Its folder lies outside this checkout, so the main
  // checkout stays free to switch.
  const missionTree = path.join(tempDir, 'mission-worktree');
  git(repo, ['branch', 'mission-branch']);
  const launchedSession = randomUUID();
  insertSession(launchedSession);
  db.prepare(
    `INSERT INTO execution_requests
       (id, workspace_id, project_id, mission_id, objective_id, launch_mode, launch_flags_json,
        requested_source, status, execution_target_id, launched_session_id,
        resolved_working_directory, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, ?, 'run', ?, 'manual', 'launched', ?, ?, ?, ?, ?, 1)`
  ).run(
    randomUUID(),
    mission.workspaceId,
    project.id,
    mission.id,
    objective.id,
    JSON.stringify({ branchAutomation: { branchName: 'mission-branch' } }),
    ownerTargetId,
    launchedSession,
    missionTree,
    now,
    now
  );
  const deleteMission = await run({
    ...binding,
    operation: 'branch_delete',
    operationId: 'delete-agent-branch-1',
    branch: 'mission-branch',
    expectedHead: base
  });
  assert.equal(deleteMission.result.outcome, 'rejected');
  assert.ok(deleteMission.result.message?.includes(owner));
  assert.equal(git(repo, ['rev-parse', 'refs/heads/mission-branch']), base);

  // The main checkout is free: the switch goes through.
  const switched = await run(switchTo('switch-ok-1', 'feature'));
  assert.equal(switched.result.outcome, 'ok', switched.result.message ?? '');
  assert.equal(git(repo, ['branch', '--show-current']), 'feature');

  // Publish: review, then push to a new remote branch and set the upstream.
  const tip = commitFile(repo, 'f.txt', 'f\n', 'feature work');
  const reviewResponse = fetch(`${projectBase}/resource-reads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...binding, operation: 'publish_review', branch: 'feature' })
  });
  await waitQueued();
  await claimAndRun('readProjectResource');
  const review = (await (await reviewResponse).json()) as ProjectResourceReadResult;
  assert.equal(review.outcome, 'ok', review.message ?? '');
  const reviewData = review.data as unknown as RepositoryPublishReviewData;
  assert.equal(reviewData.head, tip);
  assert.equal(reviewData.remote, 'origin');
  assert.equal(reviewData.remoteBranchExists, false);
  assert.deepEqual(
    reviewData.commits.map(commit => commit.subject),
    ['feature work']
  );
  const published = await run({
    ...binding,
    operation: 'branch_publish',
    operationId: 'publish-feature-1',
    branch: 'feature',
    expectedHead: tip,
    remote: 'origin'
  });
  assert.equal(published.result.outcome, 'ok', published.result.message ?? '');
  assert.equal(git(remote, ['rev-parse', 'refs/heads/feature']), tip);
  assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'feature@{upstream}']), 'origin/feature');
});

test('publish_review rejects an unsafe branch name before reaching a runner', async t => {
  const project = await createProject({ name: 'Project publish review shape' });
  const repo = path.join(tempDir, 'shape');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  const resource = await createProjectResource(project.id, {
    resourceKey: 'shape',
    directoryPath: repo
  });
  const { secret } = await createUserToken({ label: 'Publish review shape test' });
  const server = await listenForTest(app);
  t.after(server.close);
  const response = await fetch(`${server.baseUrl}/api/projects/${project.id}/resource-reads`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      operation: 'publish_review',
      resourceKey: 'shape',
      sourceId: resource.sources[0]!.id,
      sourceRevision: 1,
      executionTargetId: resource.sources[0]!.executionTargetId,
      branch: '--upload-pack=x'
    })
  });
  assert.equal(response.status, 400);
});
