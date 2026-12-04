import type { EntityChangeDto } from '@overlord/contract';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { invalidateRealtimeChanges } from './realtime-invalidation.ts';

type InvalidationCall = readonly unknown[] | 'all';

function change(overrides: Partial<EntityChangeDto> = {}): EntityChangeDto {
  return {
    seq: 1,
    workspaceId: 'workspace-1',
    entityType: 'mission',
    entityId: 'mission-1',
    operation: 'update',
    projectId: 'project-1',
    missionId: 'mission-1',
    objectiveId: null,
    changedFields: [],
    occurredAt: '2026-06-29T00:00:00.000Z',
    ...overrides
  };
}

function fakeClient() {
  const calls: InvalidationCall[] = [];
  return {
    calls,
    client: {
      invalidateQueries(filters?: { queryKey?: readonly unknown[] }) {
        calls.push(filters?.queryKey ?? 'all');
      }
    }
  };
}

test('routes mission branch changes to mission, lists, my missions, branch, and worktrees', () => {
  const { client, calls } = fakeClient();

  const mode = invalidateRealtimeChanges(client, [
    change({ changedFields: ['active_branch', 'branch_override'] })
  ]);

  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [
    ['mission', 'mission-1'],
    ['project', 'project-1', 'missions'],
    ['activity-feed'],
    ['inbox-missions'],
    ['mission', 'mission-1', 'branches'],
    ['worktrees']
  ]);
});

test('deduplicates workflow invalidations across objective, request, and session batches', () => {
  const { client, calls } = fakeClient();

  const mode = invalidateRealtimeChanges(client, [
    change({
      entityType: 'objective',
      entityId: 'objective-1',
      objectiveId: 'objective-1',
      changedFields: ['state']
    }),
    change({
      entityType: 'execution_request',
      entityId: 'request-1',
      objectiveId: 'objective-1',
      changedFields: ['status']
    }),
    change({
      entityType: 'agent_session',
      entityId: 'session-1',
      objectiveId: 'objective-1',
      changedFields: ['delivery_state']
    })
  ]);

  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [
    ['mission', 'mission-1'],
    ['project', 'project-1', 'missions'],
    ['activity-feed'],
    ['inbox-missions'],
    // Capture diagnostics ride on the objective file-change read.
    ['mission', 'mission-1', 'file-changes'],
    // A session ending turns its unsealed draft from open to abandoned.
    ['objective', 'objective-1', 'report-drafts']
  ]);
});

test('routes draft evidence changes only to the objective draft read', () => {
  const { client, calls } = fakeClient();

  const mode = invalidateRealtimeChanges(client, [
    change({
      entityType: 'delivery_report_draft',
      entityId: 'draft-1',
      objectiveId: 'objective-1',
      changedFields: ['revision', 'entries']
    }),
    change({
      entityType: 'delivery_report_draft',
      entityId: 'draft-1',
      objectiveId: 'objective-1',
      changedFields: ['sealed_at', 'sealed_delivery_id']
    })
  ]);

  // Provisional evidence never touches the mission, its summary (badges and
  // seen state), deliveries or lists, and never falls back to a full reload.
  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [['objective', 'objective-1', 'report-drafts']]);
});

test('a draft change without an objective falls back to a full invalidation', () => {
  const { client, calls } = fakeClient();
  const mode = invalidateRealtimeChanges(client, [
    change({ entityType: 'delivery_report_draft', entityId: 'draft-1', objectiveId: null })
  ]);
  assert.equal(mode, 'full');
  assert.ok(calls.length > 0);
});

test('routes mission events, deliveries, attachments, and shared context to scoped queries', () => {
  const { client, calls } = fakeClient();

  const mode = invalidateRealtimeChanges(client, [
    change({
      entityType: 'mission_event',
      entityId: 'event-1',
      changedFields: []
    }),
    change({
      entityType: 'delivery',
      entityId: 'delivery-1',
      changedFields: []
    }),
    change({
      entityType: 'attachment',
      entityId: 'attachment-1',
      objectiveId: 'objective-1',
      changedFields: []
    }),
    change({
      entityType: 'shared_context_entry',
      entityId: 'context-1',
      changedFields: ['key']
    })
  ]);

  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [
    ['mission', 'mission-1', 'events'],
    ['mission', 'mission-1', 'deliveries'],
    ['activity-feed'],
    ['mission', 'mission-1', 'summary'],
    ['objective', 'objective-1', 'attachments'],
    ['mission', 'mission-1', 'context']
  ]);
});

