import { createHash } from 'node:crypto';

export { openSecret, sealSecret, SecretEnvelopeError } from '@overlord/database';

/** One-way hash for single-use OAuth `state` lookups; the raw value is never stored. */
export function hashSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
