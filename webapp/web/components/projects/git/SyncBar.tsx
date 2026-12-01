import type {
  ProjectResourceWriteResult,
  RepositoryCommitSummary,
  RepositorySyncStatusData
} from '@overlord/contract';
import { ArrowDown, ArrowRight, ArrowUp, RefreshCw } from 'lucide-react';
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

export type SyncAccess = 'hidden' | 'runner_update' | 'allowed';

function shortSha(sha: string | null | undefined) {
  return sha ? sha.slice(0, 8) : '—';
}

export function relativeTime(iso: string | null, now: number = Date.now()): string {
  if (!iso) return 'never';
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export function CommitList({
  commits,
  truncated,
  label
}: {
  commits: RepositoryCommitSummary[];
  truncated: boolean;
  label: string;
}) {
  return (
    <ol aria-label={label} className="max-h-60 overflow-auto rounded-lg border">
      {commits.map(commit => (
        <li key={commit.sha} className="flex flex-col gap-0.5 border-b px-3 py-2 last:border-b-0">
          <span className="text-sm font-medium">{commit.subject || '(no subject)'}</span>
          <span className="text-xs text-muted-foreground">
            <span className="font-mono text-[11px]">{shortSha(commit.sha)}</span> ·{' '}
            {commit.authorName} · {relativeTime(commit.authoredAt)}
            {commit.parents.length > 1 ? ' · merge commit' : ''}
          </span>
        </li>
      ))}
      {truncated && (
        <li className="px-3 py-2 text-xs text-muted-foreground">
          Showing the newest 50 commits. Every commit in the range is sent.
        </li>
      )}
    </ol>
  );
}

export type Notice = { tone: 'info' | 'error'; text: string } | null;

/** The result of a sync write as a notice, or null when the caller handles success. */
export function resultNotice(result: ProjectResourceWriteResult): Notice {
  if (result.outcome === 'ok') return { tone: 'info', text: result.message ?? 'Done.' };
  if (result.outcome === 'timeout') return null; // Recovery takes over.
  return {
    tone: 'error',
    text:
      result.outcome === 'precondition_failed'
        ? `${result.message ?? 'The checkout changed since you reviewed it.'} Status is refreshed.`
        : (result.message ?? 'The change was not made.')
  };
}

/** Push review (ADR 0118): source, exact destination, commits and fast-forward state. */
export function PushReviewDialog({
  open,
  onOpenChange,
  sync,
  resourceLabel,
  targetLabel,
  pending,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sync: RepositorySyncStatusData;
  resourceLabel: string;
  targetLabel: string;
  pending: boolean;
  onConfirm: (options: { fetchFirst: boolean }) => void;
}) {
  const [fetchFirst, setFetchFirst] = useState(false);
  const upstream = sync.upstream;
  const count = sync.ahead ?? sync.outgoing.length;
  const blocked = !upstream?.head
    ? `${upstream?.name ?? 'The upstream branch'} no longer exists on the remote as of the last fetch.`
    : sync.operationInProgress
      ? `A ${sync.operationInProgress.replace('_', '-')} is in progress. Finish or abort it first.`
      : sync.fastForward === false
        ? `${upstream.name} has ${plural(sync.behind ?? 0, 'commit')} you do not have. Pull them first.`
        : count === 0
          ? `Nothing to push: ${upstream.name} already has every commit.`
          : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" aria-describedby="push-review-description">
        <DialogHeader>
          <DialogTitle>Push {plural(count, 'commit')}</DialogTitle>
          <DialogDescription id="push-review-description">
            Check the source and destination. Nothing is sent until you confirm.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-stretch gap-2.5">
          <div className="flex min-w-0 flex-[1_1_200px] flex-col gap-1 rounded-lg border p-3">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              From
            </span>
            <span className="font-mono text-sm font-medium">{sync.branch}</span>
            <span className="text-xs text-muted-foreground">
              {resourceLabel} ·{' '}
              {sync.worktree.isMain ? 'main worktree' : `worktree ${sync.worktree.name}`} ·{' '}
              {targetLabel}
            </span>
            <span className="font-mono text-[11px] text-muted-foreground">
              {shortSha(sync.head)}
            </span>
          </div>
          <ArrowRight className="h-5 w-5 self-center text-muted-foreground" aria-hidden="true" />
          <div className="flex min-w-0 flex-[1_1_200px] flex-col gap-1 rounded-lg border p-3">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              To
            </span>
            <span className="font-mono text-sm font-medium">{upstream?.name}</span>
            <span className="text-xs text-muted-foreground">
              <span className="font-mono">{upstream?.remoteRef}</span> on remote {upstream?.remote}{' '}
              · fetched {relativeTime(sync.lastFetchedAt)}
            </span>
            <span className="font-mono text-[11px] text-muted-foreground">
              {shortSha(upstream?.head)}
            </span>
          </div>
        </div>
        {sync.outgoing.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Commits to send <span className="ml-1 font-mono">{count}</span>
            </h3>
            <CommitList
              commits={sync.outgoing}
              truncated={sync.outgoingTruncated}
              label="Commits to send"
            />
          </div>
        )}
        <ul className="flex flex-col gap-2 text-xs">
          {blocked ? (
            <li className="flex gap-2 text-red-700 dark:text-red-400">
              <span aria-hidden="true" className="w-4 font-semibold">
                ✕
              </span>
              <span>{blocked}</span>
            </li>
          ) : (
            <li className="flex gap-2">
              <span
                aria-hidden="true"
                className="w-4 font-semibold text-emerald-700 dark:text-emerald-400"
              >
                ✓
              </span>
              <span>
                A fast-forward of {upstream?.name} as of the last fetch. The push is refused, and
                nothing is sent, if the remote has moved since.
              </span>
            </li>
          )}
          <li className="flex gap-2">
            <span
              aria-hidden="true"
              className="w-4 font-semibold text-emerald-700 dark:text-emerald-400"
            >
              ✓
            </span>
            <span>
              Git credentials stay on {targetLabel}. Overlord sends no token to the backend.
            </span>
          </li>
          {sync.uncommittedCount > 0 && (
            <li className="flex gap-2">
              <span
                aria-hidden="true"
                className="w-4 font-semibold text-amber-700 dark:text-amber-400"
              >
                !
              </span>
              <span>
                {plural(sync.uncommittedCount, 'uncommitted change')} in the working tree{' '}
                {sync.uncommittedCount === 1 ? 'is' : 'are'} not part of this push.
              </span>
            </li>
          )}
        </ul>
        <DialogFooter className="flex-wrap items-center gap-2 sm:justify-start">
          <label className="mr-auto flex items-center gap-1.5 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={fetchFirst}
              onChange={event => setFetchFirst(event.target.checked)}
              className="accent-foreground"
            />
            Fetch again first
          </label>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={Boolean(blocked) || pending}
            onClick={() => onConfirm({ fetchFirst })}
            className="font-semibold"
          >
            {pending ? 'Pushing…' : `Push to ${upstream?.name ?? 'remote'}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The "behind remote" panel: bring the upstream's commits in by merge or rebase. */
export function PullDialog({
  open,
  onOpenChange,
  sync,
  pending,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sync: RepositorySyncStatusData;
  pending: boolean;
  onConfirm: (mode: 'merge' | 'rebase') => void;
}) {
  const [mode, setMode] = useState<'merge' | 'rebase'>('merge');
  const [showIncoming, setShowIncoming] = useState(false);
  const upstream = sync.upstream!;
  const behind = sync.behind ?? 0;
  const ahead = sync.ahead ?? 0;
  const blocked = sync.operationInProgress
    ? `A ${sync.operationInProgress.replace('_', '-')} is in progress. Finish or abort it first.`
    : behind === 0
      ? `${sync.branch} already has every commit from ${upstream.name}.`
      : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-baseline gap-2.5">
            <span className="font-mono">{sync.branch}</span>
            <span className="font-mono text-sm font-medium text-amber-800 dark:text-amber-300">
              ↑{ahead} ↓{behind}
            </span>
          </DialogTitle>
          <DialogDescription>
            {upstream.name} has {plural(behind, 'commit')} you do not have.
            {ahead > 0 ? ' Push is unavailable until you bring them in.' : ''}
          </DialogDescription>
        </DialogHeader>
        {ahead > 0 ? (
          <fieldset className="flex flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-sm">
            <legend className="sr-only">How to bring the commits in</legend>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="pull-mode"
                checked={mode === 'merge'}
                onChange={() => setMode('merge')}
                className="accent-foreground"
              />
              Merge {upstream.name} into {sync.branch}
            </label>
            <label className="flex items-center gap-2">
              <input
                type="radio"
                name="pull-mode"
                checked={mode === 'rebase'}
                onChange={() => setMode('rebase')}
                className="accent-foreground"
              />
              Rebase my {plural(ahead, 'commit')} onto {upstream.name}
            </label>
          </fieldset>
        ) : (
          <p className="text-sm">
            Fast-forward {sync.branch} to {upstream.name}. No merge commit is created.
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          {sync.uncommittedCount > 0
            ? `${plural(sync.uncommittedCount, 'uncommitted change')} will be kept. `
            : ''}
          Overlord stops before touching any file an agent is editing.
        </p>
        {showIncoming && (
          <CommitList
            commits={sync.incoming}
            truncated={sync.incomingTruncated}
            label="Incoming commits"
          />
        )}
        {blocked && (
          <p role="alert" className="text-sm text-red-700 dark:text-red-400">
            {blocked}
          </p>
        )}
        <DialogFooter className="flex-wrap gap-2 sm:justify-start">
          <Button variant="outline" onClick={() => setShowIncoming(value => !value)}>
            {showIncoming ? 'Hide incoming commits' : 'See incoming commits'}
          </Button>
          <Button
            className="ml-auto font-semibold"
            disabled={Boolean(blocked) || pending}
            onClick={() => onConfirm(ahead > 0 ? mode : 'merge')}
          >
            {pending ? 'Pulling…' : `Pull ${plural(behind, 'commit')}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Fetch, pull and push for the selected checkout (ADR 0118). Every action is a
 * reviewed runner write; push and pull open a review first. Hidden for
 * read-only resources and members without write access.
 */
export function SyncBar({
  projectId,
  binding,
  access,
  locked,
  resourceLabel,
  targetLabel,
  onChanged
}: {
  projectId: string;
  binding: Binding;
  access: SyncAccess;
  /** A write on this checkout has an unknown outcome: changes are locked. */
  locked: boolean;
  resourceLabel: string;
  targetLabel: string;
  /** Re-read status after any write (or a refused one). */
  onChanged: () => void;
}) {
  const [dialog, setDialog] = useState<'push' | 'pull' | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const syncRead = useRead(
    projectId,
    access === 'allowed' ? { ...binding, operation: 'sync_status' } : null
  );
  const write = useWrite(projectId, binding);
  const sync = readData<RepositorySyncStatusData>(syncRead);

  if (access === 'hidden') return null;
  if (access === 'runner_update') {
    return (
      <p className="border-b px-5 py-2 text-xs text-muted-foreground">
        Update Overlord on {targetLabel} to fetch, pull and push from here.
      </p>
    );
  }

  const refresh = () => {
    void syncRead.refetch();
    onChanged();
  };

  function send(intent: WriteIntent): Promise<ProjectResourceWriteResult | null> {
    setNotice(null);
    return write
      .mutateAsync({ ...intent, operationId: newOperationId() } as WriteIntent & {
        operationId: string;
      })
      .then(result => {
        const shown = resultNotice(result);
        if (shown && !(result.outcome === 'ok' && intent.operation === 'fetch')) setNotice(shown);
        refresh();
        return result;
      })
      .catch((error: Error) => {
        // A lost response stays pending; WriteRecovery resolves it by receipt.
        if (!writeMayHaveLanded(error)) setNotice({ tone: 'error', text: error.message });
        refresh();
        return null;
      });
  }

  async function push({ fetchFirst }: { fetchFirst: boolean }) {
    if (!sync?.upstream?.head || !sync.head || !sync.branch) return;
    // The review ends on confirm; progress, refusals and a lost response show outside it.
    setDialog(null);
    let reviewed = sync;
    if (fetchFirst) {
      const fetched = await send({ operation: 'fetch' });
      if (fetched?.outcome !== 'ok') return;
      const again = await syncRead.refetch();
      const current = readData<RepositorySyncStatusData>(again);
      if (!current?.upstream) return;
      if (
        current.upstream.head !== sync.upstream.head ||
        current.head !== sync.head ||
        current.branch !== sync.branch
      ) {
        setNotice({
          tone: 'error',
          text: `${current.upstream.name} or ${current.branch ?? 'HEAD'} changed after fetching. Nothing was pushed; review the updated push before sending it.`
        });
        return;
      }
      reviewed = current;
    }
    const upstream = reviewed.upstream!;
    await send({
      operation: 'push',
      branch: reviewed.branch!,
      expectedHead: reviewed.head!,
      remote: upstream.remote,
      remoteRef: upstream.remoteRef,
      expectedRemoteHead: upstream.head!
    });
  }

  async function pull(mode: 'merge' | 'rebase') {
    if (!sync?.upstream?.head || !sync.head || !sync.branch) return;
    setDialog(null);
    await send({
      operation: 'pull',
      mode,
      branch: sync.branch,
      expectedHead: sync.head,
      expectedUpstreamHead: sync.upstream.head
    });
  }

  const busy = write.isPending || locked;
  const upstream = sync?.upstream ?? null;
  const ahead = sync?.ahead ?? 0;
  const behind = sync?.behind ?? 0;
  const problem = readProblem(syncRead, { newOperation: true });

  return (
    <div className="border-b">
      <div className="flex flex-wrap items-center gap-2 px-5 py-2 text-xs">
        {sync ? (
          upstream ? (
            <span className="text-muted-foreground">
              <span className="font-mono text-foreground">{upstream.name}</span> · fetched{' '}
              {relativeTime(sync.lastFetchedAt)}
            </span>
          ) : (
            <span className="text-muted-foreground">
              {sync.branch ? `${sync.branch} has no upstream branch.` : 'Detached HEAD.'} Publish it
              from Branches to push.
            </span>
          )
        ) : (
          <span className="text-muted-foreground">
            {syncRead.isFetching ? 'Checking the remote branch…' : (problem ?? '')}
          </span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !sync || sync.remotes.length === 0}
            onClick={() => void send({ operation: 'fetch' })}
          >
            <RefreshCw
              className={cn('h-3.5 w-3.5', write.isPending && 'animate-spin')}
              aria-hidden="true"
            />
            {write.isPending ? 'Working…' : 'Fetch'}
          </Button>
          {upstream && behind > 0 && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => setDialog('pull')}>
              <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
              Pull {behind}
            </Button>
          )}
          {upstream && (
            <Button
              size="sm"
              className="font-semibold"
              disabled={busy || ahead === 0}
              title={behind > 0 && ahead > 0 ? 'Pull the incoming commits first' : undefined}
              onClick={() => setDialog('push')}
            >
              <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
              Push{ahead > 0 ? ` ${ahead}` : ''}
            </Button>
          )}
        </div>
      </div>
      {upstream && behind > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t bg-amber-50 px-5 py-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-100">
          <span className="font-mono font-medium">
            {sync?.branch} ↑{ahead} ↓{behind}
          </span>
          <span className="min-w-0 flex-1">
            {upstream.name} has {plural(behind, 'commit')} you do not have.
            {ahead > 0 ? ' Push is unavailable until you bring them in.' : ''}
          </span>
        </div>
      )}
      {notice && (
        <div
          role={notice.tone === 'error' ? 'alert' : 'status'}
          className={cn(
            'flex items-center gap-2 whitespace-pre-line border-t px-5 py-2 text-xs',
            notice.tone === 'error' &&
              'bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-100'
          )}
        >
          <span className="min-w-0 flex-1">{notice.text}</span>
          <button
            type="button"
            className="text-xs font-medium text-sky-700 hover:underline dark:text-sky-400"
            onClick={() => setNotice(null)}
          >
            Dismiss
          </button>
        </div>
      )}
      {sync?.upstream && dialog === 'push' && (
        <PushReviewDialog
          open
          onOpenChange={open => !open && setDialog(null)}
          sync={sync}
          resourceLabel={resourceLabel}
          targetLabel={targetLabel}
          pending={busy}
          onConfirm={options => void push(options)}
        />
      )}
      {sync?.upstream && dialog === 'pull' && (
        <PullDialog
          open
          onOpenChange={open => !open && setDialog(null)}
          sync={sync}
          pending={busy}
          onConfirm={mode => void pull(mode)}
        />
      )}
    </div>
  );
}
