import type {
  ProjectResourceReadCatalog,
  ProjectResourceReadRequest,
  ProjectResourceReadResult,
  ProjectResourceWriteRequest,
  ProjectResourceWriteResult,
  RepositoryBranchListData,
  RepositoryPublishReviewData,
  RepositoryWorktreeListData
} from '@overlord/contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { api } from '@/lib/api';
import { ResourceAccountContext } from '@/lib/resource-account';

import { folderFromBranch, isPlainBranchName } from './BranchDialogs.tsx';
import { staleMergedBranches } from './BranchesView.tsx';
import { ProjectGitWorkspace } from './ProjectGitWorkspace.tsx';

const HEAD = 'a'.repeat(40);
const FEATURE = 'f'.repeat(40);
const OLD = 'o'.repeat(40);
const UNMERGED = 'u'.repeat(40);
const LONG_AGO = '2026-01-01T00:00:00Z';

type Write = ProjectResourceWriteRequest;
type Op<K extends Write['operation']> = Extract<Write, { operation: K }>;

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

function gitStatus(dirty = false) {
  return {
    branch: 'main',
    head: HEAD,
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: dirty
      ? [
          {
            path: 'a.txt',
            originalPath: null,
            index: '.',
            worktree: 'M',
            additions: 1,
            deletions: 0
          }
        ]
      : [],
    conflicted: [],
    untracked: []
  };
}

function branch(
  name: string,
  overrides: Partial<RepositoryBranchListData['branches'][number]> = {}
): RepositoryBranchListData['branches'][number] {
  return {
    name,
    kind: 'local',
    head: HEAD,
    current: false,
    upstream: null,
    ahead: null,
    behind: null,
    lastCommitAt: new Date().toISOString(),
    subject: `${name} work`,
    checkedOutElsewhere: false,
    merged: true,
    ...overrides
  };
}

const branches: RepositoryBranchListData = {
  branches: [
    branch('main', { current: true, upstream: 'origin/main', ahead: 0, behind: 0 }),
    branch('feature', { head: FEATURE, merged: false }),
    branch('old-merged', { head: OLD, lastCommitAt: LONG_AGO }),
    branch('old-unmerged', { head: UNMERGED, merged: false, lastCommitAt: LONG_AGO }),
    branch('in-worktree', { checkedOutElsewhere: true, lastCommitAt: LONG_AGO }),
    branch('origin/main', { kind: 'remote', merged: undefined })
  ]
};

const worktrees: RepositoryWorktreeListData = {
  worktrees: [
    {
      name: 'Main worktree',
      location: '.',
      isMain: true,
      isCurrent: true,
      head: HEAD,
      branch: 'main',
      detached: false,
      locked: false,
      prunable: false
    },
    {
      name: 'gone',
      location: '.overlord/tmp/sessions/gone',
      isMain: false,
      isCurrent: false,
      head: HEAD,
      branch: 'in-worktree',
      detached: false,
      locked: false,
      prunable: true
    }
  ]
};

function publishReview(
  overrides: Partial<RepositoryPublishReviewData> = {}
): RepositoryPublishReviewData {
  return {
    branch: 'feature',
    head: FEATURE,
    upstream: null,
    remotes: ['origin'],
    remote: 'origin',
    remoteBranchExists: false,
    commits: [
      {
        sha: FEATURE,
        parents: [HEAD],
        authorName: 'Jake',
        authoredAt: '2026-12-01T11:00:00Z',
        subject: 'feature work',
        refs: []
      }
    ],
    commitsTruncated: false,
    worktree: null,
    lastFetchedAt: null,
    ...overrides
  };
}

function catalog({
  canWrite = true,
  supportsBranches = true
}: { canWrite?: boolean; supportsBranches?: boolean } = {}): ProjectResourceReadCatalog {
  return [
    {
      id: 'git',
      resourceKey: 'primary',
      label: 'primary',
      hasGitSource: true,
      accessMode: canWrite ? 'read_write' : 'read',
      canWrite,
      sources: [
        {
          sourceId: 'source-a',
          sourceRevision: 1,
          executionTargetId: 'target-a',
          targetLabel: 'This Mac',
          availability: 'ready',
          supportsWrites: true,
          supportsSync: true,
          supportsBranches,
          supportsConflicts: false
        }
      ]
    }
  ];
}

