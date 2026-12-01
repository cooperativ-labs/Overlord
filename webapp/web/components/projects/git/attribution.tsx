import type {
  ProjectResourceMissionOwner,
  RepositoryChangeAttributionData
} from '@overlord/contract';
import { useQueries } from '@tanstack/react-query';
import { useContext, useMemo } from 'react';

import { ResourceAccountContext } from '@/lib/resource-account';
import { cn } from '@/lib/utils';

import { type Binding, readData, readOptions } from './git-reads.ts';

export type Owners = ProjectResourceMissionOwner[];

/** At most this many paths or commits go into one attribution read (contract bounds). */
const PATH_LIMIT = 500;
const COMMIT_LIMIT = 100;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size)
    out.push(items.slice(index, index + size));
  return out;
}

/**
 * Verified mission attribution for changed files and commits (ADR 0120). The
 * runner returns only attributions Overlord's own records prove; anything it
 * cannot verify, and every answer from a runner without this read, shows no
 * chip at all.
 */
export function useAttribution(
  projectId: string,
  binding: Binding,
  { paths = [], commits = [] }: { paths?: readonly string[]; commits?: readonly string[] }
) {
  const accountId = useContext(ResourceAccountContext);
  const pathKey = [...new Set(paths)].sort();
  const commitKey = [...new Set(commits)];
  const requests = [
    ...chunks(pathKey, PATH_LIMIT).map(group => ({ paths: group, commits: [] as string[] })),
    ...chunks(commitKey, COMMIT_LIMIT).map(group => ({ paths: [] as string[], commits: group }))
  ];
  const reads = useQueries({
    queries: requests.map(request =>
      readOptions(projectId, { ...binding, operation: 'change_attribution', ...request }, accountId)
    )
  });
  const datas = reads.map(read => readData<RepositoryChangeAttributionData>(read));
  const signature = JSON.stringify(datas);
  return useMemo(() => {
    const files = new Map<string, Owners>();
    const byCommit = new Map<string, Owners>();
    for (const data of datas) {
      for (const item of data?.files ?? []) files.set(item.path, item.owners);
      for (const item of data?.commits ?? []) byCommit.set(item.sha, item.owners);
    }
    return { files, commits: byCommit };
    // `signature` captures every answer; the arrays are rebuilt each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);
}

export function missionHref(
  projectId: string,
  owner: Pick<ProjectResourceMissionOwner, 'missionId'>
) {
  return `/projects/${encodeURIComponent(projectId)}/missions/${encodeURIComponent(owner.missionId)}`;
}

function evidenceText(owner: ProjectResourceMissionOwner) {
  return owner.evidence === 'mission_branch'
    ? 'made on the branch Overlord prepared for'
    : 'changed by';
}

/** The compact mission chip on a file or commit row; a link to the first mission. */
export function MissionChip({
  projectId,
  owners,
  className
}: {
  projectId: string;
  owners: Owners | undefined;
  className?: string;
}) {
  const first = owners?.[0];
  if (!first) return null;
  const title = owners
    .map(owner => `${owner.objectiveDisplayId} · ${owner.missionTitle}`)
    .join('\n');
  return (
    <a
      href={missionHref(projectId, first)}
      title={`${evidenceText(first)} ${title}`}
      aria-label={`Mission ${first.missionDisplayId}: ${first.missionTitle}${
        owners.length > 1 ? ` and ${owners.length - 1} more` : ''
      }`}
      onClick={event => event.stopPropagation()}
      className={cn(
        'shrink-0 whitespace-nowrap rounded border px-1 font-mono text-[10px] text-muted-foreground hover:border-foreground hover:text-foreground',
        className
      )}
    >
      {first.missionDisplayId}
      {owners.length > 1 ? ` +${owners.length - 1}` : ''}
    </a>
  );
}

/** "changed by coo:1371 Title" under a selected file or commit. */
export function MissionLine({
  projectId,
  owners
}: {
  projectId: string;
  owners: Owners | undefined;
}) {
  if (!owners?.length) return null;
  return (
    <span>
      {' · '}
      {evidenceText(owners[0]!)}{' '}
      {owners.map((owner, index) => (
        <span key={owner.objectiveId}>
          {index > 0 && ', '}
          <a
            href={missionHref(projectId, owner)}
            className="text-sky-700 hover:underline dark:text-sky-400"
          >
            {owner.objectiveDisplayId} {owner.missionTitle}
          </a>
        </span>
      ))}
    </span>
  );
}

/** The mission box in commit detail. */
export function MissionBox({
  projectId,
  owners
}: {
  projectId: string;
  owners: Owners | undefined;
}) {
  if (!owners?.length) return null;
  return (
    <ul className="space-y-1.5">
      {owners.map(owner => (
        <li
          key={owner.objectiveId}
          className="flex items-center gap-2 rounded-md border bg-muted/30 px-2.5 py-2 text-sm"
        >
          <span className="font-mono text-[11px] text-muted-foreground">
            {owner.objectiveDisplayId}
          </span>
          <span className="min-w-0 truncate">{owner.objectiveTitle ?? owner.missionTitle}</span>
          <a
            href={missionHref(projectId, owner)}
            className="ml-auto whitespace-nowrap text-xs font-medium text-sky-700 hover:underline dark:text-sky-400"
          >
            Open mission
          </a>
        </li>
      ))}
    </ul>
  );
}
