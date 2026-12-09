import type { ActionItem } from '@overlord/contract/mcp-render';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  answerRefusalText,
  investigateMessage,
  mergeWithOutcomes,
  MESSAGE_LIMIT,
  rereadArgs,
  resolutionReason,
  resolveOutcome,
  restoreOutcome,
  type RowOutcome,
  selectionContext,
  selectionMessage
} from './model.ts';

function item(id: string, over: Partial<ActionItem> = {}): ActionItem {
  return {
    id,
    kind: 'human_action',
    text: `Action ${id}`,
    category: 'deployment',
    blocking: false,
    reason: null,
    command: null,
    verify: null,
    link: null,
    options: null,
    allowsFreeText: null,
    answerable: null,
    notAnswerableReason: null,
    revision: 1,
    project: { id: 'p-1', name: 'Overlord', workspaceId: 'w-1' },
    mission: { id: 'm-1', displayId: 'coo:1469', title: 'MCP Apps', route: '/m', url: null },
    objective: { id: 'o-1', displayId: 'coo:1469.k2pa', key: 'k2pa' },
    reportedAt: '2026-12-09T09:00:00.000Z',
    ...over
  };
}

test('a resolve result is read per row: closed, or skipped with its reason', () => {
  const result = {
    closed: [{ id: 'a', status: 'dismissed', reason: 'No longer needed.' }],
    skipped: [
      { id: 'b', problem: 'superseded', currentStatus: 'superseded', message: '…' },
      { id: 'c', problem: 'not_open' },
      { id: 'd', problem: 'forbidden' },
      { id: 'e', problem: 'not_found' }
    ]
  };
  assert.deepEqual(resolveOutcome(result, 'a'), {
    kind: 'closed',
    status: 'dismissed',
    reason: 'No longer needed.'
  });
  const stale = resolveOutcome(result, 'b');
  assert.equal(stale.kind, 'skipped');
  assert.match((stale as { message: string }).message, /newer delivery/);
  assert.deepEqual(
    ['c', 'd', 'e'].map(id => (resolveOutcome(result, id) as { problem: string }).problem),
    ['not_open', 'forbidden', 'not_found']
  );
  assert.equal(resolveOutcome({}, 'z').kind, 'skipped', 'an unreported row is never shown as done');
});

test('a restore result is read per row', () => {
  const result = {
    restored: [
      { id: 'a', status: 'open', changed: true },
      { id: 'b', status: 'superseded', changed: true }
    ],
    skipped: [{ id: 'c', problem: 'superseded', message: '…' }]
  };
  assert.deepEqual(restoreOutcome(result, 'a'), { kind: 'restored' });
  assert.equal(restoreOutcome(result, 'b').kind, 'restore_skipped');
  assert.match((restoreOutcome(result, 'c') as { message: string }).message, /cannot be reopened/);
});

test('an empty reason still records who decided and where; a typed one is kept', () => {
  assert.match(resolutionReason('done', '  '), /Marked done by the person/);
  assert.match(resolutionReason('dismissed', ''), /Dismissed by the person/);
  assert.equal(resolutionReason('done', ' Applied in prod. '), 'Applied in prod.');
});

test('rows the server no longer lists keep their outcome in place; others drop', () => {
  const blocking = item('blocking', { blocking: true, reportedAt: '2026-12-09T08:00:00.000Z' });
  const closed = item('closed', { reportedAt: '2026-12-09T09:30:00.000Z' });
  const gone = item('gone', { reportedAt: '2026-12-09T09:40:00.000Z' });
  const open = item('open', { reportedAt: '2026-12-09T09:10:00.000Z' });
  const outcomes: Record<string, RowOutcome> = {
    closed: { kind: 'closed', status: 'done', reason: null }
  };
  const merged = mergeWithOutcomes([open, blocking], [blocking, gone, closed, open], outcomes);
  assert.deepEqual(
    merged.map(row => row.id),
    ['blocking', 'closed', 'open']
  );
});

test('selection shares ids and titles only, replacing the last, and never over the limit', () => {
  const none = selectionContext([]);
  assert.deepEqual(none.structuredContent, { selectedActionItems: [] });

  const question = item('q', { kind: 'question', revision: 4, category: null });
  const shared = selectionContext([item('a'), question]);
  assert.match(shared.text, /selected 2 Overlord action items/);
  assert.match(shared.text, /do not resolve or answer anything unless they ask/);
  assert.match(shared.text, /- Action a: Action a \(Overlord · coo:1469 · k2pa\)/);
  assert.deepEqual(shared.structuredContent.selectedActionItems, [
    {
      id: 'a',
      kind: 'human_action',
      text: 'Action a',
      missionDisplayId: 'coo:1469',
      objectiveDisplayId: 'coo:1469.k2pa'
    },
    {
      id: 'q',
      kind: 'question',
      text: 'Action q',
      missionDisplayId: 'coo:1469',
      objectiveDisplayId: 'coo:1469.k2pa',
      revision: 4
    }
  ]);

  const many = Array.from({ length: 200 }, (_, index) =>
    item(`id-${index}`, { text: 'y'.repeat(200) })
  );
  const message = selectionMessage(many);
  assert.ok(message.length <= MESSAGE_LIMIT, `${message.length} characters`);
  assert.match(message, /…and \d+ more selected/);
  assert.match(message, /Do not resolve or answer anything unless I say so\.$/);
  assert.ok(selectionContext(many).text.length <= MESSAGE_LIMIT);

  const long = investigateMessage(item('x', { reason: 'z'.repeat(20_000) }));
  assert.ok(long.length <= MESSAGE_LIMIT);
});

test('answer refusals are explained by code', () => {
  assert.match(answerRefusalText('agent_request_conflict', ''), /changed since it was loaded/);
  assert.match(answerRefusalText('request_not_deliverable', ''), /can no longer receive/);
  assert.equal(answerRefusalText(null, 'Boom'), 'Boom');
});

test('a re-read keeps the scope and filter, by id', () => {
  assert.deepEqual(
    rereadArgs(
      { scope: { kind: 'project', label: 'Overlord', projectId: 'p-1' }, filter: 'blocking' },
      3
    ),
    { projectId: 'p-1', filter: 'blocking', limit: 25 }
  );
  assert.deepEqual(
    rereadArgs(
      {
        scope: {
          kind: 'mission',
          label: 'coo:1469',
          projectId: 'p-1',
          missionId: 'm-1',
          missionDisplayId: 'coo:1469'
        },
        filter: 'all'
      },
      140
    ),
    { missionId: 'm-1', filter: 'all', limit: 100 }
  );
});
