import type {
  ProjectResourceWriteResult,
  RepositoryConflictStateData,
  RepositoryGitStatusData
} from '@overlord/contract';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/error-message.ts';
import { cn } from '@/lib/utils';

import { MissionChip, missionHref, type Owners } from './attribution.tsx';
import { type EditorTarget, useEditorLink } from './editor-links.ts';
import { shortSha } from './git-format.ts';
import {
  type Binding,
  newOperationId,
  readData,
  useRead,
  useWrite,
  type WriteIntent,
  writeMayHaveLanded
} from './git-reads.ts';

type Operation = NonNullable<RepositoryConflictStateData['operation']>;
type Conflicted = RepositoryConflictStateData['conflicted'][number];

const NAMES: Record<Operation, { noun: string; verb: string }> = {
  merge: { noun: 'merge', verb: 'Merging' },
  rebase: { noun: 'rebase', verb: 'Rebasing' },
  cherry_pick: { noun: 'cherry-pick', verb: 'Cherry-picking' },
  revert: { noun: 'revert', verb: 'Reverting' }
};

/** What Git reports for each unmerged status pair. */
const CONFLICT_KIND: Record<string, string> = {
  UU: 'both modified',
  AA: 'both added',
  DD: 'both deleted',
  AU: 'added by us',
  UA: 'added by them',
  DU: 'deleted by us',
  UD: 'deleted by them'
};

/** One line naming the in-progress operation, as on the canvas. */
export function conflictHeadline(state: RepositoryConflictStateData, remaining: number) {
  const op = state.operation;
  const need =
    remaining === 0
      ? 'every conflict is resolved'
      : `${remaining} ${remaining === 1 ? 'file needs' : 'files need'} you`;
  if (!op) return `Conflicts · ${need}`;
  const into = state.branch ?? 'detached HEAD';
  const incoming = state.incoming?.label ?? shortSha(state.incoming?.sha, 'unknown');
  switch (op) {
    case 'merge':
      return `Merging ${incoming} into ${into} · ${need}`;
    case 'rebase':
      return `Rebasing ${into} onto ${shortSha(state.onto, 'unknown')}${
        state.step ? ` · commit ${state.step.current} of ${state.step.total}` : ''
      } · ${need}`;
    default:
      return `${NAMES[op].verb} ${shortSha(state.incoming?.sha, 'unknown')} onto ${into} · ${need}`;
  }
}

/** The brief an agent receives to resolve the conflict (Hand to an agent). */
export function conflictBrief({
  state,
  conflicted,
  resourceLabel,
  resourceKey,
  targetLabel,
  notes
}: {
  state: RepositoryConflictStateData | null;
  conflicted: readonly Pick<Conflicted, 'path' | 'index' | 'worktree'>[];
  resourceLabel: string;
  resourceKey: string;
  targetLabel: string;
  notes: string;
}) {
  const op = state?.operation ?? null;
  const noun = op ? NAMES[op].noun : 'merge';
  const lines = [
    `Resolve the conflicts of the in-progress ${noun} in the \`${resourceKey}\` checkout (${resourceLabel}) on ${targetLabel}.`,
    '',
    'Current state, as Overlord read it from the checkout:'
  ];
  if (state && op) {
    lines.push(`- ${conflictHeadline(state, conflicted.length)}`);
    lines.push(
      `- HEAD ${shortSha(state.head, 'unknown')}${state.message ? `; Git's message: “${state.message}”` : ''}`
    );
  }
  lines.push(`- Conflicted files (${conflicted.length}):`);
  for (const entry of conflicted) {
    const kind =
      CONFLICT_KIND[`${entry.index}${entry.worktree}`] ?? `${entry.index}${entry.worktree}`;
    lines.push(`  - ${entry.path} (${kind})`);
  }
  lines.push(
    '',
    'Resolve each file so that it keeps the intent of both sides, remove every conflict marker, and run the relevant tests.',
    `Stage each resolved file (\`git add -- <path>\`). Do not commit, continue or abort the ${noun}, and do not switch branches: the user reviews your resolution and continues the ${noun} from Overlord's Git workspace.`,
    "If a conflict needs a product decision, ask it with Overlord's protocol instead of guessing."
  );
  if (notes.trim()) lines.push('', 'Notes from the user:', notes.trim());
  return lines.join('\n');
}

