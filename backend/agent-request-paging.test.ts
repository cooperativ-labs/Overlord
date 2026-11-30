import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  decodeAgentRequestCursor,
  encodeAgentRequestCursor,
  parseAgentRequestPageQuery,
  timestampIso
} from './agent-request-paging.ts';

const scope = { missionId: 'mission-1', objectiveId: null, status: 'open' as const };
const cursor = {
  v: 1 as const,
  m: 'mission-1',
  o: null,
  s: 'open' as const,
  t: '2026-11-29T10:00:00.123456Z',
  i: 'request-1'
};

describe('agent request paging', () => {
  it('round-trips a cursor for the scope it was issued for', () => {
    assert.deepEqual(decodeAgentRequestCursor(encodeAgentRequestCursor(cursor), scope), cursor);
  });

  it('rejects a cursor issued for another mission, objective or status', () => {
    const raw = encodeAgentRequestCursor(cursor);
    assert.throws(() => decodeAgentRequestCursor(raw, { ...scope, missionId: 'other' }));
    assert.throws(() => decodeAgentRequestCursor(raw, { ...scope, objectiveId: 'o-1' }));
    assert.throws(() => decodeAgentRequestCursor(raw, { ...scope, status: null }));
  });

  it('rejects malformed cursors', () => {
    assert.throws(() => decodeAgentRequestCursor('not base64!', scope));
    assert.throws(() =>
      decodeAgentRequestCursor(Buffer.from('{"v":2}').toString('base64url'), scope)
    );
    assert.throws(() =>
      decodeAgentRequestCursor(
        encodeAgentRequestCursor({ ...cursor, t: '2026-11-29 10:00:00' }),
        scope
      )
    );
  });

  it('parses paging parameters and treats none as the legacy read', () => {
    assert.equal(parseAgentRequestPageQuery({ status: null, limit: null, cursor: null }), null);
    assert.deepEqual(parseAgentRequestPageQuery({ status: 'open', limit: '5', cursor: null }), {
      status: 'open',
      limit: 5,
      cursor: null
    });
    assert.throws(() =>
      parseAgentRequestPageQuery({ status: 'resolved', limit: null, cursor: null })
    );
    assert.throws(() => parseAgentRequestPageQuery({ status: null, limit: '201', cursor: null }));
    assert.throws(() => parseAgentRequestPageQuery({ status: null, limit: '0', cursor: null }));
    assert.throws(() => parseAgentRequestPageQuery({ status: null, limit: null, cursor: '' }));
  });

  it('normalises timestamps to ISO-8601 UTC', () => {
    assert.equal(timestampIso(new Date('2026-11-29T10:00:00.000Z')), '2026-11-29T10:00:00.000Z');
    assert.equal(timestampIso('2026-11-29T10:00:00.123456Z'), '2026-11-29T10:00:00.123456Z');
  });
});
