import { normalizeBaseUrl } from '@overlord/contract';
import {
  authCredentialsPath,
  type AuthCredentialType,
  clearStoredAuthCredentials,
  readStoredAuthCredentials,
  type StoredAuthCredentials,
  writeStoredAuthCredentials as writeSharedAuthCredentials
} from '@overlord/database';

export {
  authCredentialsPath,
  type AuthCredentialType,
  clearStoredAuthCredentials,
  readStoredAuthCredentials,
  type StoredAuthCredentials
};

/** The CLI always records `expiresAt` (as `null` when unknown). */
export function writeStoredAuthCredentials({
  type,
  token,
  backendUrl,
  expiresAt = null
}: {
  type: AuthCredentialType;
  token: string;
  backendUrl: string;
  expiresAt?: string | null;
}): void {
  writeSharedAuthCredentials({ type, token, backendUrl, expiresAt });
}

/**
 * The one env-var chain a user token may arrive through. `OVERLORD_USER_TOKEN` is canonical;
 * `OVLD_USER_TOKEN` and `USER_TOKEN` are accepted aliases.
 */
export function readEnvUserToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return (
    env.OVERLORD_USER_TOKEN?.trim() ||
    env.OVLD_USER_TOKEN?.trim() ||
    env.USER_TOKEN?.trim() ||
    undefined
  );
}

export type AuthCredentialSource = 'environment' | 'stored' | 'stored_mismatch' | 'none';

export type ResolvedAuthCredential = {
  source: AuthCredentialSource;
  /** Bearer token to send, or null when none applies to this backend. */
  token: string | null;
  /** The stored credential record, when one was read (`stored` / `stored_mismatch`). */
  stored: StoredAuthCredentials | null;
  /** Backend URL the stored credential belongs to, when one was read. */
  storedBackendUrl: string | null;
};

/**
 * The single "env token, else stored token if its backend URL matches" resolver. Only
 * when `backendUrl` is omitted does any stored credential match; an empty URL matches none.
 */
export function resolveAuthCredential({
  backendUrl,
  env = process.env
}: {
  backendUrl?: string;
  env?: NodeJS.ProcessEnv;
} = {}): ResolvedAuthCredential {
  const fromEnv = readEnvUserToken(env);
  if (fromEnv) {
    return { source: 'environment', token: fromEnv, stored: null, storedBackendUrl: null };
  }

  const stored = readStoredAuthCredentials();
  if (!stored) return { source: 'none', token: null, stored: null, storedBackendUrl: null };
  if (
    backendUrl !== undefined &&
    normalizeBaseUrl(stored.backendUrl) !== normalizeBaseUrl(backendUrl)
  ) {
    return { source: 'stored_mismatch', token: null, stored, storedBackendUrl: stored.backendUrl };
  }
  return { source: 'stored', token: stored.token, stored, storedBackendUrl: stored.backendUrl };
}

export function resolveAuthBearerToken(
  options: {
    backendUrl?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): string | undefined {
  return resolveAuthCredential(options).token ?? undefined;
}
