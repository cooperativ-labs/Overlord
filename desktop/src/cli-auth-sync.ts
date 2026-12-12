import {
  clearStoredAuthCredentialsIfMatching,
  readStoredAuthCredentials,
  writeStoredAuthCredentials
} from '../../database/src/local-auth-credentials.ts';
import { normalizeBaseUrl } from '../../packages/contract/src/base-url.ts';

import { LOCAL_BACKEND_PROFILE_ID } from './backend-profiles.js';
import { getSessionToken, setSessionToken } from './backend-token-store.js';

/** Mirror a local desktop session bearer into `~/.ovld/auth.json` for the CLI. */
export function syncSessionTokenToCliAuth({
  profileId,
  token,
  backendUrl
}: {
  profileId: string;
  token: string;
  backendUrl: string;
}): void {
  if (profileId !== LOCAL_BACKEND_PROFILE_ID) return;
  const trimmed = token.trim();
  if (!trimmed) {
    clearStoredAuthCredentialsIfMatching(backendUrl);
    return;
  }
  writeStoredAuthCredentials({ type: 'session_bearer', token: trimmed, backendUrl });
}

/** Import a CLI session bearer when the desktop local profile has no stored token. */
export function hydrateLocalDesktopSessionFromCliAuth({
  backendUrl
}: {
  backendUrl: string;
}): void {
  const existing = getSessionToken(LOCAL_BACKEND_PROFILE_ID);
  if (existing) return;
  const imported = readCliSessionTokenForLocalBackend(backendUrl);
  if (!imported) return;
  setSessionToken({ profileId: LOCAL_BACKEND_PROFILE_ID, token: imported });
}

export function readCliSessionTokenForLocalBackend(backendUrl: string): string | null {
  const stored = readStoredAuthCredentials();
  if (!stored || stored.type !== 'session_bearer') return null;
  if (normalizeBaseUrl(stored.backendUrl) !== normalizeBaseUrl(backendUrl)) return null;
  return stored.token.trim() || null;
}
