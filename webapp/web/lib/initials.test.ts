import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { initialsFor } from './initials.ts';

describe('initialsFor', () => {
  it('takes the first letters of the first two words, uppercased', () => {
    assert.equal(initialsFor('ada lovelace byron'), 'AL');
  });

  it('handles a single word and extra whitespace', () => {
    assert.equal(initialsFor('  grace  '), 'G');
  });

  it('falls back when the source is empty or missing', () => {
    assert.equal(initialsFor(''), 'OL');
    assert.equal(initialsFor('   '), 'OL');
    assert.equal(initialsFor(undefined), 'OL');
    assert.equal(initialsFor(null, '?'), '?');
  });
});
