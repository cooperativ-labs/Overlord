-- user_tokens.oauth_redirect_origin (ADR 0140)
--
-- The origin (scheme://host[:port]) of the redirect URI a hosted MCP OAuth
-- approval issued the token for, recorded by the server at approval and never
-- accepted from a client field. NULL for every token not issued through hosted
-- MCP OAuth (CLI login, settings, project automation) and for OAuth tokens issued
-- before this column existed. Immutable after issuance. Hosted MCP uses it to
-- pick a client's tool set (a token approved for https://chatgpt.com gets the
-- chat tool set); it is never an authorization input beyond that.
ALTER TABLE user_tokens ADD COLUMN oauth_redirect_origin TEXT
  CHECK (
    oauth_redirect_origin IS NULL
    OR (
      (oauth_redirect_origin GLOB 'https://?*' OR oauth_redirect_origin GLOB 'http://?*')
      AND substr(oauth_redirect_origin, instr(oauth_redirect_origin, '://') + 3) NOT GLOB '*[/?#]*'
    )
  );
