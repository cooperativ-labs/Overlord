import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { it } from 'node:test';

import { keyById, keyRingFromEnv, missingKeyIsConfiguration, writeKey } from './keyring.ts';

it('prefers the explicit key and keeps platform envelopes readable', () => {
  const secret = randomBytes(32).toString('base64url');
  const platformOnly = keyRingFromEnv({ BETTER_AUTH_SECRET: secret });
  const both = keyRingFromEnv({
    BETTER_AUTH_SECRET: secret,
    ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: randomBytes(32).toString('base64url')
  });
  assert.ok(platformOnly.platform);
  assert.equal(writeKey(platformOnly), platformOnly.platform);
  assert.equal(writeKey(both), both.current);
  assert.deepEqual(keyById(both, platformOnly.platform.id), platformOnly.platform);
});

it('distinguishes missing from rotated explicit and platform keys', () => {
  const empty = keyRingFromEnv({});
  assert.equal(missingKeyIsConfiguration(empty, 'old-explicit'), true);
  assert.equal(missingKeyIsConfiguration(empty, 'platform-old'), true);
  const configured = keyRingFromEnv({
    BETTER_AUTH_SECRET: randomBytes(32).toString('base64url'),
    ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: randomBytes(32).toString('base64url')
  });
  assert.equal(missingKeyIsConfiguration(configured, 'old-explicit'), false);
  assert.equal(missingKeyIsConfiguration(configured, 'platform-old'), false);
});
