import { createHash } from 'node:crypto';

/** Hex-encoded SHA-256 of a string (UTF-8) or buffer. */
export function sha256Hex(contents: Buffer | string): string {
  return createHash('sha256').update(contents).digest('hex');
}
