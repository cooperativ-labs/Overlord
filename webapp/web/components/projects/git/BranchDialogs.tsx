import type {
  ProjectResourceWriteResult,
  RepositoryBranchListData,
  RepositoryPublishReviewData,
  RepositoryWorktreeListData
} from '@overlord/contract';
import { ArrowRight } from 'lucide-react';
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
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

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
import { CommitList, type Notice, relativeTime, resultNotice } from './SyncBar.tsx';

export type Branch = RepositoryBranchListData['branches'][number];
export type Worktree = RepositoryWorktreeListData['worktrees'][number];

function shortSha(sha: string | null | undefined) {
  return sha ? sha.slice(0, 8) : '—';
}

function plural(count: number, word: string, many = `${word}s`) {
  return `${count} ${count === 1 ? word : many}`;
}

/** The runner's branch-name rule (ADR 0119); Git's own rules are checked there too. */
export function isPlainBranchName(name: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(name) &&
    !name.includes('..') &&
    !name.includes('//') &&
    !name.endsWith('/') &&
    !name.endsWith('.') &&
    !name.endsWith('.lock')
  );
}

/** One worktree folder name, as the runner accepts it. */
export function isWorktreeFolderName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) && !name.endsWith('.lock');
}

/** A folder name suggested from a branch name: `feature/x` → `feature-x`. */
export function folderFromBranch(branch: string): string {
  const folder = branch
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64);
  return folder.endsWith('.lock') ? folder.slice(0, -5) : folder;
}

/**
 * Branch and worktree writes on one checkout (ADR 0119), sharing the write
 * path, pending-write recovery and notices of the other Git writes.
 */
export function useBranchWrites(projectId: string, binding: Binding, onChanged: () => void) {
  const write = useWrite(projectId, binding);
  const [notice, setNotice] = useState<Notice>(null);
  function send(intent: WriteIntent): Promise<ProjectResourceWriteResult | null> {
    setNotice(null);
    return write
      .mutateAsync({ ...intent, operationId: newOperationId() } as WriteIntent & {
        operationId: string;
      })
      .then(result => {
        setNotice(resultNotice(result));
        onChanged();
        return result;
      })
      .catch((error: Error) => {
        // A lost response stays pending; WriteRecovery resolves it by receipt.
        if (!writeMayHaveLanded(error)) setNotice({ tone: 'error', text: error.message });
        onChanged();
        return null;
      });
  }
  return { send, pending: write.isPending, notice, setNotice };
}

export function WriteNotice({ notice, onDismiss }: { notice: Notice; onDismiss: () => void }) {
  if (!notice) return null;
  return (
    <div
      role={notice.tone === 'error' ? 'alert' : 'status'}
      className={cn(
        'flex items-center gap-2 whitespace-pre-line border-b px-4 py-2 text-xs',
        notice.tone === 'error' &&
          'bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100'
      )}
    >
      <span className="min-w-0 flex-1">{notice.text}</span>
      <button
        type="button"
        className="text-xs font-medium text-sky-700 hover:underline dark:text-sky-400"
        onClick={onDismiss}
      >
        Dismiss
      </button>
    </div>
  );
}

function Check({ tone, children }: { tone: 'ok' | 'warn' | 'stop'; children: React.ReactNode }) {
  return (
    <li className={cn('flex gap-2', tone === 'stop' && 'text-red-700 dark:text-red-400')}>
      <span
        aria-hidden="true"
        className={cn(
          'w-4 font-semibold',
          tone === 'ok' && 'text-emerald-700 dark:text-emerald-400',
          tone === 'warn' && 'text-amber-700 dark:text-amber-400'
        )}
      >
        {tone === 'ok' ? '✓' : tone === 'warn' ? '!' : '✕'}
      </span>
      <span>{children}</span>
    </li>
  );
}

