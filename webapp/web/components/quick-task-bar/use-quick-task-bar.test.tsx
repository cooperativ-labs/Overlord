import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { ReactNode } from 'react';

import { useQuickTaskBar } from './use-quick-task-bar.ts';

const originalFetch = globalThis.fetch;
let requests: Array<{ url: string; method: string; body: unknown }> = [];
let queryClient: QueryClient | null = null;

// Every read fails (no workspaces, so no projects) and every inbox create is
// rejected, which leaves the hook in its "no project" state with a
// deterministic submit failure.
function stubFetch() {
  requests = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    requests.push({
      url,
      method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    });
    return new Response(JSON.stringify({ error: 'Inbox unavailable' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }) as typeof fetch;
}

function renderQuickTaskBar() {
  // gcTime: Infinity schedules no garbage-collection timers, which would
  // otherwise keep the test process alive after the last test finishes.
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false, gcTime: Infinity }
    }
  });
  queryClient = client;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useQuickTaskBar(null), { wrapper });
}

function fileList(...names: string[]): FileList {
  return names.map(name => new File(['x'], name)) as unknown as FileList;
}

beforeEach(stubFetch);
afterEach(() => {
  cleanup();
  queryClient?.clear();
  queryClient = null;
  globalThis.fetch = originalFetch;
});

describe('useQuickTaskBar staged files', () => {
  it('adds selected files and removes them by id', async () => {
    const { result } = renderQuickTaskBar();
    await waitFor(() => assert.equal(result.current.isLoadingProjects, false));

    act(() => result.current.handleFilesSelected(fileList('a.txt', 'b.txt')));
    assert.deepEqual(
      result.current.stagedFiles.map(staged => staged.file.name),
      ['a.txt', 'b.txt']
    );

    const [first] = result.current.stagedFiles;
    act(() => result.current.handleRemoveFile(first.id));
    assert.deepEqual(
      result.current.stagedFiles.map(staged => staged.file.name),
      ['b.txt']
    );
  });

  it('ignores an empty or missing selection', async () => {
    const { result } = renderQuickTaskBar();
    await waitFor(() => assert.equal(result.current.isLoadingProjects, false));

    act(() => result.current.handleFilesSelected(null));
    act(() => result.current.handleFilesSelected(fileList()));
    assert.equal(result.current.stagedFiles.length, 0);
  });
});

describe('useQuickTaskBar submit errors', () => {
  it('surfaces a failed inbox capture and keeps the objective text', async () => {
    const { result } = renderQuickTaskBar();
    await waitFor(() => assert.equal(result.current.isLoadingProjects, false));
    assert.equal(result.current.selectedProject, null);

    act(() => result.current.setObjective('  Capture this  '));
    assert.equal(result.current.canSubmit, true);

    await act(() => result.current.handleSubmit());

    assert.equal(result.current.submitError, 'Inbox unavailable');
    assert.equal(result.current.isSubmitting, false);
    assert.equal(result.current.objective, '  Capture this  ');
    const inboxPost = requests.find(request => request.method === 'POST');
    assert.deepEqual(inboxPost?.body, { title: 'Capture this', objectives: ['Capture this'] });
  });

  it('refuses to launch without a project', async () => {
    const { result } = renderQuickTaskBar();
    await waitFor(() => assert.equal(result.current.isLoadingProjects, false));

    act(() => result.current.setObjective('Run this'));
    await act(() => result.current.handleSubmit(true));

    assert.equal(result.current.submitError, 'Assign a project before running this task');
    assert.equal(requests.filter(request => request.method === 'POST').length, 0);
  });

  it('does not submit blank objectives', async () => {
    const { result } = renderQuickTaskBar();
    await waitFor(() => assert.equal(result.current.isLoadingProjects, false));

    act(() => result.current.setObjective('   '));
    assert.equal(result.current.canSubmit, false);
    await act(() => result.current.handleSubmit());

    assert.equal(result.current.submitError, null);
    assert.equal(requests.filter(request => request.method === 'POST').length, 0);
  });
});

describe('useQuickTaskBar inbox attachments', () => {
  it('uploads staged files to the new Inbox capture', async () => {
    const uploads: Array<{ url: string; filename: string | null; contentType: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' }
        });
      if (method === 'POST' && url.endsWith('/api/inbox')) {
        return json({
          id: 'item-1',
          title: 'Capture this',
          objectives: ['Capture this'],
          dueDatetime: null,
          priority: null,
          attachmentCount: 0,
          createdAt: '2026-10-26T00:00:00.000Z',
          updatedAt: '2026-10-26T00:00:00.000Z'
        });
      }
      if (method === 'POST' && url.endsWith('/api/inbox/item-1/attachments')) {
        const headers = new Headers(init?.headers);
        uploads.push({
          url,
          filename: headers.get('X-Upload-Filename'),
          contentType: headers.get('Content-Type')
        });
        return json({ id: `att-${uploads.length}` });
      }
      return json({ error: 'unavailable' }, 500);
    }) as typeof fetch;

    const { result } = renderQuickTaskBar();
    await waitFor(() => assert.equal(result.current.isLoadingProjects, false));

    act(() => {
      result.current.setObjective('Capture this');
      result.current.handleFilesSelected([
        new File(['x'], 'design notes.txt', { type: 'text/plain' })
      ] as unknown as FileList);
    });
    await act(() => result.current.handleSubmit());

    assert.equal(result.current.submitError, null);
    assert.equal(result.current.stagedFiles.length, 0);
    await waitFor(() => assert.equal(uploads.length, 1));
    assert.equal(uploads[0]?.filename, 'design%20notes.txt');
    assert.equal(uploads[0]?.contentType, 'text/plain');
  });
});

describe('useQuickTaskBar window sizing', () => {
  function sizedElement(top: number, height: number, tag = 'div'): HTMLElement {
    const el = document.createElement(tag);
    el.getBoundingClientRect = () =>
      ({ top, height, bottom: top + height, left: 0, right: 0, width: 0 }) as DOMRect;
    return el;
  }

  function attach<T>(ref: { current: T | null }, value: T) {
    ref.current = value;
  }

  it('sizes the window from the composer card and the open menu, not the container', async () => {
    const bounds: Array<{ height: number; barOffsetTop: number }> = [];
    const bridge = {
      isDesktop: true,
      quickTask: {
        close: async () => {},
        setHeight: async () => {},
        setBounds: async (args: { height: number; barOffsetTop: number }) => {
          bounds.push(args);
        },
        onShown: () => () => {}
      }
    };
    (window as unknown as { overlord?: unknown }).overlord = bridge;

    try {
      const { result } = renderQuickTaskBar();
      await waitFor(() => assert.equal(result.current.isLoadingProjects, false));

      // The container is pinned to a 900px window; it must not drive the size.
      // The test DOM computes no row gap, so the menu adds only its own height.
      const container = sizedElement(0, 900);
      container.appendChild(document.createElement('textarea'));
      attach(result.current.containerRef, container as HTMLDivElement);
      attach(result.current.primaryRef, sizedElement(0, 130.4) as HTMLDivElement);
      attach(result.current.controlBarRef, sizedElement(86, 32) as HTMLDivElement);

      bounds.length = 0;
      act(() => result.current.autoResize());
      assert.deepEqual(bounds.at(-1), { height: 131, barOffsetTop: 86 });

      attach(result.current.menuContentRef, sizedElement(138, 300) as HTMLDivElement);
      act(() => result.current.autoResize());
      assert.deepEqual(bounds.at(-1), { height: 431, barOffsetTop: 86 });
    } finally {
      delete (window as unknown as { overlord?: unknown }).overlord;
    }
  });
});
