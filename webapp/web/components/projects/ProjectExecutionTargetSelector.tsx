import type { EligibleExecutionTargetDto } from '@overlord/contract';
import { Check, ChevronsUpDown, Monitor } from 'lucide-react';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { getDesktopBridge } from '@/lib/desktop-chrome';
import { errorMessage } from '@/lib/error-message.ts';
import {
  ANY_ELIGIBLE_EXECUTION_TARGET_VALUE,
  executionTargetOptionLabel,
  executionTargetOptionStatusSuffix,
  parseExecutionTargetSelectorValue,
  resolveExecutionTargetSelectorValue
} from '@/lib/execution-target-selection';
import { writeLocalProjectMetadata } from '@/lib/project-metadata';
import { accessibleSourceTargets } from '@/lib/project-source-targets';
import {
  useCreateProjectResource,
  useLaunchSettings,
  useProject,
  useProjectExecutionTarget,
  useProjectResources,
  useUpdateProjectExecutionTarget,
  useWorkspaceExecutionTargets
} from '@/lib/queries';
import { cn } from '@/lib/utils';

function TargetTypeBadge({ type }: { type: string }) {
  return (
    <span className="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
      {type}
    </span>
  );
}

function ExecutionTargetOptionRow({
  target,
  selected,
  disabled,
  onSelect
}: {
  target: EligibleExecutionTargetDto;
  selected: boolean;
  disabled: boolean;
  onSelect: (value: string) => void;
}) {
  const statusSuffix = executionTargetOptionStatusSuffix(target).trim();
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      disabled={disabled}
      onClick={() => onSelect(target.executionTargetId)}
      className={cn(
        'flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors',
        'hover:bg-muted focus-visible:bg-muted focus-visible:outline-none',
        disabled && 'pointer-events-none opacity-50',
        selected && 'bg-muted/60'
      )}
    >
      <Check
        className={cn('mt-0.5 h-3.5 w-3.5 shrink-0 text-primary', !selected && 'opacity-0')}
        aria-hidden
      />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{executionTargetOptionLabel(target)}</span>
          <TargetTypeBadge type={target.type} />
          {statusSuffix ? (
            <span className="shrink-0 text-xs text-muted-foreground">{statusSuffix}</span>
          ) : null}
        </span>
        <span className="truncate font-mono text-[10px] text-muted-foreground">
          {target.executionTargetId}
        </span>
      </span>
    </button>
  );
}

type ProjectExecutionTargetSelectorProps = {
  projectId: string;
  selectId?: string;
  className?: string;
};

