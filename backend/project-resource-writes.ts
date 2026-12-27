import { PERMISSIONS } from '@overlord/auth';
import {
  type ProjectResourceWriteEntry,
  type ProjectResourceWriteReceipt,
  type ProjectResourceWriteRequest,
  type ProjectResourceWriteResult,
  REPOSITORY_READ_OPERATION_ID_PATTERN
} from '@overlord/contract';
import { projectResourceWriteRequestSchema } from '@overlord/contract/api';

import type { ServiceContext } from '../packages/core/service/context.ts';
import { canonicalJson } from '../packages/core/service/delivery-finalization.ts';
import { ServiceError } from '../packages/core/service/errors.ts';
import {
  isCommitId,
  isSafeRefName
} from '../packages/core/service/local-target/project-history-git.ts';
import { isWorktreeFolderName } from '../packages/core/service/local-target/project-resource-branch-git.ts';
import {
  isRemoteBranchRef,
  isSafeRemoteName
} from '../packages/core/service/local-target/project-resource-sync-git.ts';
import {
  invalidWriteEntries,
  type ProjectResourceWriteValue
} from '../packages/core/service/local-target/project-resource-write-git.ts';
import type {
  CapabilityResult,
  LocalTargetErrorCode
} from '../packages/core/service/local-target/types.ts';
import {
  clearProjectResourceWriteDirectory,
  parseLocalTargetMutation,
  readLocalTargetMutationResult
} from '../packages/core/service/local-target-mutations.ts';
import {
  findProjectResourceReadBinding,
  PROJECT_RESOURCE_SYNC_TIMEOUT_MS,
  PROJECT_RESOURCE_WRITE_JOB_KEY,
  PROJECT_RESOURCE_WRITE_TIMEOUT_MS,
  resolveProjectResourceReadSource,
  WRITE_PROJECT_RESOURCE
} from '../packages/core/service/project-resource-read-bindings.ts';
import { repositoryReadLimiter } from '../packages/core/service/repository-reads.ts';

import { agentEditedPaths, agentWorktrees } from './project-resource-agent-records.ts';
import {
  projectResourceRunner,
  projectResourceSourceNotFound,
  projectResourceTarget
} from './project-resource-runner.ts';
import { requireProjectServiceContext } from './rbac.ts';

const outcomeMessages = {
  target_offline: 'The owning runner is offline.',
  unsupported: 'Update Overlord on the machine that owns this checkout to change it from here.',
  timeout: 'The runner did not answer in time. Refresh status before trying again.',
  unavailable: 'The change could not be made on the runner.',
  denied: 'The runner could not safely change this path.',
  not_git_repository: 'The linked directory is not a Git worktree root.',
  failed: 'Git refused the change.'
} satisfies Partial<Record<ProjectResourceWriteResult['outcome'], string>>;

function invalid(message: string): never {
  throw new ServiceError(message, 'invalid_request', 400);
}

type WriteCapability = 'sync' | 'branches' | 'conflicts';

/**
 * What the write path decides for each operation:
 * - `needs`: the runner capabilities beyond writes. The core arrays
 *   `PROJECT_RESOURCE_{SYNC,BRANCH,CONFLICT}_OPERATIONS` drive the claim filter
 *   and must agree (project-resource-write-rules.test.ts); `branch_publish`
 *   reaches the network, so it also needs sync.
 * - `network`: whether the caller waits for the network (the sync timeout).
 * - `guard`: what the runner checks against active agent sessions. A pull stops
 *   before any path an agent edited; branch and worktree changes (ADR 0119)
 *   and aborting or continuing a merge or rebase (ADR 0120) never disturb an
 *   agent's worktree.
 *
 * @internal Exported for tests only.
 */
