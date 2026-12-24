import type {
  CreateProjectResourceBody,
  EligibleExecutionTargetDto,
  ProjectResourceDto,
  UpdateProjectExecutionTargetBody,
  WorkspaceExecutionTargetDto
} from '@overlord/contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, test, type TestContext } from 'node:test';

import { api } from '@/lib/api';

import { ProjectExecutionTargetSelector } from './ProjectExecutionTargetSelector';

afterEach(() => {
  cleanup();
  delete window.overlord;
});

const projectId = 'project';
const firstComputer = 'Computer A';
const thisComputer = 'Computer B';

function workspaceTarget(
  id: string,
  reachable = true,
  hasCurrentUserAccess = true
): WorkspaceExecutionTargetDto {
  return {
    id,
    label: id,
    type: 'local',
    status: 'active',
    ownerDisplayName: null,
    reachable,
    lastSeenAt: null,
    activeMemberAccessCount: 1,
    hasCurrentUserAccess,
    unavailableReason: null,
    runnerRegistrations: []
  };
}

function setup(
  t: TestContext,
  { zeroEligible = false, localAccess = true, cancel = false, rejectLink = false } = {}
) {
  let savedDefault: string | null = null;
  const eligible = (id: string): EligibleExecutionTargetDto => ({
    executionTargetId: id,
    deviceLabel: null,
    label: id,
    primaryResourceConnected: true,
    reachable: true,
    type: 'local'
  });
  const eligibleTargets = zeroEligible ? [] : [eligible(firstComputer)];
  let resource: ProjectResourceDto = {
    id: 'primary-resource',
    workspaceId: 'workspace',
    projectId,
    type: 'local_directory',
    label: null,
    path: '/checkout-a',
    status: 'active',
    observedAt: null,
    observationSource: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    revision: 1,
    workspaceResourceId: 'workspace-resource',
    resourceKey: 'checkout',
    isPrimary: true,
    executionTargetId: firstComputer,
    accessMode: 'read_write',
    sources: [
      {
        id: 'source-a',
        sourceKind: 'local_checkout',
        launchDefaults: {},
        observedRevision: null,
        observedContentDigest: null,
        executionTargetId: firstComputer,
        descriptor: { path: '/checkout-a' }
      }
    ]
  };
  const selection = () => ({
    selectedExecutionTargetId:
      savedDefault ?? (eligibleTargets.length === 1 ? eligibleTargets[0]!.executionTargetId : null),
    eligibleTargets: [...eligibleTargets]
  });

  t.mock.method(api, 'getProject', async () => ({ id: projectId, workspaceId: 'workspace' }));
  t.mock.method(api, 'getLaunchSettings', async () => ({ executionTargetId: thisComputer }));
  t.mock.method(api, 'getWorkspaceExecutionTargets', async () => [
    workspaceTarget(firstComputer),
    workspaceTarget(thisComputer, true, localAccess),
    workspaceTarget('Private computer', true, false),
    workspaceTarget('Offline computer', false)
  ]);
  t.mock.method(api, 'listProjectResources', async () => [resource]);
  t.mock.method(api, 'getProjectExecutionTarget', async () => selection());
  const link = t.mock.method(
    api,
    'createProjectResource',
    async (id: string, body: CreateProjectResourceBody) => {
      assert.equal(id, projectId);
      assert.deepEqual(body, {
        directoryPath: '/checkout-b',
        executionTargetId: thisComputer,
        isPrimary: false,
        resourceKey: 'checkout',
        workspaceResourceId: 'workspace-resource'
      });
      if (rejectLink) throw new Error('You cannot edit this project.');
      resource = {
        ...resource,
        sources: [
          ...resource.sources,
          {
            ...resource.sources[0]!,
            id: 'source-b',
            executionTargetId: thisComputer,
            descriptor: { path: '/checkout-b' }
          }
        ]
      };
      eligibleTargets.push(eligible(thisComputer));
      return resource;
    }
  );
  const save = t.mock.method(
    api,
    'updateProjectExecutionTarget',
    async (id: string, body: UpdateProjectExecutionTargetBody) => {
      assert.equal(id, projectId);
      savedDefault = body.executionTargetId ?? null;
      return selection();
    }
  );
  const writeMetadata = t.mock.fn<OverlordDesktopBridge['writeProjectMetadata']>(async input => {
    assert.equal(input.directoryPath, '/checkout-b');
    assert.equal(input.executionTargetId, thisComputer);
    assert.equal(input.resourceId, resource.id);
    return true;
  });
  const chooseDirectory = t.mock.fn(async () => (cancel ? null : '/checkout-b'));
  window.overlord = {
    chooseDirectory,
    writeProjectMetadata: writeMetadata
  } as unknown as OverlordDesktopBridge;

  function mount() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } }
    });
    return render(
      <QueryClientProvider client={client}>
        <ProjectExecutionTargetSelector projectId={projectId} />
      </QueryClientProvider>
    );
  }
  return { mount, link, save, chooseDirectory, writeMetadata, getResource: () => resource };
}

