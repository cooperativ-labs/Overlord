export type HostedMcpConnection = {
  mcpUrl: string;
  /** The issuer's advertised `authorization_endpoint`. */
  authorizationUrl: string;
};

type ProtectedResourceMetadata = {
  resource?: unknown;
  authorization_servers?: unknown;
};

type AuthorizationServerMetadata = {
  issuer?: unknown;
  authorization_endpoint?: unknown;
};

function normalizedUrl(value: unknown, label: string): URL {
  if (typeof value !== 'string') throw new Error(`MCP discovery omitted ${label}.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`MCP discovery returned an invalid ${label}.`);
  }
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`MCP discovery returned an invalid ${label}.`);
  }
  return url;
}

async function readJson<T>(fetcher: typeof fetch, url: string, label: string): Promise<T> {
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`${label} failed with HTTP ${response.status}.`);
  return (await response.json()) as T;
}

/**
 * Validate the advertised MCP resource. Accepts the Railway gateway's bare host
 * (`https://mcp.ovld.ai`) and the legacy `/mcp` path used by the web-origin
 * connector and by local or self-hosted backends.
 */
function resourceUrl(value: unknown): string {
  const resource = normalizedUrl(value, 'resource URL');
  const path = resource.pathname.replace(/\/+$/, '');
  if (path !== '' && path !== '/mcp' && !path.endsWith('/mcp')) {
    throw new Error('MCP discovery returned a resource URL that is neither a host root nor /mcp.');
  }
  return `${resource.origin}${path}`;
}

/**
 * Read the connector URL and authorization endpoint from the backend's OAuth
 * discovery. The desktop renderer can read both documents from its configured
 * backend, which also serves the issuer metadata forwarded by the MCP gateway.
 */
export async function readHostedMcpConnection(
  apiBaseUrl: string,
  {
    fetcher = fetch,
    authorizationMetadataFromBackend = false
  }: { fetcher?: typeof fetch; authorizationMetadataFromBackend?: boolean } = {}
): Promise<HostedMcpConnection> {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const metadata = await readJson<ProtectedResourceMetadata>(
    fetcher,
    `${base}/.well-known/oauth-protected-resource`,
    'MCP discovery'
  );
  const mcpUrl = resourceUrl(metadata.resource);
  if (!Array.isArray(metadata.authorization_servers) || metadata.authorization_servers.length < 1) {
    throw new Error('MCP discovery omitted its authorization server.');
  }
  const issuer = normalizedUrl(metadata.authorization_servers[0], 'authorization server');
  const issuerUrl = issuer.toString().replace(/\/$/, '');

  const server = await readJson<AuthorizationServerMetadata>(
    fetcher,
    `${authorizationMetadataFromBackend ? base : issuerUrl}/.well-known/oauth-authorization-server`,
    'Authorization server discovery'
  );
  if (typeof server.issuer !== 'string' || server.issuer.replace(/\/$/, '') !== issuerUrl) {
    throw new Error('Authorization server discovery returned a different issuer.');
  }
  const authorization = normalizedUrl(server.authorization_endpoint, 'authorization endpoint');
  if (authorization.origin !== issuer.origin) {
    throw new Error('MCP discovery returned an authorization endpoint outside the issuer.');
  }

  return { mcpUrl, authorizationUrl: authorization.toString() };
}
