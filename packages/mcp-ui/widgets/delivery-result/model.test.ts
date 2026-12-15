import assert from 'node:assert/strict';
import { test } from 'node:test';

import { deliveryView } from './model.ts';

test('a non-object result has no view', () => {
  assert.equal(deliveryView(null), null);
  assert.equal(deliveryView('x'), null);
});

test('a delivery without a summary withheld for absence reads as outstanding', () => {
  const view = deliveryView({
    deliveryId: 'd1',
    eventId: 'e1',
    operationId: 'op',
    missionSummary: {
      narrativeWritten: false,
      closedItemIds: [],
      warnings: [],
      publication: { id: 'p', available: true, withheldReason: 'absent' }
    },
    instruction: 'Delivered.'
  });
  assert.deepEqual(
    view?.ids.map(id => id.label),
    ['Delivery', 'Operation', 'Event']
  );
  assert.equal(view?.summary?.headline, 'Mission summary not yet published');
  assert.equal(view?.summary?.tone, 'warning');
  assert.match(view?.summary?.detail ?? '', /No mission summary/);
  assert.equal(view?.instruction, 'Delivered.');
});

test('a written summary reports closed items and warnings', () => {
  const view = deliveryView({
    deliveryId: 'd',
    replayed: true,
    missionSummary: { narrativeWritten: true, closedItemIds: ['a', 'b'], warnings: ['w'] },
    reportDraft: { sealed: true, revision: 3, refs: [1, 2] }
  });
  assert.equal(view?.replayed, true);
  assert.equal(view?.summary?.headline, 'Mission summary updated');
  assert.equal(view?.summary?.closedItems, 2);
  assert.equal(view?.summary?.tone, 'warning');
  assert.deepEqual(view?.report, { sealed: true, revision: 3, entries: 2 });
});

test('no summary sent leaves summary null; file paths come from strings or records', () => {
  const view = deliveryView({ deliveryId: 'd', changedFiles: ['a.ts', { path: 'b.ts' }, {}] });
  assert.equal(view?.summary, null);
  assert.deepEqual(view?.changedFiles, ['a.ts', 'b.ts']);
});
