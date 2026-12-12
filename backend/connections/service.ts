import {
  type AccountConnectionCredentialFormat,
  type AccountConnectionCredentialKind,
  type AccountConnectionDto,
  type AccountConnectionListResponse,
  type AccountConnectionProvider,
  type AccountConnectionState,
  type StartAccountConnectionResponse
} from '@overlord/contract';
import type { DatabaseClient } from '@overlord/database';
import type { Selectable } from 'kysely';

import type { AccountConnections as AccountConnectionsTable } from '../../packages/core/types/db.ts';

import type { ConnectionsConfig } from './config.ts';
import {
  eraseCredential,
  requireReauthorization,
  storeConnectionGrant
} from './credential-rows.ts';
import { ConnectionError } from './errors.ts';
import { openSecret, sealSecret, SecretEnvelopeError } from './crypto.ts';
import { connectionCredentialAad, keyById, type RingKey } from './keyring.ts';
import { type KnowledgebaseOAuth, OAuthError, type TokenSet } from './oauth.ts';
import {
  beginConnectionOAuth,
  completeConnectionOAuth,
  type ConnectionCallbackOutcome
} from './oauth-flow.ts';

/**
 * The account-connections module (contract v152): the only writer of
 * `account_connections` and the only reader of credentials. This class serves the
 * organization-scoped providers (Knowledgebase); `ProfileConnections`
 * (`profile.ts`, v153) serves profile-scoped ones over the same table. Every
 * public method is scoped to the caller's profile and organization and answers
 * `not_found` for anything else. Credentials, PKCE verifiers, codes, and OAuth state never
 * leave this module except sealed or hashed.
 */
export type ConnectionRow = Omit<Selectable<AccountConnectionsTable>, 'credential_format'> & {
  credential_format: AccountConnectionCredentialFormat;
};

export interface ConnectionOwner {
  profileId: string;
  organizationId: string;
}

interface Credentials {
  accessToken: string;
  refreshToken: string | null;
}

export { ConnectionAccessError } from './credential-rows.ts';
/** The organization callback reads only the status and where to return. */
export type CallbackOutcome = Pick<ConnectionCallbackOutcome, 'status' | 'returnTo'>;

export interface AccountConnectionsOptions {
  config: ConnectionsConfig;
  oauth: KnowledgebaseOAuth | null;
  /** Reads the provider workspaces a fresh grant can see (outbound MCP `list_workspaces`). */
  listWorkspaces?: (accessToken: string) => Promise<string[] | null>;
  now?: () => number;
}

const credentialAad = connectionCredentialAad;

function stringArray(json: string): string[] {
  let value: unknown = [];
  try {
    value = JSON.parse(json);
  } catch {
    value = [];
  }
  return Array.isArray(value) ? value.filter((w): w is string => typeof w === 'string') : [];
}

/** Non-secret projection of any connection row; the credential columns are never read here. */
export function connectionDto(row: ConnectionRow): AccountConnectionDto {
  const hasAccount =
    row.external_account_id !== null ||
    row.external_account_label !== null ||
    row.external_account_avatar_url !== null;
  return {
    id: row.id!,
    provider: row.provider as AccountConnectionProvider,
    organizationId: row.organization_id,
    scope: row.organization_id === null ? 'profile' : 'organization',
    credentialKind: row.credential_kind as AccountConnectionCredentialKind,
    account: hasAccount
      ? {
          id: row.external_account_id,
          label: row.external_account_label,
          avatarUrl: row.external_account_avatar_url
        }
      : null,
    scopes: stringArray(row.granted_scopes_json),
    lastValidatedAt: row.last_validated_at,
    serverUrl: row.server_url,
    state: row.state as AccountConnectionState,
    authorizedWorkspaces: stringArray(row.authorized_workspaces_json),
    lastErrorCode: row.last_error_code,
    connectedAt: row.connected_at,
    updatedAt: row.updated_at,
    revision: row.revision
  };
}

export class AccountConnections {
  constructor(
    readonly db: DatabaseClient,
    private readonly options: AccountConnectionsOptions
  ) {}

