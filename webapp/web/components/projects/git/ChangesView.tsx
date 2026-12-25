import type {
  ProjectResourceWriteEntry,
  ProjectResourceWriteResult,
  RepositoryDiffData,
  RepositoryFileData,
  RepositoryGitStatusData
} from '@overlord/contract';
import { Search } from 'lucide-react';
import { useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

import { MissionChip, MissionLine, type Owners, useAttribution } from './attribution.tsx';
import { ConflictPanel } from './ConflictPanel.tsx';
import { parseUnifiedDiff } from './diff-parse.ts';
import { DiffFileView, type DiffLayout, DiffLayoutToggle } from './DiffView.tsx';
import { type EditorTarget, useEditorLink } from './editor-links.ts';
import { ReadNotice, TextPreview } from './FilesView.tsx';
import { shortSha } from './git-format.ts';
import {
  type Binding,
  newOperationId,
  readData,
  readProblem,
  useRead,
  useWrite,
  type WriteIntent,
  writeMayHaveLanded
} from './git-reads.ts';

type GroupId = 'conflicts' | 'staged' | 'changes' | 'untracked';

/** Whether this checkout offers writes: hidden, not disabled, when it does not (ADR 0117). */
export type WriteAccess = 'hidden' | 'runner_update' | 'allowed';

interface ChangeRow {
  path: string;
  originalPath: string | null;
  code: string;
  /** The reviewed status entry a write on this row carries as its precondition. */
  entry: ProjectResourceWriteEntry;
}

interface Group {
  id: GroupId;
  label: string;
  rows: ChangeRow[];
}

const STATUS_NAMES: Record<string, string> = {
  M: 'Modified',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  T: 'Type changed',
  U: 'Untracked',
  '!': 'Conflicted'
};

const STATUS_TONE: Record<string, string> = {
  M: 'text-amber-700 dark:text-amber-400',
  A: 'text-emerald-700 dark:text-emerald-400',
  D: 'text-red-700 dark:text-red-400',
  U: 'text-sky-700 dark:text-sky-400',
  '!': 'text-red-700 dark:text-red-400'
};

export function changeCount(status: RepositoryGitStatusData): number {
  const paths = new Set<string>();
  for (const entry of [...status.staged, ...status.unstaged, ...status.conflicted]) {
    paths.add(entry.path);
  }
  for (const path of status.untracked) paths.add(path);
  return paths.size;
}

export function statusGroups(status: RepositoryGitStatusData): Group[] {
  return [
    {
      id: 'conflicts' as const,
      label: 'Conflicts',
      rows: status.conflicted.map(entry => ({ ...entry, code: '!', entry }))
    },
    {
      id: 'staged' as const,
      label: 'Staged',
      rows: status.staged.map(entry => ({ ...entry, code: entry.index, entry }))
    },
    {
      id: 'changes' as const,
      label: 'Changes',
      rows: status.unstaged.map(entry => ({ ...entry, code: entry.worktree, entry }))
    },
    {
      id: 'untracked' as const,
      label: 'Untracked',
      rows: status.untracked.map(path => ({
        path,
        originalPath: null,
        code: 'U',
        entry: { path, originalPath: null, index: '?', worktree: '?' }
      }))
    }
  ].filter(group => group.rows.length > 0);
}

const SCOPES = { conflicts: 'all', staged: 'staged', changes: 'unstaged' } as const;
const GROUP_STATE: Record<GroupId, string> = {
  conflicts: 'Conflicted',
  staged: 'Staged',
  changes: 'Not staged',
  untracked: 'Untracked'
};

function splitPath(path: string) {
  const slash = path.lastIndexOf('/', path.length - 2);
  return slash < 0
    ? { name: path, dir: '' }
    : { name: path.slice(slash + 1), dir: path.slice(0, slash) };
}

interface Selection {
  path: string;
  group: GroupId;
  code: string;
  entry: ProjectResourceWriteEntry;
}

interface RowActions {
  stage(row: ChangeRow): void;
  unstage(row: ChangeRow): void;
  discard(row: ChangeRow, group: GroupId): void;
  pending: boolean;
}

function SelectedChange({
  projectId,
  binding,
  selection,
  targetLabel,
  actions,
  owners,
  editorTarget
}: {
  projectId: string;
  binding: Binding;
  selection: Selection;
  targetLabel: string;
  actions: RowActions | null;
  owners: Owners | undefined;
  editorTarget: EditorTarget | null;
}) {
  const [layout, setLayout] = useState<DiffLayout>('unified');
  const editorLink = useEditorLink();
  const editorHref =
    editorTarget && editorLink && !selection.path.endsWith('/')
      ? editorLink(editorTarget, selection.path)
      : null;
  const untracked = selection.group === 'untracked';
  const diffRead = useRead(
    projectId,
    selection.group === 'untracked'
      ? null
      : {
          ...binding,
          operation: 'diff',
          relativePath: selection.path,
          scope: SCOPES[selection.group]
        }
  );
  const fileRead = useRead(
    projectId,
    untracked && !selection.path.endsWith('/')
      ? { ...binding, operation: 'read_file', relativePath: selection.path }
      : null
  );
  const diff = readData<RepositoryDiffData>(diffRead);
  const content = readData<RepositoryFileData>(fileRead);
  const files = useMemo(() => (diff ? parseUnifiedDiff(diff.diff) : []), [diff]);
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const hunks = files.reduce((sum, file) => sum + file.hunks.length, 0);
  const read = untracked ? fileRead : diffRead;
  const row: ChangeRow = { ...selection, originalPath: selection.entry.originalPath };
  const canDiscard =
    (selection.group === 'changes' || selection.group === 'untracked') &&
    !selection.path.endsWith('/');

  return (
    <section aria-label="File diff" className="flex min-w-0 flex-[999_1_480px] flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-2.5">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex items-baseline gap-2">
            <h2 className="min-w-0 break-all font-mono text-sm font-medium">{selection.path}</h2>
            {diff && (
              <>
                <span className="font-mono text-xs font-medium text-emerald-700 dark:text-emerald-400">
                  +{additions}
                </span>
                <span className="font-mono text-xs font-medium text-red-700 dark:text-red-400">
                  −{deletions}
                </span>
              </>
            )}
          </div>
          <span className="text-xs text-muted-foreground">
            {STATUS_NAMES[selection.code] ?? 'Changed'} · {GROUP_STATE[selection.group]}
            <MissionLine projectId={projectId} owners={owners} />
          </span>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!untracked && <DiffLayoutToggle value={layout} onChange={setLayout} />}
          {editorHref && (
            <a
              href={editorHref}
              className="inline-flex h-8 items-center rounded-md border px-3 text-sm hover:bg-muted"
            >
              Open in editor
            </a>
          )}
          {actions && canDiscard && (
            <Button
              variant="outline"
              size="sm"
              className="text-red-700 dark:text-red-400"
              disabled={actions.pending}
              onClick={() => actions.discard(row, selection.group)}
            >
              {untracked ? 'Delete…' : 'Discard…'}
            </Button>
          )}
          {actions && selection.group === 'staged' && (
            <Button
              variant="outline"
              size="sm"
              disabled={actions.pending}
              onClick={() => actions.unstage(row)}
            >
              Unstage file
            </Button>
          )}
          {actions && (selection.group === 'changes' || selection.group === 'untracked') && (
            <Button
              variant="outline"
              size="sm"
              className="font-semibold"
              disabled={actions.pending}
              onClick={() => actions.stage(row)}
            >
              Stage file
            </Button>
          )}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {read.isFetching && (
          <p role="status" className="p-4">
            {untracked ? 'Reading file…' : 'Reading diff…'}
          </p>
        )}
        <div className="p-4 empty:hidden">
          <ReadNotice message={readProblem(read)} />
        </div>
        {untracked && selection.path.endsWith('/') && (
          <p className="p-4 text-muted-foreground">
            New folder, not yet tracked by Git. Staging it adds every file inside.
          </p>
        )}
        {diff && (
          <>
            {diffRead.data?.truncated && (
              <p className="px-4 py-2 text-sm">Showing a truncated diff.</p>
            )}
            {diff.excludedPaths.length > 0 && (
              <p className="px-4 py-2 text-sm">
                The runner withheld this file&apos;s contents because it matches a sensitive-path
                rule.{actions ? ' It can still be staged or discarded.' : ''}
              </p>
            )}
            {files.length === 0 && diff.excludedPaths.length === 0 && (
              <p className="px-4 py-2 text-muted-foreground">No text changes to show.</p>
            )}
            {files.map(file => (
              <DiffFileView
                key={file.path}
                file={file}
                layout={layout}
                showHeader={files.length > 1}
              />
            ))}
          </>
        )}
        {content && (
          <div className="space-y-2 p-4">
            <p className="text-sm text-muted-foreground">New file, not yet tracked by Git.</p>
            {fileRead.data?.truncated && <p>Showing a truncated preview.</p>}
            {content.content ? <TextPreview text={content.content} /> : <p>This file is empty.</p>}
          </div>
        )}
      </div>
      <div className="flex flex-wrap gap-3 border-t px-4 py-2 text-xs text-muted-foreground">
        {diff && (
          <span>
            {hunks} {hunks === 1 ? 'hunk' : 'hunks'}
            {diffRead.data?.truncated ? ' · partial diff' : ' · complete diff'}
          </span>
        )}
        <span className="ml-auto">Read on {targetLabel} through the project runner</span>
      </div>
    </section>
  );
}

