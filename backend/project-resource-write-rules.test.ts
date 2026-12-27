import {
  PROJECT_RESOURCE_BRANCH_CAPABILITY,
  PROJECT_RESOURCE_CONFLICT_CAPABILITY,
  PROJECT_RESOURCE_READ_CAPABILITY,
  PROJECT_RESOURCE_SYNC_CAPABILITY,
  PROJECT_RESOURCE_WRITE_CAPABILITY,
  type ProjectResourceWriteRequest,
  type ProjectResourceWriteResult,
  type RunnerClaimResponse
} from '@overlord/contract';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';

import { recordRunnerHeartbeat } from '../packages/core/service/execution-target-runners.ts';
import { parseLocalTargetMutation } from '../packages/core/service/local-target-mutations.ts';
import {
  PROJECT_RESOURCE_BRANCH_OPERATIONS,
  PROJECT_RESOURCE_CONFLICT_OPERATIONS,
  PROJECT_RESOURCE_SYNC_OPERATIONS
} from '../packages/core/service/project-resource-read-bindings.ts';

import { listenForTest } from './http/test-app-fixture.ts';
import {
  commitFile,
  git,
  isolateGitEnv,
  projectResourceClient
} from './project-resource-test-fixture.ts';
import { createIntegrationTestDb } from './test-helpers.ts';

// The per-operation write rules (refactor review 2026-12-27, F3): which runner
// capabilities each operation needs, whether the caller waits on the network,
// which agent guard the runner receives, and the 400 message for each request
// shape the schema cannot reject.
const { db, tempDir } = await createIntegrationTestDb('ovld-project-write-rules-');
const { app } = await import('./app.ts');
const { buildWebappServiceContext } = await import('./db.ts');
const { createProject, createProjectResource, createUserToken } = await import('./repository.ts');
const { writeOperationRule } = await import('./project-resource-writes.ts');
const ctx = buildWebappServiceContext();
const restoreGitEnv = isolateGitEnv();

type Operation = ProjectResourceWriteRequest['operation'];
type Need = 'sync' | 'branches' | 'conflicts';
type Guard = 'paths' | 'worktrees' | null;

const OPERATIONS = [
  'stage',
  'unstage',
  'discard',
  'commit',
  'fetch',
  'pull',
  'push',
  'branch_create',
  'branch_switch',
  'branch_publish',
  'branch_delete',
  'worktree_create',
  'worktree_prune',
  'conflict_resolve',
  'conflict_abort',
  'conflict_continue'
] as const satisfies readonly Operation[];

/** Today's rules, written out by hand. */
const EXPECTED: Record<Operation, { needs: Need[]; network: boolean; guard: Guard }> = {
  stage: { needs: [], network: false, guard: null },
  unstage: { needs: [], network: false, guard: null },
  discard: { needs: [], network: false, guard: null },
  commit: { needs: [], network: false, guard: null },
  fetch: { needs: ['sync'], network: true, guard: null },
  pull: { needs: ['sync'], network: true, guard: 'paths' },
  push: { needs: ['sync'], network: true, guard: null },
  branch_create: { needs: ['branches'], network: false, guard: null },
  branch_switch: { needs: ['branches'], network: false, guard: 'worktrees' },
  branch_publish: { needs: ['branches', 'sync'], network: true, guard: null },
  branch_delete: { needs: ['branches'], network: false, guard: 'worktrees' },
  worktree_create: { needs: ['branches'], network: false, guard: null },
  worktree_prune: { needs: ['branches'], network: false, guard: 'worktrees' },
  conflict_resolve: { needs: ['conflicts'], network: false, guard: null },
  conflict_abort: { needs: ['conflicts'], network: false, guard: 'worktrees' },
  conflict_continue: { needs: ['conflicts'], network: false, guard: 'worktrees' }
};

const CAPABILITY: Record<Need, string> = {
  sync: PROJECT_RESOURCE_SYNC_CAPABILITY,
  branches: PROJECT_RESOURCE_BRANCH_CAPABILITY,
  conflicts: PROJECT_RESOURCE_CONFLICT_CAPABILITY
};

function rule(operation: Operation) {
  const { needs, network, guard } = writeOperationRule(operation);
  return { needs: [...needs].sort(), network, guard };
}

function sorted(values: Iterable<string>) {
  return [...values].sort();
}

