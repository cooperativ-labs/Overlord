import { act, cleanup, renderHook } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';

import { useDirectoryPicker } from './use-directory-picker.ts';

type TestWindow = { overlord?: { chooseDirectory?: () => Promise<string | null> } };
const win = window as unknown as TestWindow;

afterEach(() => {
  cleanup();
  delete win.overlord;
});

it('reports canBrowse=false without a desktop bridge', () => {
  const { result } = renderHook(() =>
    useDirectoryPicker({ onChoose: () => {}, onError: () => {} })
  );
  assert.equal(result.current.canBrowse, false);
});

it('honours enabled=false even with a bridge', () => {
  win.overlord = { chooseDirectory: async () => '/x' };
  const { result } = renderHook(() =>
    useDirectoryPicker({ onChoose: () => {}, onError: () => {}, enabled: false })
  );
  assert.equal(result.current.canBrowse, false);
});

it('passes the chosen path to onChoose and clears the error first', async () => {
  win.overlord = { chooseDirectory: async () => '/repo' };
  const chosen: string[] = [];
  const errors: Array<string | null> = [];
  const { result } = renderHook(() =>
    useDirectoryPicker({ onChoose: p => chosen.push(p), onError: e => errors.push(e) })
  );
  assert.equal(result.current.canBrowse, true);
  await act(async () => {
    await result.current.browse();
  });
  assert.deepEqual(chosen, ['/repo']);
  assert.deepEqual(errors, [null]);
  assert.equal(result.current.isBrowsing, false);
});

it('ignores a cancelled dialog', async () => {
  win.overlord = { chooseDirectory: async () => null };
  const chosen: string[] = [];
  const { result } = renderHook(() =>
    useDirectoryPicker({ onChoose: p => chosen.push(p), onError: () => {} })
  );
  await act(async () => {
    await result.current.browse();
  });
  assert.deepEqual(chosen, []);
});

it('reports a failing dialog with the fallback message', async () => {
  win.overlord = {
    chooseDirectory: async () => {
      throw 'nope';
    }
  };
  const errors: Array<string | null> = [];
  const { result } = renderHook(() =>
    useDirectoryPicker({ onChoose: () => {}, onError: e => errors.push(e) })
  );
  await act(async () => {
    await result.current.browse();
  });
  assert.equal(errors[1], 'Failed to choose directory.');
});
