-- Run in the runtime credential migration transaction after all credentials are converted.

ALTER TABLE account_connections
  DROP CONSTRAINT account_connections_credential_format_check,
  ADD CONSTRAINT account_connections_credential_format_check CHECK (credential_format = 'connection-v1'),
  ADD CONSTRAINT account_connections_credential_key_id_current_check
    CHECK (credential_key_id NOT IN ('everhour-env', 'github-user-env'));

DROP TABLE ext_everhour_user_connections;
DROP TABLE ext_github_user_connections;
DROP TABLE ext_github_user_oauth_states;

UPDATE ext_everhour_workspace_connections
   SET api_key_secret = 'revoked:v1'
 WHERE api_key_secret <> 'revoked:v1';

ALTER TABLE ext_everhour_workspace_connections DROP COLUMN api_key_secret;
