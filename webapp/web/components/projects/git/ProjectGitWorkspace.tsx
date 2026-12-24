import type { RepositoryBranchListData, RepositoryGitStatusData } from '@overlord/contract';
import { onlineManager, useQueries, useQuery } from '@tanstack/react-query';
import { GitBranch, RefreshCw } from 'lucide-react';
import { useCallback, useContext, useState, useSyncExternalStore } from 'react';

import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { keys } from '@/lib/query-keys';
import { ResourceAccountContext } from '@/lib/resource-account';
import { cn } from '@/lib/utils';

import { NewBranchDialog, useBranchWrites, WriteNotice } from './BranchDialogs.tsx';
import { BranchesView } from './BranchesView.tsx';
import { changeCount, ChangesView } from './ChangesView.tsx';
import { type EditorLink, EditorLinkContext } from './editor-links.ts';
import { FilesView, ReadNotice } from './FilesView.tsx';
import {
  type Binding,
  bindingFor,
  branchAccess,
  conflictAccess,
  type Read,
  readData,
  readOptions,
  readProblem,
  type Resource,
  type Source,
  syncAccess,
  usePendingKey,
  useRead,
  writeAccess
} from './git-reads.ts';
import { HistoryView } from './HistoryView.tsx';
import { usePendingWrite } from './pending-writes.ts';
import { SyncBar } from './SyncBar.tsx';
import { WriteRecovery } from './WriteRecovery.tsx';

export type GitTab = 'changes' | 'history' | 'branches' | 'files';

const TABS: Array<{ id: GitTab; label: string }> = [
  { id: 'changes', label: 'Changes' },
  { id: 'history', label: 'History' },
  { id: 'branches', label: 'Branches & worktrees' },
  { id: 'files', label: 'Files' }
];

interface Row {
  resource: Resource;
  source: Source | null;
  status: Read;
  isGit: boolean;
  /** Listed among the project's repositories (a confirmed or still-unresolved Git source). */
  listedAsGit: boolean;
}

function sourceProblem(resource: Resource, source: Source | null): string | null {
  if (resource.sources.length === 0) return 'No accessible checkout is linked to a runner.';
  if (!source) return 'Choose a runner for this checkout.';
  if (source.availability === 'target_offline') return 'The owning runner is offline.';
  if (source.availability === 'unsupported')
    return 'Update the native runner to read this checkout.';
  return null;
}

