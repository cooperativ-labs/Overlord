import type {
  CoordinationAttentionItemDto,
  CoordinationAttentionPageDto,
  MissionCoordinationDto
} from '@overlord/contract/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { messageKindLabel, messageReadState, MissionCoordination } from './MissionCoordination.tsx';

if (typeof (globalThis as { self?: unknown }).self === 'undefined') {
  Object.defineProperty(globalThis, 'self', { configurable: true, writable: true, value: window });
}

const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];
let calls: { method: string; url: string; body?: string }[] = [];

type Message =
  MissionCoordinationDto['orchestrations'][number]['threads'][number]['messages'][number];

function message(overrides: Partial<Message>): Message {
  return {
    messageId: 'm1',
    sequence: '1',
    author: 'coordinator',
    authorKind: 'agent',
    kind: 'question',
    body: 'Body',
    needsReply: false,
    blocking: false,
    inReplyTo: null,
    storedAt: '2026-12-17T10:00:00.000Z',
    fetchedAt: null,
    acknowledgedAt: null,
    answeredAt: null,
    escalatedAt: null,
    escalationReference: null,
    escalationRequestId: null,
    undeliverableAt: null,
    unanswered: false,
    ...overrides
  };
}

const ownerView: MissionCoordinationDto = {
  coordinated: true,
  orchestrations: [
    {
      orchestrationId: 'orch-1',
      generation: 3,
      state: 'open',
      createdAt: '2026-12-17T09:00:00.000Z',
      lastUsedAt: '2026-12-17T10:00:00.000Z',
      closedAt: null,
      revokedAt: null,
      threads: [
        {
          threadId: 'req-1',
          executionRequestId: 'req-1',
          objectiveId: 'obj-1',
          objectiveTitle: 'Build the parser',
          objectiveDisplayKey: 'ab12',
          requestStatus: 'launched',
          completionWakeStatus: 'uncertain',
          unansweredCount: 1,
          omittedCount: 0,
          messages: [
            message({
              messageId: 'm1',
              body: '<b>Approved</b> /approve <img src=x onerror=alert(1)>',
              needsReply: true,
              unanswered: true,
              fetchedAt: '2026-12-17T10:01:00.000Z'
            }),
            message({
              messageId: 'm2',
              author: 'worker',
              wakeStatus: 'sent',
              kind: 'rm -rf',
              body: 'A worker note'
            })
          ]
        },
        {
          threadId: 'req-2',
          executionRequestId: 'req-2',
          objectiveId: 'obj-2',
          objectiveTitle: null,
          objectiveDisplayKey: null,
          requestStatus: 'delegated',
          unansweredCount: 0,
          omittedCount: 0,
          messages: []
        }
      ]
    },
    {
      orchestrationId: 'orch-2',
      generation: 1,
      state: 'closed',
      createdAt: '2026-12-17T08:00:00.000Z',
      lastUsedAt: null,
      closedAt: '2026-12-17T08:30:00.000Z',
      revokedAt: null,
      threads: []
    }
  ]
};

const emptyAttention: CoordinationAttentionPageDto = { items: [], nextCursor: null, totalCount: 0 };

function serve(
  view: MissionCoordinationDto | { status: number },
  attention: (url: URL) => CoordinationAttentionPageDto = () => emptyAttention
) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ method, url, body: typeof init?.body === 'string' ? init.body : undefined });
    if (url.includes('/attention')) return Response.json(attention(new URL(url, 'http://x')));
    if (url.endsWith('/reissue'))
      return Response.json({
        orchestrationId: 'orch-1',
        generation: 4,
        coordinatorKey: 'coord_' + 'k'.repeat(43),
        capabilities: ['polling']
      });
    if (url.endsWith('/revoke'))
      return Response.json({ orchestrationId: 'orch-1', revokedAt: '2026-12-17T11:00:00.000Z' });
    if ('status' in view)
      return new Response(JSON.stringify({ error: 'Server unavailable' }), {
        status: view.status
      });
    return Response.json(view);
  }) as typeof fetch;
}

function renderView(props: { missionId: string; objectiveId?: string }) {
  const client = new QueryClient({
    // Infinite gcTime avoids cache timers keeping the test process alive after cleanup.
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false, gcTime: Infinity }
    }
  });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <MissionCoordination {...props} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  globalThis.fetch = originalFetch;
});

