import type { BetterSqlite3Database } from './better-sqlite3-loader.js';
import type { DatabaseClient } from './client.js';
import {
  connectionCredentialAad,
  type ConnectionCredentialIdentity,
  connectionVerifierAad,
  decodeEncryptionKey,
  explicitConnectionKey,
  openSecret,
  platformKeyFromSecret,
  type RingKey,
  sealSecret,
  SecretEnvelopeError
} from './connection-sealing.js';

export const RETIRE_LEGACY_CREDENTIALS_VERSION = '20261211200000';
const EVERHOUR_KEY_ID = 'everhour-env';
const GITHUB_KEY_ID = 'github-user-env';
const CURRENT_FORMAT = 'connection-v1';

interface CredentialRow extends ConnectionCredentialIdentity {
  id: string;
  credential_format: string;
  credential_ciphertext: string | null;
  credential_key_id: string | null;
  legacy_source_live: boolean | number;
}
interface EverhourSource {
  id: string;
  profile_id: string;
  api_key_ciphertext: string;
  conflicts: boolean | number;
}
interface GitHubSource {
  id: string;
  profile_id: string;
  access_token_ciphertext: string;
  refresh_token_ciphertext: string | null;
  conflicts: boolean | number;
}
interface WorkspaceSource {
  id: string;
  profile_id: string | null;
  api_key_secret: string;
  conflicts: boolean | number;
}
interface GitHubAuthorization {
  id: string;
  connection_id: string;
  owner_profile_id: string;
  pkce_verifier_ciphertext: string;
}
interface RetirementData {
  credentials: CredentialRow[];
  everhour: EverhourSource[];
  github: GitHubSource[];
  workspaces: WorkspaceSource[];
  authorizations: GitHubAuthorization[];
}
interface Mutation {
  sql: string;
  params: unknown[];
}

const CREDENTIALS = `
SELECT c.id, c.owner_profile_id, c.organization_id, c.provider,
       c.credential_format, c.credential_ciphertext, c.credential_key_id,
       CASE c.credential_format
         WHEN 'everhour-user-key-v1' THEN EXISTS (
           SELECT 1 FROM ext_everhour_user_connections s
           WHERE s.id = c.id AND s.profile_id = c.owner_profile_id
             AND s.deleted_at IS NULL AND s.api_key_ciphertext <> 'revoked:v1'
         )
         WHEN 'github-user-oauth-v1' THEN EXISTS (
           SELECT 1 FROM ext_github_user_connections s
           WHERE s.id = c.id AND s.profile_id = c.owner_profile_id
             AND s.deleted_at IS NULL AND s.access_token_ciphertext <> 'revoked:v1'
         )
         ELSE TRUE
       END AS legacy_source_live
FROM account_connections c
WHERE c.credential_format <> 'connection-v1'
   OR c.credential_key_id IN ('everhour-env', 'github-user-env')`;

const EVERHOUR = `
SELECT s.id, s.profile_id, s.api_key_ciphertext, EXISTS (
  SELECT 1 FROM account_connections c
  WHERE c.id = s.id OR (c.provider = 'everhour' AND c.owner_profile_id = s.profile_id)
) AS conflicts
FROM ext_everhour_user_connections s
WHERE s.deleted_at IS NULL AND s.api_key_ciphertext <> 'revoked:v1'
  AND NOT EXISTS (
    SELECT 1 FROM account_connections c WHERE c.id = s.id
      AND c.provider = 'everhour' AND c.owner_profile_id = s.profile_id AND c.organization_id IS NULL
  )`;

const GITHUB = `
SELECT s.id, s.profile_id, s.access_token_ciphertext, s.refresh_token_ciphertext, EXISTS (
  SELECT 1 FROM account_connections c WHERE c.id = s.id OR (c.provider = 'github' AND (
    c.owner_profile_id = s.profile_id OR
    (c.external_account_id = s.github_user_id AND c.state <> 'disconnected')
  ))
) AS conflicts
FROM ext_github_user_connections s
WHERE s.deleted_at IS NULL
  AND (s.access_token_ciphertext <> 'revoked:v1' OR s.refresh_token_ciphertext IS NOT NULL)
  AND NOT EXISTS (
    SELECT 1 FROM account_connections c WHERE c.id = s.id
      AND c.provider = 'github' AND c.owner_profile_id = s.profile_id AND c.organization_id IS NULL
  )`;

