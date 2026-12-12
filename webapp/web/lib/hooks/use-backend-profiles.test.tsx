import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';

import { useBackendProfiles } from './use-backend-profiles.ts';

type W = { overlord?: Record<string, unknown> };
const win = window as unknown as W;

function installBridge(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  win.overlord = {
    listBackends: async () => [
      { id: 'local', label: 'Local', mode: 'local', backendUrl: 'http://l' },
      { id: 'c1', label: 'Cloud', mode: 'remote', backendUrl: 'http://c' }
    ],
    getActiveBackend: async () => ({ id: 'local', backendUrl: 'http://l' }),
    addBackend: async () => {
      calls.push('add');
      return { id: 'new' };
    },
    switchBackend: async (id: string) => {
      calls.push(`switch:${id}`);
    },
    ...overrides
  };
  return calls;
}

afterEach(() => {
  cleanup();
  delete win.overlord;
});

it('has no bridge outside the desktop app', () => {
  const { result } = renderHook(() => useBackendProfiles({ afterAdd: 'switch' }));
  assert.equal(result.current.bridge, undefined);
  assert.deepEqual(result.current.profiles, []);
});

it('loads profiles and the active backend', async () => {
  installBridge();
  const { result } = renderHook(() => useBackendProfiles({ afterAdd: 'refresh' }));
  await waitFor(() => assert.equal(result.current.profiles.length, 2));
  assert.equal(result.current.activeId, 'local');
  assert.equal(result.current.activeUrl, 'http://l');
});

it('afterAdd=switch switches to the new backend and calls onAdded first', async () => {
  const calls = installBridge();
  const { result } = renderHook(() => useBackendProfiles({ afterAdd: 'switch' }));
  await waitFor(() => assert.equal(result.current.profiles.length, 2));
  await act(async () => {
    await result.current.addBackend({ onAdded: () => calls.push('added') });
  });
  assert.deepEqual(calls, ['add', 'added', 'switch:new']);
});

it('afterAdd=refresh does not switch', async () => {
  const calls = installBridge();
  const { result } = renderHook(() => useBackendProfiles({ afterAdd: 'refresh' }));
  await waitFor(() => assert.equal(result.current.profiles.length, 2));
  await act(async () => {
    await result.current.addBackend();
  });
  assert.deepEqual(calls, ['add']);
});

it('reports a failed switch and clears the switching state', async () => {
  installBridge({
    switchBackend: async () => {
      throw 'boom';
    }
  });
  const { result } = renderHook(() => useBackendProfiles({ afterAdd: 'refresh' }));
  await waitFor(() => assert.equal(result.current.profiles.length, 2));
  await act(async () => {
    await result.current.switchTo('c1');
  });
  assert.equal(result.current.error, 'Could not switch backend.');
  assert.equal(result.current.switchingId, null);
});

it('does not switch to the already active backend', async () => {
  const calls = installBridge();
  const { result } = renderHook(() => useBackendProfiles({ afterAdd: 'refresh' }));
  await waitFor(() => assert.equal(result.current.activeId, 'local'));
  await act(async () => {
    await result.current.switchTo('local');
  });
  assert.deepEqual(calls, []);
});
