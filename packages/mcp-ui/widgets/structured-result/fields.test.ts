import assert from 'node:assert/strict';
import { test } from 'node:test';

import { labelFor, LIST_LIMIT, resultFields } from './fields.ts';

test('labels read as words', () => {
  assert.equal(labelFor('missionDisplayId'), 'Mission display id');
  assert.equal(labelFor('open_items'), 'Open items');
});

test('scalars, lists and nested objects become text, list and json fields', () => {
  const fields = resultFields({
    title: 'Payroll export',
    total: 3,
    missions: [
      { title: 'Wage findings', displayId: 'cc:412' },
      { name: 'Second', state: 'complete' },
      'plain'
    ],
    project: { id: 'p1' }
  });
  assert.deepEqual(
    fields.map(field => [field.key, field.kind]),
    [
      ['title', 'text'],
      ['total', 'text'],
      ['missions', 'list'],
      ['project', 'json']
    ]
  );
  const list = fields[2];
  assert.ok(list && list.kind === 'list');
  assert.deepEqual(list.items, [
    { primary: 'Wage findings', secondary: 'cc:412' },
    { primary: 'Second', secondary: 'complete' },
    { primary: 'plain', secondary: null }
  ]);
});

test('long lists say how many rows are not shown instead of dropping them silently', () => {
  const fields = resultFields({ rows: Array.from({ length: LIST_LIMIT + 4 }, (_, i) => `r${i}`) });
  const list = fields[0];
  assert.ok(list && list.kind === 'list');
  assert.equal(list.items.length, LIST_LIMIT);
  assert.equal(list.more, 4);
});

test('an empty or missing result has no fields', () => {
  assert.deepEqual(resultFields(null), []);
  assert.deepEqual(resultFields({}), []);
});