// Both attribution sources must agree. Erased or missing memberships cannot identify an owner.
const WORKSPACES = `
WITH actors AS (
  SELECT connection_id, actor_workspace_user_id FROM ext_everhour_connection_attribution
  UNION
  SELECT entity_id, actor_workspace_user_id FROM entity_changes
  WHERE entity_type = 'everhour:workspace_connection' AND operation IN ('insert', 'update')
    AND actor_workspace_user_id IS NOT NULL
), owners AS (
  SELECT a.connection_id, MIN(u.profile_id) AS profile_id
  FROM actors a LEFT JOIN workspace_users u ON u.id = a.actor_workspace_user_id
  GROUP BY a.connection_id
  HAVING COUNT(*) = COUNT(u.profile_id) AND COUNT(DISTINCT u.profile_id) = 1
     AND SUM(CASE WHEN a.actor_workspace_user_id = '!overlord:erased-actor' THEN 1 ELSE 0 END) = 0
)
SELECT s.id, s.api_key_secret, u.profile_id, EXISTS (
  SELECT 1 FROM account_connections c WHERE c.id = s.id OR
    (c.provider = 'everhour' AND c.owner_profile_id = u.profile_id)
) AS conflicts
FROM ext_everhour_workspace_connections s
LEFT JOIN owners o ON o.connection_id = s.id
LEFT JOIN (
  SELECT DISTINCT profile_id, workspace_id FROM workspace_users WHERE deleted_at IS NULL
) u ON u.profile_id = o.profile_id AND u.workspace_id = s.workspace_id
WHERE s.deleted_at IS NULL AND s.api_key_secret <> 'revoked:v1'
ORDER BY s.created_at, s.id`;

const AUTHORIZATIONS = `
SELECT a.id, a.connection_id, a.pkce_verifier_ciphertext, c.owner_profile_id
FROM account_connection_authorizations a
JOIN account_connections c ON c.id = a.connection_id
WHERE c.provider = 'github' AND c.organization_id IS NULL
  AND a.consumed_at IS NULL AND a.expires_at > ?`;

class CredentialRetirementError extends Error {}

function blocked(reason: string): never {
  throw new CredentialRetirementError(
    `Legacy credential migration stopped: ${reason} No credentials were changed.`
  );
}

export function rethrowCredentialRetirementError(error: unknown): never {
  if (error instanceof CredentialRetirementError) throw error;
  // Database error details can contain a row, including its credential fields.
  const code = error instanceof Error && 'code' in error ? error.code : null;
  const suffix =
    typeof code === 'string' && /^(?:[0-9A-Z]{5}|SQLITE_[A-Z_]+)$/.test(code) ? ` (${code})` : '';
  return blocked(
    `The database rejected the upgrade${suffix}. Verify the database schema and retry.`
  );
}

function originalKeys(env: NodeJS.ProcessEnv, keyId: string): Buffer[] {
  const github = decodeEncryptionKey(env.GITHUB_USER_TOKEN_ENCRYPTION_KEY);
  const everhour =
    keyId === EVERHOUR_KEY_ID ? decodeEncryptionKey(env.EVERHOUR_API_KEY_ENCRYPTION_KEY) : null;
  return [everhour, github].filter((key): key is Buffer => key !== null);
}

function openWithKeys(envelope: string, aad: string, keys: Buffer[], provider: string): string {
  for (const key of keys) {
    try {
      return openSecret({ envelope, key, aad });
    } catch (error) {
      if (!(error instanceof SecretEnvelopeError)) throw error;
    }
  }
  return blocked(`Restore the original ${provider} sealing key and verify the stored envelope.`);
}

function openGitHub(
  row: Pick<CredentialRow, 'owner_profile_id' | 'provider'>,
  access: string,
  refresh: string | null,
  keys: Buffer[]
): string {
  const aad = (purpose: string) =>
    `overlord:github-user-oauth:v1:${row.owner_profile_id}:${purpose}`;
  return JSON.stringify({
    accessToken: openWithKeys(access, aad('access'), keys, 'GitHub'),
    refreshToken: refresh === null ? null : openWithKeys(refresh, aad('refresh'), keys, 'GitHub')
  });
}

