import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { initialTitleFromInstruction, jsonTextFieldSql } from './util.js';

describe('jsonTextFieldSql', () => {
  it('uses the jsonb text operator on Postgres', () => {
    assert.equal(
      jsonTextFieldSql('me.payload_json', 'agentRequestId', 'postgres'),
      "me.payload_json->>'agentRequestId'"
    );
  });

  it('uses json_extract on SQLite', () => {
    assert.equal(
      jsonTextFieldSql('me.payload_json', 'agentRequestId', 'sqlite'),
      "json_extract(me.payload_json, '$.agentRequestId')"
    );
  });
});

describe('initialTitleFromInstruction', () => {
  it('returns a short first line unchanged', () => {
    assert.equal(
      initialTitleFromInstruction('Add retry logic to API client'),
      'Add retry logic to API client'
    );
  });

  it('uses only the first line of a multi-line instruction', () => {
    assert.equal(
      initialTitleFromInstruction('Fix the build\n\nDetails follow here.'),
      'Fix the build'
    );
  });

  it('trims the first line', () => {
    assert.equal(initialTitleFromInstruction('   Fix the build   \nmore'), 'Fix the build');
  });

  it('keeps an 80-character line and truncates a longer one to 77 characters plus "..."', () => {
    const eighty = 'a'.repeat(80);
    assert.equal(initialTitleFromInstruction(eighty), eighty);
    assert.equal(initialTitleFromInstruction('a'.repeat(81)), `${'a'.repeat(77)}...`);
  });
});