  private now() {
    return this.options.now?.() ?? Date.now();
  }
  private timestamp(offsetMs = 0) {
    return new Date(this.now() + offsetMs).toISOString();
  }
  private ready() {
    const { knowledgebase, encryption } = this.options.config;
    if (!knowledgebase || !encryption || !this.options.oauth)
      throw new ConnectionError('provider_not_ready');
    return { knowledgebase, encryption, oauth: this.options.oauth };
  }
  private async access(owner: ConnectionOwner) {
    const member = await this.db.get(
      `SELECT wu.id
       FROM workspace_users wu
       JOIN workspaces w ON w.id = wu.workspace_id
       JOIN organizations o ON o.id = w.organization_id
       WHERE wu.profile_id = ? AND w.organization_id = ?
         AND wu.status = 'active' AND wu.deleted_at IS NULL
         AND w.deleted_at IS NULL AND o.deleted_at IS NULL
       LIMIT 1`,
      [owner.profileId, owner.organizationId]
    );
    if (!member) throw new ConnectionError('not_found');
  }

  /** The caller's row, or null. Never returns another owner's or organization's row. */
  async row(owner: ConnectionOwner, id: string): Promise<ConnectionRow | null> {
    return (
      (await this.db.get<ConnectionRow>(
        'SELECT * FROM account_connections WHERE id = ? AND owner_profile_id = ? AND organization_id = ?',
        [id, owner.profileId, owner.organizationId]
      )) ?? null
    );
  }

  /** Live (not disconnected) connections the caller owns in the organization. */
  private async liveRows(owner: ConnectionOwner): Promise<ConnectionRow[]> {
    return this.db.all<ConnectionRow>(
      `SELECT * FROM account_connections WHERE owner_profile_id = ? AND organization_id = ? AND state <> 'disconnected' ORDER BY created_at, id`,
      [owner.profileId, owner.organizationId]
    );
  }

  async list(owner: ConnectionOwner): Promise<AccountConnectionListResponse> {
    await this.access(owner);
    const items: AccountConnectionDto[] = [];
    for (const row of await this.liveRows(owner)) {
      // Readiness without a network call: a grant that can no longer be refreshed is not ready.
      const now = this.timestamp();
      if (
        row.state === 'connected' &&
        row.access_expires_at !== null &&
        row.access_expires_at <= now &&
        row.refresh_expires_at !== null &&
        row.refresh_expires_at <= now
      ) {
        await requireReauthorization(this.db, row.id!, 'grant_expired', now);
        const fresh = await this.row(owner, row.id!);
        if (fresh) items.push(connectionDto(fresh));
        continue;
      }
      items.push(connectionDto(row));
    }
    return { items };
  }

  async start(owner: ConnectionOwner, body: unknown): Promise<StartAccountConnectionResponse> {
    const input = body as { provider?: unknown; returnTo?: unknown } | null;
    if (
      !input ||
      input.provider !== 'knowledgebase' ||
      (input.returnTo !== 'mobile' && input.returnTo !== 'web')
    )
      throw new ConnectionError('invalid_request');
    const returnTo = input.returnTo;
    const { knowledgebase, encryption, oauth } = this.ready();
    await this.access(owner);
    return beginConnectionOAuth(this.db, {
      timestamp: offset => this.timestamp(offset),
      key: encryption.key,
      returnTo,
      authorizeUrl: async (state, challenge) => {
        try {
          return await oauth.authorizeUrl(state, challenge);
        } catch {
          throw new ConnectionError('provider_not_ready');
        }
      },
      findLiveRow: tx =>
        tx.get<ConnectionRow>(
          `SELECT * FROM account_connections WHERE owner_profile_id = ? AND organization_id = ? AND provider = ? AND server_url = ? AND state <> 'disconnected'`,
          [owner.profileId, owner.organizationId, 'knowledgebase', knowledgebase.mcpUrl]
        ),
      insertPendingRow: (tx, id, now) =>
        tx.run(
          `INSERT INTO account_connections (id, owner_profile_id, organization_id, provider, server_url, state, created_at, updated_at) VALUES (?, ?, ?, 'knowledgebase', ?, 'pending', ?, ?)`,
          [id, owner.profileId, owner.organizationId, knowledgebase.mcpUrl, now, now]
        )
    });
  }

