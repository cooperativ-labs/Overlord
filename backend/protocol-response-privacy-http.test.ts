import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { listenForTest, type TestServer } from './http/test-app-fixture.ts';

/**
 * `POST /api/protocol/:subcommand` marks the responses that carry coordinator
 * or mailbox state `Cache-Control: private, no-store` (refactor review
 * 2026-12-20, F1). The header is set before dispatch, so these requests may
 * fail validation or authorization; only the header is asserted.
 */

process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-32-chars-min';
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:4327';

const { createIntegrationTestDb } = await import('./test-helpers.ts');
await createIntegrationTestDb('overlord-protocol-response-privacy-http-');
const { createUserToken } = await import('./repository.ts');
const { app } = await import('./app.ts');

const PRIVATE = 'private, no-store';
const STATICALLY_PRIVATE = [
  'open-orchestration',
  'launch-objective',
  'launch-objectives',
  'send-message',
  'inbox',
  'ack',
  'thread'
];

let server: TestServer;
let secret = '';

async function cacheControl(
  subcommand: string,
  flags: Record<string, string | boolean>
): Promise<string | null> {
  const response = await fetch(`${server.baseUrl}/api/protocol/${subcommand}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
    body: JSON.stringify({ flags })
  });
  await response.text();
  return response.headers.get('cache-control');
}

before(async () => {
  secret = (await createUserToken({ label: 'protocol-response-privacy-http' })).secret;
  server = await listenForTest(app);
});

after(async () => {
  await server?.close();
});

describe('protocol response privacy', () => {
  for (const subcommand of STATICALLY_PRIVATE) {
    it(`${subcommand} responses are private`, async () => {
      assert.equal(await cacheControl(subcommand, {}), PRIVATE);
    });
  }

  it('mission-status is private when it carries a coordinator key', async () => {
    assert.equal(
      await cacheControl('mission-status', {
        '--mission-id': 'coo:1',
        '--coordinator-key': 'coord_example'
      }),
      PRIVATE
    );
    assert.equal(
      await cacheControl('mission-status', {
        '--mission-id': 'coo:1',
        '--coordinator-key-file': '/tmp/coordinator-key'
      }),
      PRIVATE
    );
  });

  it('mission-status without a coordinator key is not marked private', async () => {
    assert.equal(await cacheControl('mission-status', { '--mission-id': 'coo:1' }), null);
  });

  it('an ordinary read is not marked private', async () => {
    assert.equal(await cacheControl('mission-card', { '--mission-id': 'coo:1' }), null);
  });
});
