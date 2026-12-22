import { ProjectSwatch } from '@/components/projects/ProjectSwatch.tsx';
import { groupProjectsByOwnWorkspace } from '@/lib/group-projects-by-workspace.ts';
import { cn } from '@/lib/utils';

import type { ProjectOption } from './quick-task-helpers';

type ProjectPickerPanelProps = {
  projects: ProjectOption[];
  selectedProjectId: string;
  onSelect: (projectId: string) => void;
  onSelectInbox: () => void;
};

export function ProjectPickerPanel({
  projects,
  selectedProjectId,
  onSelect,
  onSelectInbox
}: ProjectPickerPanelProps) {
  // Projects can span every workspace the caller is a member of (coo:324);
  // label the groups only when more than one workspace is represented.
  const groups = groupProjectsByOwnWorkspace(projects);
  const showWorkspaceGroups = groups.length > 1;

  return (
    <div className="electron-no-drag rounded-xl border bg-background/95 p-2 shadow-lg backdrop-blur-md">
      <button
        type="button"
        onClick={onSelectInbox}
        className={cn(
          'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted',
          !selectedProjectId && 'bg-muted/60'
        )}
      >
        <ProjectSwatch empty shrink={false} />
        <span className="truncate">No project (Inbox)</span>
      </button>
      {projects.length === 0 ? (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">No projects</p>
      ) : (
        groups.map(group => (
          <div key={group.workspace.id}>
            {showWorkspaceGroups ? (
              <p className="px-2 pb-0.5 pt-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {group.workspace.name ?? 'Workspace'}
              </p>
            ) : null}
            {group.projects.map(project => (
              <button
                key={project.id}
                type="button"
                onClick={() => onSelect(project.id)}
                className={cn(
                  'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted',
                  project.id === selectedProjectId && 'bg-muted/60'
                )}
              >
                <ProjectSwatch color={project.color} shrink={false} />
                <span className="truncate">{project.name}</span>
              </button>
            ))}
          </div>
        ))
      )}
    </div>
  );
}
