import { PERMISSIONS } from '@overlord/auth';
import type { ProjectResourceReadRequest, ProjectResourceReadResult } from '@overlord/contract';
import { projectResourceReadRequestSchema } from '@overlord/contract/api';

import type { ServiceContext } from '../packages/core/service/context.ts';
import { ServiceError } from '../packages/core/service/errors.ts';
import {
  isCommitId,
  isSafeRefName
} from '../packages/core/service/local-target/project-history-git.ts';
import type {
  AttributionCandidates,
  BranchAttributionCandidate,
  LedgerAttributionCandidate
} from '../packages/core/service/local-target/project-resource-conflict-git.ts';
import { targetMetadata } from '../packages/core/service/local-target/registry.ts';
import { normalizeRepositoryRelativePath } from '../packages/core/service/local-target/repository-paths.ts';
import { RunnerQueueProvider } from '../packages/core/service/local-target/runner-queue-provider.ts';
import {
  listProjectResourceReadCatalog,
  PROJECT_RESOURCE_READ_TIMEOUT_MS,
  resolveProjectResourceReadSource
} from '../packages/core/service/project-resource-read-bindings.ts';
import { repositoryReadLimiter } from '../packages/core/service/repository-reads.ts';
import { sqlPlaceholders } from '../packages/core/service/util.ts';

import { createCompletionListenerFactory } from './execution/local-target-completion-notify.ts';
import { buildWebappServiceContextForWorkspace } from './db.ts';
import { requireProjectPermission } from './rbac.ts';

async function projectReadContext(projectId: string): Promise<ServiceContext> {
  const { workspaceId, workspaceUserId } = await requireProjectPermission({
    projectId,
    permission: PERMISSIONS.PROJECT_READ
  });
  return buildWebappServiceContextForWorkspace(workspaceId, undefined, workspaceUserId);
}

export async function getProjectResourceReadCatalog(projectId: string) {
  return listProjectResourceReadCatalog(await projectReadContext(projectId), projectId);
}

function normalizePaths(request: ProjectResourceReadRequest): ProjectResourceReadRequest {
  function normalize(value: string | undefined) {
    const checked = normalizeRepositoryRelativePath(value);
    if (!checked.ok || (value !== undefined && checked.relativePath !== value)) {
      throw new ServiceError('Use an exact resource-relative path.', 'invalid_request', 400);
    }
    return checked.relativePath;
  }

  switch (request.operation) {
    case 'list_directory':
      return { ...request, relativePath: normalize(request.relativePath) };
    case 'read_file':
      if (!normalize(request.relativePath)) {
        throw new ServiceError('A file path is required.', 'invalid_request', 400);
      }
      return request;
    case 'diff':
      if (!normalize(request.relativePath)) {
        throw new ServiceError('A changed file path is required.', 'invalid_request', 400);
      }
      return request;
    case 'log':
      if (request.ref !== undefined && !isSafeRefName(request.ref)) {
        throw new ServiceError('Use a plain branch name.', 'invalid_request', 400);
      }
      return request;
    case 'commit':
      if (!isCommitId(request.commit)) {
        throw new ServiceError('Use a hexadecimal commit ID.', 'invalid_request', 400);
      }
      return request;
    case 'publish_review':
      if (!isSafeRefName(request.branch)) {
        throw new ServiceError('Use a plain branch name.', 'invalid_request', 400);
      }
      return request;
    case 'change_attribution': {
      for (const entry of request.paths) {
        const bare = entry.endsWith('/') ? entry.slice(0, -1) : entry;
        if (!normalize(bare)) {
          throw new ServiceError('Use exact resource-relative paths.', 'invalid_request', 400);
        }
      }
      if (request.commits.some(sha => !isCommitId(sha))) {
        throw new ServiceError('Use hexadecimal commit IDs.', 'invalid_request', 400);
      }
      return request;
    }
    case 'git_status':
    case 'branches':
    case 'worktrees':
    case 'sync_status':
    case 'conflict_state':
      return request;
  }
}

/** Ledger rows and prepared branches shown to the runner for one attribution read, at most. */
const ATTRIBUTION_LEDGER_LIMIT = 2_000;
const ATTRIBUTION_BRANCH_LIMIT = 200;

/**
 * Overlord's own records that may attribute this checkout's changes to
 * missions (ADR 0120): change-ledger rows for the listed paths on this
 * resource, with the working directory of the session that made them when
 * Overlord launched it on this target, and the branches Overlord prepared for
 * objectives on this resource. The runner keeps only what it can verify.
 */