const RESULT_NOTES: Partial<Record<ProjectResourceWriteResult['outcome'], string>> = {
  precondition_failed:
    'The checkout changed since you reviewed it. Status is refreshed; review again.'
};

function CommitForm({
  branch,
  stagedCount,
  otherCount,
  blocked,
  pending,
  onCommit
}: {
  branch: string | null;
  stagedCount: number;
  otherCount: number;
  /** A reason the staged set cannot be verified, else null. */
  blocked: string | null;
  pending: boolean;
  onCommit: (subject: string, description: string, done: () => void) => void;
}) {
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const ready = stagedCount > 0 && subject.trim().length > 0 && !blocked && !pending;
  return (
    <form
      aria-label="Commit"
      className="flex flex-col gap-2 border-t bg-muted/30 p-3"
      onSubmit={event => {
        event.preventDefault();
        if (!ready) return;
        onCommit(subject.trim(), description.trim(), () => {
          setSubject('');
          setDescription('');
        });
      }}
    >
      <label
        htmlFor="commit-subject"
        className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
      >
        {branch ? `Commit to ${branch}` : 'Commit on detached HEAD'}
      </label>
      <input
        id="commit-subject"
        type="text"
        placeholder="Summary"
        maxLength={200}
        value={subject}
        onChange={event => setSubject(event.target.value.replace(/[\r\n]+/g, ' '))}
        className="rounded-md border bg-background px-2.5 py-2 text-sm"
      />
      <textarea
        aria-label="Description"
        rows={3}
        placeholder="Description (optional)"
        maxLength={10_000}
        value={description}
        onChange={event => setDescription(event.target.value)}
        className="resize-y rounded-md border bg-background px-2.5 py-2 text-sm"
      />
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {blocked && <span>{blocked}</span>}
        <span className="ml-auto">
          {stagedCount} staged · {otherCount} not included
        </span>
      </div>
      <Button type="submit" disabled={!ready} className="w-full font-semibold">
        {pending
          ? 'Working…'
          : stagedCount === 0
            ? 'Stage files to commit'
            : `Commit ${stagedCount} ${stagedCount === 1 ? 'file' : 'files'}`}
      </Button>
    </form>
  );
}

