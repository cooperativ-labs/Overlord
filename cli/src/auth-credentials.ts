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

export function resolveAuthBearerToken({
  backendUrl,
  env = process.env
}: {
  backendUrl?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string | undefined {
  const fromEnv = readEnvUserToken(env);
  if (fromEnv) return fromEnv;

  const stored = readStoredAuthCredentials();
  if (!stored) return undefined;
  if (backendUrl && normalizeBaseUrl(stored.backendUrl) !== normalizeBaseUrl(backendUrl)) {
    return undefined;
  }
  return stored.token;
}
