import type { ProjectResourceWriteRequest } from '@overlord/contract';
import { useCallback, useSyncExternalStore } from 'react';

/**
 * A write whose outcome this client has not yet seen (ADR 0118). It is saved
 * before the request is sent, so a dropped connection, a reload or a crash
 * still knows which operation to look up. While it exists, writes on that
 * checkout stay locked and the outcome is resolved by receipt lookup, never by
 * sending the write again.
 */
export interface PendingWrite {
  operationId: string;
  operation: ProjectResourceWriteRequest['operation'];
  /** What the user asked for, for example `push main → origin/main`. */
  label: string;
  submittedAt: string;
  /** For a push: the exact commit sent, so a resolved receipt can name it. */
  pushedHead?: string;
}

const PREFIX = 'overlord.git.pending-write.v1';
const listeners = new Set<() => void>();
const memory = new Map<string, string>();
/** Operations this page is still waiting on: their outcome is not yet in doubt. */
const inFlight = new Set<string>();

/** Mark a write as awaiting its response on this page (or no longer). */
export function setWriteInFlight(operationId: string, waiting: boolean): void {
  if (waiting) inFlight.add(operationId);
  else inFlight.delete(operationId);
  notify();
}

export function pendingWriteKey(
  accountId: string | null,
  projectId: string,
  binding: { resourceKey: string; sourceId: string }
): string {
  return [PREFIX, accountId ?? 'local', projectId, binding.resourceKey, binding.sourceId].join(':');
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function rawGet(key: string): string | null {
  const store = storage();
  if (!store) return memory.get(key) ?? null;
  try {
    return store.getItem(key);
  } catch {
    return memory.get(key) ?? null;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

export function savePendingWrite(key: string, value: PendingWrite): void {
  const text = JSON.stringify(value);
  memory.set(key, text);
  try {
    storage()?.setItem(key, text);
  } catch {
    // Memory still locks this checkout for the life of the page.
  }
  notify();
}

/** Clear only the named operation, so a newer pending write is never dropped by an old answer. */
export function clearPendingWrite(key: string, operationId: string): void {
  const current = parsePendingWrite(rawGet(key));
  if (current && current.operationId !== operationId) return;
  memory.delete(key);
  try {
    storage()?.removeItem(key);
  } catch {
    // Nothing more to clear.
  }
  notify();
}

export function parsePendingWrite(text: string | null): PendingWrite | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as Partial<PendingWrite>;
    return typeof value.operationId === 'string' &&
      typeof value.operation === 'string' &&
      typeof value.label === 'string' &&
      typeof value.submittedAt === 'string'
      ? (value as PendingWrite)
      : null;
  } catch {
    return null;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(PREFIX)) listener();
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

/** The pending write on one checkout, shared across components and windows. */
export function usePendingWrite(key: string): {
  pending: PendingWrite | null;
  /** This page is still waiting for the pending write's response. */
  inFlight: boolean;
  clear: (operationId: string) => void;
} {
  const text = useSyncExternalStore(
    subscribe,
    () => rawGet(key),
    () => null
  );
  const pending = parsePendingWrite(text);
  const waiting = useSyncExternalStore(
    subscribe,
    () => (pending ? inFlight.has(pending.operationId) : false),
    () => false
  );
  const clear = useCallback((operationId: string) => clearPendingWrite(key, operationId), [key]);
  return { pending, inFlight: waiting, clear };
}

/** A short description of a write, shown while its outcome is unknown. */
export function describeWrite(request: ProjectResourceWriteRequest): string {
  switch (request.operation) {
    case 'push':
      return `push ${request.branch} → ${request.remote}/${request.remoteRef.replace(/^refs\/heads\//, '')}`;
    case 'pull':
      return `pull (${request.mode}) into ${request.branch}`;
    case 'fetch':
      return 'fetch';
    case 'commit':
      return `commit “${request.subject}”`;
    case 'branch_create':
      return `create branch ${request.name}`;
    case 'branch_switch':
      return `switch to ${request.branch}`;
    case 'branch_publish':
      return `publish ${request.branch} → ${request.remote}/${request.branch}`;
    case 'branch_delete':
      return `delete branch ${request.branch}`;
    case 'worktree_create':
      return `add worktree ${request.name}`;
    case 'worktree_prune':
      return `prune worktree record ${request.location}`;
    case 'conflict_resolve':
      return `mark ${request.entries.length === 1 ? request.entries[0]!.path : `${request.entries.length} files`} resolved`;
    case 'conflict_abort':
      return `abort ${request.expectedOperation.replace('_', '-')}`;
    case 'conflict_continue':
      return `continue ${request.expectedOperation.replace('_', '-')}`;
    default:
      return `${request.operation} ${request.entries.length === 1 ? request.entries[0]!.path : `${request.entries.length} files`}`;
  }
}