/** New branch from HEAD or a chosen commit; it is created, not checked out. */
export function NewBranchDialog({
  open,
  onOpenChange,
  start,
  pending,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The exact commit the branch starts at, and how the user picked it. */
  start: { sha: string; label: string };
  pending: boolean;
  onConfirm: (name: string) => void;
}) {
  const [name, setName] = useState('');
  const trimmed = name.trim();
  const valid = isPlainBranchName(trimmed);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New branch</DialogTitle>
          <DialogDescription>
            Starts at {start.label} (<span className="font-mono">{shortSha(start.sha)}</span>). The
            branch is created without switching to it.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-2"
          onSubmit={event => {
            event.preventDefault();
            if (valid && !pending) onConfirm(trimmed);
          }}
        >
          <label className="flex flex-col gap-1 text-sm font-medium">
            Branch name
            <Input
              autoFocus
              value={name}
              onChange={event => setName(event.target.value)}
              placeholder="feature/short-name"
              className="font-mono"
            />
          </label>
          {trimmed && !valid && (
            <p className="text-xs text-red-700 dark:text-red-400">
              Use letters, digits, `.`, `_`, `/` and `-`, starting with a letter or digit.
            </p>
          )}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || pending} className="font-semibold">
              {pending ? 'Creating…' : 'Create branch'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Switch the checkout; uncommitted changes come along only when the user says so. */
export function SwitchDialog({
  open,
  onOpenChange,
  branch,
  current,
  changes,
  pending,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  branch: string;
  current: string | null;
  changes: number;
  pending: boolean;
  onConfirm: (keepChanges: boolean) => void;
}) {
  const [keep, setKeep] = useState(false);
  const blocked = changes > 0 && !keep;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            Switch to <span className="font-mono">{branch}</span>
          </DialogTitle>
          <DialogDescription>
            The checkout moves from{' '}
            {current ? <span className="font-mono">{current}</span> : 'a detached HEAD'} to{' '}
            <span className="font-mono">{branch}</span>. Changes, History and Files then show{' '}
            {branch}.
          </DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col gap-2 text-xs">
          {changes > 0 ? (
            <Check tone="warn">
              {plural(changes, 'uncommitted change')} in this worktree. Commit or discard{' '}
              {changes === 1 ? 'it' : 'them'} first, or bring {changes === 1 ? 'it' : 'them'} along.
              Git refuses the switch if {branch} would overwrite {changes === 1 ? 'it' : 'them'}.
            </Check>
          ) : (
            <Check tone="ok">No uncommitted changes.</Check>
          )}
          <Check tone="ok">
            Overlord refuses the switch while an agent session is using this worktree.
          </Check>
        </ul>
        {changes > 0 && (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={keep}
              onChange={event => setKeep(event.target.checked)}
              className="accent-foreground"
            />
            Bring my {plural(changes, 'uncommitted change')} to {branch}
          </label>
        )}
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={blocked || pending}
            onClick={() => onConfirm(keep)}
            className="font-semibold"
          >
            {pending ? 'Switching…' : `Switch to ${branch}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Publish review: the push of a branch with no upstream, reviewed like any push. */
export function PublishDialog({
  open,
  onOpenChange,
  projectId,
  binding,
  branch,
  resourceLabel,
  targetLabel,
  pending,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  binding: Binding;
  branch: string;
  resourceLabel: string;
  targetLabel: string;
  pending: boolean;
  onConfirm: (review: { head: string; remote: string }) => void;
}) {
  const read = useRead(projectId, { ...binding, operation: 'publish_review', branch });
  const review = readData<RepositoryPublishReviewData>(read);
  const blocked = !review
    ? null
    : !review.remote
      ? review.remotes.length === 0
        ? 'This checkout has no remote to publish to.'
        : 'This checkout has several remotes and none is named origin.'
      : review.upstream
        ? `${branch} already tracks ${review.upstream}. Push it instead.`
        : review.remoteBranchExists
          ? `${review.remote} already had a branch named ${branch} at the last fetch. Publishing never overwrites it.`
          : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            Publish <span className="font-mono">{branch}</span>
          </DialogTitle>
          <DialogDescription>
            Check the source and destination. Nothing is sent until you confirm.
          </DialogDescription>
        </DialogHeader>
        {read.isFetching && <p role="status">Reading what would be sent…</p>}
        {!review && !read.isFetching && (
          <p role="alert" className="text-sm">
            {readProblem(read, { newOperation: true }) ?? 'The branch could not be read.'}
          </p>
        )}
        {review && (
          <>
            <div className="flex flex-wrap items-stretch gap-2.5">
              <div className="flex min-w-0 flex-[1_1_200px] flex-col gap-1 rounded-lg border p-3">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  From
                </span>
                <span className="font-mono text-sm font-medium">{review.branch}</span>
                <span className="text-xs text-muted-foreground">
                  {resourceLabel} ·{' '}
                  {review.worktree ? `checked out in ${review.worktree}` : 'not checked out'} ·{' '}
                  {targetLabel}
                </span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {shortSha(review.head)}
                </span>
              </div>
              <ArrowRight
                className="h-5 w-5 self-center text-muted-foreground"
                aria-hidden="true"
              />
              <div className="flex min-w-0 flex-[1_1_200px] flex-col gap-1 rounded-lg border p-3">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  To
                </span>
                <span className="font-mono text-sm font-medium">
                  {review.remote ? `${review.remote}/${branch}` : '—'}
                </span>
                <span className="text-xs text-muted-foreground">
                  <span className="font-mono">refs/heads/{branch}</span>
                  {review.remote ? ` on remote ${review.remote}` : ''} · new branch · fetched{' '}
                  {relativeTime(review.lastFetchedAt)}
                </span>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Commits the remote does not have{' '}
                <span className="ml-1 font-mono">
                  {review.commits.length}
                  {review.commitsTruncated ? '+' : ''}
                </span>
              </h3>
              {review.commits.length > 0 ? (
                <CommitList
                  commits={review.commits}
                  truncated={review.commitsTruncated}
                  label="Commits to send"
                />
              ) : (
                <p className="text-xs text-muted-foreground">
                  Every commit is already on a {review.remote ?? 'remote'} branch; only the branch
                  name is published.
                </p>
              )}
            </div>
            <ul className="flex flex-col gap-2 text-xs">
              {blocked ? (
                <Check tone="stop">{blocked}</Check>
              ) : (
                <Check tone="ok">
                  Creates {review.remote}/{branch} and sets it as the upstream. Refused, and nothing
                  is sent, if the remote has a branch with this name by then.
                </Check>
              )}
              <Check tone="ok">
                Git credentials stay on {targetLabel}. Overlord sends no token to the backend.
              </Check>
            </ul>
          </>
        )}
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={!review?.remote || Boolean(blocked) || pending}
            onClick={() =>
              review?.remote && onConfirm({ head: review.head, remote: review.remote })
            }
            className="font-semibold"
          >
            {pending ? 'Publishing…' : `Publish to ${review?.remote ?? 'remote'}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Delete one local branch: merged-only unless the user confirms losing its commits. */
export function DeleteBranchDialog({
  open,
  onOpenChange,
  branch,
  current,
  pending,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  branch: Branch;
  current: string | null;
  pending: boolean;
  onConfirm: (allowUnmerged: boolean) => void;
}) {
  const [allowUnmerged, setAllowUnmerged] = useState(false);
  const merged = branch.merged === true;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            Delete <span className="font-mono">{branch.name}</span>?
          </DialogTitle>
          <DialogDescription>
            The branch points at <span className="font-mono">{shortSha(branch.head)}</span>. Only
            the local branch is deleted; {branch.upstream ?? 'the remote'} is not touched.
          </DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col gap-2 text-xs">
          {merged ? (
            <Check tone="ok">Fully merged into {current ?? 'HEAD'}. No commit is lost.</Check>
          ) : (
            <Check tone="warn">
              {branch.merged === false
                ? `${branch.name} has commits that ${current ?? 'HEAD'} does not have.`
                : 'This runner cannot tell whether the branch is merged.'}{' '}
              Overlord deletes it only if those commits are in its upstream, unless you confirm
              below.
            </Check>
          )}
          <Check tone="ok">
            Refused while the branch is checked out in a worktree or an agent session is using it.
          </Check>
        </ul>
        {!merged && (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={allowUnmerged}
              onChange={event => setAllowUnmerged(event.target.checked)}
              className="accent-foreground"
            />
            Delete it even if commits no other branch has are lost
          </label>
        )}
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={pending}
            onClick={() => onConfirm(!merged && allowUnmerged)}
          >
            {pending ? 'Deleting…' : `Delete ${branch.name}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type StaleOutcome = { name: string; ok: boolean; message: string };

/**
 * Stale-branch review: merged local branches with no recent commits. Nothing
 * is selected at first and nothing is deleted until the user confirms the
 * exact list; each branch is then deleted on its own against its reviewed tip.
 */
export function StaleReviewDialog({
  open,
  onOpenChange,
  candidates,
  days,
  current,
  now,
  pending,
  onDelete
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  candidates: Branch[];
  days: number;
  current: string | null;
  now: string;
  pending: boolean;
  onDelete: (branch: Branch) => Promise<ProjectResourceWriteResult | null>;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [outcomes, setOutcomes] = useState<StaleOutcome[] | null>(null);
  const [running, setRunning] = useState(false);
  const chosen = candidates.filter(branch => selected.includes(branch.name));

  async function run() {
    setRunning(true);
    const results: StaleOutcome[] = [];
    for (const branch of chosen) {
      const result = await onDelete(branch);
      results.push({
        name: branch.name,
        ok: result?.outcome === 'ok',
        message:
          result?.outcome === 'ok'
            ? 'Deleted.'
            : (result?.message ?? 'The outcome is not known yet. Check Branches after recovery.')
      });
      setOutcomes([...results]);
      // A lost response locks writes until it is resolved: stop here.
      if (!result) break;
    }
    setRunning(false);
    setConfirming(false);
    setSelected([]);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Stale branches</DialogTitle>
          <DialogDescription>
            Local branches fully merged into {current ?? 'HEAD'} with no commits for {days} days.
            Select the ones to delete; nothing is removed until you confirm the list.
          </DialogDescription>
        </DialogHeader>
        {outcomes && (
          <ul aria-label="Deletion results" className="flex flex-col gap-1 text-xs">
            {outcomes.map(outcome => (
              <li key={outcome.name} className="flex gap-2">
                <span className="font-mono">{outcome.name}</span>
                <span
                  className={cn(
                    outcome.ok ? 'text-muted-foreground' : 'text-red-700 dark:text-red-400'
                  )}
                >
                  {outcome.message}
                </span>
              </li>
            ))}
          </ul>
        )}
        {confirming ? (
          <div className="flex flex-col gap-2 text-sm">
            <p>
              Delete these {plural(chosen.length, 'branch', 'branches')}? Each is deleted only if it
              still points at the commit shown.
            </p>
            <ul className="max-h-60 overflow-auto rounded-lg border">
              {chosen.map(branch => (
                <li key={branch.name} className="flex gap-2 border-b px-3 py-1.5 last:border-b-0">
                  <span className="font-mono text-xs">{branch.name}</span>
                  <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                    {shortSha(branch.head)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : candidates.length === 0 ? (
          <p className="text-sm text-muted-foreground">No merged stale branches remain.</p>
        ) : (
          <ul
            aria-label="Stale merged branches"
            className="max-h-72 overflow-auto rounded-lg border"
          >
            {candidates.map(branch => (
              <li key={branch.name} className="border-b last:border-b-0">
                <label className="flex items-center gap-2 px-3 py-1.5 text-sm">
                  <input
                    type="checkbox"
                    checked={selected.includes(branch.name)}
                    onChange={event =>
                      setSelected(previous =>
                        event.target.checked
                          ? [...previous, branch.name]
                          : previous.filter(name => name !== branch.name)
                      )
                    }
                    className="accent-foreground"
                  />
                  <span className="min-w-0 truncate font-mono text-xs">{branch.name}</span>
                  <span className="ml-auto whitespace-nowrap text-xs text-muted-foreground">
                    last commit {relativeTime(branch.lastCommitAt, Date.parse(now))}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <DialogFooter className="gap-2">
          {confirming ? (
            <>
              <Button variant="outline" disabled={running} onClick={() => setConfirming(false)}>
                Back
              </Button>
              <Button
                variant="destructive"
                disabled={running || pending}
                onClick={() => void run()}
              >
                {running ? 'Deleting…' : `Delete ${plural(chosen.length, 'branch', 'branches')}`}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              <Button
                variant="destructive"
                disabled={chosen.length === 0 || pending}
                onClick={() => setConfirming(true)}
              >
                Review {chosen.length} selected
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** New worktree beside the main one, on an existing branch or a new one from HEAD. */
export function NewWorktreeDialog({
  open,
  onOpenChange,
  available,
  head,
  pending,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Local branches not checked out in any worktree. */
  available: string[];
  head: string | null;
  pending: boolean;
  onConfirm: (intent: { name: string; branch: string; newBranch: boolean }) => void;
}) {
  const [mode, setMode] = useState<'existing' | 'new'>(available.length > 0 ? 'existing' : 'new');
  const [existing, setExisting] = useState(available[0] ?? '');
  const [newName, setNewName] = useState('');
  const [folder, setFolder] = useState<string | null>(null);
  const branch = mode === 'existing' ? existing : newName.trim();
  const name = folder ?? folderFromBranch(branch);
  const branchOk = mode === 'existing' ? available.includes(existing) : isPlainBranchName(branch);
  const valid = branchOk && isWorktreeFolderName(name) && (mode === 'existing' || head !== null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New worktree</DialogTitle>
          <DialogDescription>
            A second checkout of this repository in its own folder beside the main worktree, so you
            can work on another branch without switching this one.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={event => {
            event.preventDefault();
            if (valid && !pending) onConfirm({ name, branch, newBranch: mode === 'new' });
          }}
        >
          <fieldset className="flex flex-col gap-1.5 text-sm">
            <legend className="sr-only">Branch for the worktree</legend>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="worktree-branch"
                checked={mode === 'existing'}
                disabled={available.length === 0}
                onChange={() => setMode('existing')}
                className="accent-foreground"
              />
              Use an existing branch
            </label>
            {mode === 'existing' && (
              <select
                aria-label="Existing branch"
                className="ml-6 rounded-md border bg-background px-2 py-1 font-mono text-xs"
                value={existing}
                onChange={event => setExisting(event.target.value)}
              >
                {available.map(name => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            )}
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="worktree-branch"
                checked={mode === 'new'}
                onChange={() => setMode('new')}
                className="accent-foreground"
              />
              New branch from HEAD (<span className="font-mono">{shortSha(head)}</span>)
            </label>
            {mode === 'new' && (
              <Input
                aria-label="New branch name"
                className="ml-6 w-auto font-mono"
                placeholder="feature/short-name"
                value={newName}
                onChange={event => setNewName(event.target.value)}
              />
            )}
          </fieldset>
          <label className="flex flex-col gap-1 text-sm font-medium">
            Folder name
            <Input
              value={name}
              onChange={event => setFolder(event.target.value)}
              className="font-mono"
            />
            <span className="text-xs font-normal text-muted-foreground">
              Created in the <span className="font-mono">&lt;repository&gt;-worktrees</span> folder
              next to the main worktree.
            </span>
          </label>
          {name && !isWorktreeFolderName(name) && (
            <p className="text-xs text-red-700 dark:text-red-400">
              Use a folder name of letters, digits, `.`, `_` and `-`.
            </p>
          )}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid || pending} className="font-semibold">
              {pending ? 'Adding…' : 'Add worktree'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Remove the record of a worktree whose folder no longer exists. */
export function PruneWorktreeDialog({
  open,
  onOpenChange,
  worktree,
  pending,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  worktree: Worktree;
  pending: boolean;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Prune {worktree.name}?</DialogTitle>
          <DialogDescription>
            Its folder <span className="break-all font-mono">{worktree.location}</span> no longer
            exists. Pruning removes only Git&apos;s record of it
            {worktree.branch ? (
              <>
                {' '}
                so <span className="font-mono">{worktree.branch}</span> can be checked out
                elsewhere. The branch and its commits are kept.
              </>
            ) : (
              '.'
            )}
          </DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col gap-2 text-xs">
          <Check tone="ok">
            Refused if the folder reappears, the record is locked, or an agent session is using it.
          </Check>
        </ul>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={pending} onClick={onConfirm} className="font-semibold">
            {pending ? 'Pruning…' : 'Prune record'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
