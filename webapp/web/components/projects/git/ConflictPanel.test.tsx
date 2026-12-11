import type {
  MissionDetailDto,
  ProjectResourceMissionOwner,
  ProjectResourceReadCatalog,
  ProjectResourceReadRequest,
  ProjectResourceReadResult,
  ProjectResourceWriteRequest,
  ProjectResourceWriteResult,
  RepositoryConflictStateData
} from '@overlord/contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { api } from '@/lib/api';
import { ResourceAccountContext } from '@/lib/resource-account';

import { conflictBrief, conflictHeadline } from './ConflictPanel.tsx';
import { ProjectGitWorkspace } from './ProjectGitWorkspace.tsx';

const HEAD = 'a'.repeat(40);
const INCOMING = 'b'.repeat(40);

function result(
  data: ProjectResourceReadResult['data'],
  outcome: ProjectResourceReadResult['outcome'] = 'ok'
): ProjectResourceReadResult {
  return {
    outcome,
    branch: 'main',
    message: null,
    observedAt: '2026-12-01T12:00:00Z',
    truncated: false,
    data
  };
}

function writeResult(message: string | null = null): ProjectResourceWriteResult {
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

const owner: ProjectResourceMissionOwner = {
  missionId: 'mission-uuid',
  missionDisplayId: 'coo:1371',
  missionTitle: 'CI release on main',
  objectiveId: 'objective-uuid',
  objectiveDisplayId: 'coo:1371.ab12',
  objectiveTitle: 'Gate releases',
  evidence: 'change_ledger'
};

function catalog(supportsConflicts: boolean, canWrite = true): ProjectResourceReadCatalog {
  return [
    {
      id: 'git',
      resourceKey: 'repo',
      label: 'Repository',
      hasGitSource: true,
      accessMode: 'read_write',
      canWrite,
      sources: [
        {
          sourceId: 'source-a',
          sourceRevision: 1,
          executionTargetId: 'target-a',
          targetLabel: 'Studio Mac',
          availability: 'ready',
          supportsWrites: true,
          supportsSync: true,
          supportsBranches: true,
          supportsConflicts
        }
      ]
    }
  ];
}

function setup(
  t: { after: (fn: () => void) => void; mock: typeof test.mock },
  {
    supportsConflicts = true,
    canWrite = true,
    conflicted = [{ path: 'contract/VERSION', originalPath: null, index: 'U', worktree: 'U' }]
  }: {
    supportsConflicts?: boolean;
    canWrite?: boolean;
    conflicted?: Array<{ path: string; originalPath: null; index: string; worktree: string }>;
  } = {}
) {
  const state: { conflicted: typeof conflicted } = { conflicted };
  t.mock.method(api, 'listProjectResourceReads', async () => catalog(supportsConflicts, canWrite));
  const read = t.mock.method(
    api,
    'readProjectResource',
    async (_projectId: string, request: ProjectResourceReadRequest) => {
      switch (request.operation) {
        case 'git_status':
          return result({
            branch: 'main',
            head: HEAD,
            upstream: null,
            ahead: null,
            behind: null,
            staged: [{ path: 'b.txt', originalPath: null, index: 'M', worktree: '.' }],
            unstaged: [],
            conflicted: state.conflicted,
            untracked: []
          });
        case 'conflict_state': {
          const data: RepositoryConflictStateData = {
            operation: 'merge',
            branch: 'main',
            head: HEAD,
            incoming: { sha: INCOMING, label: 'origin/main' },
            onto: null,
            step: null,
            message: "Merge remote-tracking branch 'origin/main'",
            conflicted: state.conflicted.map(entry => ({
              path: entry.path,
              index: entry.index,
              worktree: entry.worktree,
              markers: entry.path === 'contract/VERSION'
            })),
            conflictedTruncated: false,
            stagedCount: 1
          };
          return result(data);
        }
        case 'change_attribution':
          return result({
            files: request.paths.includes('contract/VERSION')
              ? [{ path: 'contract/VERSION', owners: [owner] }]
              : [],
            commits: []
          });
        default:
          return result(null, 'unavailable');
      }
    }
  );
  const write = t.mock.method(
    api,
    'writeProjectResource',
    async (_projectId: string, body: ProjectResourceWriteRequest) => {
      if (body.operation === 'conflict_resolve') state.conflicted = [];
      return writeResult(body.operation === 'conflict_resolve' ? 'Marked 1 file resolved.' : null);
    }
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  t.after(() => {
    cleanup();
    client.clear();
    window.localStorage.clear();
  });
  render(
    <QueryClientProvider client={client}>
      <ResourceAccountContext.Provider value="reader">
        <ProjectGitWorkspace
          projectId="project"
          editorLink={(target, path) =>
            target.executionTargetId === 'target-a' ? `vscode://file/repo/${path}` : null
          }
        />
      </ResourceAccountContext.Provider>
    </QueryClientProvider>
  );
  return { read, write };
}

test('a merge conflict shows the operation, files, editor links and verified mission chips', async t => {
  const { read } = setup(t);
  const panel = await screen.findByRole('region', { name: 'Conflicts' });
  assert.ok(await within(panel).findByText('Merging origin/main into main · 1 file needs you'));
  assert.ok(within(panel).getByText('Commit is locked until every conflict is marked resolved.'));
  const editor = within(panel).getByRole('link', { name: 'Open contract/VERSION in editor' });
  assert.equal(editor.getAttribute('href'), 'vscode://file/repo/contract/VERSION');
  const chip = await within(panel).findByRole('link', { name: /Mission coo:1371/ });
  assert.equal(chip.getAttribute('href'), '/projects/project/missions/mission-uuid');
  // Continue waits until every conflict is resolved; commit is blocked meanwhile.
  assert.equal(
    (within(panel).getByRole('button', { name: 'Continue merge' }) as HTMLButtonElement).disabled,
    true
  );
  const attribution = read.mock.calls.find(
    call => call.arguments[1].operation === 'change_attribution'
  )?.arguments[1];
  assert.deepEqual(attribution && 'paths' in attribution ? attribution.paths : null, [
    'b.txt',
    'contract/VERSION'
  ]);
  // Files with no verified attribution get no chip.
  const staged = screen.getByRole('button', { name: 'b.txt' }).closest('li')!;
  assert.equal(within(staged).queryByRole('link'), null);
});

test('mark resolved asks before staging conflict markers, then continue sends the reviewed merge', async t => {
  const { write } = setup(t);
  const panel = await screen.findByRole('region', { name: 'Conflicts' });
  fireEvent.click(
    await within(panel).findByRole('button', { name: 'Mark contract/VERSION resolved' })
  );
  assert.ok(await screen.findByText('This file still has conflict markers'));
  assert.equal(write.mock.callCount(), 0);
  fireEvent.click(screen.getByRole('button', { name: 'Stage as is' }));
  await waitFor(() => assert.equal(write.mock.callCount(), 1));
  const body = write.mock.calls[0]!.arguments[1];
  assert.equal(body.operation, 'conflict_resolve');
  assert.deepEqual('entries' in body ? body.entries : null, [
    { path: 'contract/VERSION', originalPath: null, index: 'U', worktree: 'U' }
  ]);
  assert.equal('allowMarkers' in body ? body.allowMarkers : null, true);
  assert.equal('expectedHead' in body ? body.expectedHead : null, HEAD);

  const continueButton = await screen.findByRole('button', { name: 'Continue merge' });
  await waitFor(() => assert.equal((continueButton as HTMLButtonElement).disabled, false));
  fireEvent.click(continueButton);
  await waitFor(() => assert.equal(write.mock.callCount(), 2));
  const next = write.mock.calls[1]!.arguments[1];
  assert.equal(next.operation, 'conflict_continue');
  assert.equal('expectedOperation' in next ? next.expectedOperation : null, 'merge');
});

test('abort needs confirmation', async t => {
  const { write } = setup(t);
  fireEvent.click(await screen.findByRole('button', { name: 'Abort merge…' }));
  assert.ok(await screen.findByText('Abort the merge?'));
  fireEvent.click(screen.getByRole('button', { name: 'Keep resolving' }));
  assert.equal(write.mock.callCount(), 0);
  fireEvent.click(await screen.findByRole('button', { name: 'Abort merge…' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Abort merge' }));
  await waitFor(() => assert.equal(write.mock.callCount(), 1));
  assert.equal(write.mock.calls[0]!.arguments[1].operation, 'conflict_abort');
});

test('hand to an agent creates an objective with the conflict context', async t => {
  setup(t);
  const created = t.mock.method(
    api,
    'createMission',
    async () => ({ id: 'new-mission', displayId: 'coo:1400' }) as MissionDetailDto
  );
  const addObjective = t.mock.method(api, 'createObjective', async () => ({}) as never);
  fireEvent.click(await screen.findByRole('button', { name: 'Hand to an agent' }));
  // Missions Overlord's records tie to the conflicted files are offered too.
  assert.ok(await screen.findByText('CI release on main'));
  fireEvent.change(screen.getByLabelText('Notes for the agent'), {
    target: { value: 'Prefer the release branch version.' }
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create objective' }));
  await waitFor(() => assert.equal(created.mock.callCount(), 1));
  assert.equal(addObjective.mock.callCount(), 0);
  const body = created.mock.calls[0]!.arguments[0];
  assert.ok(body);
  assert.equal(body.projectId, 'project');
  const objective = body.objectives![0]!;
  assert.equal(objective.resourceKey, 'repo');
  assert.match(objective.instructions, /contract\/VERSION \(both modified\)/);
  assert.match(objective.instructions, /Merging origin\/main into main/);
  assert.match(objective.instructions, /Do not commit, continue or abort the merge/);
  assert.match(objective.instructions, /Prefer the release branch version\./);
  const link = await screen.findByRole('link', { name: 'Open mission' });
  assert.equal(link.getAttribute('href'), '/projects/project/missions/new-mission');
});

test('an older runner shows the conflict without actions and explains the update', async t => {
  setup(t, { supportsConflicts: false });
  const panel = await screen.findByRole('region', { name: 'Conflicts' });
  assert.ok(
    await within(panel).findByText(
      'Update Overlord on the machine that owns this checkout to resolve, abort or continue from here.'
    )
  );
  assert.equal(within(panel).queryByRole('button', { name: /Mark .* resolved/ }), null);
  assert.equal(within(panel).queryByRole('button', { name: 'Abort merge…' }), null);
});

test('members without write access see the conflict but no actions', async t => {
  setup(t, { canWrite: false });
  const panel = await screen.findByRole('region', { name: 'Conflicts' });
  assert.ok(await within(panel).findByText(/Merging origin\/main into main/));
  // Only the file itself stays selectable; no resolve, abort, continue or hand-off.
  assert.deepEqual(
    within(panel)
      .getAllByRole('button')
      .map(button => button.getAttribute('aria-label') ?? button.textContent),
    ['contract/VERSION']
  );
});

test('headline and brief describe rebases with their step', () => {
  const state: RepositoryConflictStateData = {
    operation: 'rebase',
    branch: 'topic',
    head: HEAD,
    incoming: { sha: INCOMING, label: null },
    onto: 'c'.repeat(40),
    step: { current: 2, total: 5 },
    message: 'topic change',
    conflicted: [],
    conflictedTruncated: false,
    stagedCount: 0
  };
  assert.equal(
    conflictHeadline(state, 0),
    'Rebasing topic onto cccccccc · commit 2 of 5 · every conflict is resolved'
  );
  const brief = conflictBrief({
    state,
    conflicted: [{ path: 'a.txt', index: 'D', worktree: 'U' }],
    resourceLabel: 'Repository',
    resourceKey: 'repo',
    targetLabel: 'Studio Mac',
    notes: ''
  });
  assert.match(brief, /in-progress rebase in the `repo` checkout \(Repository\) on Studio Mac/);
  assert.match(brief, /a\.txt \(deleted by us\)/);
  assert.doesNotMatch(brief, /Notes from the user/);
});
