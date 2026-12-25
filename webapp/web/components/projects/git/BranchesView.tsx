import type { RepositoryBranchListData, RepositoryWorktreeListData } from '@overlord/contract';
import { Search, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { relativeTime } from '@/lib/format-date';
import { cn } from '@/lib/utils';

import {
  type Branch,
  DeleteBranchDialog,
  NewBranchDialog,
  NewWorktreeDialog,
  PruneWorktreeDialog,
  PublishDialog,
  StaleReviewDialog,
  SwitchDialog,
  useBranchWrites,
  type Worktree,
  WriteNotice
} from './BranchDialogs.tsx';
import { ReadNotice } from './FilesView.tsx';
import { shortSha } from './git-format.ts';
import { type Binding, type BranchAccess, type Read, readData, readProblem } from './git-reads.ts';

type Dialog =
  | { kind: 'new' }
  | { kind: 'switch'; branch: string }
  | { kind: 'publish'; branch: string }
  | { kind: 'delete'; branch: Branch }
  | { kind: 'stale' }
  | { kind: 'worktree' }
  | { kind: 'prune'; worktree: Worktree }
  | null;

const STALE_DAYS = 90;

function Badge({
  children,
  tone = 'muted'
}: {
  children: string;
  tone?: 'solid' | 'muted' | 'warn';
}) {
  return (
    <span
      className={cn(
        'shrink-0 rounded border px-1.5 text-[10px] font-semibold',
        tone === 'solid' && 'border-foreground bg-foreground text-background',
        tone === 'muted' && 'border-border text-muted-foreground',
        tone === 'warn' &&
          'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200'
      )}
    >
      {children}
    </span>
  );
}

function upstreamLabel(branch: Branch): { text: string; warn: boolean } {
  if (branch.kind === 'remote') return { text: '—', warn: false };
  if (!branch.upstream) return { text: 'no upstream', warn: true };
  if (branch.ahead === null) return { text: `${branch.upstream} · gone`, warn: true };
  return { text: `${branch.upstream} ↑${branch.ahead} ↓${branch.behind}`, warn: false };
}

export function staleLocalBranches(branches: Branch[], nowIso: string, days = STALE_DAYS) {
  const cutoff = Date.parse(nowIso) - days * 24 * 60 * 60 * 1000;
  return branches.filter(
    branch =>
      branch.kind === 'local' &&
      !branch.current &&
      branch.lastCommitAt !== null &&
      Date.parse(branch.lastCommitAt) < cutoff
  );
}

/** Merged stale branches the review offers for deletion. */
export function staleMergedBranches(branches: Branch[], nowIso: string, days = STALE_DAYS) {
  return staleLocalBranches(branches, nowIso, days).filter(
    branch => branch.merged === true && !branch.checkedOutElsewhere
  );
}

export function BranchesView({
  projectId,
  binding,
  branchesRead,
  worktreesRead,
  onViewHistory,
  access,
  locked,
  head,
  currentBranch,
  changes,
  resourceLabel,
  targetLabel,
  onChanged
}: {
  projectId: string;
  binding: Binding;
  branchesRead: Read;
  worktreesRead: Read;
  onViewHistory: (ref: string) => void;
  access: BranchAccess;
  /** A write on this checkout has an unknown outcome: changes are locked. */
  locked: boolean;
  head: string | null;
  currentBranch: string | null;
  /** Uncommitted changes in the checkout (staged, unstaged and conflicted). */
  changes: number;
  resourceLabel: string;
  targetLabel: string;
  /** Re-read status after any write. */
  onChanged: () => void;
}) {
  const [dialog, setDialog] = useState<Dialog>(null);
  const writes = useBranchWrites(projectId, binding, () => {
    void branchesRead.refetch();
    void worktreesRead.refetch();
    onChanged();
  });
  const canChange = access.changes === 'allowed';
  const canPublish = access.publish === 'allowed';
  const busy = writes.pending || locked;
  const close = () => setDialog(null);
  const [scope, setScope] = useState<'local' | 'remote'>('local');
  const [filter, setFilter] = useState('');
  const [now] = useState(() => new Date().toISOString());
  const branchData = readData<RepositoryBranchListData>(branchesRead);
  const worktreeData = readData<RepositoryWorktreeListData>(worktreesRead);
  const needle = filter.trim().toLowerCase();
  const rows = (branchData?.branches ?? []).filter(
    branch => branch.kind === scope && (!needle || branch.name.toLowerCase().includes(needle))
  );
  const stale = branchData ? staleLocalBranches(branchData.branches, now) : [];
  const staleMerged = branchData ? staleMergedBranches(branchData.branches, now) : [];
  const occupied = new Set(
    (worktreeData?.worktrees ?? []).flatMap(worktree => (worktree.branch ? [worktree.branch] : []))
  );
  const available = (branchData?.branches ?? [])
    .filter(branch => branch.kind === 'local' && !branch.current && !branch.checkedOutElsewhere)
    .map(branch => branch.name)
    .filter(name => !occupied.has(name));

  return (
    <div className="flex min-h-0 flex-1 flex-wrap">
      <section
        aria-label="Branches"
        className="flex min-h-0 min-w-0 flex-[999_1_520px] flex-col border-r"
      >
        <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5">
          <div
            role="group"
            aria-label="Branch scope"
            className="inline-flex rounded-md bg-muted p-0.5"
          >
            {(['local', 'remote'] as const).map(option => (
              <button
                key={option}
                type="button"
                aria-pressed={scope === option}
                onClick={() => setScope(option)}
                className={cn(
                  'rounded px-2.5 py-1 text-xs capitalize text-muted-foreground',
                  scope === option && 'bg-background font-semibold text-foreground shadow-sm'
                )}
              >
                {option}
              </button>
            ))}
          </div>
          <label className="flex min-w-0 flex-[1_1_160px] items-center gap-1.5 rounded-md border px-2 text-muted-foreground">
            <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <input
              type="search"
              aria-label="Filter branches"
              placeholder="Filter branches"
              value={filter}
              onChange={event => setFilter(event.target.value)}
              className="w-full bg-transparent py-1.5 text-sm text-foreground outline-none"
            />
          </label>
          {canChange && (
            <Button
              size="sm"
              className="font-semibold"
              disabled={busy || !head}
              onClick={() => setDialog({ kind: 'new' })}
            >
              New branch
            </Button>
          )}
        </div>
        {access.changes === 'runner_update' && (
          <p className="border-b px-4 py-2 text-xs text-muted-foreground">
            Update Overlord on {targetLabel} to manage branches and worktrees from here.
          </p>
        )}
        <WriteNotice notice={writes.notice} onDismiss={() => writes.setNotice(null)} />
        <div className="min-h-0 flex-1 overflow-auto">
          {branchesRead.isFetching && (
            <p role="status" className="p-4">
              Reading branches…
            </p>
          )}
          <div className="px-4 pt-3 empty:hidden">
            <ReadNotice message={readProblem(branchesRead, { newOperation: true })} />
          </div>
          {branchData && (
            <table className="w-full min-w-[640px] border-collapse text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                  <th scope="col" className="px-4 pb-1.5 pt-3 font-semibold">
                    Branch
                  </th>
                  <th scope="col" className="px-2 pb-1.5 pt-3 font-semibold">
                    Upstream
                  </th>
                  <th scope="col" className="px-2 pb-1.5 pt-3 font-semibold">
                    Last commit
                  </th>
                  <th scope="col" className="px-4 pb-1.5 pt-3 text-right font-semibold">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map(branch => {
                  const upstream = upstreamLabel(branch);
                  return (
                    <tr
                      key={`${branch.kind}:${branch.name}`}
                      className={cn('border-t', branch.current && 'bg-muted/40')}
                    >
                      <td className="max-w-[280px] px-4 py-2">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-mono text-xs font-medium">
                            {branch.name}
                          </span>
                          {branch.current && <Badge tone="solid">Checked out</Badge>}
                          {branch.checkedOutElsewhere && <Badge>Worktree</Badge>}
                        </span>
                      </td>
                      <td
                        className={cn(
                          'whitespace-nowrap px-2 py-2 font-mono text-[11px]',
                          upstream.warn
                            ? 'text-amber-800 dark:text-amber-300'
                            : 'text-muted-foreground'
                        )}
                      >
                        {upstream.text}
                      </td>
                      <td className="max-w-[320px] px-2 py-2 text-xs text-muted-foreground">
                        <span className="block truncate" title={branch.subject}>
                          {relativeTime(branch.lastCommitAt, now, { missing: '—' })} ·{' '}
                          {branch.subject}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-1.5 text-right">
                        <span className="inline-flex items-center gap-1">
                          {canChange &&
                            branch.kind === 'local' &&
                            !branch.current &&
                            !branch.checkedOutElsewhere && (
                              <Button
                                variant="outline"
                                size="xs"
                                disabled={busy}
                                aria-label={`Switch to ${branch.name}`}
                                onClick={() => setDialog({ kind: 'switch', branch: branch.name })}
                              >
                                Switch
                              </Button>
                            )}
                          {canPublish && branch.kind === 'local' && !branch.upstream && (
                            <Button
                              variant="outline"
                              size="xs"
                              disabled={busy}
                              aria-label={`Publish ${branch.name}`}
                              onClick={() => setDialog({ kind: 'publish', branch: branch.name })}
                            >
                              Publish
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            size="xs"
                            aria-label={`View history of ${branch.name}`}
                            onClick={() => onViewHistory(branch.name)}
                          >
                            History
                          </Button>
                          {canChange &&
                            branch.kind === 'local' &&
                            !branch.current &&
                            !branch.checkedOutElsewhere && (
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                disabled={busy}
                                aria-label={`Delete ${branch.name}`}
                                onClick={() => setDialog({ kind: 'delete', branch })}
                              >
                                <Trash2 aria-hidden="true" />
                              </Button>
                            )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-4 py-3 text-muted-foreground">
                      {needle ? 'No branches match this filter.' : `No ${scope} branches.`}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
          {branchesRead.data?.truncated && (
            <p className="px-4 py-2 text-sm">Showing the 500 most recently updated branches.</p>
          )}
          {stale.length > 0 && (
            <div className="m-4 flex flex-wrap items-center gap-3 rounded-lg border bg-muted/30 px-4 py-3">
              <div className="flex min-w-0 flex-[1_1_280px] flex-col gap-0.5">
                <p className="font-semibold">
                  {stale.length} local {stale.length === 1 ? 'branch has' : 'branches have'} had no
                  commits for {STALE_DAYS} days
                </p>
                <p className="text-xs text-muted-foreground">
                  {staleMerged.length > 0
                    ? `${staleMerged.length} ${staleMerged.length === 1 ? 'is' : 'are'} fully merged into ${currentBranch ?? 'HEAD'}. Review them before deleting anything; nothing is removed until you confirm the list.`
                    : `${stale
                        .slice(0, 6)
                        .map(branch => branch.name)
                        .join(', ')}${stale.length > 6 ? ` and ${stale.length - 6} more` : ''}`}
                </p>
              </div>
              {canChange && staleMerged.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setDialog({ kind: 'stale' })}
                >
                  Review stale branches
                </Button>
              )}
            </div>
          )}
        </div>
      </section>
      <aside aria-label="Worktrees" className="flex min-w-0 flex-[3_1_320px] flex-col gap-3 p-4">
        <div className="flex items-center gap-2">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Worktrees
          </h2>
          {worktreeData && (
            <span className="font-mono text-[11px] text-muted-foreground">
              {worktreeData.worktrees.length}
            </span>
          )}
          {canChange && (
            <Button
              variant="outline"
              size="xs"
              className="ml-auto"
              disabled={busy || !branchData}
              onClick={() => setDialog({ kind: 'worktree' })}
            >
              New worktree
            </Button>
          )}
        </div>
        {worktreesRead.isFetching && <p role="status">Reading worktrees…</p>}
        <ReadNotice message={readProblem(worktreesRead, { newOperation: true })} />
        {worktreeData?.worktrees.map(worktree => (
          <article
            key={`${worktree.location}:${worktree.head}`}
            className={cn(
              'flex flex-col gap-1.5 rounded-lg border p-3',
              worktree.isCurrent && 'border-foreground/30'
            )}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="font-semibold">{worktree.name}</h3>
              {worktree.isCurrent && <Badge tone="solid">Viewing</Badge>}
              {worktree.prunable && <Badge tone="warn">Prunable</Badge>}
              {worktree.locked && <Badge>Locked</Badge>}
            </div>
            <span className="break-all font-mono text-[11px] text-muted-foreground">
              {worktree.location}
            </span>
            <span className="text-xs text-muted-foreground">
              {worktree.detached ? (
                <>
                  Detached at{' '}
                  <span className="font-mono">{shortSha(worktree.head, 'unknown')}</span>
                </>
              ) : (
                <>
                  <span className="font-mono">{worktree.branch ?? 'no branch'}</span>
                  {worktree.head && (
                    <>
                      {' '}
                      at <span className="font-mono">{shortSha(worktree.head)}</span>
                    </>
                  )}
                </>
              )}
              {worktree.prunable && ' · Folder no longer exists'}
            </span>
            {canChange && worktree.prunable && !worktree.isMain && !worktree.locked && (
              <div className="pt-1">
                <Button
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => setDialog({ kind: 'prune', worktree })}
                >
                  Prune record…
                </Button>
              </div>
            )}
          </article>
        ))}
        <p className="text-xs leading-relaxed text-muted-foreground">
          Overlord creates mission worktrees when an objective launches on its own branch. Changes
          here never move an agent: Overlord refuses to switch, prune or delete anything an active
          agent session is using.
        </p>
      </aside>
      {dialog?.kind === 'new' && head && (
        <NewBranchDialog
          open
          onOpenChange={open => !open && close()}
          start={{ sha: head, label: currentBranch ? `the tip of ${currentBranch}` : 'HEAD' }}
          pending={busy}
          onConfirm={name => {
            close();
            void writes.send({ operation: 'branch_create', name, startPoint: head });
          }}
        />
      )}
      {dialog?.kind === 'switch' && (
        <SwitchDialog
          open
          onOpenChange={open => !open && close()}
          branch={dialog.branch}
          current={currentBranch}
          changes={changes}
          pending={busy}
          onConfirm={keepChanges => {
            close();
            void writes.send({
              operation: 'branch_switch',
              branch: dialog.branch,
              expectedBranch: currentBranch,
              expectedHead: head,
              keepChanges
            });
          }}
        />
      )}
      {dialog?.kind === 'publish' && (
        <PublishDialog
          open
          onOpenChange={open => !open && close()}
          projectId={projectId}
          binding={binding}
          branch={dialog.branch}
          resourceLabel={resourceLabel}
          targetLabel={targetLabel}
          pending={busy}
          onConfirm={review => {
            close();
            void writes.send({
              operation: 'branch_publish',
              branch: dialog.branch,
              expectedHead: review.head,
              remote: review.remote
            });
          }}
        />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteBranchDialog
          open
          onOpenChange={open => !open && close()}
          branch={dialog.branch}
          current={currentBranch}
          pending={busy}
          onConfirm={allowUnmerged => {
            close();
            void writes.send({
              operation: 'branch_delete',
              branch: dialog.branch.name,
              expectedHead: dialog.branch.head,
              ...(allowUnmerged ? { allowUnmerged: true } : {})
            });
          }}
        />
      )}
      {dialog?.kind === 'stale' && (
        <StaleReviewDialog
          open
          onOpenChange={open => !open && close()}
          candidates={staleMerged}
          days={STALE_DAYS}
          current={currentBranch}
          now={now}
          pending={locked}
          onDelete={branch =>
            writes.send({
              operation: 'branch_delete',
              branch: branch.name,
              expectedHead: branch.head
            })
          }
        />
      )}
      {dialog?.kind === 'worktree' && (
        <NewWorktreeDialog
          open
          onOpenChange={open => !open && close()}
          available={available}
          head={head}
          pending={busy}
          onConfirm={intent => {
            close();
            void writes.send({
              operation: 'worktree_create',
              name: intent.name,
              branch: intent.branch,
              ...(intent.newBranch && head ? { newBranch: true, startPoint: head } : {})
            });
          }}
        />
      )}
      {dialog?.kind === 'prune' && (
        <PruneWorktreeDialog
          open
          onOpenChange={open => !open && close()}
          worktree={dialog.worktree}
          pending={busy}
          onConfirm={() => {
            close();
            void writes.send({ operation: 'worktree_prune', location: dialog.worktree.location });
          }}
        />
      )}
    </div>
  );
}
