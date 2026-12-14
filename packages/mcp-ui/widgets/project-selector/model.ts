import { isRecord } from '../../src/is-record.ts';

/** One project linked to the same checkout (`.overlord/project.json`). */
export type LinkedProject = {
  projectId: string;
  projectName: string;
  resourceKey: string | null;
  isPrimary: boolean;
};

/** One project a name matched, in a workspace the caller belongs to. */
export type ProjectCandidate = {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
};

/** What `overlord_resolve_project` answered, ready to render. */
export type ProjectSelectorView =
  | {
      kind: 'resolved';
      projectId: string;
      projectName: string;
      resourcePath: string | null;
      resourceKey: string | null;
      isPrimary: boolean;
      /** Other projects linked to the same checkout; empty when there is only the one. */
      otherLinked: LinkedProject[];
    }
  | { kind: 'selection'; projectRef: string; message: string; candidates: ProjectCandidate[] }
  | { kind: 'unknown' };

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function linkedProject(value: unknown): LinkedProject | null {
  if (!isRecord(value)) return null;
  const projectId = text(value.projectId);
  if (!projectId) return null;
  return {
    projectId,
    projectName: text(value.projectName) ?? projectId,
    resourceKey: text(value.resourceKey),
    isPrimary: value.isPrimary === true
  };
}

function candidate(value: unknown): ProjectCandidate | null {
  if (!isRecord(value)) return null;
  const id = text(value.id);
  const workspaceId = text(value.workspaceId);
  if (!id || !workspaceId) return null;
  return {
    id,
    name: text(value.name) ?? text(value.slug) ?? id,
    workspaceId,
    workspaceName: text(value.workspaceName) ?? text(value.workspaceSlug) ?? workspaceId
  };
}

/**
 * Reads the Protocol `discover-project` result: a resolved project (`ProjectDiscovery`) or
 * a `project_selection_required` answer listing the candidates. Anything else is
 * `unknown`, which the widget shows as a plain notice rather than guessing.
 */
export function projectSelectorView(data: unknown): ProjectSelectorView {
  if (!isRecord(data)) return { kind: 'unknown' };
  if (data.status === 'project_selection_required') {
    const projectRef = text(data.projectRef) ?? '';
    const candidates = Array.isArray(data.projects)
      ? data.projects.map(candidate).filter((item): item is ProjectCandidate => item !== null)
      : [];
    return {
      kind: 'selection',
      projectRef,
      message:
        text(data.message) ??
        `More than one project matches${projectRef ? ` "${projectRef}"` : ''}.`,
      candidates
    };
  }
  const projectId = text(data.projectId);
  if (!projectId) return { kind: 'unknown' };
  const linked = Array.isArray(data.linkedProjects)
    ? data.linkedProjects.map(linkedProject).filter((item): item is LinkedProject => item !== null)
    : [];
  const self = linked.find(item => item.projectId === projectId) ?? null;
  return {
    kind: 'resolved',
    projectId,
    projectName: text(data.projectName) ?? projectId,
    resourcePath: text(data.resourcePath),
    resourceKey: self?.resourceKey ?? null,
    isPrimary: data.isPrimary === true,
    otherLinked: linked.filter(item => item.projectId !== projectId)
  };
}

/** The chat message that picks one candidate, so the model retries with its workspace. */
export function chooseCandidateMessage(candidate: ProjectCandidate): string {
  return `Use the "${candidate.name}" project in the "${candidate.workspaceName}" workspace (projectId ${candidate.id}, workspaceId ${candidate.workspaceId}).`;
}
