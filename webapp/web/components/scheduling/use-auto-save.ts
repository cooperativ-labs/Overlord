import { useCallback, useEffect, useRef, useState } from 'react';

export type AutoSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

type Task = () => Promise<unknown> | unknown;

/**
 * Saves edits as they happen instead of behind a Save button.
 *
 * - `schedule(key, task, delayMs)` queues the latest save for `key`; a newer
 *   call for the same key replaces one that has not started yet, so rapid edits
 *   (typing a date, clicking several weekdays) write once.
 * - Saves run one at a time in the order they start, so a later edit never
 *   lands before an earlier one.
 * - `flush()` starts every waiting save now (call it when the editor closes);
 *   unmounting flushes too, so an edit is never dropped.
 */
export function useAutoSave() {
  const [status, setStatus] = useState<AutoSaveStatus>('idle');
  const pendingRef = useRef(new Map<string, Task>());
  const timersRef = useRef(new Map<string, number>());
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightRef = useRef(0);
  const failedRef = useRef(false);

  const run = useCallback((task: Task) => {
    inFlightRef.current += 1;
    setStatus('saving');
    const next = chainRef.current.then(() => task());
    chainRef.current = next.then(
      () => undefined,
      () => undefined
    );
    return next.then(
      () => {
        inFlightRef.current -= 1;
        if (inFlightRef.current === 0 && pendingRef.current.size === 0) {
          setStatus(failedRef.current ? 'error' : 'saved');
        }
      },
      () => {
        inFlightRef.current -= 1;
        failedRef.current = true;
        setStatus('error');
      }
    );
  }, []);

  const flushKey = useCallback(
    (key: string) => {
      const timer = timersRef.current.get(key);
      if (timer !== undefined) window.clearTimeout(timer);
      timersRef.current.delete(key);
      const task = pendingRef.current.get(key);
      pendingRef.current.delete(key);
      return task ? run(task) : Promise.resolve();
    },
    [run]
  );

  const cancel = useCallback((key: string) => {
    const timer = timersRef.current.get(key);
    if (timer !== undefined) window.clearTimeout(timer);
    timersRef.current.delete(key);
    pendingRef.current.delete(key);
  }, []);

  const schedule = useCallback(
    (key: string, task: Task, delayMs = 0) => {
      cancel(key);
      failedRef.current = false;
      pendingRef.current.set(key, task);
      setStatus('saving');
      if (delayMs <= 0) {
        void flushKey(key);
        return;
      }
      timersRef.current.set(
        key,
        window.setTimeout(() => void flushKey(key), delayMs)
      );
    },
    [cancel, flushKey]
  );

  const flush = useCallback(() => {
    for (const key of [...pendingRef.current.keys()]) void flushKey(key);
  }, [flushKey]);

  const reset = useCallback(() => {
    if (inFlightRef.current === 0 && pendingRef.current.size === 0) {
      failedRef.current = false;
      setStatus('idle');
    }
  }, []);

  useEffect(() => flush, [flush]);

  return { status, schedule, cancel, flush, reset };
}

export function autoSaveStatusText(status: AutoSaveStatus): string {
  switch (status) {
    case 'saving':
      return 'Saving…';
    case 'saved':
      return 'Saved';
    case 'error':
      return 'Could not save. Try again.';
    default:
      return 'Changes save automatically.';
  }
}
