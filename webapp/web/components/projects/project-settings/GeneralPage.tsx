import type { ProjectDto } from '@overlord/contract';
import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';

import {
  DEFAULT_PROJECT_COLOR,
  ProjectColorSetter
} from '@/components/projects/ProjectColorSetter';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { ButtonLoadingState } from '@/components/ui/loading-button';
import { LoadingButton } from '@/components/ui/loading-button';
import { Textarea } from '@/components/ui/textarea';
import { errorMessage } from '@/lib/error-message.ts';
import { useCopyToClipboard } from '@/lib/hooks/use-copy-to-clipboard';
import { useUpdateProject } from '@/lib/queries';

type GeneralPageProps = {
  open: boolean;
  project: ProjectDto;
  onOpenChange: (open: boolean) => void;
  onNavigateToIntegrations: () => void;
};

export function GeneralPage({ open, project, onNavigateToIntegrations }: GeneralPageProps) {
  const updateProject = useUpdateProject(project.id);
  const [name, setName] = useState(project.name);
  const [savedName, setSavedName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? '');
  const [savedDescription, setSavedDescription] = useState(project.description ?? '');
  const savedAttachInstructions = project.attachInstructions ?? '';
  const [attachInstructions, setAttachInstructions] = useState(savedAttachInstructions);
  const [attachInstructionsSaveState, setAttachInstructionsSaveState] =
    useState<ButtonLoadingState>('default');
  const [attachInstructionsError, setAttachInstructionsError] = useState<string | null>(null);
  const [savedColor, setSavedColor] = useState(project.color ?? DEFAULT_PROJECT_COLOR);
  const [nameSaveState, setNameSaveState] = useState<ButtonLoadingState>('default');
  const [descriptionSaveState, setDescriptionSaveState] = useState<ButtonLoadingState>('default');
  const [nameError, setNameError] = useState<string | null>(null);
  const [descriptionError, setDescriptionError] = useState<string | null>(null);
  const [colorError, setColorError] = useState<string | null>(null);
  const { copied, copy } = useCopyToClipboard();

  useEffect(() => {
    if (!open) return;
    setName(project.name);
    setSavedName(project.name);
    setDescription(project.description ?? '');
    setSavedDescription(project.description ?? '');
    setSavedColor(project.color ?? DEFAULT_PROJECT_COLOR);
    setNameSaveState('default');
    setDescriptionSaveState('default');
    setNameError(null);
    setDescriptionError(null);
    setColorError(null);
  }, [open, project]);

  useEffect(() => {
    if (!open) return;
    setAttachInstructions(savedAttachInstructions);
    setAttachInstructionsSaveState('default');
    setAttachInstructionsError(null);
  }, [open, project.id, savedAttachInstructions]);

  async function handleSaveName() {
    const trimmed = name.trim();
    if (trimmed === savedName) return;

    setNameSaveState('loading');
    setNameError(null);

    try {
      await updateProject.mutateAsync({ name: trimmed });
      setSavedName(trimmed);
      setNameSaveState('success');
    } catch (error) {
      setNameSaveState('error');
      setNameError(errorMessage(error, 'Failed to update name.'));
    }
  }

  async function handleSaveDescription() {
    const trimmed = description.trim();
    const nextDescription = trimmed.length > 0 ? trimmed : null;
    const saved = savedDescription.trim().length > 0 ? savedDescription.trim() : null;
    if (nextDescription === saved) return;

    setDescriptionSaveState('loading');
    setDescriptionError(null);

    try {
      await updateProject.mutateAsync({ description: nextDescription });
      setSavedDescription(trimmed);
      setDescriptionSaveState('success');
    } catch (error) {
      setDescriptionSaveState('error');
      setDescriptionError(errorMessage(error, 'Failed to update description.'));
    }
  }

  async function handleSelectColor(color: string) {
    if (color.toLowerCase() === savedColor.toLowerCase()) return;

    setColorError(null);

    try {
      await updateProject.mutateAsync({ color: color.toLowerCase() });
      setSavedColor(color.toLowerCase());
    } catch (error) {
      setColorError(errorMessage(error, 'Failed to update color.'));
    }
  }

  async function handleSaveAttachInstructions() {
    const trimmed = attachInstructions.trim();
    if (trimmed === savedAttachInstructions || updateProject.isPending) return;

    setAttachInstructionsSaveState('loading');
    setAttachInstructionsError(null);
    try {
      await updateProject.mutateAsync({ attachInstructions: trimmed || null });
      setAttachInstructionsSaveState('success');
    } catch (error) {
      setAttachInstructionsSaveState('error');
      setAttachInstructionsError(errorMessage(error, 'Failed to save attach instructions.'));
    }
  }

  async function handleCopyProjectId() {
    try {
      await copy(project.id);
    } catch {
      /* clipboard unavailable */
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-base font-medium">General</h2>
      </div>

      <div className="grid max-w-lg gap-2">
        <Label htmlFor="project-settings-name">Name</Label>
        <div className="flex gap-2">
          <Input
            id="project-settings-name"
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="e.g. Mobile App"
            className="h-8"
            onBlur={handleSaveName}
            onKeyDown={e => {
              if (e.key === 'Enter') void handleSaveName();
            }}
            disabled={nameSaveState === 'loading'}
          />
          <LoadingButton
            buttonState={nameSaveState}
            setButtonState={setNameSaveState}
            text="Save"
            loadingText="Saving…"
            successText="Saved"
            errorText="Retry"
            reset
            size="sm"
            variant="outline"
            className="h-8 shrink-0"
            onClick={handleSaveName}
          />
        </div>
        {nameError ? <p className="text-xs text-destructive">{nameError}</p> : null}
      </div>

      <div className="grid max-w-lg gap-2">
        <Label htmlFor="project-settings-description">Description</Label>
        <Textarea
          id="project-settings-description"
          value={description}
          onChange={e => setDescription(e.target.value)}
          placeholder="What is this project for?"
          rows={3}
          onBlur={handleSaveDescription}
          disabled={descriptionSaveState === 'loading'}
        />
        <div className="flex items-center gap-2">
          <LoadingButton
            buttonState={descriptionSaveState}
            setButtonState={setDescriptionSaveState}
            text="Save description"
            loadingText="Saving…"
            successText="Saved"
            errorText="Retry"
            reset
            size="sm"
            variant="outline"
            onClick={handleSaveDescription}
          />
        </div>
        {descriptionError ? <p className="text-xs text-destructive">{descriptionError}</p> : null}
      </div>

      <div className="grid max-w-lg gap-2">
        <Label>Color</Label>
        <ProjectColorSetter value={savedColor} onSelect={handleSelectColor} />
        {colorError ? <p className="text-xs text-destructive">{colorError}</p> : null}
      </div>

      <div className="grid max-w-lg gap-2">
        <Label htmlFor="project-settings-attach-instructions">Agent attach instructions</Label>
        <p id="project-settings-attach-instructions-help" className="text-xs text-muted-foreground">
          Agents receive these instructions when they attach to any objective in this project. Use
          up to 4,000 characters. Clear the field and save to remove them.
        </p>
        <Textarea
          id="project-settings-attach-instructions"
          aria-describedby="project-settings-attach-instructions-help"
          value={attachInstructions}
          onChange={e => setAttachInstructions(e.target.value)}
          placeholder="e.g. Run the affected tests before delivering."
          rows={6}
          maxLength={4000}
          disabled={updateProject.isPending}
        />
        <div>
          <LoadingButton
            buttonState={attachInstructionsSaveState}
            setButtonState={setAttachInstructionsSaveState}
            text="Save instructions"
            loadingText="Saving…"
            successText="Saved"
            errorText="Retry"
            reset
            size="sm"
            variant="outline"
            disabled={
              attachInstructions.trim() === savedAttachInstructions || updateProject.isPending
            }
            onClick={handleSaveAttachInstructions}
          />
        </div>
        {attachInstructionsError ? (
          <p role="alert" className="text-xs text-destructive">
            {attachInstructionsError}
          </p>
        ) : null}
      </div>

      <div className="max-w-lg rounded-lg border border-border p-4">
        <p className="text-sm text-muted-foreground">
          To configure Everhour time tracking for this project, visit the{' '}
          <button
            type="button"
            className="font-medium text-foreground underline-offset-4 hover:underline"
            onClick={onNavigateToIntegrations}
          >
            Integrations
          </button>{' '}
          page. Set your Everhour API key in <strong>Settings → Integrations</strong> to get
          started.
        </p>
      </div>

      <div className="grid max-w-lg gap-2">
        <Label>Project ID</Label>
        <div className="flex items-center gap-2">
          <Input value={project.id} readOnly className="h-8 font-mono text-xs" />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 shrink-0 gap-1.5"
            onClick={handleCopyProjectId}
          >
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Stable identifier used by the CLI and protocol surfaces.
        </p>
      </div>
    </div>
  );
}