export async function attributionCandidates(
  ctx: ServiceContext,
  {
    projectId,
    resourceId,
    resourceKey,
    executionTargetId,
    paths
  }: {
    projectId: string;
    resourceId: string;
    resourceKey: string;
    executionTargetId: string;
    paths: readonly string[];
  }
): Promise<AttributionCandidates> {
  const ledger: LedgerAttributionCandidate[] = [];
  const unique = [...new Set(paths)];
  if (unique.length > 0) {
    const rows = (await ctx.db.all(
      `SELECT cf.file_path, cf.last_observed_at,
              m.id AS mission_id, m.display_id, m.title AS mission_title,
              o.id AS objective_id, o.display_key, o.title AS objective_title,
              (SELECT er.resolved_working_directory FROM execution_requests er
                WHERE er.workspace_id = cf.workspace_id AND er.launched_session_id = cf.session_id
                  AND er.deleted_at IS NULL
                  AND COALESCE(er.claimed_by_execution_target_id, er.execution_target_id) = ?
                ORDER BY er.updated_at DESC LIMIT 1) AS working_directory,
              (SELECT COUNT(*) FROM execution_requests er
                WHERE er.workspace_id = cf.workspace_id AND er.launched_session_id = cf.session_id
                  AND er.deleted_at IS NULL) AS launches,
              (SELECT COUNT(*) FROM execution_requests er
                WHERE er.workspace_id = cf.workspace_id AND er.launched_session_id = cf.session_id
                  AND er.deleted_at IS NULL
                  AND COALESCE(er.claimed_by_execution_target_id, er.execution_target_id) = ?) AS launches_here
         FROM changed_files cf
         JOIN objectives o ON o.id = cf.objective_id AND o.deleted_at IS NULL
         JOIN missions m ON m.id = cf.mission_id AND m.deleted_at IS NULL
        WHERE cf.workspace_id = ? AND cf.project_id = ? AND cf.resource_id = ?
          AND cf.deleted_at IS NULL
          AND cf.file_path IN (${sqlPlaceholders(unique.length)})
        ORDER BY cf.last_observed_at DESC
        LIMIT ${ATTRIBUTION_LEDGER_LIMIT}`,
      [executionTargetId, executionTargetId, ctx.workspace.id, projectId, resourceId, ...unique]
    )) as Array<{
      file_path: string;
      last_observed_at: string;
      mission_id: string;
      display_id: string;
      mission_title: string;
      objective_id: string;
      display_key: string;
      objective_title: string | null;
      working_directory: string | null;
      launches: number | string;
      launches_here: number | string;
    }>;
    for (const row of rows) {
      // A session Overlord launched only on other machines never worked in this checkout.
      if (Number(row.launches) > 0 && Number(row.launches_here) === 0) continue;
      ledger.push({
        path: row.file_path,
        workingDirectory: row.working_directory?.trim() || null,
        observedAt: row.last_observed_at,
        owner: {
          missionId: row.mission_id,
          missionDisplayId: row.display_id,
          missionTitle: row.mission_title,
          objectiveId: row.objective_id,
          objectiveDisplayId: `${row.display_id}.${row.display_key}`,
          objectiveTitle: row.objective_title
        }
      });
    }
  }
  const branchRows = (await ctx.db.all(
    `SELECT o.branch, m.id AS mission_id, m.display_id, m.title AS mission_title,
            o.id AS objective_id, o.display_key, o.title AS objective_title,
            COALESCE((SELECT MIN(er.claimed_at) FROM execution_requests er
                       WHERE er.workspace_id = o.workspace_id AND er.objective_id = o.id
                         AND er.deleted_at IS NULL AND er.claimed_at IS NOT NULL), o.created_at) AS since
       FROM objectives o
       JOIN missions m ON m.id = o.mission_id AND m.deleted_at IS NULL
      WHERE o.workspace_id = ? AND o.project_id = ? AND o.deleted_at IS NULL
        AND o.branch IS NOT NULL AND o.branch <> ''
        AND (o.resource_key IS NULL OR o.resource_key = '' OR o.resource_key = ?)
      ORDER BY o.created_at DESC
      LIMIT ${ATTRIBUTION_BRANCH_LIMIT}`,
    [ctx.workspace.id, projectId, resourceKey]
  )) as Array<{
    branch: string;
    mission_id: string;
    display_id: string;
    mission_title: string;
    objective_id: string;
    display_key: string;
    objective_title: string | null;
    since: string;
  }>;
  const branches: BranchAttributionCandidate[] = branchRows
    .filter(row => isSafeRefName(row.branch))
    .map(row => ({
      branch: row.branch,
      since: row.since,
      owner: {
        missionId: row.mission_id,
        missionDisplayId: row.display_id,
        missionTitle: row.mission_title,
        objectiveId: row.objective_id,
        objectiveDisplayId: `${row.display_id}.${row.display_key}`,
        objectiveTitle: row.objective_title
      }
    }));
  return { ledger, branches };
}

