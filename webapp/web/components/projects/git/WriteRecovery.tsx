import type { ProjectResourceWriteReceipt } from '@overlord/contract';
import { useQuery } from '@tanstack/react-query';
import { useContext, useEffect, useState } from 'react';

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
import { useCopyToClipboard } from '@/lib/hooks/use-copy-to-clipboard';
import { keys } from '@/lib/query-keys';
import { ResourceAccountContext } from '@/lib/resource-account';
import { cn } from '@/lib/utils';

import type { Binding } from './git-reads.ts';
import { type PendingWrite, usePendingWrite } from './pending-writes.ts';

/** How often an unresolved receipt is looked up again. */
export const RECEIPT_POLL_MS = 3_000;
/**
 * A write Overlord has no record of after this long was never received: the
 * browser abandons a request long before, and the backend refuses to start a
 * write it has not claimed within its deadline.
 */
export const RECEIPT_NOT_FOUND_GRACE_MS = 3 * 60_000;

interface Resolution {
  tone: 'ok' | 'info' | 'error';
  title: string;
  detail: string;
}

const NOUNS: Record<PendingWrite['operation'], string> = {
  push: 'push',
  pull: 'pull',
  fetch: 'fetch',
  commit: 'commit',
  stage: 'stage',
  unstage: 'unstage',
  discard: 'discard',
  branch_create: 'branch creation',
  branch_switch: 'branch switch',
  branch_publish: 'publish',
  branch_delete: 'branch deletion',
  worktree_create: 'new worktree',
  worktree_prune: 'worktree prune',
  conflict_resolve: 'mark resolved',
  conflict_abort: 'abort',
  conflict_continue: 'continue'
};

/** The user-facing resolution of a receipt, or null while it is still open. */
export function resolveReceipt(
  pending: PendingWrite,
  receipt: ProjectResourceWriteReceipt,
  now: number = Date.now()
): Resolution | 'unknown' | null {
  const noun = NOUNS[pending.operation] ?? 'change';
  switch (receipt.state) {
    case 'completed': {
      const result = receipt.result;
      if (result?.outcome === 'ok') {
        return {
          tone: 'ok',
          title: `Receipt found: the ${noun} landed`,
          detail: `${result.message ?? 'The change was made.'} Status refreshed; actions are unlocked.`
        };
      }
      return {
        tone: 'error',
        title: `Receipt found: the ${noun} did not complete`,
        detail: `${result?.message ?? 'The runner refused the change.'} Status refreshed; actions are unlocked.`
      };
    }
    case 'not_run':
      return {
        tone: 'info',
        title: `The ${noun} never ran`,
        detail: 'No runner picked it up before its deadline, so nothing changed. You can try again.'
      };
    case 'not_found':
      return now - Date.parse(pending.submittedAt) > RECEIPT_NOT_FOUND_GRACE_MS
        ? {
            tone: 'info',
            title: `The ${noun} never reached Overlord`,
            detail: 'Nothing changed. You can try again.'
          }
        : null;
    case 'unknown':
      return 'unknown';
    default:
      return null;
  }
}

function receiptLabel(receipt: ProjectResourceWriteReceipt | undefined, failed: boolean) {
  if (failed) return 'Lookup failed · retrying';
  switch (receipt?.state) {
    case 'pending':
      return 'Pending · still running on the runner';
    case 'not_found':
      return 'Not recorded yet · retrying lookup';
    case 'unknown':
      return 'Unknown · the runner did not report back';
    default:
      return 'Pending · retrying lookup';
  }
}

/**
 * Resolves a write whose response was lost (ADR 0118). While a write on this
 * checkout is pending, writes stay locked and its receipt is looked up, never
 * resubmitted. Reads keep working.
 */