export const WRITE_OPERATION_RULES = {
  stage: { needs: [], network: false, guard: null },
  unstage: { needs: [], network: false, guard: null },
  discard: { needs: [], network: false, guard: null },
  commit: { needs: [], network: false, guard: null },
  fetch: { needs: ['sync'], network: true, guard: null },
  pull: { needs: ['sync'], network: true, guard: 'paths' },
  push: { needs: ['sync'], network: true, guard: null },
  branch_create: { needs: ['branches'], network: false, guard: null },
  branch_switch: { needs: ['branches'], network: false, guard: 'worktrees' },
  branch_publish: { needs: ['sync', 'branches'], network: true, guard: null },
  branch_delete: { needs: ['branches'], network: false, guard: 'worktrees' },
  worktree_create: { needs: ['branches'], network: false, guard: null },
  worktree_prune: { needs: ['branches'], network: false, guard: 'worktrees' },
  conflict_resolve: { needs: ['conflicts'], network: false, guard: null },
  conflict_abort: { needs: ['conflicts'], network: false, guard: 'worktrees' },
  conflict_continue: { needs: ['conflicts'], network: false, guard: 'worktrees' }
} as const satisfies Record<
  ProjectResourceWriteRequest['operation'],
  {
    needs: readonly WriteCapability[];
    network: boolean;
    guard: 'paths' | 'worktrees' | null;
  }
>;

/** Request-shape rules the schema cannot express; the runner checks them again. */
function checkRequest(request: ProjectResourceWriteRequest) {
  if (!REPOSITORY_READ_OPERATION_ID_PATTERN.test(request.operationId)) {
    invalid('Use an operation ID of 8–128 letters, digits, `.`, `_`, `:` or `-`.');
  }
  switch (request.operation) {
    case 'stage':
    case 'unstage':
      checkEntries(request.entries);
      return;
    case 'discard':
      checkEntries(request.entries);
      if (
        request.entries.some(entry => entry.worktree === '?') &&
        request.confirmUntracked !== true
      ) {
        invalid('Discarding an untracked file deletes it; confirm with confirmUntracked.');
      }
      return;
    case 'commit':
      checkEntries(request.entries);
      if (request.subject.includes('\n') || !request.subject.trim()) {
        invalid('The commit subject must be one non-empty line.');
      }
      return;
    case 'fetch':
      return;
    case 'pull':
      if (!isSafeRefName(request.branch)) invalid('Use a plain branch name.');
      if (!isCommitId(request.expectedHead)) invalid('Use a hexadecimal commit ID.');
      if (!isCommitId(request.expectedUpstreamHead)) invalid('Use a hexadecimal commit ID.');
      return;
    case 'push':
      if (!isSafeRefName(request.branch)) invalid('Use a plain branch name.');
      if (!isCommitId(request.expectedHead)) invalid('Use a hexadecimal commit ID.');
      if (!isCommitId(request.expectedRemoteHead)) invalid('Use a hexadecimal commit ID.');
      if (!isSafeRemoteName(request.remote)) invalid('Use a plain remote name.');
      if (!isRemoteBranchRef(request.remoteRef)) invalid('Push only to a `refs/heads/` branch.');
      return;
    case 'branch_create':
      if (!isSafeRefName(request.name)) invalid('Use a plain branch name.');
      if (!isCommitId(request.startPoint)) invalid('Use a hexadecimal commit ID.');
      return;
    case 'branch_switch':
      if (!isSafeRefName(request.branch)) invalid('Use a plain branch name.');
      if (request.expectedBranch !== null && !isSafeRefName(request.expectedBranch)) {
        invalid('Use a plain branch name.');
      }
      if (request.expectedHead !== null && !isCommitId(request.expectedHead)) {
        invalid('Use a hexadecimal commit ID.');
      }
      return;
    case 'branch_publish':
      if (!isSafeRefName(request.branch)) invalid('Use a plain branch name.');
      if (!isCommitId(request.expectedHead)) invalid('Use a hexadecimal commit ID.');
      if (!isSafeRemoteName(request.remote)) invalid('Use a plain remote name.');
      return;
    case 'branch_delete':
      if (!isSafeRefName(request.branch)) invalid('Use a plain branch name.');
      if (!isCommitId(request.expectedHead)) invalid('Use a hexadecimal commit ID.');
      return;
    case 'worktree_create':
      if (!isWorktreeFolderName(request.name)) {
        invalid('Use a worktree folder name of letters, digits, `.`, `_` and `-`.');
      }
      if (!isSafeRefName(request.branch)) invalid('Use a plain branch name.');
      if (request.newBranch === true) {
        if (!request.startPoint || !isCommitId(request.startPoint)) {
          invalid('A new branch needs the commit to start from.');
        }
      } else if (request.startPoint !== undefined) {
        invalid('A start commit applies only to a new branch.');
      }
      return;
    case 'worktree_prune':
      if (request.location.includes('\0') || request.location.includes('\n')) {
        invalid('Use the worktree location as listed.');
      }
      return;
    case 'conflict_resolve':
      checkEntries(request.entries);
      if (request.entries.some(entry => entry.originalPath !== null || entry.index === '?')) {
        invalid('Use the conflicted entries from Git status.');
      }
      if (request.expectedHead !== null && !isCommitId(request.expectedHead)) {
        invalid('Use a hexadecimal commit ID.');
      }
      return;
    case 'conflict_abort':
    case 'conflict_continue':
      if (request.expectedHead !== null && !isCommitId(request.expectedHead)) {
        invalid('Use a hexadecimal commit ID.');
      }
      return;
    default: {
      const unreachable: never = request;
      throw new Error(`Unhandled write operation: ${JSON.stringify(unreachable)}`);
    }
  }
}