const outcomeMessages = {
  target_offline: 'The owning runner is offline.',
  unsupported: 'Update the native runner to read this checkout.',
  timeout: 'The runner did not answer in time.',
  unavailable: 'The resource could not be read.',
  denied: 'The runner could not safely read this path.',
  binary: 'This file is binary or is not valid UTF-8.',
  oversized: 'This file exceeds the preview size limit.',
  not_found: 'This path is no longer available.',
  not_git_repository: 'The linked directory is not a Git worktree root.'
} satisfies Record<Exclude<ProjectResourceReadResult['outcome'], 'ok'>, string>;

function unavailable(outcome: keyof typeof outcomeMessages): ProjectResourceReadResult {
  return {
    outcome,
    message: outcomeMessages[outcome],
    observedAt: new Date().toISOString(),
    branch: null,
    truncated: false,
    data: null
  };
}

function sourceNotFound(): never {
  throw new ServiceError('Project resource source not found or changed.', 'not_found', 404);
}

export async function postProjectResourceRead({
  projectId,
  body,
  signal
}: {
  projectId: string;
  body: unknown;
  signal: AbortSignal;
}): Promise<ProjectResourceReadResult> {
  const ctx = await projectReadContext(projectId);
  const parsed = projectResourceReadRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new ServiceError(
      'A valid project source and read operation are required.',
      'invalid_request',
      400
    );
  }
  const request = normalizePaths(parsed.data);
  const deadline = Date.now() + PROJECT_RESOURCE_READ_TIMEOUT_MS;
  const release = await repositoryReadLimiter.acquire(
    `user:${ctx.actorWorkspaceUserId}`,
    PROJECT_RESOURCE_READ_TIMEOUT_MS,
    signal
  );
  if (!release) return unavailable('timeout');
  try {
    const source = await resolveProjectResourceReadSource({ ctx, projectId, source: request });
    if (!source) sourceNotFound();
    const catalog = await listProjectResourceReadCatalog(ctx, projectId);
    const binding = catalog
      .find(resource => resource.id === source.resourceId)
      ?.sources.find(
        entry =>
          entry.sourceId === request.sourceId && entry.sourceRevision === request.sourceRevision
      );
    if (!binding) sourceNotFound();
    if (binding.availability !== 'ready') return unavailable(binding.availability);
    if (signal.aborted || Date.now() >= deadline) return unavailable('timeout');

    const provider = new RunnerQueueProvider(
      targetMetadata(
        { executionTargetId: request.executionTargetId, type: 'local', reachable: true },
        'runner_queue'
      ),
      {
        ctx,
        projectId,
        resourceKey: request.resourceKey,
        signal,
        readTimeoutMs: Math.max(1, deadline - Date.now()),
        createCompletionListener: createCompletionListenerFactory()
      }
    );
    const attribution =
      request.operation === 'change_attribution'
        ? await attributionCandidates(ctx, {
            projectId,
            resourceId: source.resourceId,
            resourceKey: request.resourceKey,
            executionTargetId: request.executionTargetId,
            paths: request.paths
          })
        : undefined;
    // The runner receives the path only from the exact claim-time binding.
    const answer = await provider.readProjectResource({
      ...request,
      repoPath: '',
      resourceId: source.resourceId,
      ...(attribution ? { attribution } : {})
    });
    const currentCtx = await projectReadContext(projectId);
    if (
      currentCtx.actorWorkspaceUserId !== ctx.actorWorkspaceUserId ||
      !(await resolveProjectResourceReadSource({ ctx: currentCtx, projectId, source: request }))
    ) {
      sourceNotFound();
    }
    if (!answer.ok) {
      switch (answer.code) {
        case 'NOT_GIT_REPOSITORY':
          return unavailable('not_git_repository');
        case 'LOCAL_TARGET_TIMEOUT':
          return unavailable('timeout');
        case 'LOCAL_TARGET_UNREACHABLE':
          return unavailable('target_offline');
        case 'RESOURCE_MISSING':
          return unavailable('not_found');
        case 'PERMISSION_DENIED':
          return unavailable('denied');
        default:
          return unavailable('unavailable');
      }
    }
    const { outcome, branch, observedAt, truncated, data } = answer.value;
    return {
      outcome,
      branch,
      observedAt,
      truncated,
      data,
      message: outcome === 'ok' ? null : outcomeMessages[outcome]
    };
  } finally {
    release();
  }
}
