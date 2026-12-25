import type {
  ProjectResourceReadCatalog,
  ProjectResourceReadRequest,
  ProjectResourceReadResult,
  ProjectResourceWriteRequest,
  ProjectResourceWriteResult
} from '@overlord/contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { api } from '@/lib/api';
import { ResourceAccountContext } from '@/lib/resource-account';

import { parseUnifiedDiff, splitRows } from './diff-parse.ts';
import { ProjectGitWorkspace } from './ProjectGitWorkspace.tsx';

const SAMPLE_DIFF = [
  'diff --git a/change.txt b/change.txt',
  'index 1..2 100644',
  '--- a/change.txt',
  '+++ b/change.txt',
  '@@ -1,2 +1,2 @@',
  ' keep',
  '-old line',
  '+new line'
].join('\n');

function result(
  data: ProjectResourceReadResult['data'],
  outcome: ProjectResourceReadResult['outcome'] = 'ok'
): ProjectResourceReadResult {
  return {
    outcome,
    branch: 'main',
    message: outcome === 'unavailable' ? 'The resource could not be read.' : null,
    observedAt: '2026-11-27T12:00:00Z',
    truncated: false,
    data
  };
}

const status = {
  branch: 'main',
  head: 'a'.repeat(40),
  upstream: 'origin/main',
  ahead: 2,
  behind: 0,
  staged: [{ path: 'change.txt', originalPath: null, index: 'M', worktree: '.' }],
  unstaged: [],
  conflicted: [],
  untracked: ['new.txt']
};

const commit = {
  sha: 'b'.repeat(40),
  parents: ['c'.repeat(40)],
  authorName: 'Jake',
  authoredAt: '2026-11-27T11:00:00Z',
  subject: 'feat: add history',
  refs: [{ name: 'main', kind: 'head' }]
};

function render_(t: { after: (fn: () => void) => void }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  t.after(() => {
    cleanup();
    client.clear();
  });
  render(
    <QueryClientProvider client={client}>
      <ResourceAccountContext.Provider value="reader">
        <ProjectGitWorkspace projectId="project" />
      </ResourceAccountContext.Provider>
    </QueryClientProvider>
  );
  return client;
}

test('requires an explicit runner, shows staged diffs and clears content on access loss', async t => {
  const source = {
    sourceId: 'source-a',
    sourceRevision: 1,
    executionTargetId: 'target-a',
    targetLabel: 'Mac',
    availability: 'ready' as const,
    supportsWrites: false,
    supportsSync: false,
    supportsBranches: false,
    supportsConflicts: false
  };
  const resources: ProjectResourceReadCatalog = [
    {
      id: 'git',
      resourceKey: 'repo',
      label: 'Repository',
      hasGitSource: true,
      accessMode: 'read_write' as const,
      canWrite: false,
      sources: [source, { ...source, sourceId: 'source-b', executionTargetId: 'target-b' }]
    },
    {
      id: 'files',
      resourceKey: 'folder',
      label: 'Notes',
      hasGitSource: false,
      accessMode: 'read' as const,
      canWrite: false,
      sources: [{ ...source, sourceId: 'folder-a' }]
    }
  ];
  let visible = resources;
  t.mock.method(api, 'listProjectResourceReads', async () => visible);
  const read = t.mock.method(
    api,
    'readProjectResource',
    async (_projectId: string, request: ProjectResourceReadRequest) => {
      if (request.resourceKey === 'folder' && request.operation === 'git_status')
        return result(null, 'not_git_repository');
      if (request.operation === 'git_status') return result(status);
      if (request.operation === 'diff')
        return result({
          scope: request.scope,
          diff: SAMPLE_DIFF,
          files: ['change.txt'],
          excludedPaths: []
        });
      if (request.operation === 'list_directory')
        return result({
          relativePath: '',
          nextOffset: null,
          entries: [{ name: 'note.txt', relativePath: 'note.txt', type: 'file' }]
        });
      if (request.operation === 'read_file')
        return result({
          relativePath: request.relativePath,
          totalBytes: 15,
          totalLines: 1,
          startLine: 1,
          endLine: 1,
          content: request.relativePath === 'new.txt' ? 'brand new file' : 'a private note'
        });
      return result(null, 'unavailable');
    }
  );
  const client = render_(t);

  const runner = await screen.findByLabelText('Runner');
  const rail = screen.getByRole('navigation', { name: 'Project repositories' });
  await waitFor(() => assert.equal(Boolean(within(rail).queryByText('Notes')), false));
  assert.equal(
    read.mock.calls.some(call => call.arguments[1].resourceKey === 'repo'),
    false
  );
  fireEvent.change(runner, { target: { value: 'source-b' } });
  fireEvent.click(await screen.findByRole('button', { name: 'change.txt' }));
  assert.ok(await screen.findByText('new line'));
  assert.ok(screen.getByText('old line'));
  const diff = read.mock.calls.find(call => call.arguments[1].operation === 'diff')?.arguments[1];
  assert.deepEqual(diff, {
    operation: 'diff',
    scope: 'staged',
    resourceKey: 'repo',
    sourceId: 'source-b',
    sourceRevision: 1,
    executionTargetId: 'target-b',
    relativePath: 'change.txt'
  });
  fireEvent.click(screen.getByRole('button', { name: 'split' }));
  assert.ok(screen.getByText('new line'));

  fireEvent.click(screen.getByRole('button', { name: 'new.txt' }));
  assert.ok(await screen.findByText('brand new file'));

  fireEvent.click(screen.getByRole('tab', { name: 'Files' }));
  fireEvent.click(
    within(screen.getByRole('navigation', { name: 'Project resources' })).getByRole('button', {
      name: /Notes/
    })
  );
  fireEvent.click(await screen.findByRole('button', { name: 'note.txt' }));
  assert.ok(await screen.findByText('a private note'));

  visible = [resources[0]!, { ...resources[1]!, sources: [] }];
  await client.invalidateQueries({ queryKey: ['project-resource-read-catalog'] });
  await waitFor(() => {
    assert.equal(Boolean(screen.queryByText('a private note')), false);
    assert.ok(screen.getAllByText('No accessible checkout is linked to a runner.').length > 0);
  });
});

