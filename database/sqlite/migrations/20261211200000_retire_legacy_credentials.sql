-- Run in the runtime credential migration transaction after all credentials are converted.

CREATE TABLE account_connections_current (
  id TEXT PRIMARY KEY,
  owner_profile_id TEXT NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  organization_id TEXT REFERENCES organizations (id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('knowledgebase', 'everhour', 'github')),
  server_url TEXT NOT NULL CHECK (server_url LIKE 'https://%'),
  state TEXT NOT NULL CHECK (state IN ('pending', 'connected', 'reauthorization_required', 'disconnected')),
  authorized_workspaces_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(authorized_workspaces_json)),
  tool_policy_version INTEGER NOT NULL DEFAULT 1 CHECK (tool_policy_version >= 1),
  credential_kind TEXT NOT NULL DEFAULT 'oauth' CHECK (credential_kind IN ('oauth', 'api_key')),
  credential_format TEXT NOT NULL DEFAULT 'connection-v1' CHECK (credential_format = 'connection-v1'),
  credential_ciphertext TEXT,
  credential_key_id TEXT CHECK (credential_key_id NOT IN ('everhour-env', 'github-user-env')),
  credential_revision INTEGER NOT NULL DEFAULT 0 CHECK (credential_revision >= 0),
  external_account_id TEXT,
  external_account_label TEXT,
  external_account_avatar_url TEXT,
  granted_scopes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(granted_scopes_json)),
  last_validated_at TEXT CHECK (last_validated_at IS NULL OR last_validated_at GLOB '????-??-??T??:??:??.???Z'),
  access_expires_at TEXT CHECK (access_expires_at IS NULL OR access_expires_at GLOB '????-??-??T??:??:??.???Z'),
  refresh_expires_at TEXT CHECK (refresh_expires_at IS NULL OR refresh_expires_at GLOB '????-??-??T??:??:??.???Z'),
  refresh_lock_owner TEXT,
  refresh_lock_until TEXT CHECK (refresh_lock_until IS NULL OR refresh_lock_until GLOB '????-??-??T??:??:??.???Z'),
  last_refreshed_at TEXT CHECK (last_refreshed_at IS NULL OR last_refreshed_at GLOB '????-??-??T??:??:??.???Z'),
  last_error_code TEXT,
  connected_at TEXT CHECK (connected_at IS NULL OR connected_at GLOB '????-??-??T??:??:??.???Z'),
  disconnected_at TEXT CHECK (disconnected_at IS NULL OR disconnected_at GLOB '????-??-??T??:??:??.???Z'),
  created_at TEXT NOT NULL CHECK (created_at GLOB '????-??-??T??:??:??.???Z'),
  updated_at TEXT NOT NULL CHECK (updated_at GLOB '????-??-??T??:??:??.???Z'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  assistant_write_scope TEXT NOT NULL DEFAULT 'per_request'
    CHECK (assistant_write_scope IN ('per_request', 'all_workspaces')),
  CHECK ((provider = 'knowledgebase') = (organization_id IS NOT NULL)),
  CHECK (state <> 'connected' OR credential_ciphertext IS NOT NULL),
  CHECK (state <> 'disconnected' OR (credential_ciphertext IS NULL AND disconnected_at IS NOT NULL)),
  CHECK ((credential_ciphertext IS NULL) = (credential_key_id IS NULL))
);

INSERT INTO account_connections_current (
  id, owner_profile_id, organization_id, provider, server_url, state,
  authorized_workspaces_json, tool_policy_version, credential_kind, credential_format,
  credential_ciphertext, credential_key_id, credential_revision, external_account_id,
  external_account_label, external_account_avatar_url, granted_scopes_json, last_validated_at,
  access_expires_at, refresh_expires_at, refresh_lock_owner, refresh_lock_until,
  last_refreshed_at, last_error_code, connected_at, disconnected_at, created_at, updated_at,
  revision, assistant_write_scope
)
SELECT
  id, owner_profile_id, organization_id, provider, server_url, state,
  authorized_workspaces_json, tool_policy_version, credential_kind, credential_format,
  credential_ciphertext, credential_key_id, credential_revision, external_account_id,
  external_account_label, external_account_avatar_url, granted_scopes_json, last_validated_at,
  access_expires_at, refresh_expires_at, refresh_lock_owner, refresh_lock_until,
  last_refreshed_at, last_error_code, connected_at, disconnected_at, created_at, updated_at,
  revision, assistant_write_scope
FROM account_connections;

DROP TABLE account_connections;
ALTER TABLE account_connections_current RENAME TO account_connections;

CREATE UNIQUE INDEX idx_account_connections_live
  ON account_connections (owner_profile_id, organization_id, provider, server_url)
  WHERE state <> 'disconnected';
-- NULL organization ids are distinct in the index above, so profile scope needs its own.
CREATE UNIQUE INDEX idx_account_connections_profile_live
  ON account_connections (owner_profile_id, provider, server_url)
  WHERE state <> 'disconnected' AND organization_id IS NULL;
CREATE UNIQUE INDEX idx_account_connections_github_account_live
  ON account_connections (provider, external_account_id)
  WHERE provider = 'github' AND state <> 'disconnected' AND external_account_id IS NOT NULL;
CREATE INDEX idx_account_connections_refresh_lock
  ON account_connections (refresh_lock_until) WHERE refresh_lock_owner IS NOT NULL;

DROP TABLE ext_everhour_user_connections;
DROP TABLE ext_github_user_connections;
DROP TABLE ext_github_user_oauth_states;

UPDATE ext_everhour_workspace_connections
   SET api_key_secret = 'revoked:v1'
 WHERE api_key_secret <> 'revoked:v1';

ALTER TABLE ext_everhour_workspace_connections DROP COLUMN api_key_secret;
