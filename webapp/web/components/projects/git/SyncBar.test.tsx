import type {
  ProjectResourceReadCatalog,
  ProjectResourceReadRequest,
  ProjectResourceReadResult,
  ProjectResourceWriteReceipt,
  ProjectResourceWriteRequest,
  ProjectResourceWriteResult,
  RepositorySyncStatusData
} from '@overlord/contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { api } from '@/lib/api';
import { ResourceAccountContext } from '@/lib/resource-account';

import { pendingWriteKey, savePendingWrite } from './pending-writes.ts';
import { ProjectGitWorkspace } from './ProjectGitWorkspace.tsx';
import { RECEIPT_NOT_FOUND_GRACE_MS, resolveReceipt } from './WriteRecovery.tsx';

const HEAD = 'a'.repeat(40);
const REMOTE = 'r'.repeat(40);

function result(data: ProjectResourceReadResult['data']): ProjectResourceReadResult {
  return {
    outcome: 'ok',
    branch: 'main',
    message: null,
    observedAt: '2026-12-01T12:00:00Z',
    truncated: false,
    data
  };
}

const status = {
  branch: 'main',
  head: HEAD,
  upstream: 'origin/main',
  ahead: 2,
  behind: 0,
  staged: [],
  unstaged: [],
  conflicted: [],
  untracked: []
};

function commit(sha: string, subject: string, parents = 1) {
  return {
    sha,
    parents: Array.from({ length: parents }, (_, index) => `${index}`.repeat(40)),
    authorName: 'Jake',
    authoredAt: '2026-12-01T11:00:00Z',
    subject,
    refs: []
  };
}

function syncStatus(overrides: Partial<RepositorySyncStatusData> = {}): RepositorySyncStatusData {
  return {
    branch: 'main',
    head: HEAD,
    worktree: { name: 'Overlord', isMain: true },
    upstream: {
      name: 'origin/main',
      remote: 'origin',
      remoteRef: 'refs/heads/main',
      trackingRef: 'refs/remotes/origin/main',
      head: REMOTE
    },
    remotes: ['origin'],
    ahead: 2,
    behind: 0,
    fastForward: true,
    outgoing: [commit(HEAD, 'refactor: routing'), commit('b'.repeat(40), 'Merge origin/main', 2)],
    outgoingTruncated: false,
    incoming: [],
    incomingTruncated: false,
    lastFetchedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
    uncommittedCount: 15,
    operationInProgress: null,
    ...overrides
  };
}

function catalog(supportsSync = true): ProjectResourceReadCatalog {
  return [
    {
      id: 'git',
      resourceKey: 'primary',
      label: 'primary',
      hasGitSource: true,
      accessMode: 'read_write',
      canWrite: true,
      sources: [
        {
          sourceId: 'source-a',
          sourceRevision: 1,
          executionTargetId: 'target-a',
          targetLabel: 'This Mac',
          availability: 'ready',
          supportsWrites: true,
          supportsSync,
          supportsBranches: false,
          supportsConflicts: false
        }
      ]
    }
  ];
}

function writeResult(
  outcome: ProjectResourceWriteResult['outcome'] = 'ok',
  message: string | null = null
): ProjectResourceWriteResult {
  return {
    outcome,
    message,
    operationId: 'op',
    observedAt: '2026-12-01T12:00:00Z',
    head: HEAD,
    branch: 'main',
    commit: null
  };
}

const KEY = pendingWriteKey('reader', 'project', { resourceKey: 'primary', sourceId: 'source-a' });

function render_(t: { after: (fn: () => void) => void }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  t.after(() => {
    cleanup();
    client.clear();
    window.localStorage.clear();
  });
  render(
    <QueryClientProvider client={client}>
      <ResourceAccountContext.Provider value="reader">
        <ProjectGitWorkspace projectId="project" />
      </ResourceAccountContext.Provider>
    </QueryClientProvider>
  );
}

function mockReads(
  t: { mock: { method: typeof import('node:test').mock.method } },
  sync: () => RepositorySyncStatusData
) {
  return t.mock.method(
    api,
    'readProjectResource',
    async (_id: string, request: ProjectResourceReadRequest) =>
      request.operation === 'sync_status' ? result(sync()) : result(status)
  );
}

