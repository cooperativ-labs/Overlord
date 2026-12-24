import type { ProjectResourceDto, WorkspaceExecutionTargetDto } from '@overlord/contract';
import { FolderOpen, GitBranch, HardDrive, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { errorMessage } from '@/lib/error-message.ts';
import {
  ANY_ELIGIBLE_EXECUTION_TARGET_VALUE,
  parseExecutionTargetSelectorValue
} from '@/lib/execution-target-selection';
import { useDirectoryPicker } from '@/lib/hooks/use-directory-picker.ts';
import { writeLocalProjectMetadata } from '@/lib/project-metadata';
import { useCreateProjectResource } from '@/lib/queries';
import { cn } from '@/lib/utils';

export type SourceKind = 'local_checkout' | 'git';

export const SOURCE_KIND_OPTIONS: { value: SourceKind; label: string; icon: typeof HardDrive }[] = [
  { value: 'local_checkout', label: 'Local path', icon: HardDrive },
  { value: 'git', label: 'Repo URL', icon: GitBranch }
];

export function AddSourceForm({
  projectId,
  resource,
  sourceTargets,
  localExecutionTargetId,
  defaultTargetValue,
  onAdded
}: {
  projectId: string;
  resource: ProjectResourceDto;
  sourceTargets: WorkspaceExecutionTargetDto[];
  localExecutionTargetId: string | null;
  defaultTargetValue: string;
  onAdded: () => void;
}) {
  const createResource = useCreateProjectResource(projectId);
  // A source is unique per (resource, execution target, kind). Local checkouts are
  // scoped per target; a git source is project-global (one per resource). We use
  // these sets to keep the add flow from creating a duplicate combination — the
  // backend would silently replace it, which is confusing. Users edit instead.
  const usedLocalTargetIds = new Set<string | null>(
    resource.sources
      .filter(source => source.sourceKind === 'local_checkout')
      .map(source => source.executionTargetId)
  );
  const hasGitSource = resource.sources.some(source => source.sourceKind === 'git');

  const isLocalTargetInUse = (selectorValue: string) =>
    usedLocalTargetIds.has(parseExecutionTargetSelectorValue(selectorValue));

  const availableTargetValue =
    defaultTargetValue !== ANY_ELIGIBLE_EXECUTION_TARGET_VALUE &&
    !isLocalTargetInUse(defaultTargetValue)
      ? defaultTargetValue
      : (sourceTargets.find(target => !usedLocalTargetIds.has(target.id))?.id ??
        ANY_ELIGIBLE_EXECUTION_TARGET_VALUE);

  const [sourceKind, setSourceKind] = useState<SourceKind>('local_checkout');
  const [directoryPath, setDirectoryPath] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [targetValue, setTargetValue] = useState(availableTargetValue);
  const [error, setError] = useState<string | null>(null);
  const selectedTarget = sourceTargets.find(target => target.id === targetValue);
  const targetUnavailable = targetValue !== ANY_ELIGIBLE_EXECUTION_TARGET_VALUE && !selectedTarget;
  const isLocalPath =
    targetValue === ANY_ELIGIBLE_EXECUTION_TARGET_VALUE || targetValue === localExecutionTargetId;
  const directoryPicker = useDirectoryPicker({
    onChoose: setDirectoryPath,
    onError: setError,
    enabled: isLocalPath
  });

  useEffect(() => {
    setTargetValue(availableTargetValue);
    setDirectoryPath('');
  }, [availableTargetValue]);

  const selectedTargetInUse = sourceKind === 'local_checkout' && isLocalTargetInUse(targetValue);
  const gitAlreadyExists = sourceKind === 'git' && hasGitSource;
  const addDisabled =
    createResource.isPending ||
    selectedTargetInUse ||
    gitAlreadyExists ||
    (sourceKind === 'local_checkout' && targetUnavailable);

  async function handleAddSource() {
    if (createResource.isPending || directoryPicker.isBrowsing) return;
    if (sourceKind === 'git') {
      if (hasGitSource) {
        setError('This resource already has a repo source. Edit it instead.');
        return;
      }
      const trimmedUrl = repoUrl.trim();
      if (!trimmedUrl) {
        setError('Enter a repository URL.');
        return;
      }
      setError(null);
      try {
        // Git sources are project-global; they are not scoped to an execution target.
        await createResource.mutateAsync({
          sourceUrl: trimmedUrl,
          resourceKey: resource.resourceKey,
          workspaceResourceId: resource.workspaceResourceId,
          isPrimary: false
        });
        setRepoUrl('');
        onAdded();
      } catch (err) {
        setError(errorMessage(err, 'Failed to add source.'));
      }
      return;
    }

    if (targetUnavailable) {
      setError('Choose an accessible execution target.');
      return;
    }
    if (selectedTargetInUse) {
      setError('This execution target already has a local source. Edit it instead.');
      return;
    }
    const trimmed = directoryPath.trim();
    if (!trimmed) {
      setError('Enter a directory path.');
      return;
    }
    setError(null);
    try {
      const executionTargetId = parseExecutionTargetSelectorValue(targetValue);
      const created = await createResource.mutateAsync({
        directoryPath: trimmed,
        resourceKey: resource.resourceKey,
        executionTargetId,
        workspaceResourceId: resource.workspaceResourceId,
        isPrimary: false
      });
      // coo:368: `read` (reference) resources are never linked into project.json.
      if (isLocalPath && created.accessMode !== 'read') {
        await writeLocalProjectMetadata({
          directoryPath: trimmed,
          projectId,
          resource: { ...created, executionTargetId }
        });
      }
      setDirectoryPath('');
      onAdded();
    } catch (err) {
      setError(errorMessage(err, 'Failed to add source.'));
    }
  }

  return (
    <div className="rounded-lg border border-dashed p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-medium text-muted-foreground">Add source</h4>
        <div
          role="radiogroup"
          aria-label="Source type"
          className="inline-flex rounded-md border p-0.5"
        >
          {SOURCE_KIND_OPTIONS.map(option => {
            const Icon = option.icon;
            const active = sourceKind === option.value;
            // A resource already backed by a repo source cannot take a second one.
            const optionDisabled = option.value === 'git' && hasGitSource;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={optionDisabled}
                title={optionDisabled ? 'This resource already has a repo source' : undefined}
                onClick={() => {
                  setSourceKind(option.value);
                  setError(null);
                }}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors',
                  active
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                  optionDisabled && 'cursor-not-allowed opacity-40 hover:text-muted-foreground'
                )}
              >
                <Icon className="size-3.5" />
                {option.label}
              </button>
            );
          })}
        </div>
      </div>
      {sourceKind === 'git' ? (
        <div className="mt-2 grid gap-3 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor={`add-source-url-${resource.id}`} className="text-xs">
              Repository URL
            </Label>
            <Input
              id={`add-source-url-${resource.id}`}
              value={repoUrl}
              onChange={event => setRepoUrl(event.target.value)}
              placeholder="https://github.com/org/repo.git"
              className="h-8 min-w-0 flex-1 font-mono text-xs"
              onKeyDown={event => {
                if (event.key === 'Enter') void handleAddSource();
              }}
            />
            <p className="text-[11px] text-muted-foreground">
              Repo sources are shared across all execution targets for this project.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5"
            disabled={addDisabled || directoryPicker.isBrowsing}
            onClick={() => void handleAddSource()}
          >
            <Plus className="size-3.5" />
            Add source
          </Button>
        </div>
      ) : (
        <div className="mt-2 grid gap-3 lg:grid-cols-[minmax(0,1fr)_16rem_auto] lg:items-end">
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor={`add-source-path-${resource.id}`} className="text-xs">
              Directory path
            </Label>
            <div className="flex gap-2">
              <Input
                id={`add-source-path-${resource.id}`}
                value={directoryPath}
                onChange={event => setDirectoryPath(event.target.value)}
                placeholder="/path/to/checkout"
                className="h-8 min-w-0 flex-1 font-mono text-xs"
                onKeyDown={event => {
                  if (event.key === 'Enter') void handleAddSource();
                }}
              />
              {directoryPicker.canBrowse ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 shrink-0 gap-1.5"
                  disabled={directoryPicker.isBrowsing}
                  onClick={() => void directoryPicker.browse()}
                >
                  <FolderOpen className="size-3.5" />
                  Browse
                </Button>
              ) : null}
            </div>
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor={`add-source-target-${resource.id}`} className="text-xs">
              Execution target
            </Label>
            <Select
              value={targetValue}
              disabled={directoryPicker.isBrowsing || createResource.isPending}
              onValueChange={value => {
                if (!value || value === targetValue) return;
                setTargetValue(value);
                setDirectoryPath('');
                setError(null);
              }}
            >
              <SelectTrigger id={`add-source-target-${resource.id}`} className="h-8">
                <SelectValue placeholder="Execution target">
                  {targetValue === ANY_ELIGIBLE_EXECUTION_TARGET_VALUE
                    ? 'Any target'
                    : (selectedTarget?.label ?? 'Choose an execution target')}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem
                  value={ANY_ELIGIBLE_EXECUTION_TARGET_VALUE}
                  disabled={usedLocalTargetIds.has(null)}
                >
                  Any target{usedLocalTargetIds.has(null) ? ' (in use)' : ''}
                </SelectItem>
                {sourceTargets.map(target => {
                  const inUse = usedLocalTargetIds.has(target.id);
                  return (
                    <SelectItem key={target.id} value={target.id} disabled={inUse}>
                      {target.label}
                      {inUse ? ' (in use)' : target.reachable ? '' : ' (offline)'}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>
          <Button
            type="button"
            size="sm"
            className="h-8 gap-1.5"
            disabled={addDisabled || directoryPicker.isBrowsing}
            onClick={() => void handleAddSource()}
          >
            <Plus className="size-3.5" />
            Add source
          </Button>
        </div>
      )}
      {selectedTargetInUse ? (
        <p className="mt-2 text-[11px] text-muted-foreground">
          This execution target already has a local source. Edit the existing source above instead
          of adding a duplicate.
        </p>
      ) : null}
      {error ? <p className="mt-2 text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
