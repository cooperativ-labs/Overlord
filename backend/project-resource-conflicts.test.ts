import {
  PROJECT_RESOURCE_BRANCH_CAPABILITY,
  PROJECT_RESOURCE_CONFLICT_CAPABILITY,
  PROJECT_RESOURCE_READ_CAPABILITY,
  PROJECT_RESOURCE_SYNC_CAPABILITY,
  PROJECT_RESOURCE_WRITE_CAPABILITY,
  type ProjectResourceReadCatalog,
  type ProjectResourceReadResult,
  type ProjectResourceWriteRequest,
  type ProjectResourceWriteResult,
  type RepositoryChangeAttributionData,
  type RepositoryConflictStateData,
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

// Merge-conflict writes and mission attribution through the backend route and
// the runner queue (ADR 0120), on a disposable repository. Covers capability
// gating, claim filtering, the active-agent guard and the records the backend
// attaches for attribution.
const { db, tempDir } = await createIntegrationTestDb('ovld-project-conflicts-');
const { app } = await import('./app.ts');
const { buildWebappServiceContext } = await import('./db.ts');
const { createMission, createProject, createProjectResource, createUserToken, updateObjective } =
  await import('./repository.ts');
const ctx = buildWebappServiceContext();
const branchOnly = {
  [PROJECT_RESOURCE_READ_CAPABILITY]: true,
  [PROJECT_RESOURCE_WRITE_CAPABILITY]: true,
  [PROJECT_RESOURCE_SYNC_CAPABILITY]: true,
  [PROJECT_RESOURCE_BRANCH_CAPABILITY]: true
};
const conflictCapable = { ...branchOnly, [PROJECT_RESOURCE_CONFLICT_CAPABILITY]: true };
const runner = { runnerInstanceId: 'project-conflict-native', capabilities: conflictCapable };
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
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function commitFile(cwd: string, file: string, content: string, message: string) {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, ['add', '--', file]);
  git(cwd, ['commit', '-qm', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

test('conflict writes run only on a conflict-capable runner, and attribution uses Overlord records', async t => {
  const repo = path.join(tempDir, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  commitFile(repo, 'a.txt', 'base\n', 'base');
  // A branch Overlord prepared for the objective (creation reflog), with one commit.
  git(repo, ['checkout', '-q', '-b', 'ovld/topic']);
  const missionCommit = commitFile(repo, 'a.txt', 'topic side\n', 'topic change');
  git(repo, ['checkout', '-q', 'main']);
  const head = commitFile(repo, 'a.txt', 'main side\n', 'main change');
  assert.throws(() => git(repo, ['merge', '--no-edit', 'ovld/topic']));

  const project = await createProject({ name: 'Project conflict workspace' });
  const resource = await createProjectResource(project.id, {
    resourceKey: 'repo',
    directoryPath: repo
  });
  const ownerTargetId = resource.sources[0]!.executionTargetId!;
  await recordRunnerHeartbeat({
    ctx,
    executionTargetId: ownerTargetId,
    runnerInstanceId: 'branch-only-runner',
    capabilities: branchOnly,
    relation: 'native'
  });

  const { secret } = await createUserToken({ label: 'Project resource conflict test' });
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
  assert.equal(entry.sources[0]!.supportsBranches, true);
  assert.equal(entry.sources[0]!.supportsConflicts, false);
  const binding = {
    resourceKey: 'repo',
    executionTargetId: entry.sources[0]!.executionTargetId,
    sourceId: entry.sources[0]!.sourceId,
    sourceRevision: entry.sources[0]!.sourceRevision
  };
  const abort = (operationId: string): ProjectResourceWriteRequest => ({
    ...binding,
    operation: 'conflict_abort',
    operationId,
    expectedOperation: 'merge',
    expectedHead: head
  });

  // A runner without conflict support: answered `unsupported`, never queued.
  const old = (await (await post(abort('abort-old-runner'))).json()) as ProjectResourceWriteResult;
  assert.equal(old.outcome, 'unsupported');
  assert.equal(queuedCount(), 0);
  // Shape rules are checked before anything is queued.
  for (const body of [
    { ...abort('abort-bad-head'), expectedHead: 'HEAD'.padEnd(40, 'x') },
    {
      ...binding,
      operation: 'conflict_resolve',
      operationId: 'resolve-bad-path',
      expectedHead: head,
      entries: [{ path: '../a.txt', originalPath: null, index: 'U', worktree: 'U' }]
    },
    {
      ...binding,
      operation: 'conflict_resolve',
      operationId: 'resolve-untracked',
      expectedHead: head,
      entries: [{ path: 'a.txt', originalPath: null, index: '?', worktree: '?' }]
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
  assert.equal(entry.sources[0]!.supportsConflicts, true);

  async function waitQueued() {
    const queued = db.prepare(
      "SELECT id FROM execution_requests WHERE project_id = ? AND status = 'queued'"
    );
    const deadline = Date.now() + 3000;
    while (!queued.get(project.id)) {
      assert.ok(Date.now() < deadline, 'expected a queued resource job');
      await setTimeout(10);
    }
  }

  async function claimAndRun(capability = 'writeProjectResource') {
    // A runner that does not advertise conflict changes never claims one.
    if (capability === 'writeProjectResource') {
      assert.equal(
        await claimNextExecutionRequest({
          ctx,
          projectId: project.id,
          runner: {
            runnerInstanceId: 'branch-only-runner',
            capabilities: branchOnly,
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

  async function read(body: Record<string, unknown>) {
    const response = fetch(`${projectBase}/resource-reads`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...binding, ...body })
    });
    await waitQueued();
    const mutation = await claimAndRun('readProjectResource');
    return {
      result: (await (await response).json()) as ProjectResourceReadResult,
      input: mutation.input
    };
  }

  const conflict = await read({ operation: 'conflict_state' });
  assert.equal(conflict.result.outcome, 'ok', conflict.result.message ?? '');
  const conflictData = conflict.result.data as unknown as RepositoryConflictStateData;
  assert.equal(conflictData.operation, 'merge');
  assert.equal(conflictData.incoming?.label, 'ovld/topic');
  assert.deepEqual(
    conflictData.conflicted.map(item => [item.path, item.markers]),
    [['a.txt', true]]
  );

  // The objective's change ledger and its prepared branch, as Overlord records them.
  const mission = await createMission({ projectId: project.id, firstObjective: 'Edit a' });
  const objective = mission.objectives[0]!;
  await updateObjective(objective.id, { state: 'executing' });
  const now = new Date(Date.now() + 1000).toISOString();
  db.prepare(`UPDATE objectives SET branch = 'ovld/topic', created_at = ? WHERE id = ?`).run(
    '2000-01-01T00:00:00.000Z',
    objective.id
  );
  const sessionId = randomUUID();
  db.prepare(
    `INSERT INTO agent_sessions
       (id, session_key_prefix, workspace_id, project_id, mission_id, objective_id,
        session_key_hash, agent_identifier, connection_method, phase, delivery_state,
        started_at, last_heartbeat_at, created_at, updated_at, revision, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, 'hash', 'claude', 'cli', 'execute', 'not_delivered',
             ?, ?, ?, ?, 1, '{}')`
  ).run(
    sessionId,
    `sess_${sessionId.slice(0, 8)}`,
    mission.workspaceId,
    project.id,
    mission.id,
    objective.id,
    now,
    now,
    now,
    now
  );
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
    sessionId,
    resource.id,
    now,
    now,
    now,
    now
  );
  const ownerId = `${mission.displayId}.${objective.displayKey}`;

  assert.equal(
    (
      await fetch(`${projectBase}/resource-reads`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          ...binding,
          operation: 'change_attribution',
          paths: ['../a.txt'],
          commits: []
        })
      })
    ).status,
    400
  );
  const attributed = await read({
    operation: 'change_attribution',
    paths: ['a.txt'],
    commits: [missionCommit, head]
  });
  assert.equal(attributed.result.outcome, 'ok', attributed.result.message ?? '');
  const candidates = attributed.input.attribution as {
    ledger: Array<{ path: string; workingDirectory: string | null }>;
    branches: Array<{ branch: string }>;
  };
  assert.deepEqual(
    candidates.ledger.map(item => [item.path, item.workingDirectory]),
    [['a.txt', null]]
  );
  assert.deepEqual(
    candidates.branches.map(item => item.branch),
    ['ovld/topic']
  );
  const attribution = attributed.result.data as unknown as RepositoryChangeAttributionData;
  assert.deepEqual(
    attribution.files.map(item => [item.path, item.owners[0]!.objectiveDisplayId]),
    [['a.txt', ownerId]]
  );
  assert.deepEqual(
    attribution.commits.map(item => [item.sha, item.owners[0]!.evidence]),
    [[missionCommit, 'mission_branch']]
  );

  // While that session is active (attached by hand, so taken to use this
  // checkout), abort is refused and names it.
  const guarded = await run(abort('abort-guarded-1'));
  assert.equal(guarded.result.outcome, 'rejected');
  assert.ok(guarded.result.message?.includes(ownerId), guarded.result.message ?? '');
  assert.deepEqual(guarded.input.agentWorktrees, [{ path: null, branch: null, owner: ownerId }]);
  db.prepare('UPDATE agent_sessions SET ended_at = ? WHERE id = ?').run(now, sessionId);

  writeFileSync(path.join(repo, 'a.txt'), 'resolved\n');
  const resolved = await run({
    ...binding,
    operation: 'conflict_resolve',
    operationId: 'resolve-a-1',
    expectedHead: head,
    entries: [{ path: 'a.txt', originalPath: null, index: 'U', worktree: 'U' }]
  });
  assert.equal(resolved.result.outcome, 'ok', resolved.result.message ?? '');
  const continued = await run({
    ...binding,
    operation: 'conflict_continue',
    operationId: 'continue-merge-1',
    expectedOperation: 'merge',
    expectedHead: head
  });
  assert.equal(continued.result.outcome, 'ok', continued.result.message ?? '');
  assert.ok(continued.result.commit);
  assert.equal(git(repo, ['rev-parse', 'HEAD^2']), missionCommit);
});
