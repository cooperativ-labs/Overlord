import type {
  RepositoryCommitData,
  RepositoryCommitLogData,
  RepositoryCommitSummary
} from '@overlord/contract';
import { useQueries } from '@tanstack/react-query';
import { Copy, GitBranchPlus, Search } from 'lucide-react';
import { useContext, useMemo, useState } from 'react';

import { Button } from '@/components/ui/button';
import { relativeTime } from '@/lib/format-date';
import { useCopyToClipboard } from '@/lib/hooks/use-copy-to-clipboard';
import { ResourceAccountContext } from '@/lib/resource-account';
import { cn } from '@/lib/utils';

import { MissionBox, MissionChip, type Owners, useAttribution } from './attribution.tsx';
import { parseUnifiedDiff } from './diff-parse.ts';
import { DiffFileView, type DiffLayout, DiffLayoutToggle } from './DiffView.tsx';
import { ReadNotice } from './FilesView.tsx';
import { shortSha } from './git-format.ts';
import { type Binding, readData, readOptions, readProblem, useRead } from './git-reads.ts';

const REF_TONE: Record<RepositoryCommitSummary['refs'][number]['kind'], string> = {
  head: 'border-foreground bg-foreground text-background',
  branch: 'border-border bg-muted text-foreground',
  remote:
    'border-sky-300 bg-sky-50 text-sky-900 dark:border-sky-800 dark:bg-sky-950 dark:text-sky-200',
  tag: 'border-border bg-background text-muted-foreground'
};

const FILE_TONE: Record<string, string> = {
  M: 'text-amber-700 dark:text-amber-400',
  A: 'text-emerald-700 dark:text-emerald-400',
  D: 'text-red-700 dark:text-red-400'
};

