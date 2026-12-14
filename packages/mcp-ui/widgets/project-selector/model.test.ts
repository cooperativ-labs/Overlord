import assert from 'node:assert/strict';
import { test } from 'node:test';

import { chooseCandidateMessage, projectSelectorView } from './model.ts';

test('a resolved project carries its checkout and other linked projects', () => {
  const view = projectSelectorView({
    projectId: 'p1',
    projectName: 'Overlord',
    resourceId: 'r1',
    resourcePath: '/work/overlord',
    isPrimary: true,
    linkedProjects: [
      {
        projectId: 'p1',
        projectName: 'Overlord',
        resourceId: 'r1',
        resourceKey: 'primary',
        isPrimary: true
      },
      {
        projectId: 'p2',
        projectName: 'Docs',
        resourceId: 'r2',
        resourceKey: 'docs',
        isPrimary: false
      }
    ]
  });
  assert.deepEqual(view, {
    kind: 'resolved',
    projectId: 'p1',
    projectName: 'Overlord',
    resourcePath: '/work/overlord',
    resourceKey: 'primary',
    isPrimary: true,
    otherLinked: [{ projectId: 'p2', projectName: 'Docs', resourceKey: 'docs', isPrimary: false }]
  });
});

test('a project without a checkout resolves with no path and no linked projects', () => {
  const view = projectSelectorView({
    projectId: 'p1',
    projectName: 'Overlord',
    resourceId: null,
    resourcePath: null,
    isPrimary: false,
    linkedProjects: [
      {
        projectId: 'p1',
        projectName: 'Overlord',
        resourceId: null,
        resourceKey: null,
        isPrimary: false
      }
    ]
  });
  assert.equal(view.kind, 'resolved');
  if (view.kind !== 'resolved') return;
  assert.equal(view.resourcePath, null);
  assert.equal(view.resourceKey, null);
  assert.deepEqual(view.otherLinked, []);
});

test('an ambiguous name lists the candidates with their workspaces', () => {
  const view = projectSelectorView({
    status: 'project_selection_required',
    message: 'More than one project matches "Web".',
    projectRef: 'Web',
    projects: [
      {
        id: 'a',
        name: 'Web',
        slug: 'web',
        workspaceId: 'w1',
        workspaceName: 'Acme',
        workspaceSlug: 'acme'
      },
      {
        id: 'b',
        name: 'Web',
        slug: 'web',
        workspaceId: 'w2',
        workspaceName: '',
        workspaceSlug: 'beta'
      },
      { id: 'c' }
    ]
  });
  assert.deepEqual(view, {
    kind: 'selection',
    projectRef: 'Web',
    message: 'More than one project matches "Web".',
    candidates: [
      { id: 'a', name: 'Web', workspaceId: 'w1', workspaceName: 'Acme' },
      { id: 'b', name: 'Web', workspaceId: 'w2', workspaceName: 'beta' }
    ]
  });
});

test('anything else is unknown', () => {
  assert.deepEqual(projectSelectorView(null), { kind: 'unknown' });
  assert.deepEqual(projectSelectorView({ foo: 1 }), { kind: 'unknown' });
});

test('choosing a candidate names its project and workspace ids', () => {
  assert.equal(
    chooseCandidateMessage({ id: 'a', name: 'Web', workspaceId: 'w1', workspaceName: 'Acme' }),
    'Use the "Web" project in the "Acme" workspace (projectId a, workspaceId w1).'
  );
});