function openCredential(
  row: CredentialRow,
  env: NodeJS.ProcessEnv,
  destinationKeys: RingKey[]
): string {
  const ciphertext = row.credential_ciphertext!;
  const keyId = row.credential_key_id;
  if (row.organization_id !== null || !row.legacy_source_live)
    return blocked('Resolve the missing or revoked personal credential source.');
  const legacyKeys =
    keyId === EVERHOUR_KEY_ID || keyId === GITHUB_KEY_ID
      ? originalKeys(env, keyId)
      : destinationKeys.filter(key => key.id === keyId).map(key => key.key);
  if (row.credential_format === CURRENT_FORMAT)
    return openWithKeys(ciphertext, connectionCredentialAad(row), legacyKeys, row.provider);
  if (row.credential_format === 'everhour-user-key-v1' && row.provider === 'everhour') {
    const aad = `overlord:everhour-user-key:v1:${row.owner_profile_id}:api-key`;
    return JSON.stringify({ apiKey: openWithKeys(ciphertext, aad, legacyKeys, 'Everhour') });
  }
  if (row.credential_format !== 'github-user-oauth-v1' || row.provider !== 'github')
    return blocked('Resolve the unsupported credential format.');
  let value: { access?: unknown; refresh?: unknown } | null;
  try {
    value = JSON.parse(ciphertext);
  } catch {
    return blocked('Resolve the malformed legacy GitHub envelope.');
  }
  if (
    !value ||
    typeof value.access !== 'string' ||
    (value.refresh !== null && typeof value.refresh !== 'string')
  )
    return blocked('Resolve the malformed legacy GitHub envelope.');
  return openGitHub(row, value.access, value.refresh, legacyKeys);
}

const INSERT_EVERHOUR = `
INSERT INTO account_connections (
  id, owner_profile_id, provider, server_url, state, credential_kind, credential_format,
  credential_ciphertext, credential_key_id, credential_revision, external_account_id,
  external_account_label, last_validated_at, connected_at, created_at, updated_at
)
SELECT id, ?, 'everhour', 'https://api.everhour.com', 'connected', 'api_key', 'connection-v1',
       ?, ?, 1, account_id, account_name, `;

function planRetirement(data: RetirementData, env: NodeJS.ProcessEnv, now: string): Mutation[] {
  const current = explicitConnectionKey(env);
  const platform = platformKeyFromSecret(env.BETTER_AUTH_SECRET);
  const destinationKeys = [current, platform].filter((key): key is RingKey => key !== null);
  const mutations: Mutation[] = [];
  function encrypt(plaintext: string, aad: string): [string, string] {
    const destination = current ?? platform;
    if (!destination)
      return blocked('Configure ACCOUNT_CONNECTIONS_ENCRYPTION_KEY or BETTER_AUTH_SECRET.');
    return [sealSecret({ plaintext, aad, key: destination.key }), destination.id];
  }
  for (const row of data.credentials) {
    if (row.credential_ciphertext === null) {
      mutations.push({
        sql: "UPDATE account_connections SET credential_format = 'connection-v1' WHERE id = ?",
        params: [row.id]
      });
      continue;
    }
    const plaintext = openCredential(row, env, destinationKeys);
    mutations.push({
      sql: `UPDATE account_connections SET credential_format = 'connection-v1',
        credential_ciphertext = ?, credential_key_id = ?, credential_revision = credential_revision + 1,
        updated_at = ?, revision = revision + 1 WHERE id = ?`,
      params: [...encrypt(plaintext, connectionCredentialAad(row)), now, row.id]
    });
  }
  const everhourSources = new Set<string>();
  for (const source of data.everhour) {
    if (source.conflicts) blocked('Resolve a conflicting live Everhour personal connection.');
    everhourSources.add(source.profile_id);
    const aad = `overlord:everhour-user-key:v1:${source.profile_id}:api-key`;
    const apiKey = openWithKeys(
      source.api_key_ciphertext,
      aad,
      originalKeys(env, EVERHOUR_KEY_ID),
      'Everhour'
    );
    const identity = {
      id: source.id,
      owner_profile_id: source.profile_id,
      organization_id: null,
      provider: 'everhour'
    };
    mutations.push({
      sql:
        INSERT_EVERHOUR +
        'last_validated_at, created_at, created_at, updated_at FROM ext_everhour_user_connections WHERE id = ?',
      params: [
        source.profile_id,
        ...encrypt(JSON.stringify({ apiKey }), connectionCredentialAad(identity)),
        source.id
      ]
    });
  }
  for (const source of data.github) {
    if (source.conflicts) blocked('Resolve a conflicting live GitHub personal connection.');
    const identity = {
      id: source.id,
      owner_profile_id: source.profile_id,
      organization_id: null,
      provider: 'github'
    };
    const plaintext = openGitHub(
      identity,
      source.access_token_ciphertext,
      source.refresh_token_ciphertext,
      originalKeys(env, GITHUB_KEY_ID)
    );
    mutations.push({
      sql: `INSERT INTO account_connections (
        id, owner_profile_id, provider, server_url, state, credential_kind, credential_format,
        credential_ciphertext, credential_key_id, credential_revision, external_account_id,
        external_account_label, external_account_avatar_url, granted_scopes_json, last_validated_at,
        connected_at, created_at, updated_at, access_expires_at, refresh_expires_at
      ) SELECT id, profile_id, 'github', 'https://github.com', 'connected', 'oauth', 'connection-v1',
        ?, ?, 1, github_user_id, github_login, avatar_url, scopes_json, last_validated_at,
        created_at, created_at, updated_at, access_token_expires_at, refresh_token_expires_at
      FROM ext_github_user_connections WHERE id = ?`,
      params: [...encrypt(plaintext, connectionCredentialAad(identity)), source.id]
    });
  }
  const adoptedWorkspaceKeys = new Map<string, string>();
  for (const source of data.workspaces) {
    if (!source.profile_id)
      return blocked('Resolve ownership of an active Everhour workspace key.');
    if (source.conflicts || everhourSources.has(source.profile_id))
      blocked('Resolve the conflict between an Everhour workspace key and a personal connection.');
    const adopted = adoptedWorkspaceKeys.get(source.profile_id);
    if (adopted === source.api_key_secret) continue;
    if (adopted !== undefined)
      blocked('Resolve multiple different Everhour workspace keys for the same profile.');
    adoptedWorkspaceKeys.set(source.profile_id, source.api_key_secret);
    const identity = {
      id: source.id,
      owner_profile_id: source.profile_id,
      organization_id: null,
      provider: 'everhour'
    };
    mutations.push({
      sql:
        INSERT_EVERHOUR +
        'NULL, created_at, created_at, updated_at FROM ext_everhour_workspace_connections WHERE id = ?',
      params: [
        source.profile_id,
        ...encrypt(
          JSON.stringify({ apiKey: source.api_key_secret }),
          connectionCredentialAad(identity)
        ),
        source.id
      ]
    });
  }
  for (const auth of data.authorizations) {
    const aad = connectionVerifierAad(
      { ...auth, id: auth.connection_id, organization_id: null },
      auth.id
    );
    const keys = [...destinationKeys.map(key => key.key), ...originalKeys(env, GITHUB_KEY_ID)];
    const verifier = openWithKeys(
      auth.pkce_verifier_ciphertext,
      aad,
      keys,
      'GitHub OAuth verifier'
    );
    const [ciphertext] = encrypt(verifier, aad);
    mutations.push({
      sql: 'UPDATE account_connection_authorizations SET pkce_verifier_ciphertext = ? WHERE id = ?',
      params: [ciphertext, auth.id]
    });
  }
  return mutations;
}