function writeResult(message = 'Done.'): ProjectResourceWriteResult {
  return {
    outcome: 'ok',
    message,
    operationId: 'op',
    observedAt: '2026-12-01T12:00:00Z',
    head: HEAD,
    branch: 'main',
    commit: null
  };
}

type TestContext = {
  after: (fn: () => void) => void;
  mock: { method: typeof import('node:test').mock.method };
};

function setup(
  t: TestContext,
  {
    dirty = false,
    review = publishReview(),
    ...options
  }: { dirty?: boolean; review?: RepositoryPublishReviewData } & Parameters<typeof catalog>[0] = {}
) {
  t.mock.method(api, 'listProjectResourceReads', async () => catalog(options));
  const reads: ProjectResourceReadRequest[] = [];
  t.mock.method(
    api,
    'readProjectResource',
    async (_id: string, request: ProjectResourceReadRequest) => {
      reads.push(request);
      switch (request.operation) {
        case 'branches':
          return result(branches as unknown as ProjectResourceReadResult['data']);
        case 'worktrees':
          return result(worktrees as unknown as ProjectResourceReadResult['data']);
        case 'publish_review':
          return result(review as unknown as ProjectResourceReadResult['data']);
        case 'log':
          return result({
            commits: [
              {
                sha: OLD,
                parents: [HEAD],
                authorName: 'Jake',
                authoredAt: '2026-12-01T11:00:00Z',
                subject: 'older work',
                refs: []
              }
            ],
            nextOffset: null
          } as unknown as ProjectResourceReadResult['data']);
        case 'commit':
          return result({
            commit: {
              sha: OLD,
              parents: [HEAD],
              authorName: 'Jake',
              authoredAt: '2026-12-01T11:00:00Z',
              subject: 'older work',
              refs: []
            },
            body: '',
            files: [],
            diff: '',
            excludedPaths: []
          } as unknown as ProjectResourceReadResult['data']);
        case 'sync_status':
          return result(null);
        default:
          return result(gitStatus(dirty));
      }
    }
  );
  const writes: Write[] = [];
  t.mock.method(api, 'writeProjectResource', async (_id: string, body: Write) => {
    writes.push(body);
    return writeResult();
  });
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
  return { reads, writes };
}

async function openBranches() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Branches & worktrees' }));
  await screen.findByText('old-merged');
}

test('branch and worktree controls are hidden for a read-only resource and explained for an old runner', async t => {
  setup(t, { canWrite: false });
  await openBranches();
  assert.equal(screen.queryByRole('button', { name: 'New branch' }), null);
  assert.equal(screen.queryByRole('button', { name: 'Switch to feature' }), null);
  assert.equal(screen.queryByRole('button', { name: 'Delete feature' }), null);
  assert.equal(screen.queryByRole('button', { name: 'New worktree' }), null);
  assert.equal(screen.queryByRole('button', { name: 'Prune record…' }), null);
  assert.ok(screen.getByRole('button', { name: 'View history of feature' }));
  cleanup();

  setup(t, { supportsBranches: false });
  await openBranches();
  assert.ok(screen.getByText(/Update Overlord on This Mac to manage branches and worktrees/));
  assert.equal(screen.queryByRole('button', { name: 'New branch' }), null);
});