test('reads history, commit detail, branches and worktrees for the selected repository', async t => {
  const resources: ProjectResourceReadCatalog = [
    {
      id: 'git',
      resourceKey: 'repo',
      label: 'Repository',
      hasGitSource: true,
      accessMode: 'read_write' as const,
      canWrite: false,
      sources: [
        {
          sourceId: 'source-a',
          sourceRevision: 1,
          executionTargetId: 'target-a',
          targetLabel: 'Mac',
          availability: 'ready',
          supportsWrites: false,
          supportsSync: false,
          supportsBranches: false,
          supportsConflicts: false
        }
      ]
    }
  ];
  t.mock.method(api, 'listProjectResourceReads', async () => resources);
  const read = t.mock.method(
    api,
    'readProjectResource',
    async (_projectId: string, request: ProjectResourceReadRequest) => {
      switch (request.operation) {
        case 'git_status':
          return result(status);
        case 'log':
          return result({
            ref: request.ref ?? null,
            commits: [request.ref ? { ...commit, subject: 'topic work', refs: [] } : commit],
            nextOffset: null
          });
        case 'commit':
          return result({
            commit,
            body: 'Longer explanation.',
            files: [{ path: 'change.txt', status: 'M', additions: 1, deletions: 1 }],
            diff: SAMPLE_DIFF,
            excludedPaths: []
          });
        case 'branches':
          return result({
            branches: [
              {
                name: 'main',
                kind: 'local',
                head: commit.sha,
                current: true,
                upstream: 'origin/main',
                ahead: 2,
                behind: 0,
                lastCommitAt: '2026-11-27T11:00:00Z',
                subject: 'feat: add history',
                checkedOutElsewhere: false
              },
              {
                name: 'topic',
                kind: 'local',
                head: 'd'.repeat(40),
                current: false,
                upstream: null,
                ahead: null,
                behind: null,
                lastCommitAt: '2026-01-01T00:00:00Z',
                subject: 'old work',
                checkedOutElsewhere: true
              }
            ]
          });
        case 'worktrees':
          return result({
            worktrees: [
              {
                name: 'Main worktree',
                location: '.',
                isMain: true,
                isCurrent: true,
                head: commit.sha,
                branch: 'main',
                detached: false,
                locked: false,
                prunable: false
              },
              {
                name: 'gone',
                location: '.overlord/tmp/gone',
                isMain: false,
                isCurrent: false,
                head: 'e'.repeat(40),
                branch: null,
                detached: true,
                locked: false,
                prunable: true
              }
            ]
          });
        default:
          return result(null, 'unavailable');
      }
    }
  );
  render_(t);

  fireEvent.click(await screen.findByRole('tab', { name: 'History' }));
  assert.ok(await screen.findByText('2 commits not pushed'));
  fireEvent.click(await screen.findByRole('button', { name: /feat: add history/ }));
  assert.ok(await screen.findByText('Longer explanation.'));
  assert.ok(await screen.findByText('new line'));

  fireEvent.click(screen.getByRole('tab', { name: 'Branches & worktrees' }));
  assert.ok(await screen.findByText('Prunable'));
  assert.ok(screen.getByText('.overlord/tmp/gone'));
  assert.ok(screen.getByText('no upstream'));
  assert.ok(screen.getByText(/1 local branch has had no commits/));
  fireEvent.click(screen.getByRole('button', { name: 'View history of topic' }));
  assert.ok(await screen.findByText('topic work'));
  assert.ok(
    read.mock.calls.some(
      call => call.arguments[1].operation === 'log' && call.arguments[1].ref === 'topic'
    )
  );
});