test('routes agent-session changes to the mission panel action-card queries', () => {
  const { client, calls } = fakeClient();

  const mode = invalidateRealtimeChanges(client, [
    change({
      entityType: 'agent_request',
      entityId: 'request-1',
      changedFields: ['status']
    }),
    change({
      entityType: 'agent_session_input',
      entityId: 'input-1',
      changedFields: ['status']
    }),
    // A channel transition releases open requests, so it must invalidate both queries — a card
    // that keeps its buttons after the session is lost is the failure this routing prevents.
    change({
      entityType: 'agent_session_channel',
      entityId: 'channel-1',
      changedFields: ['state']
    })
  ]);

  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [
    ['mission', 'mission-1', 'agent-requests'],
    ['mission', 'mission-1', 'summary'],
    ['mission', 'mission-1', 'agent-session-inputs']
  ]);
});

test('routes durable notification changes to the profile-owned history query', () => {
  const { client, calls } = fakeClient();

  const mode = invalidateRealtimeChanges(client, [
    change({
      entityType: 'notification',
      entityId: 'notification-1',
      changedFields: []
    })
  ]);

  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [['notifications']]);
});

test('routes changed-file evidence to the mission file-change prefix', () => {
  const { client, calls } = fakeClient();

  const mode = invalidateRealtimeChanges(client, [
    change({
      entityType: 'changed_file',
      entityId: 'changed-file-1',
      objectiveId: 'objective-1',
      changedFields: ['source', 'last_observed_at']
    })
  ]);

  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [['mission', 'mission-1', 'file-changes']]);
});

test('routes project status changes only to that project and My Missions', () => {
  const { client, calls } = fakeClient();

  const mode = invalidateRealtimeChanges(client, [
    change({
      entityType: 'project_status',
      entityId: 'status-1',
      changedFields: ['position']
    })
  ]);

  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [
    ['project', 'project-1', 'statuses'],
    ['project', 'project-1', 'missions']
  ]);
});

test('falls back to full invalidation for malformed or unroutable changes', () => {
  for (const changes of [
    { changes: [] },
    [change({ entityType: 'unknown_entity' })],
    [change({ missionId: null })],
    [change({ changedFields: [42] as unknown as string[] })]
  ]) {
    const { client, calls } = fakeClient();
    const mode = invalidateRealtimeChanges(client, changes);
    assert.equal(mode, 'full');
    assert.deepEqual(calls, ['all']);
  }
});

test('routes mission item changes to the mission deliveries and summary', () => {
  const { client, calls } = fakeClient();

  const mode = invalidateRealtimeChanges(client, [
    change({
      entityType: 'mission_item',
      entityId: 'item-1',
      objectiveId: 'objective-1',
      changedFields: ['status']
    })
  ]);

  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [
    ['mission', 'mission-1', 'deliveries'],
    ['mission', 'mission-1', 'summary']
  ]);
});

test('routes mission summary changes to the summary envelope only', () => {
  const { client, calls } = fakeClient();

  const mode = invalidateRealtimeChanges(client, [
    change({
      entityType: 'mission_summary',
      entityId: 'mission-1',
      changedFields: ['requested_generation']
    })
  ]);

  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [['mission', 'mission-1', 'summary']]);
});

test('holds activity-feed invalidations while the feed is loading, then applies one', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls: InvalidationCall[] = [];
  let feedFetching = 1;
  const client = {
    invalidateQueries(filters?: { queryKey?: readonly unknown[] }) {
      calls.push(filters?.queryKey ?? 'all');
    },
    isFetching(filters?: { queryKey?: readonly unknown[] }) {
      return JSON.stringify(filters?.queryKey) === JSON.stringify(['activity-feed'])
        ? feedFetching
        : 0;
    }
  };
  const event = change({ entityType: 'mission_event', entityId: 'event-1' });

  // Two bursts land while the feed's first load is still in flight.
  invalidateRealtimeChanges(client, [event]);
  invalidateRealtimeChanges(client, [event]);
  assert.deepEqual(calls, [
    ['mission', 'mission-1', 'events'],
    ['mission', 'mission-1', 'deliveries'],
    ['mission', 'mission-1', 'events'],
    ['mission', 'mission-1', 'deliveries']
  ]);

  // Still loading: the held invalidation waits again rather than cancelling the load.
  t.mock.timers.tick(500);
  assert.equal(calls.filter(call => JSON.stringify(call) === '["activity-feed"]').length, 0);

  // The load settles: exactly one invalidation picks up everything that arrived.
  feedFetching = 0;
  t.mock.timers.tick(500);
  assert.equal(calls.filter(call => JSON.stringify(call) === '["activity-feed"]').length, 1);
});

test('refreshes mission detail after capture of a private session reference', () => {
  const { client, calls } = fakeClient();
  const mode = invalidateRealtimeChanges(client, [
    change({
      entityType: 'agent_session',
      entityId: 'session-1',
      objectiveId: 'objective-1',
      changedFields: ['conversation_links']
    })
  ]);

  assert.equal(mode, 'targeted');
  assert.deepEqual(calls, [['mission', 'mission-1']]);
});