function checkEntries(entries: readonly ProjectResourceWriteEntry[]) {
  const message = invalidWriteEntries(entries);
  if (message) invalid(message);
}

function unavailable(
  outcome: keyof typeof outcomeMessages,
  operationId: string,
  message: string = outcomeMessages[outcome]
): ProjectResourceWriteResult {
  return {
    outcome,
    message,
    operationId,
    observedAt: new Date().toISOString(),
    head: null,
    branch: null,
    commit: null
  };
}

/**
 * The queue idempotency key for one caller's operation. Scoping it to the
 * caller means another member can never replay or observe someone else's write.
 */
function idempotencyKey(workspaceUserId: string, operationId: string) {
  return `project-resource-write:${workspaceUserId}:${operationId}`;
}

function sameRequest(stored: Record<string, unknown>, request: ProjectResourceWriteRequest) {
  const rest = { ...stored };
  delete rest.repoPath;
  delete rest.resourceId;
  delete rest.agentPaths;
  delete rest.agentWorktrees;
  return canonicalJson(rest) === canonicalJson(request);
}

/** Another write on the same checkout that is queued or running, by anyone. */
async function checkoutBusy(
  ctx: ServiceContext,
  projectId: string,
  request: ProjectResourceWriteRequest
): Promise<boolean> {
  const rows = (await ctx.db.all(
    `SELECT metadata_json FROM execution_requests
      WHERE workspace_id = ? AND project_id = ? AND background_probe_key = ?
        AND status IN ('queued', 'claimed', 'launching') AND deleted_at IS NULL
        AND created_at >= ?`,
    [
      ctx.workspace.id,
      projectId,
      PROJECT_RESOURCE_WRITE_JOB_KEY,
      new Date(Date.now() - PROJECT_RESOURCE_SYNC_TIMEOUT_MS).toISOString()
    ]
  )) as Array<{ metadata_json: string }>;
  return rows.some(row => {
    const input = parseLocalTargetMutation(row.metadata_json)?.input;
    return (
      input?.sourceId === request.sourceId && input?.executionTargetId === request.executionTargetId
    );
  });
}

// Differs from READ_FAILURE_OUTCOMES in project-resource-reads.ts; the difference is current behaviour.
const WRITE_FAILURE_OUTCOMES: Partial<Record<LocalTargetErrorCode, keyof typeof outcomeMessages>> =
  {
    NOT_GIT_REPOSITORY: 'not_git_repository',
    LOCAL_TARGET_TIMEOUT: 'timeout',
    LOCAL_TARGET_UNREACHABLE: 'target_offline',
    PERMISSION_DENIED: 'denied',
    LOCAL_TARGET_UNSUPPORTED: 'unsupported',
    CAPABILITY_NOT_IMPLEMENTED: 'unsupported',
    TARGET_OPERATION_FAILED: 'failed'
  };

