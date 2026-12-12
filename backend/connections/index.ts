import type { DatabaseClient } from '@overlord/database';

import {
  CALLBACK_PATH,
  CLIENT_METADATA_PATH,
  type ConnectionsConfig,
  connectionsConfigFromEnv
} from './config.ts';
import type { FetchLike } from './egress.ts';
import { KnowledgebaseMcp } from './mcp-client.ts';
import { KnowledgebaseOAuth, OAUTH_SCOPE } from './oauth.ts';
import { type ProfileConnectionProvider, ProfileConnections } from './profile.ts';
import { AccountConnections } from './service.ts';

/** The wired account-connections module: one instance per backend process. */
export interface ConnectionsRuntime {
  config: ConnectionsConfig;
  connections: AccountConnections;
  /** Profile-scoped providers (Everhour, GitHub), contract v153. */
  profiles: ProfileConnections;
  /** Client ID Metadata Document, or null when the Knowledgebase is not configured. */
  clientMetadata(): Record<string, unknown> | null;
}

export function createConnectionsRuntime(options: {
  db: DatabaseClient;
  providers?: readonly ProfileConnectionProvider[];
  env: NodeJS.ProcessEnv;
  publicBaseUrl: string;
  webReturnOrigin: string | null;
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): ConnectionsRuntime {
  const config = connectionsConfigFromEnv(
    options.env,
    options.publicBaseUrl,
    options.webReturnOrigin
  );
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const clientId = `${config.publicBaseUrl}${CLIENT_METADATA_PATH}`;
  const redirectUri = `${config.publicBaseUrl}${CALLBACK_PATH}`;
  const oauth = config.knowledgebase
    ? new KnowledgebaseOAuth({
        ...config.knowledgebase,
        clientId,
        redirectUri,
        fetch: fetchImpl,
        now: options.now
      })
    : null;
  const knowledgebase = config.knowledgebase
    ? new KnowledgebaseMcp({ ...config.knowledgebase, fetch: fetchImpl })
    : null;
  const connections = new AccountConnections(options.db, {
    config,
    oauth,
    now: options.now,
    listWorkspaces: knowledgebase
      ? token => knowledgebase.listWorkspacesWithToken(token)
      : undefined
  });
  return {
    config,
    connections,
    profiles: new ProfileConnections(options.db, config.keyRing, options.providers, {
      now: options.now,
      sleep: options.sleep
    }),
    clientMetadata: () =>
      config.knowledgebase
        ? {
            client_id: clientId,
            client_name: 'Overlord',
            client_uri: config.publicBaseUrl,
            redirect_uris: [redirectUri],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
            scope: OAUTH_SCOPE
          }
        : null
  };
}
