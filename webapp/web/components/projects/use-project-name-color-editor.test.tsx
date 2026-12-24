import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { ReactNode } from 'react';

import { DEFAULT_PROJECT_COLOR } from './ProjectColorSetter.tsx';
import { useProjectNameColorEditor } from './use-project-name-color-editor.ts';

type Options = Parameters<typeof useProjectNameColorEditor>[0];
type PatchRequest = { path: string; body: Record<string, unknown> };

const originalFetch = globalThis.fetch;
let queryClient: QueryClient;
let patches: PatchRequest[] = [];
let respond: (request: PatchRequest) => Response | Promise<Response>;

const alpha: Options = { projectId: 'project-a', initialName: 'Alpha', initialColor: '#111111' };

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function renderEditor(initialProps: Options) {
  let renders = 0;
  const view = renderHook(
    (props: Options) => {
      renders += 1;
      return useProjectNameColorEditor(props);
    },
    {
      initialProps,
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      )
    }
  );
  return { ...view, renderCount: () => renders };
}

beforeEach(() => {
  patches = [];
  respond = ({ body }) => json({ id: 'project-a', workspaceId: 'workspace-1', ...body });
  queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false, gcTime: Infinity }
    }
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (init?.method !== 'PATCH') return json([]);
    const request = { path, body: JSON.parse(String(init.body)) as Record<string, unknown> };
    patches.push(request);
    return respond(request);
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  globalThis.fetch = originalFetch;
});

describe('useProjectNameColorEditor', () => {
  it('keeps an in-progress name when a refetch changes only the color', () => {
    const { result, rerender } = renderEditor(alpha);
    act(() => result.current.setName('Alpha dra'));

    rerender({ ...alpha });
    assert.equal(result.current.name, 'Alpha dra');

    rerender({ ...alpha, initialColor: '#222222' });
    assert.equal(result.current.name, 'Alpha dra');
    assert.equal(result.current.savedName, 'Alpha');
    assert.equal(result.current.savedColor, '#222222');
  });

  it('replaces an in-progress name when the project was renamed elsewhere', () => {
    const { result, rerender } = renderEditor(alpha);
    act(() => result.current.setName('Alpha dra'));
    rerender({ ...alpha, initialName: 'Renamed' });
    assert.equal(result.current.name, 'Renamed');
    assert.equal(result.current.savedName, 'Renamed');
  });

  it('follows a switch to another project without a remount and saves to that project', async () => {
    const { result, rerender } = renderEditor(alpha);
    act(() => result.current.setName('Alpha dra'));
    rerender({ projectId: 'project-b', initialName: 'Beta', initialColor: null });
    assert.equal(result.current.name, 'Beta');
    assert.equal(result.current.savedName, 'Beta');
    assert.equal(result.current.savedColor, DEFAULT_PROJECT_COLOR);

    act(() => result.current.setName('  Beta 2  '));
    await act(() => result.current.handleSaveName());
    assert.deepEqual(patches, [{ path: '/api/projects/project-b', body: { name: 'Beta 2' } }]);
  });

  it('settles after prop changes instead of looping', () => {
    const { rerender, renderCount } = renderEditor(alpha);
    const before = renderCount();
    rerender({ projectId: 'project-b', initialName: 'Beta', initialColor: null });
    // One pass sees the new props, one applies the synced values.
    assert.ok(renderCount() - before <= 3, `rendered ${renderCount() - before} times`);
    const settled = renderCount();
    rerender({ projectId: 'project-b', initialName: 'Beta', initialColor: null });
    assert.equal(renderCount() - settled, 1);
  });

  it('keeps the previous color after a failed save so the same color can be retried', async () => {
    const closed: string[] = [];
    const { result } = renderEditor({ ...alpha, closeColorEditor: reason => closed.push(reason) });
    respond = () => json({ error: 'nope' }, 500);
    await act(() => result.current.handleSelectColor('#ABCDEF'));
    assert.equal(result.current.savedColor, '#111111');
    assert.equal(result.current.colorSaveState, 'error');
    assert.ok(result.current.colorError);
    assert.deepEqual(closed, []);

    respond = ({ body }) => json({ id: 'project-a', workspaceId: 'workspace-1', ...body });
    await act(() => result.current.handleSelectColor('#ABCDEF'));
    assert.equal(result.current.savedColor, '#abcdef');
    assert.equal(result.current.colorError, null);
    assert.deepEqual(closed, ['saved']);
    assert.deepEqual(
      patches.map(patch => patch.body),
      [{ color: '#abcdef' }, { color: '#abcdef' }]
    );
  });

  it('keeps the typed name after a failed save and restores the saved one on cancel', async () => {
    let closes = 0;
    const { result } = renderEditor({ ...alpha, closeNameEditor: () => (closes += 1) });
    respond = () => json({ error: 'nope' }, 500);
    act(() => result.current.setName('Gamma'));
    await act(() => result.current.handleSaveName());
    assert.equal(result.current.name, 'Gamma');
    assert.equal(result.current.savedName, 'Alpha');
    assert.equal(result.current.nameSaveState, 'error');
    assert.equal(closes, 0);

    act(() => result.current.cancelNameEdit());
    assert.equal(result.current.name, 'Alpha');
    assert.equal(result.current.nameError, null);
    assert.equal(closes, 1);
  });

  it('does not save unchanged values', async () => {
    const closed: string[] = [];
    const { result } = renderEditor({
      ...alpha,
      initialColor: '#ABCDEF',
      closeNameEditor: () => closed.push('name'),
      closeColorEditor: reason => closed.push(reason)
    });
    act(() => result.current.setName(' Alpha '));
    await act(() => result.current.handleSaveName());
    await act(() => result.current.handleSelectColor('#abcdef'));
    assert.deepEqual(closed, ['name', 'unchanged']);
    assert.deepEqual(patches, []);
  });

  it('ignores color picks while a save is pending when asked to', async () => {
    const { result } = renderEditor({ ...alpha, ignoreColorWhilePending: true });
    let finish: () => void = () => undefined;
    respond = ({ body }) =>
      new Promise(resolve => {
        finish = () => resolve(json({ id: 'project-a', workspaceId: 'workspace-1', ...body }));
      });
    let first: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.handleSelectColor('#222222');
    });
    await waitFor(() => assert.equal(result.current.updateProject.isPending, true));
    await act(() => result.current.handleSelectColor('#333333'));
    await act(async () => {
      finish();
      await first;
    });
    assert.deepEqual(
      patches.map(patch => patch.body),
      [{ color: '#222222' }]
    );
    assert.equal(result.current.savedColor, '#222222');
  });
});
