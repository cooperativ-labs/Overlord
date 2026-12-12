import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

/** AES-256-GCM envelopes bound to an owner and purpose through AAD. */
export class SecretEnvelopeError extends Error {
  constructor() {
    super('The stored secret cannot be decrypted.');
  }
}

/** Decode a 32-byte base64url key from configuration, or null when absent or malformed. */
export function decodeEncryptionKey(encoded: string | undefined): Buffer | null {
  const trimmed = encoded?.trim();
  if (!trimmed) return null;
  const key = Buffer.from(trimmed, 'base64url');
  return key.length === 32 ? key : null;
}

export function sealSecret({
  plaintext,
  key,
  aad
}: {
  plaintext: string;
  key: Buffer;
  aad: string;
}): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${nonce.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

/** Throws `SecretEnvelopeError` for a malformed envelope, wrong key, or wrong binding. */
export function openSecret({
  envelope,
  key,
  aad
}: {
  envelope: string;
  key: Buffer;
  aad: string;
}): string {
  const [version, nonceText, tagText, ciphertextText, ...extra] = envelope.split('.');
  if (version !== 'v1' || !nonceText || !tagText || !ciphertextText || extra.length > 0) {
    throw new SecretEnvelopeError();
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonceText, 'base64url'));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextText, 'base64url')),
      decipher.final()
    ]).toString('utf8');
  } catch {
    throw new SecretEnvelopeError();
  }
}

export interface RingKey {
  id: string;
  key: Buffer;
}

const PLATFORM_KEY_ID_PREFIX = 'platform-';
const RETIRED_KEY_IDS = new Set(['everhour-env', 'github-user-env']);
/** Better Auth's own minimum; a shorter secret is not a credential-grade root. */
const MIN_PLATFORM_SECRET_LENGTH = 32;

export function isPlatformKeyId(id: string): boolean {
  return id.startsWith(PLATFORM_KEY_ID_PREFIX);
}

function isReservedKeyId(id: string): boolean {
  return RETIRED_KEY_IDS.has(id) || isPlatformKeyId(id);
}

/**
 * The platform key: HKDF-SHA256 over the deployment's auth secret with a label no
 * other component uses, so it is independent of every session or token signing
 * key derived from the same secret. The id carries a one-way fingerprint of the
 * derived key, never the key or the secret.
 */
export function platformKeyFromSecret(secret: string | undefined): RingKey | null {
  const trimmed = secret?.trim();
  if (!trimmed || trimmed.length < MIN_PLATFORM_SECRET_LENGTH) return null;
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(trimmed, 'utf8'),
      Buffer.from('overlord:account-connections', 'utf8'),
      Buffer.from('overlord:account-connections:platform-key:v1', 'utf8'),
      32
    )
  );
  const fingerprint = createHash('sha256')
    .update('overlord:account-connections:platform-key-id:v1:')
    .update(key)
    .digest('hex')
    .slice(0, 16);
  return { id: `${PLATFORM_KEY_ID_PREFIX}${fingerprint}`, key };
}

export function explicitConnectionKey(env: NodeJS.ProcessEnv): RingKey | null {
  const key = decodeEncryptionKey(env.ACCOUNT_CONNECTIONS_ENCRYPTION_KEY);
  if (!key) return null;
  const requestedId = env.ACCOUNT_CONNECTIONS_ENCRYPTION_KEY_ID?.trim() || 'k1';
  return { id: isReservedKeyId(requestedId) ? 'k1' : requestedId, key };
}

export interface ConnectionCredentialIdentity {
  id: string | null;
  owner_profile_id: string;
  organization_id: string | null;
  provider: string;
}

export function connectionCredentialAad(row: ConnectionCredentialIdentity): string {
  return `overlord:account-connection:v1:${row.owner_profile_id}:${row.organization_id ?? '-'}:${row.provider}:${row.id}`;
}

export function connectionVerifierAad(
  row: Omit<ConnectionCredentialIdentity, 'provider'>,
  authorizationId: string
): string {
  return `overlord:account-connection-authorization:v1:${row.owner_profile_id}:${row.organization_id ?? '-'}:${row.id}:${authorizationId}`;
}
