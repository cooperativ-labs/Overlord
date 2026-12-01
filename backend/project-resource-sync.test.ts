import {
  PROJECT_RESOURCE_READ_CAPABILITY,
  PROJECT_RESOURCE_SYNC_CAPABILITY,
  PROJECT_RESOURCE_WRITE_CAPABILITY,
  type ProjectResourceReadCatalog,
  type ProjectResourceWriteReceipt,
  type ProjectResourceWriteRequest,
  type ProjectResourceWriteResult,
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

// Fetch, pull and push through the backend route and the runner queue (ADR 0118), on
// disposable repositories with a file:// remote. Covers capability gating, lost
// responses resolved by receipt, replay, the per-checkout lock and the agent-path guard.
const { db, tempDir } = await createIntegrationTestDb('ovld-project-sync-');
const { app } = await import('./app.ts');
const { buildWebappServiceContext } = await import('./db.ts');
const { createMission, createProject, createProjectResource, createUserToken, updateObjective } =
  await import('./repository.ts');
const ctx = buildWebappServiceContext();
const writeOnly = {
  [PROJECT_RESOURCE_READ_CAPABILITY]: true,
  [PROJECT_RESOURCE_WRITE_CAPABILITY]: true
};
const syncCapable = { ...writeOnly, [PROJECT_RESOURCE_SYNC_CAPABILITY]: true };
const runner = { runnerInstanceId: 'project-sync-native', capabilities: syncCapable };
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

test('fetch, pull and push run only on a sync-capable owner runner and recover lost responses by receipt', async t => {
  const remote = path.join(tempDir, 'remote.git');
  const repo = path.join(tempDir, 'repo');
  const mate = path.join(tempDir, 'mate');
  mkdirSync(remote);
  git(remote, ['init', '-q', '--bare', '-b', 'main']);
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  commitFile(repo, 'a.txt', 'a\n', 'base');
  commitFile(repo, 'b.txt', 'b\n', 'base b');
  git(repo, ['remote', 'add', 'origin', remote]);
  git(repo, ['push', '-q', '-u', 'origin', 'main']);
  git(tempDir, ['clone', '-q', remote, mate]);

  const project = await createProject({ name: 'Project sync workspace' });
  const resource = await createProjectResource(project.id, {
    resourceKey: 'repo',
    directoryPath: repo
  });
  const ownerTargetId = resource.sources[0]!.executionTargetId!;
  await recordRunnerHeartbeat({
    ctx,
    executionTargetId: ownerTargetId,
    runnerInstanceId: 'write-only-runner',
    capabilities: writeOnly,
    relation: 'native'
  });

  const { secret } = await createUserToken({ label: 'Project resource sync test' });
  const server = await listenForTest(app);
  t.after(server.close);
  const headers = { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' };
  const base = `${server.baseUrl}/api/projects/${project.id}`;
  const catalog = async () =>
    (await (
      await fetch(`${base}/resource-reads`, { headers })
    ).json()) as ProjectResourceReadCatalog;
  const post = (body: unknown, signal?: AbortSignal) =>
    fetch(`${base}/resource-writes`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      ...(signal ? { signal } : {})
    });
  const receipt = async (operationId: string) => {
    const response = await fetch(`${base}/resource-writes/${operationId}`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return (await response.json()) as ProjectResourceWriteReceipt;
  };
  const queuedCount = () =>
    (
      db
        .prepare('SELECT count(*) AS total FROM execution_requests WHERE project_id = ?')
        .get(project.id) as { total: number }
    ).total;

  let entry = (await catalog()).find(item => item.resourceKey === 'repo')!;
  assert.equal(entry.sources[0]!.supportsWrites, true);
  assert.equal(entry.sources[0]!.supportsSync, false);
  const binding = {
    resourceKey: 'repo',
    executionTargetId: entry.sources[0]!.executionTargetId,
    sourceId: entry.sources[0]!.sourceId,
    sourceRevision: entry.sources[0]!.sourceRevision
  };
  const fetchWrite = (operationId: string): ProjectResourceWriteRequest => ({
    ...binding,
    operation: 'fetch',
    operationId
  });

  // A write-capable runner without sync: answered `unsupported`, never queued.
  const old = (await (
    await post(fetchWrite('fetch-old-runner'))
  ).json()) as ProjectResourceWriteResult;
  assert.equal(old.outcome, 'unsupported');
  assert.equal(queuedCount(), 0);
  // Push shape rules are checked before anything is queued.
  assert.equal(
    (
      await post({
        ...binding,
        operation: 'push',
        operationId: 'push-bad-ref',
        expectedHead: 'a'.repeat(40),
        branch: 'main',
        remote: 'origin',
        remoteRef: 'refs/tags/v1',
        expectedRemoteHead: 'b'.repeat(40)
      })
    ).status,
    400
  );

  await recordRunnerHeartbeat({
    ctx,
    executionTargetId: ownerTargetId,
    ...runner,
    relation: 'native'
  });
  entry = (await catalog()).find(item => item.resourceKey === 'repo')!;
  assert.equal(entry.sources[0]!.supportsSync, true);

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

  async function claimAndRun() {
    // A write-capable runner that does not advertise sync never claims a sync write.
    assert.equal(
      await claimNextExecutionRequest({
        ctx,
        projectId: project.id,
        runner: {
          runnerInstanceId: 'write-only-runner',
          capabilities: writeOnly,
          relation: 'native'
        }
      }),
      null
    );
    const response = await fetch(`${server.baseUrl}/api/runner/claim`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ projectId: project.id, ...runner })
    });
    assert.equal(response.status, 200);
    const request = ((await response.json()) as RunnerClaimResponse).request!;
    const mutation = parseLocalTargetMutation(request.metadata)!;
    assert.equal(mutation.capability, 'writeProjectResource');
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
    await claimAndRun();
    return (await (await response).json()) as ProjectResourceWriteResult;
  }

  // Fetch brings in a teammate's commit.
  const mateHead = commitFile(mate, 'b.txt', 'b mate\n', 'mate');
  git(mate, ['push', '-q']);
  const fetched = await run(fetchWrite('fetch-1-xyz'));
  assert.equal(fetched.outcome, 'ok', fetched.message ?? '');
  assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/main']), mateHead);

  // Pull stops before touching a file an active agent session on this resource is editing.
  const mission = await createMission({ projectId: project.id, firstObjective: 'Edit b' });
  const objective = mission.objectives[0]!;
  await updateObjective(objective.id, { state: 'executing' });
  const sessionId = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO agent_sessions
       (id, workspace_id, project_id, mission_id, objective_id, session_key_hash,
        session_key_prefix, agent_identifier, connection_method, phase, delivery_state,
        started_at, last_heartbeat_at, created_at, updated_at, revision, metadata_json)
     VALUES (?, ?, ?, ?, ?, 'hash', 'sess_', 'claude', 'cli', 'execute', 'not_delivered',
             ?, ?, ?, ?, 1, '{}')`
  ).run(sessionId, mission.workspaceId, project.id, mission.id, objective.id, now, now, now, now);
  db.prepare(
    `INSERT INTO changed_files
       (id, workspace_id, project_id, mission_id, objective_id, session_id, resource_id,
        file_path, source, first_observed_at, last_observed_at, created_at, updated_at, revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'b.txt', 'declared_edit', ?, ?, ?, ?, 1)`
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
  const head = git(repo, ['rev-parse', 'HEAD']);
  const pull = (operationId: string): ProjectResourceWriteRequest => ({
    ...binding,
    operation: 'pull',
    operationId,
    mode: 'merge',
    branch: 'main',
    expectedHead: head,
    expectedUpstreamHead: mateHead
  });
  const guarded = await run(pull('pull-guarded-1'));
  assert.equal(guarded.outcome, 'rejected');
  assert.match(guarded.message ?? '', /agent is editing: b\.txt/);
  assert.equal(git(repo, ['rev-parse', 'HEAD']), head);

  // Once that session ends, the same pull (new operation) fast-forwards.
  db.prepare('UPDATE agent_sessions SET ended_at = ? WHERE id = ?').run(now, sessionId);
  const pulled = await run(pull('pull-ok-1'));
  assert.equal(pulled.outcome, 'ok', pulled.message ?? '');
  assert.equal(git(repo, ['rev-parse', 'HEAD']), mateHead);

  // Push: the response is lost after submission. The receipt resolves the outcome and a
  // replay returns the stored result without pushing again.
  const local = commitFile(repo, 'a.txt', 'a local\n', 'local');
  const push: ProjectResourceWriteRequest = {
    ...binding,
    operation: 'push',
    operationId: 'push-lost-1',
    branch: 'main',
    expectedHead: local,
    remote: 'origin',
    remoteRef: 'refs/heads/main',
    expectedRemoteHead: mateHead
  };
  assert.equal((await receipt('push-lost-1')).state, 'not_found');
  const lost = new AbortController();
  const inFlight = post(push, lost.signal).catch(error => error as Error);
  await waitQueued();
  const pending = await receipt('push-lost-1');
  assert.equal(pending.state, 'pending');
  assert.equal(pending.operation, 'push');
  // Another write on the same checkout is refused while this one is outstanding.
  const busy = (await (
    await post(fetchWrite('fetch-while-busy'))
  ).json()) as ProjectResourceWriteResult;
  assert.equal(busy.outcome, 'rejected');
  assert.match(busy.message ?? '', /still running/);
  lost.abort();
  assert.ok((await inFlight) instanceof Error);
  await claimAndRun();
  assert.equal(git(remote, ['rev-parse', 'refs/heads/main']), local);
  const resolved = await receipt('push-lost-1');
  assert.equal(resolved.state, 'completed');
  assert.equal(resolved.result?.outcome, 'ok');
  assert.equal(resolved.result?.operationId, 'push-lost-1');
  const before = queuedCount();
  const replay = (await (await post(push)).json()) as ProjectResourceWriteResult;
  assert.equal(replay.outcome, 'ok');
  assert.equal(queuedCount(), before);
  assert.equal(git(remote, ['rev-parse', 'refs/heads/main']), local);

  // A queued write nobody claims before its deadline can never run: its receipt says so.
  const expired = post(fetchWrite('fetch-expired-1')).catch(error => error as Error);
  await waitQueued();
  db.prepare(
    `UPDATE execution_requests SET created_at = ? WHERE project_id = ? AND status = 'queued'`
  ).run(new Date(Date.now() - 5 * 60_000).toISOString(), project.id);
  assert.equal((await receipt('fetch-expired-1')).state, 'not_run');
  assert.equal(
    await claimNextExecutionRequest({
      ctx,
      projectId: project.id,
      runner: { ...runner, relation: 'native' }
    }),
    null
  );
  db.prepare(
    `UPDATE execution_requests SET status = 'cancelled' WHERE project_id = ? AND status = 'queued'`
  ).run(project.id);
  await expired;

  // Receipts are private to the caller: another member's operation ID is not found.
  db.prepare(
    `UPDATE execution_requests SET idempotency_key = replace(idempotency_key, ?, 'someone-else')
      WHERE idempotency_key LIKE ?`
  ).run(ctx.actorWorkspaceUserId, '%push-lost-1');
  assert.equal((await receipt('push-lost-1')).state, 'not_found');
});
