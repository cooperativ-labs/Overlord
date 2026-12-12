import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ApiRequestError } from './api/request.ts';
import { errorMessage } from './error-message.ts';

describe('errorMessage', () => {
  it('returns an Error message', () => {
    assert.equal(errorMessage(new Error('boom'), 'fallback'), 'boom');
  });

  it('returns the folded message of an ApiRequestError', () => {
    const error = new ApiRequestError('Bad — detail', 400, 'bad', 'detail');
    assert.equal(errorMessage(error, 'fallback'), 'Bad — detail');
  });

  it('uses the fallback for non-Errors and empty messages', () => {
    assert.equal(errorMessage('text', 'fallback'), 'fallback');
    assert.equal(errorMessage(null, 'fallback'), 'fallback');
    assert.equal(errorMessage(new Error(''), 'fallback'), 'fallback');
  });

  it('stringifies a non-Error without a fallback', () => {
    assert.equal(errorMessage('text'), 'text');
    assert.equal(errorMessage(undefined), 'undefined');
    assert.equal(errorMessage(new Error('boom')), 'boom');
  });
});