function RepoRail({
  rows,
  selectedId,
  onSelect,
  tab
}: {
  rows: Row[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  tab: GitTab;
}) {
  const listed = tab === 'files' ? rows : rows.filter(row => row.listedAsGit);
  return (
    <nav
      aria-label={tab === 'files' ? 'Project resources' : 'Project repositories'}
      className="flex flex-col gap-2 p-2.5"
    >
      <div className="flex items-baseline justify-between px-1.5 pt-1">
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          {tab === 'files' ? 'Resources' : 'Repositories'}
        </h2>
        <span className="text-[11px] text-muted-foreground">
          {listed.length} of {rows.length} resources
        </span>
      </div>
      <ul className="flex flex-col gap-0.5">
        {listed.map(row => {
          const status = row.isGit ? readData<RepositoryGitStatusData>(row.status) : null;
          const problem = sourceProblem(row.resource, row.source);
          const count = status ? changeCount(status) : null;
          const selected = row.resource.id === selectedId;
          return (
            <li key={row.resource.id}>
              <button
                type="button"
                aria-pressed={selected}
                onClick={() => onSelect(row.resource.id)}
                className={cn(
                  'flex w-full flex-col gap-1 rounded-md border border-transparent px-2 py-2 text-left hover:bg-muted',
                  selected && 'border-border bg-background shadow-sm',
                  problem && !selected && 'border-dashed border-border'
                )}
              >
                <span className="flex items-center gap-1.5">
                  <span className="min-w-0 truncate font-semibold">
                    {row.resource.label ?? row.resource.resourceKey}
                  </span>
                  {status && status.upstream && (
                    <span className="ml-auto font-mono text-[11px] text-muted-foreground">
                      ↑{status.ahead ?? 0} ↓{status.behind ?? 0}
                    </span>
                  )}
                </span>
                {status ? (
                  <span className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                    <span className="truncate">{status.branch ?? 'detached HEAD'}</span>
                    <span
                      className={cn(
                        'ml-auto whitespace-nowrap',
                        count && 'font-medium text-foreground'
                      )}
                    >
                      {count ? `${count} ${count === 1 ? 'change' : 'changes'}` : 'Clean'}
                    </span>
                  </span>
                ) : (
                  <span className="text-xs text-muted-foreground">
                    {problem ??
                      (row.status.isFetching
                        ? 'Checking Git status…'
                        : tab === 'files'
                          ? 'Folder'
                          : 'Awaiting Git verification')}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      {tab !== 'files' && listed.length === 0 && (
        <p className="px-1.5 text-sm text-muted-foreground">
          No repositories in this project yet. Add a repository resource in project settings.
        </p>
      )}
      <p className="mt-1 px-1.5 text-[11px] leading-snug text-muted-foreground">
        {tab === 'files'
          ? "This list is the project's resources from Settings → Resources."
          : "This list is the project's Git resources from Settings → Resources. Other repositories on the runner never appear here."}
      </p>
    </nav>
  );
}

function RepositoryPane({
  projectId,
  row,
  binding,
  tab,
  onTab,
  historyRef,
  onViewHistory,
  locked,
  onStatusChanged
}: {
  projectId: string;
  row: Row;
  binding: Binding;
  tab: GitTab;
  onTab: (tab: GitTab) => void;
  historyRef: string | null;
  onViewHistory: (ref: string) => void;
  /** A write on this checkout has an unknown outcome: changes are locked. */
  locked: boolean;
  /** Re-read status after a branch or worktree change. */
  onStatusChanged: () => void;
}) {
  const [wantBranches, setWantBranches] = useState(tab === 'history' || tab === 'branches');
  const [branchFrom, setBranchFrom] = useState<{ sha: string; subject: string } | null>(null);
  const access = branchAccess(row.resource, row.source);
  const historyWrites = useBranchWrites(projectId, binding, () => {
    void branchesRead.refetch();
  });
  if (!wantBranches && (tab === 'history' || tab === 'branches')) setWantBranches(true);
  const branchesRead = useRead(
    projectId,
    row.isGit && wantBranches ? { ...binding, operation: 'branches' } : null
  );
  const worktreesRead = useRead(
    projectId,
    row.isGit && tab === 'branches' ? { ...binding, operation: 'worktrees' } : null
  );
  const status = row.isGit ? readData<RepositoryGitStatusData>(row.status) : null;

  if (tab === 'files') return <FilesView projectId={projectId} binding={binding} />;
  if (row.status.isFetching && !status) {
    return (
      <p role="status" className="p-6">
        Reading Git status…
      </p>
    );
  }
  if (!status) {
    const notGit = row.status.data?.outcome === 'not_git_repository';
    return (
      <div className="flex flex-col items-start gap-3 p-6">
        <ReadNotice
          message={notGit ? 'This source is a folder. Open it in Files.' : readProblem(row.status)}
        />
        {notGit ? (
          <Button variant="outline" size="sm" onClick={() => onTab('files')}>
            Open Files
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={row.status.isFetching}
            onClick={() => void row.status.refetch()}
          >
            Retry Git status
          </Button>
        )}
      </div>
    );
  }
  if (tab === 'changes') {
    return (
      <ChangesView
        projectId={projectId}
        binding={binding}
        status={status}
        truncated={Boolean(row.status.data?.truncated)}
        targetLabel={row.source?.targetLabel ?? 'the runner'}
        writes={writeAccess(row.resource, row.source)}
        conflicts={conflictAccess(row.resource, row.source)}
        resourceLabel={row.resource.label ?? row.resource.resourceKey}
        editorTarget={
          row.source
            ? {
                resourceId: row.resource.id,
                sourceId: row.source.sourceId,
                executionTargetId: row.source.executionTargetId
              }
            : null
        }
        locked={locked}
        readOnlyNotice={
          row.resource.accessMode === 'read'
            ? `${row.resource.label ?? row.resource.resourceKey} is read-only for this project. You can view status, diffs and history.`
            : null
        }
        onWritten={() => void row.status.refetch()}
      />
    );
  }
  if (tab === 'history') {
    const branches = readData<RepositoryBranchListData>(branchesRead)?.branches ?? [];
    return (
      <>
        <WriteNotice
          notice={historyWrites.notice}
          onDismiss={() => historyWrites.setNotice(null)}
        />
        <HistoryView
          key={historyRef ?? ''}
          projectId={projectId}
          binding={binding}
          branches={branches.filter(branch => branch.kind === 'local').map(branch => branch.name)}
          currentBranch={status.branch}
          aheadCount={status.upstream ? status.ahead : null}
          initialRef={historyRef && historyRef !== status.branch ? historyRef : null}
          {...(access.changes === 'allowed' && !locked && !historyWrites.pending
            ? { onBranchFrom: setBranchFrom }
            : {})}
        />
        {branchFrom && (
          <NewBranchDialog
            open
            onOpenChange={open => !open && setBranchFrom(null)}
            start={{ sha: branchFrom.sha, label: `“${branchFrom.subject}”` }}
            pending={historyWrites.pending || locked}
            onConfirm={name => {
              const start = branchFrom.sha;
              setBranchFrom(null);
              void historyWrites.send({ operation: 'branch_create', name, startPoint: start });
            }}
          />
        )}
      </>
    );
  }
  return (
    <BranchesView
      projectId={projectId}
      binding={binding}
      branchesRead={branchesRead}
      worktreesRead={worktreesRead}
      onViewHistory={onViewHistory}
      access={access}
      locked={locked}
      head={status.head}
      currentBranch={status.branch}
      changes={
        new Set(
          [...status.staged, ...status.unstaged, ...status.conflicted].map(entry => entry.path)
        ).size
      }
      resourceLabel={row.resource.label ?? row.resource.resourceKey}
      targetLabel={row.source?.targetLabel ?? 'the runner'}
      onChanged={onStatusChanged}
    />
  );
}

const NO_BINDING: Binding = {
  sourceId: '',
  sourceRevision: 1,
  executionTargetId: '',
  resourceKey: ''
};

/** Fetch, pull, push and lost-response recovery for the selected checkout (ADR 0118). */
function CheckoutWrites({
  projectId,
  binding,
  row,
  onChanged
}: {
  projectId: string;
  binding: Binding;
  row: Row;
  onChanged: () => void;
}) {
  const pendingKey = usePendingKey(projectId, binding);
  const { pending } = usePendingWrite(pendingKey);
  const targetLabel = row.source?.targetLabel ?? 'the runner';
  return (
    <>
      <WriteRecovery
        projectId={projectId}
        binding={binding}
        pendingKey={pendingKey}
        targetLabel={targetLabel}
        onResolved={onChanged}
      />
      <SyncBar
        projectId={projectId}
        binding={binding}
        access={syncAccess(row.resource, row.source)}
        locked={pending !== null}
        resourceLabel={row.resource.label ?? row.resource.resourceKey}
        targetLabel={targetLabel}
        onChanged={onChanged}
      />
    </>
  );
}

function Workspace({ projectId, resources }: { projectId: string; resources: Resource[] }) {
  const accountId = useContext(ResourceAccountContext);
  const [selectedSources, setSelectedSources] = useState<Record<string, string>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<GitTab>('changes');
  const [historyRef, setHistoryRef] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const resolved = resources.map(resource => {
    const chosen = selectedSources[resource.id];
    const source =
      (chosen
        ? resource.sources.find(entry => entry.sourceId === chosen)
        : resource.sources.length === 1
          ? resource.sources[0]
          : undefined) ?? null;
    return { resource, source };
  });
  const statuses = useQueries({
    queries: resolved.map(({ resource, source }) => {
      const binding = bindingFor(resource, source);
      return readOptions(
        projectId,
        binding ? { ...binding, operation: 'git_status' } : null,
        accountId,
        resource.id
      );
    })
  });
  const rows: Row[] = resolved.map(({ resource, source }, index) => {
    const status = statuses[index]!;
    const isGit = !status.isError && status.data?.outcome === 'ok';
    const notGit = status.data?.outcome === 'not_git_repository';
    return {
      resource,
      source,
      status,
      isGit,
      // A resource leaves the list only once it is known not to be a Git checkout.
      listedAsGit:
        resource.hasGitSource ||
        !(resource.sources.length === 0 || (resource.sources.length === 1 && notGit))
    };
  });
  const candidates = tab === 'files' ? rows : rows.filter(row => row.listedAsGit);
  const selected =
    candidates.find(row => row.resource.id === selectedId) ??
    candidates.find(row => row.isGit) ??
    candidates[0] ??
    null;
  const binding = selected ? bindingFor(selected.resource, selected.source) : null;
  const pendingKey = usePendingKey(projectId, binding ?? NO_BINDING);
  const pendingLock = usePendingWrite(binding ? pendingKey : '').pending !== null;
  const status = selected?.isGit ? readData<RepositoryGitStatusData>(selected.status) : null;
  const problem = selected ? sourceProblem(selected.resource, selected.source) : null;
  const refetchStatus = selected?.status.refetch;
  const onChanged = useCallback(() => void refetchStatus?.(), [refetchStatus]);

  return (
    <div className="flex min-h-0 flex-1 flex-wrap border-t">
      <div className="min-w-0 flex-[1_1_220px] border-r bg-muted/20 sm:max-w-72">
        <RepoRail
          rows={rows}
          selectedId={selected?.resource.id ?? null}
          onSelect={setSelectedId}
          tab={tab}
        />
      </div>
      <main className="flex min-h-0 min-w-0 flex-[999_1_560px] flex-col">
        <div className="flex flex-wrap items-center gap-2.5 border-b px-5 py-2">
          {selected ? (
            <>
              <span className="font-semibold">
                {selected.resource.label ?? selected.resource.resourceKey}
              </span>
              {status && (
                <span className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-xs font-medium">
                  <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
                  {status.branch ?? 'detached HEAD'}
                </span>
              )}
              {status && (
                <span className="text-xs text-muted-foreground">
                  {status.upstream
                    ? `${status.upstream} · ↑${status.ahead ?? 0} ↓${status.behind ?? 0} as of the last fetch`
                    : 'No upstream branch'}
                </span>
              )}
              {selected.resource.sources.length > 1 && (
                <label className="flex items-center gap-1.5 text-sm">
                  Runner
                  <select
                    className="max-w-full rounded-md border bg-background px-2 py-1"
                    value={selected.source?.sourceId ?? ''}
                    onChange={event =>
                      setSelectedSources(previous => ({
                        ...previous,
                        [selected.resource.id]: event.target.value
                      }))
                    }
                  >
                    <option value="">Choose a runner</option>
                    {selected.resource.sources.map(entry => (
                      <option key={entry.sourceId} value={entry.sourceId}>
                        {entry.targetLabel} ({entry.executionTargetId.slice(0, 8)})
                        {entry.availability === 'target_offline' ? ' · Offline' : ''}
                        {entry.availability === 'unsupported' ? ' · Update required' : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {selected.resource.sources.length === 1 && selected.source && (
                <span className="text-xs text-muted-foreground">{selected.source.targetLabel}</span>
              )}
              {binding && (
                <Button
                  variant="outline"
                  size="sm"
                  className="ml-auto"
                  disabled={selected.status.isFetching}
                  onClick={() => {
                    setRefreshKey(key => key + 1);
                    if (tab !== 'files' || selected.isGit) void selected.status.refetch();
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  Refresh
                </Button>
              )}
            </>
          ) : (
            <span className="text-muted-foreground">No resource selected</span>
          )}
        </div>
        {selected && binding && status && (
          <CheckoutWrites
            key={JSON.stringify([binding, accountId])}
            projectId={projectId}
            binding={binding}
            row={selected}
            onChanged={onChanged}
          />
        )}
        <div role="tablist" aria-label="Git views" className="flex flex-wrap gap-1 border-b px-5">
          {TABS.map(entry => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              onClick={() => setTab(entry.id)}
              className={cn(
                'border-b-2 border-transparent px-2.5 pb-2 pt-2.5 text-sm text-muted-foreground',
                tab === entry.id && 'border-foreground font-semibold text-foreground'
              )}
            >
              {entry.label}
              {entry.id === 'changes' && status && changeCount(status) > 0 && (
                <span className="ml-1.5 font-mono text-xs text-muted-foreground">
                  {changeCount(status)}
                </span>
              )}
            </button>
          ))}
        </div>
        <div role="tabpanel" className="flex min-h-0 flex-1 flex-col overflow-auto">
          {selected && problem && <p className="p-6 text-muted-foreground">{problem}</p>}
          {selected && binding && (
            <RepositoryPane
              key={JSON.stringify([
                selected.source?.sourceId,
                selected.source?.sourceRevision,
                selected.source?.availability,
                refreshKey
              ])}
              projectId={projectId}
              row={selected}
              binding={binding}
              tab={tab}
              onTab={setTab}
              historyRef={historyRef}
              onViewHistory={ref => {
                setHistoryRef(ref);
                setTab('history');
              }}
              locked={pendingLock}
              onStatusChanged={onChanged}
            />
          )}
        </div>
      </main>
    </div>
  );
}

function subscribeToBrowserConnection(callback: () => void) {
  return onlineManager.subscribe(callback);
}

function browserIsOnline() {
  return onlineManager.isOnline();
}

/** Full-page, per-project Git workspace: the project's Git resources only. */
export function ProjectGitWorkspace({
  projectId,
  editorLink = null
}: {
  projectId: string;
  /** Opens a file of a checkout on this machine in the user's editor (desktop). */
  editorLink?: EditorLink | null;
}) {
  const accountId = useContext(ResourceAccountContext);
  const online = useSyncExternalStore(subscribeToBrowserConnection, browserIsOnline);
  const catalog = useQuery({
    queryKey: keys.projectResourceReadCatalog(accountId, projectId),
    queryFn: ({ signal }) => api.listProjectResourceReads(projectId, signal),
    gcTime: 0,
    staleTime: 0,
    enabled: online,
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: 'always',
    retry: false
  });
  let body;
  if (!online) body = <p role="status">Reconnect to verify project access.</p>;
  else if (catalog.isPending) body = <p role="status">Loading project resources…</p>;
  else if (catalog.isError) body = <ReadNotice message={catalog.error.message} />;
  else if (catalog.data.length === 0)
    body = (
      <div className="space-y-1">
        <h2 className="font-semibold">No resources in this project yet</h2>
        <p className="text-muted-foreground">
          Git shows the repositories listed under this project&apos;s resources. Add one in project
          settings.
        </p>
      </div>
    );
  else
    return (
      <EditorLinkContext.Provider value={editorLink}>
        <Workspace
          key={JSON.stringify([accountId, projectId])}
          projectId={projectId}
          resources={catalog.data}
        />
      </EditorLinkContext.Provider>
    );
  return <div className="border-t p-6">{body}</div>;
}