test('an older runner that cannot read history explains the update', async t => {
  t.mock.method(api, 'listProjectResourceReads', async () => [
    {
      id: 'git',
      resourceKey: 'repo',
      label: null,
      hasGitSource: true,
      accessMode: 'read_write' as const,
      canWrite: false,
      sources: [
        {
          sourceId: 'source-a',
          sourceRevision: 1,
          executionTargetId: 'target-a',
          targetLabel: 'Mac',
          availability: 'ready' as const,
          supportsWrites: false,
          supportsSync: false,
          supportsBranches: false,
          supportsConflicts: false
        }
      ]
    }
  ]);
  t.mock.method(
    api,
    'readProjectResource',
    async (_id: string, request: ProjectResourceReadRequest) =>
      request.operation === 'git_status' ? result(status) : result(null, 'unavailable')
  );
  render_(t);
  fireEvent.click(await screen.findByRole('tab', { name: 'History' }));
  assert.ok(await screen.findByText(/Update Overlord on the machine that owns the checkout/));
});

function writeCatalog(overrides: Partial<ProjectResourceReadCatalog[number]> = {}) {
  return [
    {
      id: 'git',
      resourceKey: 'repo',
      label: 'Repository',
      hasGitSource: true,
      accessMode: 'read_write' as const,
      canWrite: true,
      sources: [
        {
          sourceId: 'source-a',
          sourceRevision: 1,
          executionTargetId: 'target-a',
          targetLabel: 'Mac',
          availability: 'ready' as const,
          supportsWrites: true,
          supportsSync: false,
          supportsBranches: false,
          supportsConflicts: false
        }
      ],
      ...overrides
    }
  ];
}

function writeResult(
  outcome: ProjectResourceWriteResult['outcome'] = 'ok',
  extra: Partial<ProjectResourceWriteResult> = {}
): ProjectResourceWriteResult {
  return {
    outcome,
    message: null,
    operationId: 'op',
    observedAt: '2026-12-01T12:00:00Z',
    head: status.head,
    branch: 'main',
    commit: null,
    ...extra
  };
}

