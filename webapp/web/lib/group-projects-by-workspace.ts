export type WorkspaceProjectGroup<W, P> = {
  workspace: W;
  projects: P[];
};

/**
 * Groups projects under the workspaces they belong to, in workspace order,
 * dropping workspaces with no projects. Pickers label the groups only when
 * more than one group is returned.
 */
export function groupProjectsByWorkspace<
  W extends { id: string },
  P extends { workspaceId: string }
>(workspaces: readonly W[], projects: readonly P[]): Array<WorkspaceProjectGroup<W, P>> {
  return workspaces
    .map(workspace => ({
      workspace,
      projects: projects.filter(project => project.workspaceId === workspace.id)
    }))
    .filter(group => group.projects.length > 0);
}

/**
 * Groups projects that carry their own workspace name, in order of first
 * appearance. A group is named after its first project's workspace name.
 */
export function groupProjectsByOwnWorkspace<
  P extends { workspaceId: string; workspaceName: string | null }
>(projects: readonly P[]): Array<WorkspaceProjectGroup<{ id: string; name: string | null }, P>> {
  const workspaces: Array<{ id: string; name: string | null }> = [];
  for (const project of projects) {
    if (!workspaces.some(workspace => workspace.id === project.workspaceId)) {
      workspaces.push({ id: project.workspaceId, name: project.workspaceName });
    }
  }
  return groupProjectsByWorkspace(workspaces, projects);
}