test('new branch starts at the reviewed HEAD and is not checked out', async t => {
  const { writes } = setup(t);
  await openBranches();
  fireEvent.click(screen.getByRole('button', { name: 'New branch' }));
  const dialog = within(await screen.findByRole('dialog'));
  assert.ok(dialog.getByText(/created without switching to it/));
  fireEvent.change(dialog.getByLabelText('Branch name'), { target: { value: 'bad name' } });
  assert.equal(
    (dialog.getByRole('button', { name: 'Create branch' }) as HTMLButtonElement).disabled,
    true
  );
  fireEvent.change(dialog.getByLabelText('Branch name'), { target: { value: 'feature/new' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Create branch' }));
  await waitFor(() => assert.equal(writes.length, 1));
  const create = writes[0] as Op<'branch_create'>;
  assert.equal(create.operation, 'branch_create');
  assert.equal(create.name, 'feature/new');
  assert.equal(create.startPoint, HEAD);
  assert.equal(create.sourceId, 'source-a');
});

test('switching a dirty checkout needs the user to choose to bring the changes', async t => {
  const { writes } = setup(t, { dirty: true });
  await openBranches();
  fireEvent.click(screen.getByRole('button', { name: 'Switch to feature' }));
  const dialog = within(await screen.findByRole('dialog'));
  assert.ok(dialog.getByText(/1 uncommitted change in this worktree/));
  const confirm = dialog.getByRole('button', { name: 'Switch to feature' }) as HTMLButtonElement;
  assert.equal(confirm.disabled, true);
  fireEvent.click(dialog.getByLabelText(/Bring my 1 uncommitted change to feature/));
  assert.equal(confirm.disabled, false);
  fireEvent.click(confirm);
  await waitFor(() => assert.equal(writes.length, 1));
  const change = writes[0] as Op<'branch_switch'>;
  assert.equal(change.operation, 'branch_switch');
  assert.equal(change.branch, 'feature');
  assert.equal(change.expectedBranch, 'main');
  assert.equal(change.expectedHead, HEAD);
  assert.equal(change.keepChanges, true);
});

test('publish opens a push review and sends exactly the reviewed commit', async t => {
  const { writes, reads } = setup(t);
  await openBranches();
  fireEvent.click(screen.getByRole('button', { name: 'Publish feature' }));
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText('feature work');
  assert.ok(dialog.getByText('origin/feature'));
  assert.ok(dialog.getByText(/primary · not checked out · This Mac/));
  assert.ok(dialog.getByText(/Git credentials stay on This Mac/));
  assert.equal(writes.length, 0);
  assert.ok(reads.some(read => read.operation === 'publish_review'));
  fireEvent.click(dialog.getByRole('button', { name: 'Publish to origin' }));
  await waitFor(() => assert.equal(writes.length, 1));
  const publish = writes[0] as Op<'branch_publish'>;
  assert.equal(publish.operation, 'branch_publish');
  assert.equal(publish.branch, 'feature');
  assert.equal(publish.expectedHead, FEATURE);
  assert.equal(publish.remote, 'origin');
});

test('publish is blocked when the remote already has the branch name', async t => {
  const { writes } = setup(t, { review: publishReview({ remoteBranchExists: true }) });
  await openBranches();
  fireEvent.click(screen.getByRole('button', { name: 'Publish feature' }));
  const dialog = within(await screen.findByRole('dialog'));
  assert.ok(await dialog.findByText(/already had a branch named feature/));
  assert.equal(
    (dialog.getByRole('button', { name: 'Publish to origin' }) as HTMLButtonElement).disabled,
    true
  );
  assert.equal(writes.length, 0);
});

test('deleting an unmerged branch needs explicit confirmation; a merged one does not', async t => {
  const { writes } = setup(t);
  await openBranches();
  fireEvent.click(screen.getByRole('button', { name: 'Delete feature' }));
  let dialog = within(await screen.findByRole('dialog'));
  assert.ok(dialog.getByText(/feature has commits that main does not have/));
  fireEvent.click(dialog.getByLabelText(/Delete it even if commits no other branch has are lost/));
  fireEvent.click(dialog.getByRole('button', { name: 'Delete feature' }));
  await waitFor(() => assert.equal(writes.length, 1));
  const forced = writes[0] as Op<'branch_delete'>;
  assert.equal(forced.expectedHead, FEATURE);
  assert.equal(forced.allowUnmerged, true);

  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  fireEvent.click(screen.getByRole('button', { name: 'Delete old-merged' }));
  dialog = within(await screen.findByRole('dialog'));
  assert.ok(dialog.getByText(/Fully merged into main/));
  fireEvent.click(dialog.getByRole('button', { name: 'Delete old-merged' }));
  await waitFor(() => assert.equal(writes.length, 2));
  const merged = writes[1] as Op<'branch_delete'>;
  assert.equal(merged.branch, 'old-merged');
  assert.equal(merged.expectedHead, OLD);
  assert.equal(merged.allowUnmerged, undefined);
  // The checked-out branch and a branch in another worktree offer no delete.
  assert.equal(screen.queryByRole('button', { name: 'Delete main' }), null);
  assert.equal(screen.queryByRole('button', { name: 'Delete in-worktree' }), null);
});

test('stale review lists only merged stale branches and deletes nothing until the list is confirmed', async t => {
  const { writes } = setup(t);
  await openBranches();
  fireEvent.click(screen.getByRole('button', { name: 'Review stale branches' }));
  const dialog = within(await screen.findByRole('dialog'));
  const list = within(dialog.getByRole('list', { name: 'Stale merged branches' }));
  assert.ok(list.getByText('old-merged'));
  assert.equal(list.queryByText('old-unmerged'), null);
  assert.equal(list.queryByText('in-worktree'), null);
  const review = dialog.getByRole('button', { name: 'Review 0 selected' }) as HTMLButtonElement;
  assert.equal(review.disabled, true);
  fireEvent.click(list.getByRole('checkbox'));
  fireEvent.click(dialog.getByRole('button', { name: 'Review 1 selected' }));
  assert.ok(dialog.getByText(/Delete these 1 branch\?/));
  assert.equal(writes.length, 0);
  fireEvent.click(dialog.getByRole('button', { name: 'Delete 1 branch' }));
  await waitFor(() => assert.equal(writes.length, 1));
  const deletion = writes[0] as Op<'branch_delete'>;
  assert.equal(deletion.branch, 'old-merged');
  assert.equal(deletion.expectedHead, OLD);
  assert.equal(deletion.allowUnmerged, undefined);
  assert.ok(await dialog.findByText('Deleted.'));
});

test('worktrees: prune a missing record and add one on an existing branch', async t => {
  const { writes } = setup(t);
  await openBranches();
  fireEvent.click(screen.getByRole('button', { name: 'Prune record…' }));
  let dialog = within(await screen.findByRole('dialog'));
  assert.ok(dialog.getByText(/no longer exists/));
  fireEvent.click(dialog.getByRole('button', { name: 'Prune record' }));
  await waitFor(() => assert.equal(writes.length, 1));
  const prune = writes[0] as Op<'worktree_prune'>;
  assert.equal(prune.operation, 'worktree_prune');
  assert.equal(prune.location, '.overlord/tmp/sessions/gone');

  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  fireEvent.click(screen.getByRole('button', { name: 'New worktree' }));
  dialog = within(await screen.findByRole('dialog'));
  // Branches checked out anywhere are not offered.
  const options = [
    ...(dialog.getByRole('combobox', { name: 'Existing branch' }) as HTMLSelectElement).options
  ].map(option => option.value);
  assert.deepEqual(options, ['feature', 'old-merged', 'old-unmerged']);
  fireEvent.click(dialog.getByRole('button', { name: 'Add worktree' }));
  await waitFor(() => assert.equal(writes.length, 2));
  const add = writes[1] as Op<'worktree_create'>;
  assert.equal(add.operation, 'worktree_create');
  assert.equal(add.name, 'feature');
  assert.equal(add.branch, 'feature');
  assert.equal(add.newBranch, undefined);
  assert.equal(add.startPoint, undefined);
});

test('history offers Branch from here at the selected commit', async t => {
  const { writes } = setup(t);
  fireEvent.click(await screen.findByRole('tab', { name: 'History' }));
  fireEvent.click(await screen.findByText('older work'));
  fireEvent.click(await screen.findByRole('button', { name: 'Branch from here' }));
  const dialog = within(await screen.findByRole('dialog'));
  assert.ok(dialog.getByText(/“older work”/));
  fireEvent.change(dialog.getByLabelText('Branch name'), { target: { value: 'hotfix' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Create branch' }));
  await waitFor(() => assert.equal(writes.length, 1));
  const create = writes[0] as Op<'branch_create'>;
  assert.equal(create.name, 'hotfix');
  assert.equal(create.startPoint, OLD);
});

test('helpers: branch names, folder suggestions and stale merged selection', () => {
  assert.equal(isPlainBranchName('feature/x-1'), true);
  for (const name of ['', '-x', 'a..b', 'a//b', 'a/', 'x.lock', 'a b']) {
    assert.equal(isPlainBranchName(name), false, name);
  }
  assert.equal(folderFromBranch('feature/new thing'), 'feature-new-thing');
  assert.deepEqual(
    staleMergedBranches(branches.branches, '2026-12-01T12:00:00Z').map(entry => entry.name),
    ['old-merged']
  );
});