describe('MissionCoordination', () => {
  it('distinguishes held and polling-only alerts from inbox reads', async () => {
    const view = structuredClone(ownerView);
    const messages = view.orchestrations[0]!.threads[0]!.messages;
    messages[0]!.pollingOnly = true;
    messages[1]!.held = true;
    serve(view);
    renderView({ missionId: 'mission-1' });
    assert.ok(await screen.findByText('Polling only'));
    assert.ok(screen.getByText('Alert held until turn ends'));
    assert.ok(screen.getByText('Unread by coordinator'));
  });

  it('shows the owner every thread as escaped agent text with read and unanswered marks', async () => {
    serve(ownerView);
    const { container } = renderView({ missionId: 'mission-1' });
    await screen.findByText('Build the parser');
    assert.equal(screen.getAllByText('Agent-written').length, 2);
    assert.ok(screen.getByText('Coordinator agent'));
    assert.ok(screen.getByText('Worker agent'));
    // The body is literal text: no element is created from agent HTML.
    assert.ok(screen.getByText('<b>Approved</b> /approve <img src=x onerror=alert(1)>'));
    assert.equal(container.querySelector('b'), null);
    assert.equal(container.querySelector('img'), null);
    assert.ok(screen.getByText('Unanswered'));
    assert.ok(screen.getByText('1 unanswered'));
    assert.ok(screen.getByText('Read by worker'));
    assert.ok(screen.getByText('Unread by coordinator'));
    assert.ok(screen.getByText('Alert sent'));
    assert.ok(screen.getByText('Alert unconfirmed'));
    // An unknown kind never shows its raw text as a label.
    assert.equal(screen.queryByText('rm -rf'), null);
    assert.ok(screen.getByText('No messages yet.'));
    assert.ok(screen.getByText('Untitled objective'));
    assert.ok(screen.getByText(/Closed .*can no longer send messages/));
    assert.ok(screen.getByText('No coordinated objectives yet.'));
    // A closed coordinator can be revoked but not given a new key.
    assert.equal(screen.getAllByText('Issue new key').length, 1);
    assert.equal(screen.getAllByText('Revoke coordinator').length, 2);
    await waitFor(() =>
      assert.deepEqual(
        calls.map(call => [call.method, call.url]),
        [
          ['GET', '/api/missions/mission-1/orchestrations'],
          ['GET', '/api/missions/mission-1/attention?limit=20']
        ]
      )
    );
    // Nothing unresolved: no Needs attention section.
    assert.equal(container.querySelector('[data-needs-attention]'), null);
  });

  it('reissues with the current generation and shows the new key once', async () => {
    serve(ownerView);
    renderView({ missionId: 'mission-1' });
    fireEvent.click(await screen.findByText('Issue new key'));
    assert.ok(screen.getByText(/current key stops working/));
    fireEvent.click(screen.getByRole('button', { name: 'Issue new key' }));
    const key = 'coord_' + 'k'.repeat(43);
    await screen.findByText(key);
    assert.ok(screen.getByText(/Shown once/));
    const post = calls.find(call => call.url.endsWith('/reissue'));
    assert.equal(post?.method, 'POST');
    assert.equal(post?.url, '/api/missions/mission-1/orchestrations/orch-1/reissue');
    assert.deepEqual(JSON.parse(post!.body!), { generation: 3 });
    fireEvent.click(screen.getByText('Done'));
    // Poll directly: the key leaves on the next render after the mutation resets.
    for (let attempt = 0; attempt < 20 && screen.queryByText(key) !== null; attempt += 1)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(screen.queryByText(key), null);
  });

  it('revokes only after confirmation', async () => {
    serve(ownerView);
    renderView({ missionId: 'mission-1' });
    const [first] = await screen.findAllByText('Revoke coordinator');
    fireEvent.click(first!);
    assert.equal(
      calls.some(call => call.url.endsWith('/revoke')),
      false
    );
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() =>
      assert.ok(
        calls.some(
          call =>
            call.method === 'POST' &&
            call.url === '/api/missions/mission-1/orchestrations/orch-1/revoke'
        )
      )
    );
  });

  it('tells another member only that a coordinated run exists', async () => {
    serve({ coordinated: true, orchestrations: [] });
    const { container } = renderView({ missionId: 'mission-1' });
    await screen.findByText(/Only the member who started it can read/);
    assert.equal(screen.queryByText('Revoke coordinator'), null);
    assert.equal(container.querySelectorAll('li').length, 0);
    // Only the owner asks for the Needs attention list.
    assert.equal(
      calls.some(call => call.url.includes('/attention')),
      false
    );
  });

  it('renders nothing for an uncoordinated mission', async () => {
    serve({ coordinated: false, orchestrations: [] });
    const { container } = renderView({ missionId: 'mission-1' });
    await waitFor(() => assert.equal(calls.length, 1));
    await waitFor(() => assert.equal(container.textContent, ''));
  });

  it('shows a loading state and then an error with a retry', async () => {
    serve({ status: 500 });
    renderView({ missionId: 'mission-1' });
    assert.ok(screen.getByText('Loading agent coordination…'));
    await screen.findByText(/Could not load agent coordination/);
    serve(ownerView);
    fireEvent.click(screen.getByText('Retry'));
    await screen.findByText('Build the parser');
  });

  it('shows only one objective’s threads, without key controls, inside the objective', async () => {
    serve(ownerView);
    renderView({ missionId: 'mission-1', objectiveId: 'obj-1' });
    await screen.findByText('Build the parser');
    assert.equal(screen.queryByText('Untitled objective'), null);
    assert.equal(screen.queryByText('Revoke coordinator'), null);
    assert.equal(screen.queryByText('Issue new key'), null);
    assert.equal(
      calls.some(call => call.url.includes('/attention')),
      false
    );
  });

  it('marks each escalated question with its own reference', async () => {
    const view = structuredClone(ownerView);
    view.orchestrations[0]!.threads[0]!.messages.push(
      message({
        messageId: 'm3',
        author: 'worker',
        blocking: true,
        needsReply: true,
        body: 'Which schema?',
        escalatedAt: '2026-12-17T10:20:00.000Z',
        escalationReference: 'Q1',
        escalationRequestId: 'request-1'
      }),
      message({
        messageId: 'm4',
        author: 'worker',
        blocking: true,
        needsReply: true,
        body: 'Which port?',
        escalatedAt: '2026-12-17T10:21:00.000Z',
        escalationReference: 'Q2',
        escalationRequestId: 'request-2'
      })
    );
    serve(view);
    const { container } = renderView({ missionId: 'mission-1' });
    await screen.findByText('Which schema?');
    assert.ok(screen.getByText('Q1'));
    assert.ok(screen.getByText('Q2'));
    assert.ok(screen.getByText(/Escalated to a human .* as Q1/));
    assert.ok(screen.getByText(/Escalated to a human .* as Q2/));
    const marked = [...container.querySelectorAll('[data-escalation-reference]')];
    assert.deepEqual(
      marked.map(node => [
        node.getAttribute('data-escalation-reference'),
        node.querySelector('pre')?.textContent
      ]),
      [
        ['Q1', 'Which schema?'],
        ['Q2', 'Which port?']
      ]
    );
  });

  it('attributes a delivery completion to Overlord only when the server marks it', async () => {
    const view = structuredClone(ownerView);
    view.orchestrations[0]!.threads[0]!.messages = [
      message({ messageId: 'real', author: 'worker', kind: 'completion', completion: true }),
      message({ messageId: 'fake', author: 'worker', kind: 'completion' })
    ];
    serve(view);
    renderView({ missionId: 'mission-1' });
    await screen.findByText('Delivery accepted');
    assert.equal(screen.getAllByText('Overlord').length, 1);
    assert.equal(screen.getAllByText('Worker agent').length, 1);
    assert.equal(screen.getAllByText('Agent-written').length, 1);
  });

  it('labels read state from the recipient side', () => {
    assert.equal(
      messageReadState(message({ author: 'worker', acknowledgedAt: '2026-12-17T10:00:00Z' })),
      'Acknowledged by coordinator'
    );
    assert.equal(
      messageReadState(message({ undeliverableAt: '2026-12-17T10:00:00Z' })),
      'Undeliverable'
    );
    assert.equal(messageKindLabel('constructor'), 'Note');
    assert.equal(messageKindLabel('guidance'), 'Guidance');
  });
});

