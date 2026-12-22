import { useState } from 'react';

import { DEFAULT_PROJECT_COLOR } from '@/components/projects/ProjectColorSetter';
import type { ButtonLoadingState } from '@/components/ui/loading-button';
import { errorMessage } from '@/lib/error-message.ts';
import { useUpdateProject } from '@/lib/queries';

export type ProjectColorSettleReason = 'unchanged' | 'saved';

type UseProjectNameColorEditorOptions = {
  projectId: string;
  initialName: string;
  initialColor: string | null;
  /** Called when a name save finishes, is a no-op, or is cancelled (e.g. to leave inline edit mode). */
  closeNameEditor?: () => void;
  /** Called when a colour pick is a no-op or has been saved (e.g. to close a colour menu). */
  closeColorEditor?: (reason: ProjectColorSettleReason) => void;
  /** Ignore colour picks while any update for this project is in flight. */
  ignoreColorWhilePending?: boolean;
};

/**
 * Shared name/colour editing workflow for a project: local saved values that
 * follow the server props, trimmed name saves, lower-cased colour saves, and
 * per-field loading state and error messages.
 */
export function useProjectNameColorEditor({
  projectId,
  initialName,
  initialColor,
  closeNameEditor,
  closeColorEditor,
  ignoreColorWhilePending = false
}: UseProjectNameColorEditorOptions) {
  const updateProject = useUpdateProject(projectId);
  const initialSavedColor = initialColor ?? DEFAULT_PROJECT_COLOR;
  const [name, setName] = useState(initialName);
  const [savedName, setSavedName] = useState(initialName);
  const [savedColor, setSavedColor] = useState(initialSavedColor);
  const [nameSaveState, setNameSaveState] = useState<ButtonLoadingState>('default');
  const [colorSaveState, setColorSaveState] = useState<ButtonLoadingState>('default');
  const [nameError, setNameError] = useState<string | null>(null);
  const [colorError, setColorError] = useState<string | null>(null);

  // Follow server-side changes to the project's name and colour.
  const [syncedName, setSyncedName] = useState(initialName);
  const [syncedColor, setSyncedColor] = useState(initialSavedColor);
  if (syncedName !== initialName) {
    setSyncedName(initialName);
    setName(initialName);
    setSavedName(initialName);
  }
  if (syncedColor !== initialSavedColor) {
    setSyncedColor(initialSavedColor);
    setSavedColor(initialSavedColor);
  }

  /** Discard local edits and feedback, restoring the current server values. */
  function reset() {
    setName(initialName);
    setSavedName(initialName);
    setSavedColor(initialSavedColor);
    setNameSaveState('default');
    setNameError(null);
    setColorError(null);
  }

  async function handleSaveName() {
    const trimmed = name.trim();
    if (trimmed === savedName) {
      closeNameEditor?.();
      return;
    }

    setNameSaveState('loading');
    setNameError(null);

    try {
      await updateProject.mutateAsync({ name: trimmed });
      setSavedName(trimmed);
      setNameSaveState('success');
      closeNameEditor?.();
    } catch (error) {
      setNameSaveState('error');
      setNameError(errorMessage(error, 'Failed to update name.'));
    }
  }

  function cancelNameEdit() {
    setName(savedName);
    setNameError(null);
    closeNameEditor?.();
  }

  async function handleSelectColor(color: string) {
    if (ignoreColorWhilePending && updateProject.isPending) return;
    if (color.toLowerCase() === savedColor.toLowerCase()) {
      closeColorEditor?.('unchanged');
      return;
    }

    setColorSaveState('loading');
    setColorError(null);

    try {
      await updateProject.mutateAsync({ color: color.toLowerCase() });
      setSavedColor(color.toLowerCase());
      setColorSaveState('success');
      closeColorEditor?.('saved');
    } catch (error) {
      setColorSaveState('error');
      setColorError(errorMessage(error, 'Failed to update color.'));
    }
  }

  return {
    updateProject,
    name,
    setName,
    savedName,
    savedColor,
    nameSaveState,
    setNameSaveState,
    colorSaveState,
    nameError,
    colorError,
    handleSaveName,
    cancelNameEdit,
    handleSelectColor,
    reset
  };
}
