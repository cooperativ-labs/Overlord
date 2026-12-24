import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  groupProjectsByOwnWorkspace,
  groupProjectsByWorkspace
} from './group-projects-by-workspace.ts';

describe('groupProjectsByWorkspace', () => {
  it('groups in workspace order and drops empty workspaces', () => {
    const workspaces = [
      { id: 'b', name: 'B' },
      { id: 'empty', name: 'Empty' },
      { id: 'a', name: 'A' }
    ];
    const projects = [
      { id: '1', workspaceId: 'a' },
      { id: '2', workspaceId: 'b' },
      { id: '3', workspaceId: 'a' },
      { id: '4', workspaceId: 'unknown' }
    ];
    assert.deepEqual(groupProjectsByWorkspace(workspaces, projects), [
      { workspace: workspaces[0], projects: [projects[1]] },
      { workspace: workspaces[2], projects: [projects[0], projects[2]] }
    ]);
  });
});

describe('groupProjectsByOwnWorkspace', () => {
  it('groups by first appearance and names groups after the first project', () => {
    const projects = [
      { id: '1', workspaceId: 'a', workspaceName: null },
      { id: '2', workspaceId: 'b', workspaceName: 'B' },
      { id: '3', workspaceId: 'a', workspaceName: 'A' }
    ];
    assert.deepEqual(groupProjectsByOwnWorkspace(projects), [
      { workspace: { id: 'a', name: null }, projects: [projects[0], projects[2]] },
      { workspace: { id: 'b', name: 'B' }, projects: [projects[1]] }
    ]);
  });
});