test('stages, unstages, discards with confirmation and commits the reviewed staged set', async t => {
  t.mock.method(api, 'listProjectResourceReads', async () => writeCatalog());
  const read = t.mock.method(
    api,
    'readProjectResource',
    async (_id: string, request: ProjectResourceReadRequest) =>
      request.operation === 'git_status'
        ? result({
            ...status,
            unstaged: [{ path: 'edit.txt', originalPath: null, index: '.', worktree: 'M' }]
          })
        : request.operation === 'diff'
          ? result({
              scope: request.scope,
              diff: SAMPLE_DIFF,
              files: ['change.txt'],
              excludedPaths: []
            })
          : result({
              relativePath: 'new.txt',
              totalBytes: 1,
              totalLines: 1,
              startLine: 1,
              endLine: 1,
              content: 'x',
              encoding: 'utf-8'
            })
  );
  const writes: ProjectResourceWriteRequest[] = [];
  let next: ProjectResourceWriteResult = writeResult();
  t.mock.method(
    api,
    'writeProjectResource',
    async (_id: string, body: ProjectResourceWriteRequest) => {
      writes.push(body);
      return next;
    }
  );
  render_(t);

  fireEvent.click(await screen.findByRole('checkbox', { name: 'Stage edit.txt' }));
  await waitFor(() => assert.equal(writes.length, 1));
  assert.equal(writes[0]!.operation, 'stage');
  assert.equal(writes[0]!.expectedHead, status.head);
  assert.equal(writes[0]!.sourceId, 'source-a');
  assert.match(writes[0]!.operationId, /^git-write-/);
  assert.deepEqual(writes[0]!.entries, [
    { path: 'edit.txt', originalPath: null, index: '.', worktree: 'M' }
  ]);
  const statusReads = () =>
    read.mock.calls.filter(call => call.arguments[1].operation === 'git_status').length;
  await waitFor(() => assert.ok(statusReads() >= 2));

  fireEvent.click(screen.getByRole('button', { name: 'Unstage all' }));
  await waitFor(() => assert.equal(writes.length, 2));
  assert.equal(writes[1]!.operation, 'unstage');
  assert.deepEqual(
    writes[1]!.entries.map(entry => entry.path),
    ['change.txt']
  );

  // Deleting an untracked file needs an explicit confirmation.
  fireEvent.click(screen.getByRole('button', { name: 'new.txt' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Delete…' }));
  assert.equal(writes.length, 2);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete file' }));
  await waitFor(() => assert.equal(writes.length, 3));
  assert.equal(writes[2]!.operation, 'discard');
  assert.equal((writes[2] as { confirmUntracked?: boolean }).confirmUntracked, true);

  // A refused precondition says so; the status is read again.
  next = writeResult('precondition_failed', { message: 'raw' });
  const before = statusReads();
  fireEvent.change(screen.getByRole('textbox', { name: /Commit to main/ }), {
    target: { value: 'Ship the change' }
  });
  fireEvent.click(screen.getByRole('button', { name: 'Commit 1 file' }));
  await waitFor(() => assert.equal(writes.length, 4));
  const commitBody = writes[3] as Extract<ProjectResourceWriteRequest, { operation: 'commit' }>;
  assert.equal(commitBody.subject, 'Ship the change');
  assert.deepEqual(commitBody.entries, status.staged);
  assert.ok(await screen.findByText(/changed since you reviewed it/));
  await waitFor(() => assert.ok(statusReads() > before));

  next = writeResult('ok', { commit: { sha: 'd'.repeat(40), subject: 'Ship the change' } });
  fireEvent.click(screen.getByRole('button', { name: 'Commit 1 file' }));
  assert.ok(await screen.findByText(/Committed dddddddd · Ship the change/));
  assert.equal(
    (screen.getByRole('textbox', { name: /Commit to main/ }) as HTMLInputElement).value,
    ''
  );
});

test('read-only resources and members without update permission get no write controls', async t => {
  let catalog = writeCatalog({ accessMode: 'read', canWrite: false });
  t.mock.method(api, 'listProjectResourceReads', async () => catalog);
  t.mock.method(api, 'readProjectResource', async () => result(status));
  const write = t.mock.method(api, 'writeProjectResource', async () => writeResult());
  render_(t);
  assert.ok(await screen.findByText(/Repository is read-only for this project/));
  assert.equal(screen.queryByRole('checkbox'), null);
  assert.equal(screen.queryByRole('form', { name: 'Commit' }), null);
  cleanup();

  catalog = writeCatalog({
    sources: [{ ...writeCatalog()[0]!.sources[0]!, supportsWrites: false }]
  });
  render_(t);
  assert.ok(
    await screen.findByText(/Update Overlord on the machine that owns this checkout to stage/)
  );
  assert.equal(screen.queryByRole('checkbox'), null);
  assert.equal(write.mock.callCount(), 0);
});

test('parses unified diffs and pairs replacements for split view', () => {
  const [file] = parseUnifiedDiff(SAMPLE_DIFF);
  assert.equal(file!.path, 'change.txt');
  assert.equal(file!.additions, 1);
  assert.equal(file!.deletions, 1);
  assert.deepEqual(
    file!.hunks[0]!.lines.map(line => [line.kind, line.oldNumber, line.newNumber]),
    [
      ['context', 1, 1],
      ['del', 2, null],
      ['add', null, 2]
    ]
  );
  const rows = splitRows(file!.hunks[0]!.lines);
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.left?.text, 'old line');
  assert.equal(rows[1]!.right?.text, 'new line');
  const binary = parseUnifiedDiff(
    'diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n'
  );
  assert.equal(binary[0]!.binary, true);
});
