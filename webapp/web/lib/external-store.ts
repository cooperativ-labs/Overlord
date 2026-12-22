/**
 * The listener set behind a module-level store read with `useSyncExternalStore`. The state
 * itself stays in the owning module, which calls `emit` after each change.
 */
export function createExternalStore() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(): void {
      for (const listener of listeners) listener();
    }
  };
}

/** `localStorage`, or null where it is absent or access throws (hardened browser contexts). */
export function browserStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}
