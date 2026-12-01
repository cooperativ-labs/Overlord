import { createContext, useCallback, useContext } from 'react';

import { buildEditorFileHref } from '@/lib/helpers/editor-scheme';
import { useLaunchSettings, useProfile, useProjectResources } from '@/lib/queries';

/** The checkout a file belongs to, as the Git workspace knows it. */
export interface EditorTarget {
  resourceId: string;
  sourceId: string;
  executionTargetId: string;
}

/** An editor URL for one file, or null when it cannot open on this machine. */
export type EditorLink = (target: EditorTarget, relativePath: string) => string | null;

export const EditorLinkContext = createContext<EditorLink | null>(null);

export function useEditorLink(): EditorLink | null {
  return useContext(EditorLinkContext);
}

function joinPath(root: string, relativePath: string) {
  const separator = /^[A-Za-z]:\\/.test(root) || root.includes('\\') ? '\\' : '/';
  const trimmed = root.endsWith(separator) ? root.slice(0, -1) : root;
  return `${trimmed}${separator}${relativePath.split('/').join(separator)}`;
}

/**
 * Opens files in the user's editor only for a checkout on this machine: the
 * source's runner is this app's own execution target, so the source's
 * recorded path is a local path. Anywhere else, nothing is offered.
 */
export function useEditorLinks(projectId: string, workspaceId: string | null): EditorLink | null {
  const resources = useProjectResources(projectId);
  const launch = useLaunchSettings(workspaceId, { enabled: Boolean(workspaceId) });
  const profile = useProfile();
  const localTargetId = launch.data?.executionTargetId ?? null;
  const scheme = profile.data?.editorScheme ?? null;
  const list = resources.data;
  const link = useCallback<EditorLink>(
    (target, relativePath) => {
      if (!localTargetId || target.executionTargetId !== localTargetId) return null;
      const source = list
        ?.find(resource => resource.id === target.resourceId)
        ?.sources.find(entry => entry.id === target.sourceId);
      const root = source?.descriptor.path;
      if (source?.executionTargetId !== localTargetId || typeof root !== 'string' || !root) {
        return null;
      }
      return buildEditorFileHref(joinPath(root, relativePath), scheme);
    },
    [list, localTargetId, scheme]
  );
  return localTargetId ? link : null;
}
