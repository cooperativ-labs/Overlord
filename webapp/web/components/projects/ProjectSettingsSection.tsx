import { GitBranch, Settings } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ProjectTimerPopover } from '@/components/everhour/ProjectTimerPopover';
import { ProjectColorSetter } from '@/components/projects/ProjectColorSetter';
import { ProjectExecutionTargetSelector } from '@/components/projects/ProjectExecutionTargetSelector';
import { ProjectOpenInIdeButton } from '@/components/projects/ProjectOpenInIdeButton';
import { useProjectSettings } from '@/components/projects/ProjectSettingsContext';
import { useProjectNameColorEditor } from '@/components/projects/use-project-name-color-editor';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

type ProjectSettingsSectionProps = {
  projectId: string;
  initialName: string;
  initialColor: string | null;
  /** Whether the project's Git workspace is showing in place of the missions view. */
  gitOpen?: boolean;
  onGitToggle?: () => void;
};

export function ProjectSettingsSection({
  projectId,
  initialName,
  initialColor,
  gitOpen = false,
  onGitToggle
}: ProjectSettingsSectionProps) {
  const projectSettings = useProjectSettings();
  const [nameEditing, setNameEditing] = useState(false);
  const [colorMenuOpen, setColorMenuOpen] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const {
    name,
    setName,
    savedName,
    savedColor,
    nameSaveState,
    colorSaveState,
    nameError,
    colorError,
    handleSaveName,
    cancelNameEdit,
    handleSelectColor
  } = useProjectNameColorEditor({
    projectId,
    initialName,
    initialColor,
    closeNameEditor: () => setNameEditing(false),
    closeColorEditor: () => setColorMenuOpen(false)
  });

  useEffect(() => {
    if (nameEditing) nameInputRef.current?.focus();
  }, [nameEditing]);

  return (
    <section className="border-b border-(--color-border) px-5 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <DropdownMenu open={colorMenuOpen} onOpenChange={setColorMenuOpen}>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                className="h-5 w-5 shrink-0 rounded border transition hover:ring-2 hover:ring-primary hover:ring-offset-2 disabled:opacity-50"
                style={{ backgroundColor: savedColor, borderColor: savedColor }}
                aria-label="Change project color"
                disabled={colorSaveState === 'loading'}
              />
            }
          />
          <DropdownMenuContent className="w-auto p-2" align="start">
            <ProjectColorSetter value={savedColor} onSelect={handleSelectColor} />
          </DropdownMenuContent>
        </DropdownMenu>

        <div className="min-w-0 flex-1 items-center gap-3 md:flex">
          <div className="flex items-center gap-2">
            {nameEditing ? (
              <Input
                ref={nameInputRef}
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="e.g. Mobile App"
                className="h-7 max-w-xs font-semibold"
                onBlur={handleSaveName}
                onKeyDown={e => {
                  if (e.key === 'Enter') void handleSaveName();
                  if (e.key === 'Escape') cancelNameEdit();
                }}
                disabled={nameSaveState === 'loading'}
              />
            ) : (
              <button
                type="button"
                className={cn(
                  '-ml-1.5 rounded px-1.5 py-0.5 text-left text-base font-semibold',
                  'hover:bg-muted/60'
                )}
                onClick={() => setNameEditing(true)}
              >
                {savedName || 'Untitled project'}
              </button>
            )}
            {projectSettings ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="shrink-0"
                onClick={() => projectSettings.openProjectSettings()}
                aria-label="Project settings"
              >
                <Settings className="h-3.5 w-3.5" />
              </Button>
            ) : null}

            <ProjectOpenInIdeButton />
            <ProjectExecutionTargetSelector
              projectId={projectId}
              selectId="project-header-execution-target"
            />
            <div className="ml-3">
              <ProjectTimerPopover projectId={projectId} />
            </div>
          </div>
        </div>
        {onGitToggle ? (
          <Button
            type="button"
            variant={gitOpen ? 'default' : 'ghost'}
            size="icon-sm"
            className="shrink-0"
            aria-label="Project Git"
            aria-pressed={gitOpen}
            title={gitOpen ? 'Back to missions' : 'Project Git'}
            onClick={onGitToggle}
          >
            <GitBranch className="h-4 w-4" />
          </Button>
        ) : null}
      </div>

      {nameError ? <p className="text-xs text-destructive">{nameError}</p> : null}
      {colorError ? <p className="text-xs text-destructive">{colorError}</p> : null}
    </section>
  );
}