/** The public result for a runner answer (shared by the write and its receipt). */
function resultFrom(
  answer: CapabilityResult<ProjectResourceWriteValue>,
  operationId: string
): ProjectResourceWriteResult {
  if (!answer.ok) {
    return unavailable(WRITE_FAILURE_OUTCOMES[answer.code] ?? 'unavailable', operationId);
  }
  const { outcome, message, head, branch, observedAt, commit } = answer.value;
  return { outcome, message, operationId, head, branch, observedAt, commit };
}

export async function postProjectResourceWrite({
  projectId,
  body,
  signal
}: {
  projectId: string;
  body: unknown;
  signal: AbortSignal;
}): Promise<ProjectResourceWriteResult> {
  const ctx = await requireProjectServiceContext({
    projectId,
    permission: PERMISSIONS.PROJECT_UPDATE
  });
  const parsed = projectResourceWriteRequestSchema.safeParse(body);
  if (!parsed.success) invalid('A valid project source and write operation are required.');
  const request = parsed.data;
  checkRequest(request);
  const rule = WRITE_OPERATION_RULES[request.operation];
  const actor = ctx.actorWorkspaceUserId;
  if (!actor) throw new ServiceError('Sign in to change project resources.', 'forbidden', 403);

  const source = await resolveProjectResourceReadSource({
    ctx,
    projectId,
    source: request,
    access: 'write'
  });
  if (!source) {
    if (await resolveProjectResourceReadSource({ ctx, projectId, source: request })) {
      throw new ServiceError('This resource is read-only for this project.', 'forbidden', 403);
    }
    projectResourceSourceNotFound();
  }
  const key = idempotencyKey(actor, request.operationId);
  const previous = (await ctx.db.get(
    `SELECT metadata_json FROM execution_requests
      WHERE workspace_id = ? AND idempotency_key = ? AND deleted_at IS NULL`,
    [ctx.workspace.id, key]
  )) as { metadata_json: string } | undefined;
  if (previous) {
    const mutation = parseLocalTargetMutation(previous.metadata_json);
    if (mutation?.capability !== WRITE_PROJECT_RESOURCE || !sameRequest(mutation.input, request)) {
      throw new ServiceError(
        'This operation ID was already used for a different change.',
        'operation_id_conflict',
        409
      );
    }
  } else {
    const binding = await findProjectResourceReadBinding(
      ctx,
      projectId,
      source.resourceId,
      request
    );
    if (!binding) projectResourceSourceNotFound();
    if (binding.availability === 'target_offline') {
      return unavailable('target_offline', request.operationId);
    }
    const supports: Record<WriteCapability, boolean> = {
      sync: binding.supportsSync,
      branches: binding.supportsBranches,
      conflicts: binding.supportsConflicts
    };
    if (
      binding.availability !== 'ready' ||
      !binding.supportsWrites ||
      !rule.needs.every(need => supports[need])
    ) {
      return unavailable('unsupported', request.operationId);
    }
    if (await checkoutBusy(ctx, projectId, request)) {
      return {
        ...unavailable(
          'unavailable',
          request.operationId,
          'Another change on this checkout is still running. Wait for it to finish, then refresh.'
        ),
        outcome: 'rejected'
      };
    }
  }
  const guard =
    rule.guard === 'paths'
      ? { agentPaths: await agentEditedPaths(ctx, projectId, source.resourceId) }
      : rule.guard === 'worktrees'
        ? {
            agentWorktrees: await agentWorktrees(
              ctx,
              projectId,
              source.resourceId,
              request.executionTargetId
            )
          }
        : {};

  const release = await repositoryReadLimiter.acquire(
    `user-write:${actor}`,
    PROJECT_RESOURCE_WRITE_TIMEOUT_MS,
    signal
  );
  if (!release) return unavailable('timeout', request.operationId);
  try {
    const provider = projectResourceRunner(ctx, projectId, request, {
      operationId: key,
      writeTimeoutMs: rule.network
        ? PROJECT_RESOURCE_SYNC_TIMEOUT_MS
        : PROJECT_RESOURCE_WRITE_TIMEOUT_MS
    });
    // The runner receives the path only from the exact claim-time binding.
    const answer = await provider.writeProjectResource({
      ...request,
      repoPath: '',
      resourceId: source.resourceId,
      ...guard
    });
    const row = (await ctx.db.get(
      `SELECT id FROM execution_requests WHERE workspace_id = ? AND idempotency_key = ?`,
      [ctx.workspace.id, key]
    )) as { id: string } | undefined;
    if (row) await clearProjectResourceWriteDirectory({ ctx, requestId: row.id });
    return resultFrom(answer, request.operationId);
  } finally {
    release();
  }
}