  /** Public OAuth callback. Consumes the single-use state; never throws for user-facing input. */
  async complete(query: {
    code?: unknown;
    state?: unknown;
    error?: unknown;
  }): Promise<CallbackOutcome> {
    const { status, returnTo } = await completeConnectionOAuth<TokenSet>(this.db, query, {
      timestamp: () => this.timestamp(),
      ready: () => {
        try {
          this.ready();
          return true;
        } catch {
          return false;
        }
      },
      admit: async row => {
        try {
          await this.access({
            profileId: row.owner_profile_id,
            organizationId: row.organization_id!
          });
          return true;
        } catch {
          return false;
        }
      },
      verifierKey: () => this.ready().encryption.key,
      exchange: (code, verifier) => this.ready().oauth.exchangeCode(code, verifier),
      exchangeErrorCode: error =>
        error instanceof OAuthError ? `token_${error.code}` : 'token_exchange_failed',
      persist: async (row, tokens) => {
        let workspaces: string[] | null = null;
        try {
          workspaces = (await this.options.listWorkspaces?.(tokens.accessToken)) ?? null;
        } catch {
          workspaces = null;
        }
        const stored = await this.db.transaction(async tx => {
          const result = await storeConnectionGrant(
            tx,
            row,
            {
              ciphertext: this.seal(row, {
                accessToken: tokens.accessToken,
                refreshToken: tokens.refreshToken
              }),
              keyId: this.ready().encryption.keyId,
              accessExpiresAt: tokens.expiresIn ? this.timestamp(tokens.expiresIn * 1000) : null,
              refreshExpiresAt: tokens.refreshExpiresIn
                ? this.timestamp(tokens.refreshExpiresIn * 1000)
                : null,
              columns: {
                authorized_workspaces_json: JSON.stringify(workspaces ?? [])
              }
            },
            { now: this.timestamp() }
          );
          return result.changes === 1;
        });
        return stored ? 'stored' : 'disconnected';
      },
      revoke: tokens =>
        this.revokeUpstream({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken })
    });
    return { status, returnTo };
  }

  async disconnect(owner: ConnectionOwner, id: string): Promise<AccountConnectionDto> {
    await this.access(owner);
    const row = await this.row(owner, id);
    if (!row || row.state === 'disconnected') throw new ConnectionError('not_found');
    let credentials: Credentials | null = null;
    try {
      const key = row.credential_key_id
        ? keyById(this.options.config.keyRing, row.credential_key_id)
        : null;
      credentials = key ? this.open(row, key) : null;
    } catch {
      credentials = null;
    }
    // Erase first, so a failed upstream revocation never leaves a stored secret.
    await this.db.transaction(async tx => {
      const now = this.timestamp();
      await eraseCredential(tx, id, now, { onlyIfLive: false });
    });
    if (credentials) await this.revokeUpstream(credentials);
    return connectionDto((await this.row(owner, id))!);
  }

  private seal(row: ConnectionRow, credentials: Credentials): string {
    const { encryption } = this.ready();
    return sealSecret({
      plaintext: JSON.stringify(credentials),
      key: encryption.key,
      aad: credentialAad(row)
    });
  }

  private open(row: ConnectionRow, key: RingKey): Credentials {
    if (!row.credential_ciphertext) throw new SecretEnvelopeError();
    const value = JSON.parse(
      openSecret({
        envelope: row.credential_ciphertext,
        key: key.key,
        aad: credentialAad(row)
      })
    ) as Partial<Credentials>;
    if (typeof value.accessToken !== 'string') throw new SecretEnvelopeError();
    return {
      accessToken: value.accessToken,
      refreshToken: typeof value.refreshToken === 'string' ? value.refreshToken : null
    };
  }

  private async revokeUpstream(credentials: Credentials) {
    const oauth = this.options.oauth;
    if (!oauth) return;
    if (credentials.refreshToken) await oauth.revoke(credentials.refreshToken, 'refresh_token');
    await oauth.revoke(credentials.accessToken, 'access_token');
  }
}
