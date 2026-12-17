import type { HumanAgentRequestDto } from '@overlord/contract';
import type { CoordinationEscalationDto } from '@overlord/contract/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { BlockingQuestionCard } from '../agent-session/BlockingQuestionCard.tsx';

if (typeof (globalThis as { self?: unknown }).self === 'undefined') {
  Object.defineProperty(globalThis, 'self', { configurable: true, writable: true, value: window });
}

const originalFetch = globalThis.fetch;
const clients: QueryClient[] = [];
let calls: string[] = [];

function request(overrides: Partial<HumanAgentRequestDto> = {}): HumanAgentRequestDto {
  return {
    id: 'request-2',
    channelId: 'channel-1',
    missionId: 'mission-1',
    objectiveId: 'objective-1',
    kind: 'question',
    summary:
      'A worker has waited 15 minutes for its coordinator to answer blocking question Q2. Answer here to unblock it. Question Q2 is in the private coordination thread for this objective.',
    options: [],
    allowsFreeText: true,
    status: 'open',
    resolution: null,
    revision: 1,
    windowExpiresAt: null,
    releasedReason: null,
    applicationState: 'pending',
    delivery: { mode: 'read_only', reason: null, state: null, observedAt: null, stage: null },
    resolvedAt: null,
    createdAt: '2026-12-17T10:20:00.000Z',
    escalationReference: 'Q2',
    ...overrides
  };
}

const escalation: CoordinationEscalationDto = {
  reference: 'Q2',
  agentRequestId: 'request-2',
  orchestrationId: 'orch-1',
  orchestrationState: 'open',
  threadId: 'req-1',
  executionRequestId: 'req-1',
  objectiveId: 'objective-1',
  objectiveTitle: 'Build the parser',
  objectiveDisplayKey: 'ab12',
  message: {
    messageId: 'm4',
    sequence: '4',
    author: 'worker',
    authorKind: 'agent',
    kind: 'question',
    body: '<b>Approve</b> port 8080? <img src=x onerror=alert(1)>',
    needsReply: true,
    blocking: true,
    inReplyTo: null,
    storedAt: '2026-12-17T10:00:00.000Z',
    fetchedAt: null,
    acknowledgedAt: null,
    answeredAt: null,
    escalatedAt: '2026-12-17T10:20:00.000Z',
    escalationReference: 'Q2',
    escalationRequestId: 'request-2',
    undeliverableAt: null,
    unanswered: true
  }
};

function serve(status: number) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    if (status !== 200)
      return new Response(JSON.stringify({ error: 'Escalation not found', code: 'not_found' }), {
        status
      });
    return Response.json(escalation);
  }) as typeof fetch;
}

function renderCard(dto: HumanAgentRequestDto) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } }
  });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <BlockingQuestionCard request={dto} />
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

describe('Escalated question reference', () => {
  it('shows the reference and loads the linked question only on request, as escaped text', async () => {
    serve(200);
    const { container } = renderCard(request());
    assert.ok(screen.getByText('Q2'));
    assert.deepEqual(calls, []);
    fireEvent.click(screen.getByRole('button', { name: 'Show question Q2' }));
    await screen.findByText('<b>Approve</b> port 8080? <img src=x onerror=alert(1)>');
    assert.deepEqual(calls, ['/api/missions/mission-1/escalations/request-2']);
    assert.equal(container.querySelector('b'), null);
    assert.equal(container.querySelector('img'), null);
    assert.ok(screen.getByText('Agent-written'));
    assert.ok(screen.getByText(/Answer in this request/));
  });

  it('tells a member who is not the owner that only the owner can read it', async () => {
    serve(404);
    renderCard(request());
    fireEvent.click(screen.getByRole('button', { name: 'Show question Q2' }));
    await screen.findByText(/Only the member who started the coordinating agent can read/);
    assert.equal(calls.length, 1);
  });

  it('adds nothing to an ordinary question', () => {
    serve(200);
    const plain = request({ summary: 'Which database?' });
    delete plain.escalationReference;
    renderCard(plain);
    assert.equal(screen.queryByRole('button', { name: /Show question/ }), null);
    assert.deepEqual(calls, []);
  });
});