export function ProjectExecutionTargetSelector({
  projectId,
  selectId = 'project-execution-target',
  className
}: ProjectExecutionTargetSelectorProps) {
  const updateExecutionTarget = useUpdateProjectExecutionTarget(projectId);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [linkedTargetId, setLinkedTargetId] = useState<string | null>(null);
  const connectInProgress = useRef(false);
  const project = useProject(projectId);
  const workspaceId = project.data?.workspaceId ?? null;
  const workspaceTargets = useWorkspaceExecutionTargets(workspaceId);
  const launchSettings = useLaunchSettings(workspaceId, { enabled: Boolean(workspaceId) });
  const resources = useProjectResources(projectId);
  const executionTarget = useProjectExecutionTarget(projectId);
  const eligibleTargets = executionTarget.data?.eligibleTargets ?? [];
  const selectedExecutionTargetId = executionTarget.data?.selectedExecutionTargetId ?? null;
  const createResource = useCreateProjectResource(projectId);
  const localTargetId = launchSettings.data?.executionTargetId;
  const primary = resources.data?.find(resource => resource.isPrimary);
  const chooseDirectory = getDesktopBridge()?.chooseDirectory;
  const unlinkedTargets = accessibleSourceTargets(workspaceTargets.data).filter(
    target => !eligibleTargets.some(eligible => eligible.executionTargetId === target.id)
  );
  const canSaveLinkedTarget = eligibleTargets.some(
    target =>
      target.executionTargetId === linkedTargetId &&
      target.reachable &&
      target.primaryResourceConnected
  );

  if (!eligibleTargets.length && !unlinkedTargets.length && !linkedTargetId) {
    return null;
  }

  const selectorValue = resolveExecutionTargetSelectorValue({
    selectedExecutionTargetId,
    eligibleTargets
  });

  const isAny = selectorValue === ANY_ELIGIBLE_EXECUTION_TARGET_VALUE;
  const selectedTarget = eligibleTargets.find(target => target.executionTargetId === selectorValue);
  const triggerLabel = !eligibleTargets.length
    ? 'No eligible computer'
    : isAny
      ? 'Any eligible target'
      : selectedTarget
        ? executionTargetOptionLabel(selectedTarget)
        : 'Execution target';

  const disabled = executionTarget.isLoading || updateExecutionTarget.isPending || connecting;
  const showAnyOption = eligibleTargets.length > 1;

  function handleChange(value: string) {
    if (disabled) return;
    setOpen(false);
    if (value === selectorValue) return;
    saveDefault(parseExecutionTargetSelectorValue(value));
  }

  function saveDefault(executionTargetId: string | null) {
    setError(null);
    updateExecutionTarget.mutate(
      { executionTargetId },
      {
        onSuccess: () => setLinkedTargetId(null),
        onError: mutationError => {
          setError(errorMessage(mutationError, 'Failed to update execution target.'));
        }
      }
    );
  }

  async function connectComputer() {
    if (!chooseDirectory || !localTargetId || !primary || connectInProgress.current) return;
    connectInProgress.current = true;
    setConnecting(true);
    setError(null);
    try {
      const directoryPath = (await chooseDirectory())?.trim();
      if (!directoryPath) return;
      const [latestResources, latestTargets] = await Promise.all([
        resources.refetch({ throwOnError: true }),
        workspaceTargets.refetch({ throwOnError: true })
      ]);
      const currentPrimary = latestResources.data?.find(resource => resource.isPrimary);
      if (currentPrimary?.id !== primary.id) {
        throw new Error('The primary resource changed. Open the picker and try again.');
      }
      if (
        !accessibleSourceTargets(latestTargets.data).some(target => target.id === localTargetId)
      ) {
        throw new Error('You no longer have access to this execution target.');
      }
      if (
        currentPrimary.sources.some(
          source =>
            source.executionTargetId === localTargetId && source.sourceKind === 'local_checkout'
        )
      ) {
        throw new Error('This computer already has a checkout for the primary resource.');
      }
      const resource = await createResource.mutateAsync({
        directoryPath,
        resourceKey: currentPrimary.resourceKey,
        workspaceResourceId: currentPrimary.workspaceResourceId,
        executionTargetId: localTargetId,
        isPrimary: false
      });
      if (resource.id !== currentPrimary.id || !resource.isPrimary) {
        throw new Error('The primary resource changed while linking this checkout.');
      }
      setLinkedTargetId(localTargetId);
      await Promise.all([
        executionTarget.refetch({ throwOnError: true }),
        resources.refetch({ throwOnError: true }),
        writeLocalProjectMetadata({
          directoryPath,
          projectId,
          projectName: project.data?.name,
          resource: { ...resource, executionTargetId: localTargetId }
        })
      ]);
    } catch (err) {
      setError(errorMessage(err, 'Failed to connect this computer.'));
    } finally {
      setConnecting(false);
      connectInProgress.current = false;
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={nextOpen => {
        if (!connectInProgress.current) setOpen(nextOpen);
      }}
    >
      <div className={cn('flex shrink-0 items-center gap-1.5', className)}>
        <Label htmlFor={selectId} className="sr-only">
          Execution target
        </Label>
        <Tooltip open={!open && tooltipOpen} onOpenChange={setTooltipOpen}>
          <TooltipTrigger
            render={
              <PopoverTrigger
                id={selectId}
                disabled={disabled}
                aria-invalid={error ? true : undefined}
                className={cn(
                  'group flex h-7 max-w-52 items-center gap-1.5 rounded-lg border border-border bg-background px-2 text-sm font-medium shadow-xs transition-colors',
                  'hover:bg-muted focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                  'aria-expanded:bg-muted disabled:pointer-events-none disabled:opacity-50',
                  'aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20',
                  'dark:border-input dark:bg-input/30 dark:hover:bg-input/50'
                )}
              >
                <Monitor className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 truncate text-left">{triggerLabel}</span>
                {!isAny && selectedTarget ? <TargetTypeBadge type={selectedTarget.type} /> : null}
                <ChevronsUpDown
                  className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-70"
                  aria-hidden
                />
              </PopoverTrigger>
            }
          />
          <TooltipContent side="bottom" className="max-w-xs">
            {error ??
              'Choose which device runs agents for this project. Leave as any eligible target to let an online device claim work.'}
          </TooltipContent>
        </Tooltip>
      </div>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-72 max-w-[min(20rem,calc(100vw-2rem))] p-1"
      >
        <div role="listbox" aria-label="Eligible execution targets">
          {showAnyOption ? (
            <button
              type="button"
              role="option"
              aria-selected={isAny}
              disabled={disabled}
              onClick={() => handleChange(ANY_ELIGIBLE_EXECUTION_TARGET_VALUE)}
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors',
                'hover:bg-muted focus-visible:bg-muted focus-visible:outline-none',
                isAny && 'bg-muted/60'
              )}
            >
              <Check
                className={cn('h-3.5 w-3.5 shrink-0 text-primary', !isAny && 'opacity-0')}
                aria-hidden
              />
              <span className="flex min-w-0 flex-col">
                <span className="truncate">Any eligible target</span>
                <span className="truncate text-[10px] text-muted-foreground">
                  Let any online device claim work
                </span>
              </span>
            </button>
          ) : null}
          {showAnyOption ? <div className="my-1 h-px bg-border" /> : null}
          {eligibleTargets.map(target => (
            <ExecutionTargetOptionRow
              key={target.executionTargetId}
              target={target}
              selected={!isAny && target.executionTargetId === selectorValue}
              disabled={disabled || !target.reachable || !target.primaryResourceConnected}
              onSelect={handleChange}
            />
          ))}
        </div>
        {unlinkedTargets.map(target => {
          const isLocalTarget = target.id === localTargetId;
          const canConnect =
            isLocalTarget &&
            chooseDirectory &&
            primary &&
            !primary.sources.some(
              source =>
                source.sourceKind === 'local_checkout' && source.executionTargetId === target.id
            );
          return (
            <div key={target.id} className="space-y-1 rounded-md px-2 py-1.5 text-sm">
              <div className="font-medium">{target.label}</div>
              <p className="text-xs text-muted-foreground">
                {primary ? 'Primary checkout is not linked' : 'Set up a primary resource first'}
                {target.reachable ? '' : ' · Offline'}
              </p>
              {canConnect ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  onClick={() => void connectComputer()}
                >
                  {connecting ? 'Connecting…' : 'Connect this computer'}
                </Button>
              ) : null}
            </div>
          );
        })}
        {linkedTargetId ? (
          <div className="space-y-1 px-2 py-1.5 text-sm">
            <p role="status">
              {canSaveLinkedTarget
                ? 'Checkout linked.'
                : 'Checkout linked. This computer must be ready to run agents before you can set it as the default.'}
            </p>
            {canSaveLinkedTarget ? (
              <Button
                type="button"
                size="sm"
                disabled={disabled}
                onClick={() => saveDefault(linkedTargetId)}
              >
                Set as project default
              </Button>
            ) : null}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="px-2 py-1 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