for (const zeroEligible of [false, true]) {
  test(`connects a checkout and offers a default with ${zeroEligible ? 'zero' : 'one'} eligible computer`, async t => {
    const fixture = setup(t, { zeroEligible });
    const view = fixture.mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Execution target' }));
    assert.ok(await screen.findByText('Offline computer'));
    assert.ok(screen.getByText(/Primary checkout is not linked · Offline/));
    assert.equal(screen.queryByText('Private computer'), null);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect this computer' }));
    const setDefault = await screen.findByRole('button', { name: 'Set as project default' });
    await waitFor(() => assert.equal((setDefault as HTMLButtonElement).disabled, false));
    assert.equal(fixture.link.mock.callCount(), 1);
    assert.deepEqual(
      fixture.getResource().sources.map(source => source.executionTargetId),
      [firstComputer, thisComputer]
    );
    assert.equal(fixture.writeMetadata.mock.callCount(), 1);
    assert.equal(fixture.save.mock.callCount(), 0);
    fireEvent.click(setDefault);
    await waitFor(() => assert.equal(fixture.save.mock.callCount(), 1));
    view.unmount();
    fixture.mount();
    const trigger = await screen.findByRole('button', { name: 'Execution target' });
    await waitFor(() => assert.match(trigger.textContent ?? '', /Computer B/));
    if (!zeroEligible) {
      fireEvent.click(trigger);
      assert.equal(
        (await screen.findByRole('option', { name: /Computer A/ })).hasAttribute('disabled'),
        false
      );
      assert.equal(
        (await screen.findByRole('option', { name: /Computer B/ })).getAttribute('aria-selected'),
        'true'
      );
    }
  });
}

test('hides the local computer when its workspace grant is absent', async t => {
  const fixture = setup(t, { localAccess: false });
  fixture.mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Execution target' }));
  await screen.findByText('Offline computer');
  assert.equal(screen.queryByText(thisComputer), null);
  assert.equal(screen.queryByRole('button', { name: 'Connect this computer' }), null);
  assert.equal(fixture.chooseDirectory.mock.callCount(), 0);
  assert.equal(fixture.link.mock.callCount(), 0);
});

for (const cancel of [false, true]) {
  test(`${cancel ? 'Cancelling the picker' : 'A rejected source link'} preserves the selected computer`, async t => {
    const fixture = setup(t, { cancel, rejectLink: !cancel });
    fixture.mount();
    const trigger = await screen.findByRole('button', { name: 'Execution target' });
    fireEvent.click(trigger);
    const connect = await screen.findByRole('button', { name: 'Connect this computer' });
    fireEvent.click(connect);
    await waitFor(() => assert.equal((connect as HTMLButtonElement).disabled, false));
    if (!cancel) assert.match((await screen.findByRole('alert')).textContent ?? '', /cannot edit/);
    assert.equal(fixture.link.mock.callCount(), cancel ? 0 : 1);
    assert.equal(fixture.save.mock.callCount(), 0);
    assert.equal(fixture.writeMetadata.mock.callCount(), 0);
    assert.match(trigger.textContent ?? '', /Computer A/);
    assert.equal(screen.queryByRole('button', { name: 'Set as project default' }), null);
  });
}