export function ChangesView({
  projectId,
  binding,
  status,
  truncated,
  targetLabel,
  writes = 'hidden',
  readOnlyNotice = null,
  locked = false,
  conflicts = 'hidden',
  resourceLabel = binding.resourceKey,
  editorTarget = null,
  onWritten
}: {
  projectId: string;
  binding: Binding;
  status: RepositoryGitStatusData;
  truncated: boolean;
  targetLabel: string;
  writes?: WriteAccess;
  /** Whether conflict resolution is offered (ADR 0120). */
  conflicts?: WriteAccess;
  resourceLabel?: string;
  /** This checkout, for opening files in the user's editor on this machine. */
  editorTarget?: EditorTarget | null;
  /** Shown instead of write controls when the resource is read-only for this project. */
  readOnlyNotice?: string | null;
  /** A write on this checkout has an unknown outcome: changes stay locked (ADR 0118). */
  locked?: boolean;
  /** Re-read status after a write (or a refused one) so the next review is current. */
  onWritten?: () => void;
}) {
  const [filter, setFilter] = useState('');
  const [selection, setSelection] = useState<Selection | null>(null);
  const [notice, setNotice] = useState<{
    text: string;
    tone: 'info' | 'error';
  } | null>(null);
  const [discarding, setDiscarding] = useState<{ row: ChangeRow; untracked: boolean } | null>(null);
  const write = useWrite(projectId, binding);
  const allowed = writes === 'allowed';
  const busy = write.isPending || locked;

  function send(
    intent: WriteIntent & { operationId: string },
    onOk?: (r: ProjectResourceWriteResult) => void
  ) {
    setNotice(null);
    write.mutate(intent, {
      onSuccess: result => {
        if (result.outcome === 'ok') onOk?.(result);
        else {
          setNotice({
            tone: 'error',
            text: RESULT_NOTES[result.outcome] ?? result.message ?? 'The change was not made.'
          });
        }
        onWritten?.();
      },
      // A response lost in transit stays pending and is resolved by receipt
      // (WriteRecovery); only a request the server refused is shown here.
      onError: error => {
        if (!writeMayHaveLanded(error)) setNotice({ tone: 'error', text: error.message });
        onWritten?.();
      }
    });
  }

  function run(intent: WriteIntent, onOk?: (r: ProjectResourceWriteResult) => void) {
    send(
      { ...intent, operationId: newOperationId() } as WriteIntent & { operationId: string },
      onOk
    );
  }

  const needle = filter.trim().toLowerCase();
  const allGroups = statusGroups(status);
  const attribution = useAttribution(projectId, binding, {
    paths: allGroups.flatMap(group => group.rows.map(row => row.path))
  });
  const groups = allGroups
    // Conflicted files are listed, with their actions, in the conflict panel.
    .filter(group => group.id !== 'conflicts')
    .map(group => ({
      ...group,
      rows: needle ? group.rows.filter(row => row.path.toLowerCase().includes(needle)) : group.rows
    }))
    .filter(group => group.rows.length > 0);
  const clean = allGroups.length === 0;
  // Follow the selected file into its new group after a stage or unstage.
  const current =
    selection &&
    (allGroups
      .find(group => group.id === selection.group)
      ?.rows.find(row => row.path === selection.path) ??
      allGroups.flatMap(group => group.rows).find(row => row.path === selection.path));
  const selectedGroup =
    current && selection
      ? (allGroups.find(group => group.rows.includes(current))?.id ?? selection.group)
      : null;
  const shown: Selection | null =
    current && selectedGroup
      ? { path: current.path, group: selectedGroup, code: current.code, entry: current.entry }
      : null;

  const actions: RowActions | null = allowed
    ? {
        pending: busy,
        stage: row => run({ operation: 'stage', expectedHead: status.head, entries: [row.entry] }),
        unstage: row =>
          run({ operation: 'unstage', expectedHead: status.head, entries: [row.entry] }),
        discard: (row, group) => setDiscarding({ row, untracked: group === 'untracked' })
      }
    : null;
  const stagedPaths = new Set(status.staged.map(entry => entry.path));
  const otherCount = new Set(
    [...status.unstaged.map(entry => entry.path), ...status.untracked].filter(
      path => !stagedPaths.has(path)
    )
  ).size;

  return (
    <div className="flex min-h-0 flex-1 flex-wrap">
      <section
        aria-label="Changed files"
        className="flex min-h-0 min-w-0 flex-[2_1_320px] flex-col border-r"
      >
        <div className="border-b px-3 py-2.5">
          <label className="flex items-center gap-1.5 rounded-md border px-2 text-muted-foreground">
            <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <input
              type="search"
              aria-label="Filter files"
              placeholder="Filter files"
              value={filter}
              onChange={event => setFilter(event.target.value)}
              className="w-full bg-transparent py-1.5 text-sm text-foreground outline-none"
            />
          </label>
        </div>
        {readOnlyNotice && (
          <p className="flex items-center gap-2 border-b bg-muted/40 px-3 py-2 text-xs">
            <span className="rounded border px-1 text-[10px] font-semibold uppercase tracking-wide">
              Read-only
            </span>
            {readOnlyNotice}
          </p>
        )}
        {notice && (
          <div
            role={notice.tone === 'error' ? 'alert' : 'status'}
            className={cn(
              'mx-3 mt-3 flex flex-wrap items-center gap-2 whitespace-pre-line rounded-md border px-3 py-2 text-xs',
              notice.tone === 'error'
                ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100'
                : 'bg-muted/40'
            )}
          >
            <span className="min-w-0 flex-1">{notice.text}</span>
          </div>
        )}
        <ConflictPanel
          projectId={projectId}
          binding={binding}
          status={status}
          access={conflicts}
          locked={locked}
          resourceLabel={resourceLabel}
          targetLabel={targetLabel}
          editorTarget={editorTarget}
          owners={attribution.files}
          selectedPath={shown?.group === 'conflicts' ? shown.path : null}
          onSelect={entry =>
            setSelection({
              path: entry.path,
              group: 'conflicts',
              code: '!',
              entry: {
                path: entry.path,
                originalPath: null,
                index: entry.index,
                worktree: entry.worktree
              }
            })
          }
          onWritten={() => onWritten?.()}
        />
        <div className="min-h-0 flex-1 overflow-auto pb-3">
          {truncated && (
            <p className="mx-3 mt-3 rounded-md border bg-muted/40 px-3 py-2 text-xs">
              Showing a partial status. Counts are a minimum.
            </p>
          )}
          {clean && <p className="p-4 text-muted-foreground">Working tree is clean.</p>}
          {!clean && groups.length === 0 && allGroups.some(group => group.id !== 'conflicts') && (
            <p className="p-4 text-muted-foreground">No changed files match this filter.</p>
          )}
          {groups.map(group => (
            <div key={group.id}>
              <div className="flex items-center gap-2 px-3 pb-1 pt-3">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {group.label}
                </h3>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {group.rows.length}
                </span>
                {actions && group.id !== 'conflicts' && group.rows.length <= 100 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      run({
                        operation: group.id === 'staged' ? 'unstage' : 'stage',
                        expectedHead: status.head,
                        entries: group.rows.map(row => row.entry)
                      })
                    }
                    className="ml-auto rounded px-1 text-xs font-medium text-sky-700 hover:underline disabled:opacity-50 dark:text-sky-400"
                  >
                    {group.id === 'staged' ? 'Unstage' : 'Stage'} {needle ? 'shown' : 'all'}
                  </button>
                )}
              </div>
              <ul>
                {group.rows.map(row => {
                  const { name, dir } = splitPath(row.path);
                  const selected = shown?.path === row.path && shown.group === group.id;
                  return (
                    <li
                      key={row.path}
                      className={cn(
                        'flex items-center gap-2 border-l-2 border-transparent px-3 hover:bg-muted',
                        selected && 'border-sky-500 bg-sky-500/10'
                      )}
                    >
                      {actions && group.id !== 'conflicts' && (
                        <input
                          type="checkbox"
                          checked={group.id === 'staged'}
                          disabled={busy}
                          aria-label={`${group.id === 'staged' ? 'Unstage' : 'Stage'} ${row.path}`}
                          onChange={() =>
                            group.id === 'staged' ? actions.unstage(row) : actions.stage(row)
                          }
                          className="h-3.5 w-3.5 shrink-0 accent-foreground"
                        />
                      )}
                      <button
                        type="button"
                        aria-pressed={selected}
                        aria-label={row.path}
                        onClick={() =>
                          setSelection({
                            path: row.path,
                            group: group.id,
                            code: row.code,
                            entry: row.entry
                          })
                        }
                        className="flex min-w-0 flex-1 items-baseline gap-2 py-1 text-left"
                      >
                        <span
                          title={STATUS_NAMES[row.code]}
                          className={cn(
                            'w-4 shrink-0 text-center font-mono text-[11px] font-medium',
                            STATUS_TONE[row.code] ?? 'text-muted-foreground'
                          )}
                        >
                          {row.code === '!' ? 'C' : row.code}
                        </span>
                        <span className="whitespace-nowrap font-mono text-xs font-medium">
                          {name}
                        </span>
                        <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">
                          {row.originalPath ? `from ${row.originalPath}` : dir}
                        </span>
                      </button>
                      <MissionChip projectId={projectId} owners={attribution.files.get(row.path)} />
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
        {allowed && (
          <CommitForm
            branch={status.branch}
            stagedCount={status.staged.length}
            otherCount={otherCount}
            pending={busy}
            blocked={
              status.conflicted.length > 0
                ? 'Resolve conflicts before committing.'
                : truncated
                  ? 'Status is partial, so the staged set cannot be verified.'
                  : null
            }
            onCommit={(subject, description, done) =>
              run(
                {
                  operation: 'commit',
                  expectedHead: status.head,
                  entries: status.staged,
                  subject,
                  ...(description ? { description } : {})
                },
                result => {
                  done();
                  setNotice({
                    tone: 'info',
                    text: `Committed ${shortSha(result.commit?.sha, '')} · ${result.commit?.subject ?? subject}`
                  });
                }
              )
            }
          />
        )}
        {writes === 'runner_update' && (
          <p className="border-t px-3 py-2 text-xs text-muted-foreground">
            Update Overlord on the machine that owns this checkout to stage and commit from here.
          </p>
        )}
      </section>
      {shown ? (
        <SelectedChange
          key={`${shown.group}:${shown.path}`}
          projectId={projectId}
          binding={binding}
          selection={shown}
          targetLabel={targetLabel}
          actions={actions}
          owners={attribution.files.get(shown.path)}
          editorTarget={editorTarget}
        />
      ) : (
        <section
          aria-label="File diff"
          className="flex min-w-0 flex-[999_1_480px] items-center justify-center p-8 text-muted-foreground"
        >
          {clean ? 'Nothing to review.' : 'Choose a changed file to see its diff.'}
        </section>
      )}
      <Dialog open={discarding !== null} onOpenChange={open => !open && setDiscarding(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {discarding?.untracked ? 'Delete this new file?' : 'Discard these changes?'}
            </DialogTitle>
            <DialogDescription>
              <span className="break-all font-mono">{discarding?.row.path}</span>
              <br />
              {discarding?.untracked
                ? 'Git does not track this file, so deleting it cannot be undone.'
                : 'Unstaged changes to this file are replaced by its staged or committed version. This cannot be undone.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDiscarding(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (!discarding) return;
                run({
                  operation: 'discard',
                  expectedHead: status.head,
                  entries: [discarding.row.entry],
                  ...(discarding.untracked ? { confirmUntracked: true } : {})
                });
                setDiscarding(null);
              }}
            >
              {discarding?.untracked ? 'Delete file' : 'Discard changes'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
