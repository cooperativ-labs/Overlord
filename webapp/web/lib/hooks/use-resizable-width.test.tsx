import { act, cleanup, renderHook } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, it } from 'node:test';

import { useResizableSheetWidth } from './use-resizable-width.ts';

const options = { storageKey: 'test-width', defaultWidth: 420, minWidth: 375, maxWidth: 640 };

beforeEach(() => {
  // The hook reads the bare `localStorage` global; the test DOM only sets window's.
  Object.defineProperty(globalThis, 'localStorage', {
    value: window.localStorage,
    configurable: true
  });
  localStorage.clear();
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {}
  })) as unknown as typeof window.matchMedia;
});

afterEach(cleanup);

it('returns null width below the sm breakpoint', () => {
  const { result } = renderHook(() => useResizableSheetWidth(options));
  assert.equal(result.current.width, null);
  assert.equal(result.current.isResizable, false);
});

it('alwaysResizable skips the breakpoint gate and restores the stored width', () => {
  localStorage.setItem('test-width', '500');
  const { result } = renderHook(() =>
    useResizableSheetWidth({ ...options, alwaysResizable: true })
  );
  assert.equal(result.current.width, 500);
  assert.equal(result.current.isResizable, true);
});

it('ignores a stored width outside the bounds', () => {
  localStorage.setItem('test-width', '9999');
  const { result } = renderHook(() =>
    useResizableSheetWidth({ ...options, alwaysResizable: true })
  );
  assert.equal(result.current.width, 420);
});

it('dragging left widens, clamps to the bounds and persists on release', () => {
  const { result } = renderHook(() =>
    useResizableSheetWidth({ ...options, alwaysResizable: true })
  );
  act(() => {
    result.current.onResizePointerDown({
      clientX: 500,
      preventDefault: () => {}
    } as unknown as React.PointerEvent);
  });
  act(() => {
    document.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: 450 }));
  });
  assert.equal(result.current.width, 470);
  act(() => {
    document.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: -1000 }));
  });
  assert.equal(result.current.width, 640);
  act(() => {
    document.dispatchEvent(new Event('pointerup'));
  });
  assert.equal(localStorage.getItem('test-width'), '640');
});