function HandToAgentDialog({
  projectId,
  open,
  onOpenChange,
  brief,
  missions,
  resourceKey,
  resourceLabel,
  noun,
  onCreated
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  brief: (notes: string) => string;
  /** Missions Overlord's records tie to the conflicted files. */
  missions: Array<{ missionId: string; missionDisplayId: string; missionTitle: string }>;
  resourceKey: string;
  resourceLabel: string;
  noun: string;
  onCreated: (mission: { id: string; displayId: string }) => void;
}) {
  const [target, setTarget] = useState<string>('new');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  async function create() {
    setPending(true);
    setError(null);
    try {
      const instructions = brief(notes);
      const title = `Resolve ${noun} conflicts in ${resourceLabel}`;
      if (target === 'new') {
        const mission = await api.createMission({
          projectId,
          title,
          objectives: [{ instructions, title, resourceKey }]
        });
        onCreated({ id: mission.id, displayId: mission.displayId });
      } else {
        const chosen = missions.find(mission => mission.missionId === target)!;
        await api.createObjective({
          missionId: chosen.missionId,
          instructionText: instructions,
          title,
          resourceKey
        });
        onCreated({ id: chosen.missionId, displayId: chosen.missionDisplayId });
      }
      onOpenChange(false);
    } catch (cause) {
      setError(errorMessage(cause, 'The objective could not be created.'));
    } finally {
      setPending(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Hand this {noun} to an agent</DialogTitle>
          <DialogDescription>
            Overlord creates an objective with the conflicted files and this checkout&apos;s state.
            The agent resolves and stages them; you review and continue the {noun} here.
          </DialogDescription>
        </DialogHeader>
        <fieldset className="space-y-1.5 text-sm">
          <legend className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Add the objective to
          </legend>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="conflict-agent-target"
              checked={target === 'new'}
              onChange={() => setTarget('new')}
            />
            A new mission
          </label>
          {missions.map(mission => (
            <label key={mission.missionId} className="flex items-center gap-2">
              <input
                type="radio"
                name="conflict-agent-target"
                checked={target === mission.missionId}
                onChange={() => setTarget(mission.missionId)}
              />
              <span className="font-mono text-xs">{mission.missionDisplayId}</span>
              <span className="min-w-0 truncate">{mission.missionTitle}</span>
            </label>
          ))}
        </fieldset>
        <textarea
          aria-label="Notes for the agent"
          placeholder="Notes for the agent (optional)"
          rows={3}
          maxLength={4000}
          value={notes}
          onChange={event => setNotes(event.target.value)}
          className="w-full resize-y rounded-md border bg-background px-2.5 py-2 text-sm"
        />
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">Preview the brief</summary>
          <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded border bg-muted/30 p-2 font-mono">
            {brief(notes)}
          </pre>
        </details>
        {error && (
          <p role="alert" className="text-sm text-red-700 dark:text-red-400">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={pending} onClick={() => void create()}>
            {pending ? 'Creating…' : 'Create objective'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const RESULT_NOTES: Partial<Record<ProjectResourceWriteResult['outcome'], string>> = {
  precondition_failed:
    'The checkout changed since you reviewed it. The state is refreshed; review again.'
};

/**
 * The in-progress merge, rebase, cherry-pick or revert on the selected
 * checkout (ADR 0120), following the canvas's "Merge conflict" state: the
 * operation, its conflicted files with Open in editor and Mark resolved, and
 * Abort (confirmed), Hand to an agent and Continue once none remain.
 */
export function ConflictPanel({
  projectId,
  binding,
  status,
  access,
  locked,
  resourceLabel,
  targetLabel,
  editorTarget,
  owners,
  selectedPath,
  onSelect,
  onWritten
}: {
  projectId: string;
  binding: Binding;
  status: RepositoryGitStatusData;
  /** `hidden`: show the state only; `runner_update`: say how to get the actions. */
  access: 'hidden' | 'runner_update' | 'allowed';
  locked: boolean;
  resourceLabel: string;
  targetLabel: string;
  editorTarget: EditorTarget | null;
  /** Verified mission attribution of the conflicted files. */
  owners: Map<string, Owners>;
  selectedPath: string | null;
  onSelect: (entry: { path: string; index: string; worktree: string }) => void;
  onWritten: () => void;
}) {
  const editorLink = useEditorLink();
  const read = useRead(projectId, { ...binding, operation: 'conflict_state' });
  const state = readData<RepositoryConflictStateData>(read);
  const write = useWrite(projectId, binding);
  const [notice, setNotice] = useState<{
    text: string;
    tone: 'info' | 'error';
    href?: string;
  } | null>(null);
  const [confirmAbort, setConfirmAbort] = useState(false);
  const [markerConfirm, setMarkerConfirm] = useState<Conflicted | null>(null);
  const [handing, setHanding] = useState(false);
  const busy = write.isPending || locked;

  // A runner without `conflict_state` still lists the conflicted files in status.
  const conflicted: Conflicted[] =
    state?.conflicted ??
    status.conflicted.map(entry => ({
      path: entry.path,
      index: entry.index,
      worktree: entry.worktree,
      markers: false
    }));
  const operation = state?.operation ?? null;
  if (!operation && conflicted.length === 0) return null;
  const noun = operation ? NAMES[operation].noun : 'merge';
  const allowed = access === 'allowed' && operation !== null;

  function send(intent: WriteIntent, done?: (result: ProjectResourceWriteResult) => void) {
    setNotice(null);
    write.mutate(
      { ...intent, operationId: newOperationId() } as WriteIntent & { operationId: string },
      {
        onSuccess: result => {
          if (result.outcome === 'ok') {
            setNotice(result.message ? { tone: 'info', text: result.message } : null);
            done?.(result);
          } else {
            setNotice({
              tone: 'error',
              text: RESULT_NOTES[result.outcome] ?? result.message ?? 'The change was not made.'
            });
          }
          void read.refetch();
          onWritten();
        },
        onError: error => {
          if (!writeMayHaveLanded(error)) setNotice({ tone: 'error', text: error.message });
          void read.refetch();
          onWritten();
        }
      }
    );
  }

  function resolve(entry: Conflicted, allowMarkers = false) {
    send({
      operation: 'conflict_resolve',
      expectedHead: status.head,
      entries: [
        { path: entry.path, originalPath: null, index: entry.index, worktree: entry.worktree }
      ],
      ...(allowMarkers ? { allowMarkers: true } : {})
    });
  }

  const missions = new Map<
    string,
    { missionId: string; missionDisplayId: string; missionTitle: string }
  >();
  for (const entry of conflicted) {
    for (const owner of owners.get(entry.path) ?? []) missions.set(owner.missionId, owner);
  }

  return (
    <section aria-label="Conflicts" className="border-b">
      <div className="flex flex-col gap-1 border-b border-amber-200 bg-amber-50 px-3 py-2.5 text-amber-950 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
        <span className="text-sm font-semibold">
          {state
            ? conflictHeadline(state, conflicted.length)
            : `${conflicted.length} conflicted ${conflicted.length === 1 ? 'file' : 'files'}`}
        </span>
        <span className="text-xs">
          {conflicted.length > 0
            ? 'Commit is locked until every conflict is marked resolved.'
            : `Every conflict is resolved. Continue the ${noun} to finish it.`}
          {state?.message && operation === 'rebase' ? ` Applying “${state.message}”.` : ''}
        </span>
      </div>
      {notice && (
        <p
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className={cn(
            'mx-3 mt-2 whitespace-pre-line rounded-md border px-3 py-2 text-xs',
            notice.tone === 'error'
              ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100'
              : 'bg-muted/40'
          )}
        >
          {notice.text}
          {notice.href && (
            <>
              {' '}
              <a
                href={notice.href}
                className="font-medium text-sky-700 hover:underline dark:text-sky-400"
              >
                Open mission
              </a>
            </>
          )}
        </p>
      )}
      <ul className="flex flex-col gap-1 px-3 py-2">
        {conflicted.map(entry => {
          const href = editorTarget && editorLink ? editorLink(editorTarget, entry.path) : null;
          const kind = CONFLICT_KIND[`${entry.index}${entry.worktree}`] ?? 'conflicted';
          return (
            <li
              key={entry.path}
              className={cn(
                'flex flex-wrap items-center gap-2 rounded border-l-2 border-transparent py-0.5 pl-1',
                selectedPath === entry.path && 'border-sky-500 bg-sky-500/10'
              )}
            >
              <span
                title={kind}
                className="w-4 text-center font-mono text-[11px] font-medium text-red-700 dark:text-red-400"
              >
                C
              </span>
              <button
                type="button"
                aria-label={entry.path}
                aria-pressed={selectedPath === entry.path}
                onClick={() => onSelect(entry)}
                className="min-w-0 flex-1 truncate text-left font-mono text-xs"
              >
                {entry.path}
              </button>
              <span className="text-[11px] text-muted-foreground">
                {kind}
                {entry.markers ? ' · markers' : ''}
              </span>
              <MissionChip projectId={projectId} owners={owners.get(entry.path)} />
              {href && (
                <a
                  href={href}
                  className="rounded-md border px-2 py-0.5 text-xs hover:bg-muted"
                  aria-label={`Open ${entry.path} in editor`}
                >
                  Open in editor
                </a>
              )}
              {allowed && (
                <Button
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => (entry.markers ? setMarkerConfirm(entry) : resolve(entry))}
                  aria-label={`Mark ${entry.path} resolved`}
                >
                  Mark resolved
                </Button>
              )}
            </li>
          );
        })}
        {state?.conflictedTruncated && (
          <li className="text-xs text-muted-foreground">Showing the first 500 conflicted files.</li>
        )}
      </ul>
      {access === 'runner_update' && (
        <p className="px-3 pb-2 text-xs text-muted-foreground">
          Update Overlord on the machine that owns this checkout to resolve, abort or continue from
          here.
        </p>
      )}
      {access === 'allowed' && !operation && (
        <p className="px-3 pb-2 text-xs text-muted-foreground">
          {read.isFetching
            ? 'Reading the conflict…'
            : 'Update Overlord on the machine that owns this checkout to resolve conflicts from here.'}
        </p>
      )}
      {access === 'allowed' && (
        <div className="flex flex-wrap gap-2 border-t px-3 py-2.5">
          {operation && (
            <Button
              variant="outline"
              size="sm"
              className="text-red-700 dark:text-red-400"
              disabled={busy}
              onClick={() => setConfirmAbort(true)}
            >
              Abort {noun}…
            </Button>
          )}
          {conflicted.length > 0 && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setHanding(true)}>
              Hand to an agent
            </Button>
          )}
          {operation && (
            <Button
              size="sm"
              className="ml-auto font-semibold"
              disabled={busy || conflicted.length > 0}
              onClick={() =>
                send({
                  operation: 'conflict_continue',
                  expectedOperation: operation,
                  expectedHead: status.head
                })
              }
            >
              Continue {noun}
            </Button>
          )}
        </div>
      )}
      <Dialog open={confirmAbort} onOpenChange={setConfirmAbort}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Abort the {noun}?</DialogTitle>
            <DialogDescription>
              Git returns {resourceLabel} on {targetLabel} to where it was before the {noun}{' '}
              started. Resolutions you made in conflicted files are lost. This cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmAbort(false)}>
              Keep resolving
            </Button>
            <Button
              variant="destructive"
              disabled={busy || !operation}
              onClick={() => {
                setConfirmAbort(false);
                if (operation) {
                  send({
                    operation: 'conflict_abort',
                    expectedOperation: operation,
                    expectedHead: status.head
                  });
                }
              }}
            >
              Abort {noun}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={markerConfirm !== null} onOpenChange={open => !open && setMarkerConfirm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>This file still has conflict markers</DialogTitle>
            <DialogDescription>
              <span className="break-all font-mono">{markerConfirm?.path}</span>
              <br />
              It still contains <span className="font-mono">
                &lt;&lt;&lt;&lt;&lt;&lt;&lt;
              </span> or <span className="font-mono">&gt;&gt;&gt;&gt;&gt;&gt;&gt;</span> lines.
              Staging it as is commits them with the {noun}.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMarkerConfirm(null)}>
              Cancel
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                const entry = markerConfirm;
                setMarkerConfirm(null);
                if (entry) resolve(entry, true);
              }}
            >
              Stage as is
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {handing && (
        <HandToAgentDialog
          projectId={projectId}
          open
          onOpenChange={setHanding}
          brief={notes =>
            conflictBrief({
              state,
              conflicted,
              resourceLabel,
              resourceKey: binding.resourceKey,
              targetLabel,
              notes
            })
          }
          missions={[...missions.values()]}
          resourceKey={binding.resourceKey}
          resourceLabel={resourceLabel}
          noun={noun}
          onCreated={mission =>
            setNotice({
              tone: 'info',
              text: `Created an objective in ${mission.displayId} with this conflict.`,
              href: missionHref(projectId, { missionId: mission.id })
            })
          }
        />
      )}
    </section>
  );
}