export function WriteRecovery({
  projectId,
  binding,
  pendingKey,
  targetLabel,
  onResolved
}: {
  projectId: string;
  binding: Binding;
  pendingKey: string;
  targetLabel: string;
  onResolved: () => void;
}) {
  const accountId = useContext(ResourceAccountContext);
  const { pending, inFlight, clear } = usePendingWrite(pendingKey);
  const [hidden, setHidden] = useState<string | null>(null);
  const [resolution, setResolution] = useState<Resolution | null>(null);
  const { copied, copy } = useCopyToClipboard();
  const receipt = useQuery({
    queryKey: keys.projectResourceWriteReceipt(accountId, projectId, pending?.operationId),
    queryFn: ({ signal }) =>
      api.getProjectResourceWriteReceipt(projectId, pending!.operationId, signal),
    // While this page still awaits the response, there is nothing to recover yet.
    enabled: pending !== null && !inFlight,
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchInterval: RECEIPT_POLL_MS,
    refetchIntervalInBackground: true
  });
  const outcome =
    pending && !inFlight && receipt.data?.operationId === pending.operationId
      ? resolveReceipt(pending, receipt.data)
      : null;

  useEffect(() => {
    if (!pending || !outcome || outcome === 'unknown') return;
    setResolution(outcome);
    clear(pending.operationId);
    onResolved();
  }, [pending, outcome, clear, onResolved]);

  if (!pending) {
    if (!resolution) return null;
    return (
      <section
        aria-label="Resolved outcome"
        role="status"
        className={cn(
          'flex flex-wrap items-center gap-3 border-b px-5 py-2.5 text-sm',
          resolution.tone === 'ok'
            ? 'bg-emerald-50 dark:bg-emerald-950'
            : resolution.tone === 'error'
              ? 'bg-amber-50 dark:bg-amber-950'
              : 'bg-muted/40'
        )}
      >
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="font-semibold">{resolution.title}</span>
          <span className="text-xs text-muted-foreground">{resolution.detail}</span>
        </div>
        <Button variant="outline" size="sm" onClick={() => setResolution(null)}>
          Dismiss
        </Button>
      </section>
    );
  }

  if (inFlight) return null;
  const unknown = outcome === 'unknown';
  const submitted = new Date(pending.submittedAt);
  const details = JSON.stringify(
    {
      operationId: pending.operationId,
      request: pending.label,
      submittedAt: pending.submittedAt,
      resource: binding.resourceKey,
      runner: targetLabel,
      receipt: receipt.data?.state ?? null
    },
    null,
    2
  );
  const banner = (
    <div
      role="status"
      className="flex flex-wrap items-center gap-3 border-b border-amber-300 bg-amber-50 px-5 py-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
    >
      <span className="rounded bg-amber-200/70 px-1.5 py-0.5 font-semibold dark:bg-amber-900">
        Outcome unknown
      </span>
      <span className="min-w-0 flex-1">
        Waiting for the receipt of <span className="font-mono">{pending.label}</span>. Changes stay
        locked for this worktree; reading still works.
      </span>
      <Button variant="outline" size="sm" onClick={() => setHidden(null)}>
        Details
      </Button>
    </div>
  );

  return (
    <>
      {banner}
      {hidden !== pending.operationId && (
        <Dialog open onOpenChange={open => !open && setHidden(pending.operationId)}>
          <DialogContent role="alertdialog" className="sm:max-w-lg">
            <DialogHeader>
              <span className="self-start rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900 dark:bg-amber-900 dark:text-amber-100">
                {unknown ? 'Outcome could not be confirmed' : 'Outcome unknown'}
              </span>
              <DialogTitle>
                {unknown
                  ? `Check the checkout before trying the ${NOUNS[pending.operation]} again`
                  : `Checking whether the ${NOUNS[pending.operation]} landed`}
              </DialogTitle>
              <DialogDescription>
                {unknown
                  ? 'The runner picked up the request but never reported a result. Refresh status and check the remote before you try again; sending it again could repeat it.'
                  : `The connection closed before Overlord answered. Overlord is looking up the receipt for this exact request. Sending it again now could ${pending.operation === 'push' ? 'send the commits twice' : 'repeat the change'}.`}
              </DialogDescription>
            </DialogHeader>
            <dl className="grid grid-cols-[96px_1fr] gap-x-3 gap-y-1.5 rounded-lg border p-3 text-xs">
              <dt className="text-muted-foreground">Request</dt>
              <dd className="font-mono">{pending.label}</dd>
              <dt className="text-muted-foreground">Submitted</dt>
              <dd>
                {submitted.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}{' '}
                from this desktop
              </dd>
              <dt className="text-muted-foreground">Runner</dt>
              <dd>{targetLabel}</dd>
              <dt className="text-muted-foreground">Receipt</dt>
              <dd className="font-medium text-amber-800 dark:text-amber-300">
                {receiptLabel(receipt.data, receipt.isError)}
              </dd>
            </dl>
            <p className="text-xs text-muted-foreground">
              Push, pull, commit and other changes stay locked for this worktree until the receipt
              resolves. Reading status and diffs still works.
            </p>
            <DialogFooter className="flex-wrap items-center gap-2 sm:justify-start">
              <button
                type="button"
                className="mr-auto text-xs font-medium text-sky-700 hover:underline dark:text-sky-400"
                onClick={() => {
                  void copy(details).catch(() => {});
                }}
              >
                {copied ? 'Copied' : 'Copy request details'}
              </button>
              {unknown ? (
                <Button
                  variant="outline"
                  onClick={() => {
                    clear(pending.operationId);
                    onResolved();
                  }}
                >
                  I checked it, unlock
                </Button>
              ) : (
                <Button variant="outline" onClick={() => setHidden(pending.operationId)}>
                  Keep working
                </Button>
              )}
              <Button disabled={receipt.isFetching} onClick={() => void receipt.refetch()}>
                {receipt.isFetching ? 'Checking…' : 'Check now'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
