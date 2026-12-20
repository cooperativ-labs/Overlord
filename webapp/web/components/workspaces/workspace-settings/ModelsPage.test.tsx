import type { AgentCatalogDto, UpdateAgentCatalogBody } from '@overlord/contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { api } from '@/lib/api.ts';

import { ModelsPage } from './ModelsPage.tsx';

const original = { get: api.getAgentCatalog, update: api.updateAgentCatalog };
let client: QueryClient | null = null;

afterEach(() => {
  cleanup();
  client?.clear();
  client = null;
  api.getAgentCatalog = original.get;
  api.updateAgentCatalog = original.update;
});

function agent(key: string, patch: Partial<AgentCatalogDto['agents'][number]> = {}) {
  return {
    key,
    label: key,
    availableByDefault: true,
    models: [
      { id: 'big', displayName: 'Big', reasoningOptions: ['low', 'high'], enabled: true },
      { id: 'plain', displayName: 'Plain', reasoningOptions: [], enabled: true }
    ],
    defaultModel: 'big',
    defaultReasoningEffort: null,
    reasoningLabel: 'Effort',
    ...patch
  };
}

function renderPage(agents: AgentCatalogDto['agents']) {
  const saves: Array<{ body: UpdateAgentCatalogBody; workspaceId: string }> = [];
  api.getAgentCatalog = async () => ({ agents, defaultAgent: 'claude', defaultModel: null });
  api.updateAgentCatalog = async (body, workspaceId) => {
    saves.push({ body, workspaceId });
    return {
      agents: body.agents as AgentCatalogDto['agents'],
      defaultAgent: 'claude',
      defaultModel: null
    };
  };
  client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false, gcTime: Infinity }
    }
  });
  render(
    <QueryClientProvider client={client}>
      <ModelsPage open workspaceId="ws-b" />
    </QueryClientProvider>
  );
  return saves;
}

async function effortTrigger(key: string): Promise<HTMLButtonElement> {
  return waitFor(() => {
    const element = document.querySelector<HTMLButtonElement>(`#${key}-default-effort`);
    assert.ok(element);
    return element;
  });
}

async function choose(trigger: HTMLElement, name: string) {
  fireEvent.click(trigger);
  const option = await screen.findByRole('option', { name });
  fireEvent.pointerDown(option);
  fireEvent.click(option);
}

describe('ModelsPage default effort', () => {
  it('sets and clears the default effort for the edited workspace', async () => {
    const saves = renderPage([agent('claude')]);
    const trigger = await effortTrigger('claude');
    assert.ok(screen.getByText('Default effort'));

    for (const [choice, stored] of [
      ['high', 'high'],
      ['None', null]
    ] as const) {
      await choose(trigger, choice);
      const before = saves.length;
      fireEvent.click(screen.getByRole('button', { name: 'Save agent' }));
      await waitFor(() => assert.equal(saves.length, before + 1));
      assert.equal(saves.at(-1)?.workspaceId, 'ws-b');
      assert.equal(saves.at(-1)?.body.agents[0]?.defaultReasoningEffort, stored);
      await waitFor(() => assert.equal(trigger.disabled, false));
    }
  });

  it('disables the selector without a default model or reasoning options', async () => {
    renderPage([agent('none', { defaultModel: null }), agent('bare', { defaultModel: 'plain' })]);
    assert.equal((await effortTrigger('none')).disabled, true);
    assert.equal((await effortTrigger('bare')).disabled, true);
  });

  it('clears incompatible efforts from every agent in a save', async () => {
    const saves = renderPage([
      agent('claude'),
      agent('stale', { defaultReasoningEffort: 'ultra' }),
      agent('kept', { defaultReasoningEffort: 'low' })
    ]);
    await choose(await effortTrigger('claude'), 'high');
    fireEvent.click(screen.getAllByRole('button', { name: 'Save agent' })[0]!);
    await waitFor(() => assert.equal(saves.length, 1));
    assert.deepEqual(
      saves[0]?.body.agents.map(entry => entry.defaultReasoningEffort),
      ['high', null, 'low']
    );
  });

  it('drops the effort when its level is removed from the default model', async () => {
    const saves = renderPage([agent('claude', { defaultReasoningEffort: 'high' })]);
    await effortTrigger('claude');
    fireEvent.change(screen.getByDisplayValue('low, high'), { target: { value: 'low' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Big for claude' }));
    await waitFor(() => assert.equal(saves.length, 1));
    assert.equal(saves[0]?.body.agents[0]?.defaultReasoningEffort, null);
  });
});
