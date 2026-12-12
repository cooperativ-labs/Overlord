import { githubOAuthConfigFromEnv } from '@overlord/auth';

import {
  type ExternalAccount,
  type OAuthGrant,
  type ProfileConnectionProvider,
  ProviderOAuthError
} from '../../connections/profile.ts';
import { resolveAuthBaseUrl } from '../../http/public-backend-url.ts';

/**
 * The GitHub account-connection provider adapter (contract v153). The shared
 * connections module owns OAuth state, the PKCE verifier, token storage and
 * encryption, the refresh lease, and disconnect; this adapter supplies only GitHub's
 * HTTP behaviour using the Better Auth OAuth App registration.
 */
const GITHUB_SERVER_URL = 'https://github.com';
/** A subpath of the registered `/api/auth/callback/github` login callback. */
export const GITHUB_REPOSITORY_CALLBACK_PATH = '/api/auth/callback/github/repository';
/** The distinct, explicit repository grant; never the login grant. */
const GITHUB_REPOSITORY_SCOPES = ['repo', 'read:org'] as const;

const GITHUB_API = 'https://api.github.com';
const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';

interface GitHubTokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  refresh_token_expires_in?: unknown;
  scope?: unknown;
  error?: unknown;
}

function redirectUri(): string {
  return new URL(GITHUB_REPOSITORY_CALLBACK_PATH, resolveAuthBaseUrl()).toString();
}

function requireClient() {
  const client = githubOAuthConfigFromEnv();
  if (!client) throw new ProviderOAuthError('unavailable');
  return client;
}

function seconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * GitHub's token endpoint reports failures in the body, often with HTTP 200. A refused
 * code or refresh token is `invalid_grant`; anything else is `unavailable`.
 */
async function tokenRequest(body: Record<string, string>): Promise<OAuthGrant> {
  let response: Response;
  try {
    response = await fetch(GITHUB_ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch {
    throw new ProviderOAuthError('unavailable');
  }
  let result: GitHubTokenResponse;
  try {
    result = (await response.json()) as GitHubTokenResponse;
  } catch {
    throw new ProviderOAuthError('unavailable');
  }
  if (result.error === 'bad_verification_code' || result.error === 'bad_refresh_token')
    throw new ProviderOAuthError('invalid_grant');
  if (!response.ok || typeof result.access_token !== 'string' || !result.access_token)
    throw new ProviderOAuthError('unavailable');
  return {
    accessToken: result.access_token,
    refreshToken:
      typeof result.refresh_token === 'string' && result.refresh_token
        ? result.refresh_token
        : null,
    expiresIn: seconds(result.expires_in),
    refreshExpiresIn: seconds(result.refresh_token_expires_in),
    scopes:
      typeof result.scope === 'string'
        ? result.scope
            .split(/[,\s]+/)
            .map(scope => scope.trim())
            .filter(Boolean)
        : []
  };
}

async function describeAccount(accessToken: string): Promise<ExternalAccount & { id: string }> {
  const response = await fetch(`${GITHUB_API}/user`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${accessToken}`,
      'X-GitHub-Api-Version': '2022-11-28'
    }
  });
  if (!response.ok) throw new Error('GitHub account lookup failed');
  const user = (await response.json()) as {
    id?: unknown;
    login?: unknown;
    avatar_url?: unknown;
  };
  const id = typeof user.id === 'number' || typeof user.id === 'string' ? String(user.id) : '';
  const login = typeof user.login === 'string' ? user.login.trim() : '';
  if (!id || !login) throw new Error('GitHub returned incomplete account metadata');
  return {
    id,
    label: login,
    avatarUrl: typeof user.avatar_url === 'string' ? user.avatar_url : null
  };
}

async function revoke(accessToken: string): Promise<void> {
  const client = githubOAuthConfigFromEnv();
  if (!client) return;
  try {
    await fetch(`${GITHUB_API}/applications/${encodeURIComponent(client.clientId)}/token`, {
      method: 'DELETE',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      body: JSON.stringify({ access_token: accessToken })
    });
  } catch {
    // The module has already erased the credential; revocation is best-effort.
  }
}

export function githubConnectionProvider(): ProfileConnectionProvider {
  return {
    provider: 'github',
    label: 'GitHub',
    serverUrl: GITHUB_SERVER_URL,
    credentialKind: 'oauth',
    uniqueExternalAccount: true,
    oauth: {
      callbackPath: GITHUB_REPOSITORY_CALLBACK_PATH,
      requiredScopes: GITHUB_REPOSITORY_SCOPES,
      configured: () => githubOAuthConfigFromEnv() !== null,
      authorizeUrl({ state, codeChallenge }) {
        const url = new URL(GITHUB_AUTHORIZE_URL);
        url.searchParams.set('client_id', requireClient().clientId);
        url.searchParams.set('redirect_uri', redirectUri());
        url.searchParams.set('scope', GITHUB_REPOSITORY_SCOPES.join(' '));
        url.searchParams.set('state', state);
        url.searchParams.set('allow_signup', 'false');
        url.searchParams.set('code_challenge', codeChallenge);
        url.searchParams.set('code_challenge_method', 'S256');
        return url.toString();
      },
      exchangeCode({ code, codeVerifier }) {
        const client = requireClient();
        return tokenRequest({
          client_id: client.clientId,
          client_secret: client.clientSecret,
          code,
          redirect_uri: redirectUri(),
          code_verifier: codeVerifier
        });
      },
      refresh(refreshToken) {
        const client = requireClient();
        return tokenRequest({
          client_id: client.clientId,
          client_secret: client.clientSecret,
          grant_type: 'refresh_token',
          refresh_token: refreshToken
        });
      },
      revoke,
      describeAccount
    }
  };
}
