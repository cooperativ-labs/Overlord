import { PERMISSIONS } from '@overlord/auth';
import type { ProjectResourceReadRequest, ProjectResourceReadResult } from '@overlord/contract';
import { projectResourceReadRequestSchema } from '@overlord/contract/api';

import { ServiceError } from '../packages/core/service/errors.ts';
import {
  isCommitId,
  isSafeRefName
} from '../packages/core/service/local-target/project-history-git.ts';
import { normalizeRepositoryRelativePath } from '../packages/core/service/local-target/repository-paths.ts';
import type { LocalTargetErrorCode } from '../packages/core/service/local-target/types.ts';
import {
  findProjectResourceReadBinding,
  listProjectResourceReadCatalog,
  PROJECT_RESOURCE_READ_TIMEOUT_MS,
  resolveProjectResourceReadSource
} from '../packages/core/service/project-resource-read-bindings.ts';
import { repositoryReadLimiter } from '../packages/core/service/repository-reads.ts';

import { attributionCandidates } from './project-resource-agent-records.ts';
import { projectResourceRunner, projectResourceSourceNotFound } from './project-resource-runner.ts';
import { requireProjectServiceContext } from './rbac.ts';

export async function getProjectResourceReadCatalog(projectId: string) {
  const ctx = await requireProjectServiceContext({
    projectId,
    permission: PERMISSIONS.PROJECT_READ
  });
  return listProjectResourceReadCatalog(ctx, projectId);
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

// Differs from WRITE_FAILURE_OUTCOMES in project-resource-writes.ts; the difference is current behaviour.
const READ_FAILURE_OUTCOMES: Partial<Record<LocalTargetErrorCode, keyof typeof outcomeMessages>> = {
  NOT_GIT_REPOSITORY: 'not_git_repository',
  LOCAL_TARGET_TIMEOUT: 'timeout',
  LOCAL_TARGET_UNREACHABLE: 'target_offline',
  RESOURCE_MISSING: 'not_found',
  PERMISSION_DENIED: 'denied'
};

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

export async function postProjectResourceRead({
  projectId,
  body,
  signal
}: {
  projectId: string;
  body: unknown;
  signal: AbortSignal;
}): Promise<ProjectResourceReadResult> {
  const ctx = await requireProjectServiceContext({
    projectId,
    permission: PERMISSIONS.PROJECT_READ
  });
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
    if (!source) projectResourceSourceNotFound();
    const binding = await findProjectResourceReadBinding(
      ctx,
      projectId,
      source.resourceId,
      request
    );
    if (!binding) projectResourceSourceNotFound();
    if (binding.availability !== 'ready') return unavailable(binding.availability);
    if (signal.aborted || Date.now() >= deadline) return unavailable('timeout');

    const provider = projectResourceRunner(ctx, projectId, request, {
      signal,
      readTimeoutMs: Math.max(1, deadline - Date.now())
    });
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
    const currentCtx = await requireProjectServiceContext({
      projectId,
      permission: PERMISSIONS.PROJECT_READ
    });
    if (
      currentCtx.actorWorkspaceUserId !== ctx.actorWorkspaceUserId ||
      !(await resolveProjectResourceReadSource({ ctx: currentCtx, projectId, source: request }))
    ) {
      projectResourceSourceNotFound();
    }
    if (!answer.ok) return unavailable(READ_FAILURE_OUTCOMES[answer.code] ?? 'unavailable');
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