/** Calls run inside the same transaction as the schema change and ledger write. */
export function retireLegacyCredentialsSqlite(db: BetterSqlite3Database, ddl: string): void {
  const now = new Date().toISOString();
  const data = {
    credentials: db.prepare(CREDENTIALS).all() as CredentialRow[],
    everhour: db.prepare(EVERHOUR).all() as EverhourSource[],
    github: db.prepare(GITHUB).all() as GitHubSource[],
    workspaces: db.prepare(WORKSPACES).all() as WorkspaceSource[],
    authorizations: db.prepare(AUTHORIZATIONS).all(now) as GitHubAuthorization[]
  };
  for (const { sql, params } of planRetirement(data, process.env, now))
    db.prepare(sql).run(...params);
  db.exec(ddl);
  if (
    db.prepare("SELECT 1 FROM pragma_foreign_key_check('account_connection_authorizations')").get()
  )
    blocked('The schema rebuild would invalidate an OAuth authorization.');
  if (db.prepare("SELECT 1 FROM pragma_foreign_key_check('chat_source_refs')").get())
    blocked('The schema rebuild would invalidate a chat source reference.');
}

export async function retireLegacyCredentialsPostgres(tx: DatabaseClient): Promise<void> {
  const now = new Date().toISOString();
  const data = {
    credentials: await tx.all<CredentialRow>(CREDENTIALS),
    everhour: await tx.all<EverhourSource>(EVERHOUR),
    github: await tx.all<GitHubSource>(GITHUB),
    workspaces: await tx.all<WorkspaceSource>(WORKSPACES),
    authorizations: await tx.all<GitHubAuthorization>(AUTHORIZATIONS, [now])
  };
  for (const { sql, params } of planRetirement(data, process.env, now)) await tx.run(sql, params);
}

export function applyLegacyCredentialRetirementSqlite<T>(
  db: BetterSqlite3Database,
  apply: () => T
): T {
  const foreignKeys = db.pragma('foreign_keys', { simple: true });
  const secureDelete = db.pragma('secure_delete', { simple: true });
  db.pragma('foreign_keys = OFF');
  db.pragma('secure_delete = ON');
  try {
    return db.transaction(apply).immediate();
  } catch (error) {
    return rethrowCredentialRetirementError(error);
  } finally {
    db.pragma(`foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
    db.pragma(`secure_delete = ${Number(secureDelete)}`);
  }
}
