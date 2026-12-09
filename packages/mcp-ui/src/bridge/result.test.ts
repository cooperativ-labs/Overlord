import assert from 'node:assert/strict';
import { test } from 'node:test';

import { classifyWidgetError, errorFromThrown, toolOutcome } from './result.ts';

test('a successful result keeps structured content and text', () => {
  const outcome = toolOutcome({
    content: [{ type: 'text', text: '{"a":1}' }],
    structuredContent: { a: 1 }
  });
  assert.deepEqual(outcome, { ok: true, structuredContent: { a: 1 }, text: '{"a":1}' });
  const noStructured = toolOutcome({ content: [] });
  assert.equal(noStructured.ok && noStructured.structuredContent, null);
});

test('an error result carries the server code and details from toolErrorText', () => {
  const outcome = toolOutcome({
    isError: true,
    content: [
      {
        type: 'text',
        text: 'Run Queue order changed\n{\n  "code": "invalid_run_queue_order",\n  "details": { "currentOrder": ["a", "b"] }\n}'
      }
    ]
  });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.error.code, 'invalid_run_queue_order');
  assert.deepEqual(outcome.error.details, { currentOrder: ['a', 'b'] });
  assert.equal(outcome.error.message, 'Run Queue order changed');
  assert.equal(outcome.error.kind, 'failed');
});

test('failures sort into the board 5 cases', () => {
  assert.equal(classifyWidgetError('401 Unauthorized').kind, 'expired_sign_in');
  assert.equal(
    classifyWidgetError('The access token expired, sign in again').kind,
    'expired_sign_in'
  );
  assert.equal(classifyWidgetError('Token has expired').kind, 'expired_sign_in');
  assert.equal(classifyWidgetError('Forbidden: insufficient permissions').kind, 'forbidden');
  assert.equal(classifyWidgetError('Request timed out').kind, 'unavailable');
  assert.equal(classifyWidgetError('Mission not found').kind, 'failed');
  assert.equal(errorFromThrown(new Error('network error')).kind, 'unavailable');
});
