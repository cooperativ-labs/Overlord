import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { resolveGlobalDataDir } from './local-paths.js';

/**
 * Same rule as `normalizeBaseUrl` in `@overlord/contract`. Inlined so the desktop
 * bundle can import this file without building the contract package.
 */
function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

export type AuthCredentialType = 'session_bearer' | 'user_token';

export type StoredAuthCredentials = {
  type: AuthCredentialType;
  token: string;
  backendUrl: string;
  updatedAt: string;
  /**
   * ISO timestamp when the stored token expires, when known. Minted user tokens
   * report their expiry (default 90 days); pasted `out_` tokens and env-var
   * tokens do not, so this stays `null`/absent.
   */
  expiresAt?: string | null;
};

/** `<global data dir>/auth.json`, shared by the CLI and the desktop shell. */
export function authCredentialsPath(): string {
  return path.join(resolveGlobalDataDir(), 'auth.json');
}

export function readStoredAuthCredentials(): StoredAuthCredentials | null {
  const filePath = authCredentialsPath();
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as StoredAuthCredentials;
    if (typeof raw.token !== 'string' || !raw.token.trim()) return null;
    if (raw.type !== 'session_bearer' && raw.type !== 'user_token') return null;
    if (typeof raw.backendUrl !== 'string' || !raw.backendUrl.trim()) return null;
    // `expiresAt` is optional and best-effort; drop a malformed value rather than
    // rejecting the whole credential, which would needlessly log the user out.
    if (
      raw.expiresAt !== undefined &&
      raw.expiresAt !== null &&
      typeof raw.expiresAt !== 'string'
    ) {
      raw.expiresAt = null;
    }
    return raw;
  } catch {
    return null;
  }
}

/**
 * Write `auth.json` (owner read/write only). Passing `expiresAt: undefined` omits
 * the key (the desktop's long-standing output); `null` or a string writes it (the CLI's).
 */
export function writeStoredAuthCredentials({
  type,
  token,
  backendUrl,
  expiresAt
}: {
  type: AuthCredentialType;
  token: string;
  backendUrl: string;
  expiresAt?: string | null;
}): void {
  const filePath = authCredentialsPath();
  mkdirSync(path.dirname(filePath), { recursive: true });
  const payload: StoredAuthCredentials = {
    type,
    token,
    backendUrl: stripTrailingSlashes(backendUrl),
    updatedAt: new Date().toISOString(),
    ...(expiresAt === undefined ? {} : { expiresAt })
  };
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best effort on platforms that restrict chmod.
  }
}

/** Remove `auth.json` only when it belongs to `backendUrl`. */
export function clearStoredAuthCredentialsIfMatching(backendUrl: string): void {
  const stored = readStoredAuthCredentials();
  if (!stored) return;
  if (stripTrailingSlashes(stored.backendUrl) !== stripTrailingSlashes(backendUrl)) return;
  clearStoredAuthCredentials();
}

export function clearStoredAuthCredentials(): void {
  const filePath = authCredentialsPath();
  if (!existsSync(filePath)) return;
  unlinkSync(filePath);
}