function CommitDetail({
  projectId,
  binding,
  sha,
  now,
  owners,
  onBranchFrom
}: {
  projectId: string;
  binding: Binding;
  sha: string;
  now: string;
  /** Verified mission attribution of this commit (ADR 0120). */
  owners: Owners | undefined;
  onBranchFrom?: (commit: { sha: string; subject: string }) => void;
}) {
  const [layout, setLayout] = useState<DiffLayout>('unified');
  const [focusPath, setFocusPath] = useState<string | null>(null);
  const { copied, copy } = useCopyToClipboard();
  const read = useRead(projectId, { ...binding, operation: 'commit', commit: sha });
  const detail = readData<RepositoryCommitData>(read);
  const diffFiles = useMemo(() => (detail ? parseUnifiedDiff(detail.diff) : []), [detail]);
  const shown = focusPath ? diffFiles.filter(file => file.path === focusPath) : diffFiles;

  if (read.isFetching) {
    return (
      <p role="status" className="p-4">
        Reading commit…
      </p>
    );
  }
  if (!detail) {
    return (
      <div className="p-4">
        <ReadNotice message={readProblem(read, { newOperation: true })} />
      </div>
    );
  }
  const { commit } = detail;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto">
      <div className="space-y-2 border-b p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs font-medium">{shortSha(commit.sha)}</span>
          <Button
            variant="outline"
            size="xs"
            onClick={() => {
              void copy(commit.sha).catch(() => {});
            }}
          >
            <Copy className="h-3 w-3" aria-hidden="true" />
            {copied ? 'Copied' : 'Copy SHA'}
          </Button>
          {onBranchFrom && (
            <Button
              variant="outline"
              size="xs"
              onClick={() => onBranchFrom({ sha: commit.sha, subject: commit.subject })}
            >
              <GitBranchPlus className="h-3 w-3" aria-hidden="true" />
              Branch from here
            </Button>
          )}
        </div>
        <h2 className="text-base font-semibold leading-snug">{commit.subject}</h2>
        {detail.body && (
          <p className="whitespace-pre-wrap text-sm text-muted-foreground">{detail.body}</p>
        )}
        <p className="text-xs text-muted-foreground">
          {commit.authorName} · {relativeTime(commit.authoredAt, now)}
          {commit.parents.length > 0 && (
            <>
              {' '}
              · {commit.parents.length > 1 ? 'parents' : 'parent'}{' '}
              <span className="font-mono">
                {commit.parents.map(parent => shortSha(parent)).join(', ')}
              </span>
            </>
          )}
        </p>
        <MissionBox projectId={projectId} owners={owners} />
      </div>
      <div className="flex items-center gap-2 px-4 pb-1 pt-3">
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Files changed
        </h3>
        <span className="font-mono text-[11px] text-muted-foreground">{detail.files.length}</span>
        {commit.parents.length > 1 && (
          <span className="text-xs text-muted-foreground">compared with the first parent</span>
        )}
        <div className="ml-auto">
          <DiffLayoutToggle value={layout} onChange={setLayout} />
        </div>
      </div>
      <ul className="px-2 pb-2">
        {detail.files.map(file => (
          <li key={file.path}>
            <button
              type="button"
              aria-pressed={focusPath === file.path}
              onClick={() => setFocusPath(focusPath === file.path ? null : file.path)}
              className="flex w-full items-baseline gap-2 rounded px-2 py-1 text-left hover:bg-muted aria-pressed:bg-muted"
            >
              <span
                className={cn(
                  'w-4 shrink-0 text-center font-mono text-[11px] font-medium',
                  FILE_TONE[file.status] ?? 'text-muted-foreground'
                )}
              >
                {file.status}
              </span>
              <span className="min-w-0 flex-1 break-all font-mono text-xs">{file.path}</span>
              <span className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400">
                {file.additions === null ? 'bin' : `+${file.additions}`}
              </span>
              <span className="font-mono text-[11px] text-red-700 dark:text-red-400">
                {file.deletions === null ? '' : `−${file.deletions}`}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {read.data?.truncated && <p className="px-4 py-2 text-sm">Showing a partial commit diff.</p>}
      {detail.excludedPaths.length > 0 && (
        <p className="px-4 py-2 text-sm">
          The runner withheld {detail.excludedPaths.length} sensitive{' '}
          {detail.excludedPaths.length === 1 ? 'file' : 'files'}.
        </p>
      )}
      {shown.map(file => (
        <DiffFileView key={file.path} file={file} layout={layout} showHeader />
      ))}
    </div>
  );
}

export function HistoryView({
  projectId,
  binding,
  branches,
  currentBranch,
  aheadCount,
  initialRef,
  onBranchFrom
}: {
  projectId: string;
  binding: Binding;
  /** Local branch names to offer in the branch picker. */
  branches: string[];
  currentBranch: string | null;
  aheadCount: number | null;
  initialRef: string | null;
  /** Offered when the user may create branches on this checkout (ADR 0119). */
  onBranchFrom?: (commit: { sha: string; subject: string }) => void;
}) {
  const accountId = useContext(ResourceAccountContext);
  const [ref, setRef] = useState<string | null>(initialRef);
  const [offsets, setOffsets] = useState([0]);
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [now] = useState(() => new Date().toISOString());
  const pages = useQueries({
    queries: offsets.map(offset =>
      readOptions(
        projectId,
        { ...binding, operation: 'log', ...(ref ? { ref } : {}), ...(offset ? { offset } : {}) },
        accountId
      )
    )
  });
  const datas = pages.map(page => readData<RepositoryCommitLogData>(page));
  const commits = datas.flatMap(data => data?.commits ?? []);
  const attribution = useAttribution(projectId, binding, {
    commits: commits.map(commit => commit.sha)
  });
  const last = datas.at(-1);
  const loading = pages.some(page => page.isFetching);
  const failed = pages.find(page => page.isError || (page.data && page.data.outcome !== 'ok'));
  const needle = search.trim().toLowerCase();
  const visible = needle
    ? commits.filter(
        commit =>
          commit.subject.toLowerCase().includes(needle) ||
          commit.sha.startsWith(needle) ||
          commit.authorName.toLowerCase().includes(needle)
      )
    : commits;
  const viewingHead = ref === null || ref === currentBranch;
  const options = Array.from(new Set([...(currentBranch ? [currentBranch] : []), ...branches]));

  return (
    <div className="flex min-h-0 flex-1 flex-wrap">
      <section
        aria-label="Commits"
        className="flex min-h-0 min-w-0 flex-[3_1_420px] flex-col border-r"
      >
        <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2.5">
          <label className="flex min-w-0 flex-[1_1_200px] items-center gap-1.5 rounded-md border px-2 text-muted-foreground">
            <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <input
              type="search"
              aria-label="Search loaded commits"
              placeholder="Search message, SHA or author"
              value={search}
              onChange={event => setSearch(event.target.value)}
              className="w-full bg-transparent py-1.5 text-sm text-foreground outline-none"
            />
          </label>
          <label className="flex items-center gap-1.5 text-sm">
            Branch
            <select
              className="max-w-56 rounded-md border bg-background px-2 py-1.5 font-mono text-xs"
              value={ref ?? ''}
              onChange={event => {
                setRef(event.target.value || null);
                setOffsets([0]);
                setSelected(null);
              }}
            >
              <option value="">{currentBranch ? `${currentBranch} (checked out)` : 'HEAD'}</option>
              {options
                .filter(name => name !== currentBranch)
                .map(name => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
            </select>
          </label>
        </div>
        {viewingHead && aheadCount !== null && aheadCount > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b bg-amber-500/10 px-3 py-2 text-sm">
            <span className="font-semibold">
              {aheadCount} {aheadCount === 1 ? 'commit' : 'commits'} not pushed
            </span>
            <span className="text-muted-foreground">to the upstream branch.</span>
          </div>
        )}
        <ol className="min-h-0 flex-1 overflow-auto">
          {visible.map(commit => {
            const isSelected = selected === commit.sha;
            const merge = commit.parents.length > 1;
            return (
              <li key={commit.sha} className="flex">
                <span aria-hidden="true" className="relative w-8 shrink-0">
                  <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border" />
                  <span
                    className={cn(
                      'absolute left-1/2 top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-muted-foreground',
                      merge ? 'bg-background' : 'bg-muted-foreground'
                    )}
                  />
                </span>
                <button
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setSelected(commit.sha)}
                  className={cn(
                    'flex min-w-0 flex-1 flex-col gap-1 border-l-2 border-transparent px-3 py-2 text-left hover:bg-muted',
                    isSelected && 'border-sky-500 bg-sky-500/10'
                  )}
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="min-w-0 truncate text-sm font-medium">{commit.subject}</span>
                    {commit.refs.map(item => (
                      <span
                        key={`${item.kind}:${item.name}`}
                        className={cn(
                          'rounded border px-1.5 font-mono text-[10px] font-medium',
                          REF_TONE[item.kind]
                        )}
                      >
                        {item.kind === 'tag' ? `tag ${item.name}` : item.name}
                      </span>
                    ))}
                  </span>
                  <span className="flex gap-2 text-xs text-muted-foreground">
                    <span className="font-mono">{shortSha(commit.sha)}</span>
                    <span>
                      {commit.authorName} · {relativeTime(commit.authoredAt, now)}
                    </span>
                    {merge && <span>merge</span>}
                    <MissionChip
                      projectId={projectId}
                      owners={attribution.commits.get(commit.sha)}
                    />
                  </span>
                </button>
              </li>
            );
          })}
          {!loading && !failed && commits.length === 0 && (
            <li className="p-4 text-muted-foreground">No commits yet.</li>
          )}
        </ol>
        <div className="flex flex-wrap items-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
          {loading && <span role="status">Reading history…</span>}
          {failed && <ReadNotice message={readProblem(failed, { newOperation: true })} />}
          {!loading && <span>Showing {commits.length} commits</span>}
          {last?.nextOffset !== null && last?.nextOffset !== undefined && !loading && (
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              onClick={() => setOffsets([...offsets, last.nextOffset!])}
            >
              Load older commits
            </Button>
          )}
        </div>
      </section>
      <aside aria-label="Commit detail" className="flex min-h-0 min-w-0 flex-[2_1_380px] flex-col">
        {selected ? (
          <CommitDetail
            key={selected}
            projectId={projectId}
            binding={binding}
            sha={selected}
            now={now}
            owners={attribution.commits.get(selected)}
            {...(onBranchFrom ? { onBranchFrom } : {})}
          />
        ) : (
          <p className="p-8 text-center text-muted-foreground">
            Choose a commit to see its files and diff.
          </p>
        )}
      </aside>
    </div>
  );
}