test('push opens a review naming branch, worktree, host and exact remote ref; nothing is sent until confirmed', async t => {
  t.mock.method(api, 'listProjectResourceReads', async () => catalog());
  mockReads(t, () => syncStatus());
  const writes: ProjectResourceWriteRequest[] = [];
  t.mock.method(
    api,
    'writeProjectResource',
    async (_id: string, body: ProjectResourceWriteRequest) => {
      writes.push(body);
      return writeResult('ok', 'origin/main is now at aaaaaaaa.');
    }
  );
  render_(t);

  fireEvent.click(await screen.findByRole('button', { name: 'Push 2' }));
  const dialog = await screen.findByRole('dialog');
  const view = within(dialog);
  assert.ok(view.getByRole('heading', { name: 'Push 2 commits' }));
  assert.ok(view.getByText('main'));
  assert.ok(view.getByText(/primary · main worktree · This Mac/));
  assert.ok(view.getAllByText('origin/main').length > 0);
  assert.ok(view.getByText('refs/heads/main'));
  assert.ok(view.getByText('refactor: routing'));
  assert.ok(view.getByText(/merge commit/));
  assert.ok(view.getByText(/A fast-forward of origin\/main/));
  assert.ok(view.getByText(/Git credentials stay on This Mac/));
  assert.ok(view.getByText(/15 uncommitted changes/));
  assert.equal(writes.length, 0);

  fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.equal(writes.length, 0);

  fireEvent.click(screen.getByRole('button', { name: 'Push 2' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Push to origin/main' }));
  await waitFor(() => assert.equal(writes.length, 1));
  const push = writes[0] as Extract<ProjectResourceWriteRequest, { operation: 'push' }>;
  assert.equal(push.operation, 'push');
  assert.equal(push.branch, 'main');
  assert.equal(push.expectedHead, HEAD);
  assert.equal(push.remote, 'origin');
  assert.equal(push.remoteRef, 'refs/heads/main');
  assert.equal(push.expectedRemoteHead, REMOTE);
  assert.equal(push.sourceId, 'source-a');
  assert.ok(await screen.findByText('origin/main is now at aaaaaaaa.'));
  // A definite answer clears the pending record.
  assert.equal(window.localStorage.getItem(KEY), null);
});

test('a push is refused in review when the branch is behind its upstream', async t => {
  t.mock.method(api, 'listProjectResourceReads', async () => catalog());
  mockReads(t, () => syncStatus({ behind: 3, fastForward: false }));
  const write = t.mock.method(api, 'writeProjectResource', async () => writeResult());
  render_(t);
  assert.ok(await screen.findByText(/origin\/main has 3 commits you do not have/));
  fireEvent.click(await screen.findByRole('button', { name: 'Push 2' }));
  const confirm = await screen.findByRole('button', { name: 'Push to origin/main' });
  assert.equal((confirm as HTMLButtonElement).disabled, true);
  assert.equal(write.mock.callCount(), 0);
});

test('pull offers merge or rebase, keeps uncommitted changes and sends the reviewed upstream commit', async t => {
  t.mock.method(api, 'listProjectResourceReads', async () => catalog());
  mockReads(t, () =>
    syncStatus({
      behind: 3,
      fastForward: false,
      incoming: [commit('c'.repeat(40), 'teammate change')]
    })
  );
  const writes: ProjectResourceWriteRequest[] = [];
  t.mock.method(
    api,
    'writeProjectResource',
    async (_id: string, body: ProjectResourceWriteRequest) => {
      writes.push(body);
      return writeResult(
        'rejected',
        'Stopped before touching files an agent is editing: b.txt (coo:1.ab).'
      );
    }
  );
  render_(t);
  fireEvent.click(await screen.findByRole('button', { name: 'Pull 3' }));
  const view = within(await screen.findByRole('dialog'));
  assert.ok(view.getByText(/15 uncommitted changes will be kept/));
  assert.ok(view.getByText(/stops before touching any file an agent is editing/));
  fireEvent.click(view.getByRole('button', { name: 'See incoming commits' }));
  assert.ok(view.getByText('teammate change'));
  fireEvent.click(view.getByRole('radio', { name: /Rebase my 2 commits onto origin\/main/ }));
  fireEvent.click(view.getByRole('button', { name: 'Pull 3 commits' }));
  await waitFor(() => assert.equal(writes.length, 1));
  const pull = writes[0] as Extract<ProjectResourceWriteRequest, { operation: 'pull' }>;
  assert.equal(pull.mode, 'rebase');
  assert.equal(pull.expectedHead, HEAD);
  assert.equal(pull.expectedUpstreamHead, REMOTE);
  assert.ok(await screen.findByText(/agent is editing: b\.txt/));
});

test('a lost push response locks writes and resolves by receipt lookup instead of resubmitting', async t => {
  t.mock.method(api, 'listProjectResourceReads', async () => catalog());
  mockReads(t, () => syncStatus());
  const writes: ProjectResourceWriteRequest[] = [];
  t.mock.method(
    api,
    'writeProjectResource',
    async (_id: string, body: ProjectResourceWriteRequest) => {
      writes.push(body);
      throw new TypeError('Failed to fetch');
    }
  );
  let receipt: ProjectResourceWriteReceipt = {
    operationId: '',
    state: 'pending',
    operation: 'push',
    submittedAt: new Date().toISOString(),
    result: null
  };
  const lookups = t.mock.method(
    api,
    'getProjectResourceWriteReceipt',
    async (_id: string, operationId: string) => ({
      ...receipt,
      operationId
    })
  );
  render_(t);

  fireEvent.click(await screen.findByRole('button', { name: 'Push 2' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Push to origin/main' }));
  await waitFor(() => assert.equal(writes.length, 1));
  const operationId = writes[0]!.operationId;
  // The pending reference was saved before the request went out.
  assert.equal(JSON.parse(window.localStorage.getItem(KEY)!).operationId, operationId);

  const recovery = within(await screen.findByRole('alertdialog'));
  assert.ok(recovery.getByText('Checking whether the push landed'));
  assert.ok(recovery.getByText('push main → origin/main'));
  assert.ok(recovery.getByText(/Pending · still running on the runner/));
  await waitFor(() => assert.ok(lookups.mock.callCount() >= 1));
  assert.equal(lookups.mock.calls[0]!.arguments[1], operationId);

  // Writes stay locked while the outcome is unknown; reads keep working.
  fireEvent.click(recovery.getByRole('button', { name: 'Keep working' }));
  await waitFor(() => assert.equal(screen.queryByRole('alertdialog'), null));
  assert.ok(screen.getByText(/Changes stay locked for this worktree/));
  assert.equal(
    (screen.getByRole('button', { name: 'Push 2' }) as HTMLButtonElement).disabled,
    true
  );
  assert.equal((screen.getByRole('button', { name: 'Fetch' }) as HTMLButtonElement).disabled, true);

  receipt = {
    ...receipt,
    state: 'completed',
    result: { ...writeResult('ok', 'origin/main is now at aaaaaaaa.'), operationId }
  };
  fireEvent.click(screen.getByRole('button', { name: 'Details' }));
  fireEvent.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Check now' })
  );
  assert.ok(await screen.findByText('Receipt found: the push landed'));
  assert.ok(
    screen.getByText(/origin\/main is now at aaaaaaaa\. Status refreshed; actions are unlocked\./)
  );
  assert.equal(window.localStorage.getItem(KEY), null);
  assert.equal(
    (screen.getByRole('button', { name: 'Push 2' }) as HTMLButtonElement).disabled,
    false
  );
  // Never resubmitted.
  assert.equal(writes.length, 1);
});

test('a pending write saved before a reload is looked up on open and keeps the worktree locked', async t => {
  savePendingWrite(KEY, {
    operationId: 'git-write-before-reload',
    operation: 'push',
    label: 'push main → origin/main',
    submittedAt: new Date().toISOString(),
    pushedHead: HEAD
  });
  t.mock.method(api, 'listProjectResourceReads', async () => catalog());
  mockReads(t, () => syncStatus());
  const write = t.mock.method(api, 'writeProjectResource', async () => writeResult());
  const lookups = t.mock.method(api, 'getProjectResourceWriteReceipt', async () => ({
    operationId: 'git-write-before-reload',
    state: 'unknown' as const,
    operation: 'push',
    submittedAt: new Date().toISOString(),
    result: null
  }));
  render_(t);
  const recovery = within(await screen.findByRole('alertdialog'));
  await waitFor(() => assert.equal(lookups.mock.calls[0]?.arguments[1], 'git-write-before-reload'));
  assert.ok(await recovery.findByText(/Check the checkout before trying the push again/));
  fireEvent.click(recovery.getByRole('button', { name: 'I checked it, unlock' }));
  await waitFor(() => assert.equal(window.localStorage.getItem(KEY), null));
  assert.equal(write.mock.callCount(), 0);
});

test('receipt resolution covers every state', () => {
  const pending = {
    operationId: 'git-write-x',
    operation: 'push' as const,
    label: 'push main → origin/main',
    submittedAt: '2026-12-01T12:00:00Z'
  };
  const base = { operationId: 'git-write-x', operation: 'push', submittedAt: null, result: null };
  const at = Date.parse(pending.submittedAt);
  assert.equal(resolveReceipt(pending, { ...base, state: 'pending' }, at), null);
  assert.equal(resolveReceipt(pending, { ...base, state: 'unknown' }, at), 'unknown');
  assert.equal(resolveReceipt(pending, { ...base, state: 'not_found' }, at + 1000), null);
  const lost = resolveReceipt(
    pending,
    { ...base, state: 'not_found' },
    at + RECEIPT_NOT_FOUND_GRACE_MS + 1
  );
  assert.equal(typeof lost === 'object' && lost?.title, 'The push never reached Overlord');
  const notRun = resolveReceipt(pending, { ...base, state: 'not_run' }, at);
  assert.equal(typeof notRun === 'object' && notRun?.title, 'The push never ran');
  const refused = resolveReceipt(
    pending,
    { ...base, state: 'completed', result: writeResult('precondition_failed', 'moved') },
    at
  );
  assert.equal(typeof refused === 'object' && refused?.tone, 'error');
});

test('runners without sync get an update hint instead of sync controls', async t => {
  t.mock.method(api, 'listProjectResourceReads', async () => catalog(false));
  const reads = mockReads(t, () => syncStatus());
  render_(t);
  assert.ok(await screen.findByText(/Update Overlord on This Mac to fetch, pull and push/));
  assert.equal(screen.queryByRole('button', { name: 'Fetch' }), null);
  assert.ok(reads.mock.calls.every(call => call.arguments[1].operation !== 'sync_status'));
});
