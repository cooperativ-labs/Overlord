import {
  connectionCredentialAad,
  type ConnectionCredentialIdentity,
  explicitConnectionKey,
  isPlatformKeyId,
  platformKeyFromSecret,
  type RingKey
} from '@overlord/database';

import { openSecret, SecretEnvelopeError } from './crypto.ts';

export {
  connectionCredentialAad,
  isPlatformKeyId,
  platformKeyFromSecret,
  type RingKey
} from '@overlord/database';

export interface KeyRing {
  current: RingKey | null;
  platform: RingKey | null;
}

export function keyRingFromEnv(env: NodeJS.ProcessEnv): KeyRing {
  return {
    current: explicitConnectionKey(env),
    platform: platformKeyFromSecret(env.BETTER_AUTH_SECRET)
  };
}

export function writeKey(ring: KeyRing): RingKey | null {
  return ring.current ?? ring.platform;
}

export function writeKeySource(ring: KeyRing): 'explicit' | 'platform' | null {
  if (ring.current) return 'explicit';
  return ring.platform ? 'platform' : null;
}

export function keyById(ring: KeyRing, id: string): RingKey | null {
  if (ring.current?.id === id) return ring.current;
  if (ring.platform?.id === id) return ring.platform;
  return null;
}

/** Missing configuration preserves the envelope so restoring the key restores access. */
export function missingKeyIsConfiguration(ring: KeyRing, keyId: string): boolean {
  if (isPlatformKeyId(keyId)) return ring.platform === null;
  return ring.current === null;
}

export type OpenedCredential =
  | { kind: 'oauth'; accessToken: string; refreshToken: string | null }
  | { kind: 'api_key'; apiKey: string };

export function openCredential(
  row: ConnectionCredentialIdentity & { credential_ciphertext: string },
  key: Buffer
): OpenedCredential {
  let value: { accessToken?: unknown; refreshToken?: unknown; apiKey?: unknown } | null;
  try {
    value = JSON.parse(
      openSecret({ envelope: row.credential_ciphertext, key, aad: connectionCredentialAad(row) })
    );
  } catch {
    throw new SecretEnvelopeError();
  }
  if (value && typeof value.apiKey === 'string') return { kind: 'api_key', apiKey: value.apiKey };
  if (value && typeof value.accessToken === 'string')
    return {
      kind: 'oauth',
      accessToken: value.accessToken,
      refreshToken: typeof value.refreshToken === 'string' ? value.refreshToken : null
    };
  throw new SecretEnvelopeError();
}

export function credentialPlaintext(credential: OpenedCredential): string {
  return JSON.stringify(
    credential.kind === 'api_key'
      ? { apiKey: credential.apiKey }
      : { accessToken: credential.accessToken, refreshToken: credential.refreshToken }
  );
}