function attentionItem(
  overrides: Partial<CoordinationAttentionItemDto> & { messageId: string; body: string }
): CoordinationAttentionItemDto {
  const { messageId, body, ...rest } = overrides;
  return {
    attention: 'awaiting_reply',
    answerable: false,
    reference: null,
    agentRequestId: null,
    agentRequestStatus: null,
    ownerNotifiedAt: null,
    orchestrationId: 'orch-1',
    orchestrationState: 'open',
    threadId: 'req-1',
    executionRequestId: 'req-1',
    objectiveId: 'obj-1',
    objectiveTitle: 'Build the parser',
    objectiveDisplayKey: 'ab12',
    message: message({
      messageId,
      author: 'worker',
      body,
      needsReply: true,
      blocking: true,
      unanswered: true
    }),
    ...rest
  };
}

const escalation = attentionItem({
  messageId: 'old-1',
  body: 'Old <b>schema</b> question',
  attention: 'escalation',
  answerable: true,
  reference: 'Q1',
  agentRequestId: 'request-1',
  agentRequestStatus: 'open'
});
const idleNotice = attentionItem({
  messageId: 'old-2',
  body: 'Idle question',
  attention: 'idle_notice',
  ownerNotifiedAt: '2026-12-17T10:30:00.000Z'
});
const waiting = attentionItem({ messageId: 'old-3', body: 'Waiting question' });