/**
 * The receipt of one of the caller's writes, read without submitting it again
 * (ADR 0118). A client that lost a write's response resolves it here.
 */
export async function getProjectResourceWriteReceipt({
  projectId,
  operationId
}: {
  projectId: string;
  operationId: string;
}): Promise<ProjectResourceWriteReceipt> {
  const ctx = await requireProjectServiceContext({
    projectId,
    permission: PERMISSIONS.PROJECT_READ
  });
  if (!REPOSITORY_READ_OPERATION_ID_PATTERN.test(operationId)) {
    invalid('Use an operation ID of 8–128 letters, digits, `.`, `_`, `:` or `-`.');
  }
  const actor = ctx.actorWorkspaceUserId;
  const empty: ProjectResourceWriteReceipt = {
    operationId,
    state: 'not_found',
    operation: null,
    submittedAt: null,
    result: null
  };
  if (!actor) return empty;
  const row = (await ctx.db.get(
    `SELECT id, status, metadata_json, created_at, claimed_at, project_id, execution_target_id
       FROM execution_requests
      WHERE workspace_id = ? AND idempotency_key = ? AND background_probe_key = ?
        AND deleted_at IS NULL`,
    [ctx.workspace.id, idempotencyKey(actor, operationId), PROJECT_RESOURCE_WRITE_JOB_KEY]
  )) as
    | {
        id: string;
        status: string;
        metadata_json: string;
        created_at: string;
        claimed_at: string | null;
        project_id: string;
        execution_target_id: string | null;
      }
    | undefined;
  if (!row || row.project_id !== projectId) return empty;
  const mutation = parseLocalTargetMutation(row.metadata_json);
  const receipt = {
    operationId,
    operation: typeof mutation?.input.operation === 'string' ? mutation.input.operation : null,
    submittedAt: row.created_at
  };
  if (mutation?.result) {
    const answer = await readLocalTargetMutationResult({
      ctx,
      requestId: row.id,
      target: projectResourceTarget(row.execution_target_id)
    });
    await clearProjectResourceWriteDirectory({ ctx, requestId: row.id });
    return {
      ...receipt,
      state: 'completed',
      // The stored value is untyped (`LocalTargetMutationResult`); this job's capability is
      // writeProjectResource, so a success carries a ProjectResourceWriteValue.
      result: answer
        ? resultFrom(answer as CapabilityResult<ProjectResourceWriteValue>, operationId)
        : null
    };
  }
  const claimDeadline = Date.now() - PROJECT_RESOURCE_WRITE_TIMEOUT_MS;
  if (row.status === 'queued') {
    // Past its claim deadline a queued write can never be claimed.
    return {
      ...receipt,
      state: Date.parse(row.created_at) >= claimDeadline ? 'pending' : 'not_run',
      result: null
    };
  }
  if (row.status === 'claimed' || row.status === 'launching') {
    return { ...receipt, state: 'pending', result: null };
  }
  // Ended without a stored result: harmless if nobody claimed it, uncertain otherwise.
  return { ...receipt, state: row.claimed_at ? 'unknown' : 'not_run', result: null };
}