test.after(() => {
  restoreGitEnv();
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

test('each write operation keeps its capability needs, network wait and agent guard', () => {
  for (const operation of OPERATIONS) {
    assert.deepEqual(rule(operation), EXPECTED[operation], operation);
  }
  const where = (predicate: (operation: Operation) => boolean) =>
    sorted(OPERATIONS.filter(predicate));
  // The core arrays also drive the runner claim filter, so they stay authoritative.
  assert.deepEqual(
    where(operation => rule(operation).needs.includes('sync')),
    sorted([...PROJECT_RESOURCE_SYNC_OPERATIONS, 'branch_publish'])
  );
  assert.deepEqual(
    where(operation => rule(operation).needs.includes('branches')),
    sorted(PROJECT_RESOURCE_BRANCH_OPERATIONS)
  );
  assert.deepEqual(
    where(operation => rule(operation).needs.includes('conflicts')),
    sorted(PROJECT_RESOURCE_CONFLICT_OPERATIONS)
  );
  assert.deepEqual(
    where(operation => rule(operation).network),
    sorted([...PROJECT_RESOURCE_SYNC_OPERATIONS, 'branch_publish'])
  );
  assert.deepEqual(
    where(operation => rule(operation).guard === 'paths'),
    ['pull']
  );
  assert.deepEqual(
    where(operation => rule(operation).guard === 'worktrees'),
    sorted([
      'branch_switch',
      'branch_delete',
      'worktree_prune',
      'conflict_abort',
      'conflict_continue'
    ])
  );
});

const HEAD = 'a'.repeat(40);
const NOT_HEX = 'z'.repeat(40);
const SHORT_NOT_HEX = 'zzzzzzz';
const tracked = { path: 'file.txt', originalPath: null, index: '.', worktree: 'M' };
const untracked = { path: 'new.txt', originalPath: null, index: '?', worktree: '?' };
const conflicted = { path: 'file.txt', originalPath: null, index: 'U', worktree: 'U' };

/** A body for each operation that passes every shape rule. */
function validBody(operation: Operation, operationId: string): Record<string, unknown> {
  const common = { operation, operationId };
  switch (operation) {
    case 'stage':
    case 'unstage':
    case 'discard':
      return { ...common, expectedHead: null, entries: [tracked] };
    case 'commit':
      return { ...common, expectedHead: null, entries: [tracked], subject: 'Change the file' };
    case 'fetch':
      return common;
    case 'pull':
      return {
        ...common,
        expectedHead: HEAD,
        branch: 'main',
        mode: 'merge',
        expectedUpstreamHead: HEAD
      };
    case 'push':
      return {
        ...common,
        expectedHead: HEAD,
        branch: 'main',
        remote: 'origin',
        remoteRef: 'refs/heads/main',
        expectedRemoteHead: HEAD
      };
    case 'branch_create':
      return { ...common, name: 'feature', startPoint: HEAD };
    case 'branch_switch':
      return {
        ...common,
        branch: 'feature',
        expectedBranch: 'main',
        expectedHead: HEAD,
        keepChanges: false
      };
    case 'branch_publish':
      return { ...common, branch: 'feature', expectedHead: HEAD, remote: 'origin' };
    case 'branch_delete':
      return { ...common, branch: 'feature', expectedHead: HEAD };
    case 'worktree_create':
      return { ...common, name: 'spike', branch: 'spike', newBranch: true, startPoint: HEAD };
    case 'worktree_prune':
      return { ...common, location: path.join(tempDir, 'spike') };
    case 'conflict_resolve':
      return { ...common, expectedHead: null, entries: [conflicted] };
    case 'conflict_abort':
    case 'conflict_continue':
      return { ...common, expectedOperation: 'merge', expectedHead: null };
  }
}

const MESSAGES = {
  operationId: 'Use an operation ID of 8–128 letters, digits, `.`, `_`, `:` or `-`.',
  branch: 'Use a plain branch name.',
  commit: 'Use a hexadecimal commit ID.',
  remote: 'Use a plain remote name.',
  remoteRef: 'Push only to a `refs/heads/` branch.',
  folder: 'Use a worktree folder name of letters, digits, `.`, `_` and `-`.',
  newBranchStart: 'A new branch needs the commit to start from.',
  startOnlyNew: 'A start commit applies only to a new branch.',
  location: 'Use the worktree location as listed.',
  statusColumns: 'Use the index and worktree status columns from Git status.',
  untrackedShape: 'An untracked entry has the status ?? and no original path.',
  exactPath: 'Use exact resource-relative paths.',
  duplicate: 'Each path may appear once.',
  conflicted: 'Use the conflicted entries from Git status.',
  confirmUntracked: 'Discarding an untracked file deletes it; confirm with confirmUntracked.',
  subject: 'The commit subject must be one non-empty line.'
} as const;

const ENTRY_OPERATIONS = ['stage', 'unstage', 'discard', 'commit', 'conflict_resolve'] as const;
const INVALID_ENTRIES: Array<{ entries: unknown[]; message: string }> = [
  { entries: [{ ...tracked, index: 'X' }], message: MESSAGES.statusColumns },
  { entries: [{ ...untracked, worktree: 'M' }], message: MESSAGES.untrackedShape },
  { entries: [{ ...tracked, path: '../escape.txt' }], message: MESSAGES.exactPath },
  { entries: [tracked, tracked], message: MESSAGES.duplicate }
];

/** One schema-valid body per rule `checkRequest` applies, with the message it answers. */
function invalidCases(): Array<{ name: string; body: Record<string, unknown>; message: string }> {
  let counter = 0;
  const id = () => `invalid-${++counter}`;
  const body = (operation: Operation, patch: Record<string, unknown> = {}) => ({
    ...validBody(operation, id()),
    ...patch
  });
  const cases: Array<{ name: string; body: Record<string, unknown>; message: string }> = [];
  const add = (name: string, value: Record<string, unknown>, message: string) =>
    cases.push({ name, body: value, message });

  // The operation ID is checked first, for every operation.
  for (const operation of OPERATIONS) {
    add(
      `${operation}: operation ID`,
      body(operation, { operationId: 'bad id here' }),
      MESSAGES.operationId
    );
  }
  add(
    'push: operation ID before branch',
    body('push', { operationId: 'bad id here', branch: '-main' }),
    MESSAGES.operationId
  );

  // Entry shape comes first for every operation that names entries.
  for (const operation of ENTRY_OPERATIONS) {
    for (const { entries, message } of INVALID_ENTRIES) {
      add(`${operation}: entries (${message})`, body(operation, { entries }), message);
    }
  }

  add(
    'discard: untracked without confirmation',
    body('discard', { entries: [untracked] }),
    MESSAGES.confirmUntracked
  );
  add(
    'discard: untracked with confirmUntracked false',
    body('discard', { entries: [untracked], confirmUntracked: false }),
    MESSAGES.confirmUntracked
  );
  add(
    'discard: entries before confirmation',
    body('discard', { entries: [untracked, { ...tracked, path: '../escape.txt' }] }),
    MESSAGES.exactPath
  );

  add('commit: multi-line subject', body('commit', { subject: 'one\ntwo' }), MESSAGES.subject);
  add('commit: blank subject', body('commit', { subject: '   ' }), MESSAGES.subject);
  add(
    'commit: entries before subject',
    body('commit', { entries: [tracked, tracked], subject: 'one\ntwo' }),
    MESSAGES.duplicate
  );

  add('pull: branch', body('pull', { branch: '-main' }), MESSAGES.branch);
  add('pull: expectedHead', body('pull', { expectedHead: SHORT_NOT_HEX }), MESSAGES.commit);
  add(
    'pull: expectedUpstreamHead',
    body('pull', { expectedUpstreamHead: NOT_HEX }),
    MESSAGES.commit
  );
  add(
    'pull: branch before expectedHead',
    body('pull', { branch: '-main', expectedHead: SHORT_NOT_HEX }),
    MESSAGES.branch
  );

  add('push: branch', body('push', { branch: '-main' }), MESSAGES.branch);
  add('push: expectedHead', body('push', { expectedHead: NOT_HEX }), MESSAGES.commit);
  add('push: expectedRemoteHead', body('push', { expectedRemoteHead: NOT_HEX }), MESSAGES.commit);
  add('push: remote', body('push', { remote: '-origin' }), MESSAGES.remote);
  add('push: remoteRef', body('push', { remoteRef: 'refs/tags/v1.0.0' }), MESSAGES.remoteRef);
  add(
    'push: branch before remote',
    body('push', { branch: '-main', remote: '-origin' }),
    MESSAGES.branch
  );
  add(
    'push: expectedHead before remote',
    body('push', { expectedHead: NOT_HEX, remote: '-origin' }),
    MESSAGES.commit
  );
  add(
    'push: expectedRemoteHead before remote',
    body('push', { expectedRemoteHead: NOT_HEX, remote: '-origin' }),
    MESSAGES.commit
  );
  add(
    'push: remote before remoteRef',
    body('push', { remote: '-origin', remoteRef: 'refs/tags/v1.0.0' }),
    MESSAGES.remote
  );

  add('branch_create: name', body('branch_create', { name: '-feature' }), MESSAGES.branch);
  add('branch_create: startPoint', body('branch_create', { startPoint: NOT_HEX }), MESSAGES.commit);
  add(
    'branch_create: name before startPoint',
    body('branch_create', { name: '-feature', startPoint: NOT_HEX }),
    MESSAGES.branch
  );

  add('branch_switch: branch', body('branch_switch', { branch: '-feature' }), MESSAGES.branch);
  add(
    'branch_switch: expectedBranch',
    body('branch_switch', { expectedBranch: '-main' }),
    MESSAGES.branch
  );
  add(
    'branch_switch: expectedHead',
    body('branch_switch', { expectedHead: SHORT_NOT_HEX }),
    MESSAGES.commit
  );
  add(
    'branch_switch: expectedBranch before expectedHead',
    body('branch_switch', { expectedBranch: '-main', expectedHead: SHORT_NOT_HEX }),
    MESSAGES.branch
  );

  add('branch_publish: branch', body('branch_publish', { branch: '-feature' }), MESSAGES.branch);
  add(
    'branch_publish: expectedHead',
    body('branch_publish', { expectedHead: NOT_HEX }),
    MESSAGES.commit
  );
  add('branch_publish: remote', body('branch_publish', { remote: '-origin' }), MESSAGES.remote);
  add(
    'branch_publish: branch before expectedHead',
    body('branch_publish', { branch: '-feature', expectedHead: NOT_HEX }),
    MESSAGES.branch
  );
  add(
    'branch_publish: expectedHead before remote',
    body('branch_publish', { expectedHead: NOT_HEX, remote: '-origin' }),
    MESSAGES.commit
  );

  add('branch_delete: branch', body('branch_delete', { branch: '-feature' }), MESSAGES.branch);
  add(
    'branch_delete: expectedHead',
    body('branch_delete', { expectedHead: NOT_HEX }),
    MESSAGES.commit
  );
  add(
    'branch_delete: branch before expectedHead',
    body('branch_delete', { branch: '-feature', expectedHead: NOT_HEX }),
    MESSAGES.branch
  );

  add('worktree_create: folder', body('worktree_create', { name: '../escape' }), MESSAGES.folder);
  add('worktree_create: branch', body('worktree_create', { branch: '-spike' }), MESSAGES.branch);
  add(
    'worktree_create: new branch without a start',
    { ...body('worktree_create'), startPoint: undefined },
    MESSAGES.newBranchStart
  );
  add(
    'worktree_create: new branch with a non-hex start',
    body('worktree_create', { startPoint: NOT_HEX }),
    MESSAGES.newBranchStart
  );
  add(
    'worktree_create: start without a new branch',
    { ...body('worktree_create'), newBranch: undefined },
    MESSAGES.startOnlyNew
  );
  add(
    'worktree_create: start with newBranch false',
    body('worktree_create', { newBranch: false }),
    MESSAGES.startOnlyNew
  );
  add(
    'worktree_create: folder before branch',
    body('worktree_create', { name: '../escape', branch: '-spike' }),
    MESSAGES.folder
  );
  add(
    'worktree_create: branch before start',
    { ...body('worktree_create', { branch: '-spike' }), startPoint: undefined },
    MESSAGES.branch
  );

  add('worktree_prune: newline', body('worktree_prune', { location: 'a\nb' }), MESSAGES.location);
  add('worktree_prune: NUL', body('worktree_prune', { location: 'a\0b' }), MESSAGES.location);

  add(
    'conflict_resolve: renamed entry',
    body('conflict_resolve', {
      entries: [{ path: 'b.txt', originalPath: 'a.txt', index: 'R', worktree: '.' }]
    }),
    MESSAGES.conflicted
  );
  add(
    'conflict_resolve: untracked entry',
    body('conflict_resolve', { entries: [untracked] }),
    MESSAGES.conflicted
  );
  add(
    'conflict_resolve: expectedHead',
    body('conflict_resolve', { expectedHead: SHORT_NOT_HEX }),
    MESSAGES.commit
  );
  add(
    'conflict_resolve: entries before expectedHead',
    body('conflict_resolve', { entries: [untracked], expectedHead: SHORT_NOT_HEX }),
    MESSAGES.conflicted
  );

  for (const operation of ['conflict_abort', 'conflict_continue'] as const) {
    add(
      `${operation}: expectedHead`,
      body(operation, { expectedHead: SHORT_NOT_HEX }),
      MESSAGES.commit
    );
  }
  return cases;
}

async function setUp(name: string) {
  const repo = path.join(tempDir, name);
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  commitFile(repo, 'file.txt', 'base\n', 'base');
  const project = await createProject({ name: `Project write rules ${name}` });
  const resource = await createProjectResource(project.id, {
    resourceKey: 'repo',
    directoryPath: repo
  });
  const ownerTargetId = resource.sources[0]!.executionTargetId!;
  const { secret } = await createUserToken({ label: `Project write rules ${name}` });
  const server = await listenForTest(app);
  const client = projectResourceClient({
    baseUrl: server.baseUrl,
    projectId: project.id,
    secret,
    db
  });
  const entry = (await client.catalog()).find(item => item.resourceKey === 'repo')!;
  const binding = {
    resourceKey: 'repo',
    executionTargetId: entry.sources[0]!.executionTargetId,
    sourceId: entry.sources[0]!.sourceId,
    sourceRevision: entry.sources[0]!.sourceRevision
  };
  return { project, ownerTargetId, server, binding, ...client };
}

test('each request-shape rule answers 400 with its message before anything is queued', async t => {
  const { server, binding, post, queuedCount } = await setUp('shape');
  t.after(server.close);
  const cases = invalidCases();
  for (const { name, body, message } of cases) {
    const response = await post({ ...binding, ...body });
    assert.equal(response.status, 400, name);
    assert.equal(((await response.json()) as { error?: string }).error, message, name);
  }
  assert.equal(queuedCount(), 0);
});

test('each write operation reaches the runner only with every capability it needs', async t => {
  const { project, ownerTargetId, server, binding, headers, post, queuedCount } =
    await setUp('gate');
  t.after(server.close);
  const runnerInstanceId = 'project-write-rules-native';
  const heartbeat = (capabilities: Record<string, boolean>) =>
    recordRunnerHeartbeat({
      ctx,
      executionTargetId: ownerTargetId,
      runnerInstanceId,
      capabilities,
      relation: 'native'
    });
  const capabilitiesFor = (needs: readonly Need[], { write = true } = {}) => ({
    [PROJECT_RESOURCE_READ_CAPABILITY]: true,
    ...(write ? { [PROJECT_RESOURCE_WRITE_CAPABILITY]: true } : {}),
    ...Object.fromEntries(needs.map(need => [CAPABILITY[need], true]))
  });
  let counter = 0;
  const send = async (operation: Operation) =>
    post({ ...binding, ...validBody(operation, `gate-${operation}-${++counter}`) });

  for (const operation of OPERATIONS) {
    const { needs, guard } = EXPECTED[operation];
    // Without write support, or without any one capability it needs: unsupported, never queued.
    const lacking = [
      { label: 'write', capabilities: capabilitiesFor(needs, { write: false }) },
      ...needs.map(missing => ({
        label: missing,
        capabilities: capabilitiesFor(needs.filter(need => need !== missing))
      }))
    ];
    for (const { label, capabilities } of lacking) {
      await heartbeat(capabilities);
      const before = queuedCount();
      const response = await send(operation);
      assert.equal(response.status, 200, `${operation} without ${label}`);
      const result = (await response.json()) as ProjectResourceWriteResult;
      assert.equal(result.outcome, 'unsupported', `${operation} without ${label}`);
      assert.equal(queuedCount(), before, `${operation} without ${label}`);
    }

    // With exactly the capabilities it needs: queued for the runner, with its agent guard.
    const capabilities = capabilitiesFor(needs);
    await heartbeat(capabilities);
    const before = queuedCount();
    const pending = send(operation);
    const deadline = Date.now() + 5000;
    while (queuedCount() === before) {
      assert.ok(Date.now() < deadline, `${operation} was never queued`);
      await setTimeout(10);
    }
    const claim = await fetch(`${server.baseUrl}/api/runner/claim`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ projectId: project.id, runnerInstanceId, capabilities })
    });
    assert.equal(claim.status, 200, operation);
    const request = ((await claim.json()) as RunnerClaimResponse).request!;
    assert.ok(request, `${operation} was not claimable`);
    const input = parseLocalTargetMutation(request.metadata)!.input;
    assert.equal(input.operation, operation);
    assert.equal('agentPaths' in input, guard === 'paths', `${operation} agentPaths`);
    assert.equal('agentWorktrees' in input, guard === 'worktrees', `${operation} agentWorktrees`);
    const completed = await fetch(`${server.baseUrl}/api/runner/requests/${request.id}/completed`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        mutationResult: {
          ok: false,
          code: 'TARGET_OPERATION_FAILED',
          message: 'Refused by the test runner.',
          target: { executionTargetId: ownerTargetId, deviceLabel: null, transport: 'runner_queue' }
        }
      })
    });
    assert.equal(completed.status, 200, operation);
    const response = await pending;
    assert.equal(response.status, 200, operation);
    assert.equal(
      ((await response.json()) as ProjectResourceWriteResult).outcome,
      'failed',
      operation
    );
  }
});