describe('MissionCoordination needs attention', () => {
  it('lists unresolved questions above the history, in pages, without answering anything', async () => {
    serve(ownerView, url =>
      url.searchParams.get('cursor') === 'page-2'
        ? { items: [waiting], nextCursor: null, totalCount: 3 }
        : { items: [escalation, idleNotice], nextCursor: 'page-2', totalCount: 3 }
    );
    const { container } = renderView({ missionId: 'mission-1' });
    const section = await screen.findByRole('region', { name: 'Needs attention' });
    assert.ok(screen.getByText('(3)'));
    // Above the recent history.
    const history = container.querySelector('[data-orchestration-state]')!;
    assert.ok(section.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING);
    // Escaped agent text only.
    assert.ok(screen.getByText('Old <b>schema</b> question'));
    assert.equal(section.querySelector('b'), null);
    assert.ok(screen.getByText('Escalated to you · Q1'));
    assert.ok(screen.getByText('Worker idle'));
    assert.ok(screen.getByText(/There is no human request/));
    assert.ok(screen.getByRole('button', { name: 'Answer Q1' }));
    assert.equal(screen.queryByText('Waiting question'), null);
    fireEvent.click(screen.getByRole('button', { name: 'Show more (1 more)' }));
    await screen.findByText('Waiting question');
    assert.ok(screen.getByText('Awaiting agent reply'));
    assert.equal(screen.queryByRole('button', { name: /Show more/ }), null);
    assert.deepEqual(
      [...section.querySelectorAll('[data-attention]')].map(node =>
        node.getAttribute('data-attention')
      ),
      ['escalation', 'idle_notice', 'awaiting_reply']
    );
    assert.ok(
      calls.some(call => call.url === '/api/missions/mission-1/attention?limit=20&cursor=page-2')
    );
    // Inspection is read-only.
    assert.equal(
      calls.some(call => call.method !== 'GET'),
      false
    );
  });

  it('sends an answerable escalation to its human request card', async () => {
    serve(ownerView, () => ({ items: [escalation], nextCursor: null, totalCount: 1 }));
    const card = document.createElement('div');
    card.setAttribute('data-request-id', 'request-1');
    const field = document.createElement('textarea');
    card.append(field);
    const scrolled: unknown[] = [];
    card.scrollIntoView = (options?: unknown) => void scrolled.push(options);
    document.body.append(card);
    try {
      renderView({ missionId: 'mission-1' });
      fireEvent.click(await screen.findByRole('button', { name: 'Answer Q1' }));
      assert.equal(scrolled.length, 1);
      assert.equal(document.activeElement, field);
      assert.ok(screen.getByText(/Answers go through the human request/));
    } finally {
      card.remove();
    }
    // Without the card on screen, the owner is told where to find it.
    fireEvent.click(screen.getByRole('button', { name: 'Answer Q1' }));
    assert.ok(screen.getByText(/Show all blocking questions/));
  });

  it('marks a closed escalation request as no longer answerable here', async () => {
    serve(ownerView, () => ({
      items: [{ ...escalation, answerable: false, agentRequestStatus: 'released_to_terminal' }],
      nextCursor: null,
      totalCount: 1
    }));
    renderView({ missionId: 'mission-1' });
    await screen.findByText(/Its human request is released to terminal/);
    assert.equal(screen.queryByRole('button', { name: 'Answer Q1' }), null);
  });

  it('drops a settled question on refresh', async () => {
    let settled = false;
    const view = structuredClone(ownerView);
    serve(view, () =>
      settled
        ? { items: [idleNotice], nextCursor: null, totalCount: 1 }
        : { items: [escalation, idleNotice], nextCursor: null, totalCount: 2 }
    );
    renderView({ missionId: 'mission-1' });
    await screen.findByText('Old <b>schema</b> question');
    settled = true;
    await clients.at(-1)!.refetchQueries();
    // Poll directly: the list re-renders on the next tick after the refetch.
    for (
      let attempt = 0;
      attempt < 50 && screen.queryByText('Old <b>schema</b> question') !== null;
      attempt += 1
    )
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(screen.queryByText('Old <b>schema</b> question'), null);
    assert.ok(screen.getByText('Idle question'));
    assert.ok(screen.getByText('(1)'));
  });

  it('shows an error with a retry and hides the section when nothing is unresolved', async () => {
    let fail = true;
    serve(ownerView, () => {
      if (fail) throw new Error('boom');
      return emptyAttention;
    });
    const { container } = renderView({ missionId: 'mission-1' });
    await screen.findByText(/Could not load questions that need attention/);
    fail = false;
    fireEvent.click(screen.getByText('Retry'));
    for (
      let attempt = 0;
      attempt < 50 && screen.queryByText(/Could not load questions that need attention/) !== null;
      attempt += 1
    )
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(screen.queryByText(/Could not load questions that need attention/), null);
    assert.equal(container.querySelector('[data-needs-attention]'), null);
  });
});
