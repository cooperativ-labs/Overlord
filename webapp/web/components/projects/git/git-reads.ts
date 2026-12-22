import type {
  ProjectResourceReadCatalog,
  ProjectResourceReadRequest,
  ProjectResourceReadResult,
  ProjectResourceWriteRequest,
  ProjectResourceWriteResult
} from '@overlord/contract';
import { queryOptions, useMutation, useQuery } from '@tanstack/react-query';
import { useContext } from 'react';

import { api } from '@/lib/api';
import { ApiRequestError } from '@/lib/api/request';
import { keys } from '@/lib/query-keys';
import { ResourceAccountContext } from '@/lib/resource-account';

import {
  clearPendingWrite,
  describeWrite,
  pendingWriteKey,
  savePendingWrite,
  setWriteInFlight
} from './pending-writes.ts';

export type Resource = ProjectResourceReadCatalog[number];
export type Source = Resource['sources'][number];

/** The exact registered source every read on one checkout carries. */
export type Binding = Pick<
  ProjectResourceReadRequest,
  'sourceId' | 'sourceRevision' | 'executionTargetId' | 'resourceKey'
>;

export function bindingFor(resource: Resource, source: Source | null): Binding | null {
  return source?.availability === 'ready'
    ? {
        sourceId: source.sourceId,
        sourceRevision: source.sourceRevision,
        executionTargetId: source.executionTargetId,
        resourceKey: resource.resourceKey
      }
    : null;
}

/**
 * Reads are private checkout content: never cached past the component that
 * shows them, never refetched behind the user's back, never retried.
 */
export function readOptions(
  projectId: string,
  request: ProjectResourceReadRequest | null,
  accountId: string | null,
  disabledKey?: string
) {
  return queryOptions({
    queryKey: keys.projectResourceRead(accountId, projectId, request ?? disabledKey),
    queryFn: ({ signal }) => api.readProjectResource(projectId, request!, signal),
    enabled: request !== null,
    gcTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false
  });
}

export function useRead(projectId: string, request: ProjectResourceReadRequest | null) {
  const accountId = useContext(ResourceAccountContext);
  return useQuery(readOptions(projectId, request, accountId));
}

export type Read = ReturnType<typeof useRead>;

/** The typed payload of a successful read, else null. */
export function readData<T>(read: Pick<Read, 'isError' | 'data'>): T | null {
  return !read.isError && read.data?.outcome === 'ok' ? (read.data.data as unknown as T) : null;
}

/** A user-facing reason a read produced no data, else null. */
export function readProblem(
  read: Pick<Read, 'error' | 'data'>,
  { newOperation = false }: { newOperation?: boolean } = {}
): string | null {
  if (read.error) return read.error.message;
  const result: ProjectResourceReadResult | undefined = read.data;
  if (!result || result.outcome === 'ok') return null;
  // A runner from before this operation existed answers `unavailable`.
  if (newOperation && result.outcome === 'unavailable') {
    return 'This runner cannot read this yet. Update Overlord on the machine that owns the checkout.';
  }
  return result.message ?? 'The resource could not be read.';
}

/** A write the user asked for, carrying its reviewed preconditions minus the binding. */
export type WriteIntent = DistributiveOmit<
  ProjectResourceWriteRequest,
  keyof Binding | 'operationId'
>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A fresh idempotency key per user action; a retry of that action reuses it. */
export function newOperationId(): string {
  return `git-write-${crypto.randomUUID()}`;
}

/**
 * A write on the selected checkout (ADR 0117, 0118). Never retried. The
 * operation is saved as pending before it is sent and cleared only when an
 * answer proves its outcome; a lost response or a runner timeout leaves it
 * pending so the outcome is resolved by receipt, never by sending it again.
 */
export function useWrite(projectId: string, binding: Binding) {
  const accountId = useContext(ResourceAccountContext);
  const key = pendingWriteKey(accountId, projectId, binding);
  return useMutation<ProjectResourceWriteResult, Error, WriteIntent & { operationId: string }>({
    mutationFn: async intent => {
      const body = { ...intent, ...binding } as ProjectResourceWriteRequest;
      savePendingWrite(key, {
        operationId: intent.operationId,
        operation: body.operation,
        label: describeWrite(body),
        submittedAt: new Date().toISOString(),
        ...(body.operation === 'push' ? { pushedHead: body.expectedHead } : {})
      });
      let result: ProjectResourceWriteResult;
      setWriteInFlight(intent.operationId, true);
      try {
        result = await api.writeProjectResource(projectId, body);
      } catch (error) {
        // A refused request (4xx) was never queued; anything else may have landed.
        if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) {
          clearPendingWrite(key, intent.operationId);
        }
        throw error;
      } finally {
        setWriteInFlight(intent.operationId, false);
      }
      if (!UNCERTAIN_OUTCOMES.has(result.outcome)) clearPendingWrite(key, intent.operationId);
      return result;
    },
    // Results describe private checkout state: keep none past the component.
    gcTime: 0,
    retry: false
  });
}

/** Answers that do not prove whether the write ran on the runner. */
const UNCERTAIN_OUTCOMES: ReadonlySet<ProjectResourceWriteResult['outcome']> = new Set(['timeout']);

/** Whether a failed write request may still have reached the runner. */
export function writeMayHaveLanded(error: Error): boolean {
  return !(error instanceof ApiRequestError && error.status >= 400 && error.status < 500);
}

/** Whether write controls belong on this checkout at all: hidden, not disabled, when not. */
export function writeAccess(resource: Resource, source: Source | null) {
  if (!resource.canWrite) return 'hidden' as const;
  if (!source?.supportsWrites) return 'runner_update' as const;
  return 'allowed' as const;
}

/** Whether fetch, pull and push belong on this checkout: hidden when writes are. */
export function syncAccess(resource: Resource, source: Source | null) {
  const writes = writeAccess(resource, source);
  if (writes !== 'allowed') return writes;
  return source?.supportsSync ? ('allowed' as const) : ('runner_update' as const);
}

/**
 * Whether branch and worktree changes belong on this checkout (ADR 0119):
 * hidden when writes are. Publishing a branch also needs sync (`publish`).
 */
export function branchAccess(resource: Resource, source: Source | null) {
  const writes = writeAccess(resource, source);
  if (writes !== 'allowed') return { changes: writes, publish: writes };
  const changes = source?.supportsBranches ? ('allowed' as const) : ('runner_update' as const);
  return {
    changes,
    publish: changes === 'allowed' && source?.supportsSync ? changes : ('runner_update' as const)
  };
}

export type BranchAccess = ReturnType<typeof branchAccess>;

/**
 * Whether marking conflicts resolved and aborting or continuing a merge or
 * rebase belong on this checkout (ADR 0120): hidden when writes are.
 */
export function conflictAccess(resource: Resource, source: Source | null) {
  const writes = writeAccess(resource, source);
  if (writes !== 'allowed') return writes;
  return source?.supportsConflicts ? ('allowed' as const) : ('runner_update' as const);
}

/** A useful pending-write key for the selected checkout. */
export function usePendingKey(projectId: string, binding: Binding) {
  const accountId = useContext(ResourceAccountContext);
  return pendingWriteKey(accountId, projectId, binding);
}
