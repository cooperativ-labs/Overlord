import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { readHostedMcpConnection } from './hosted-mcp-connection.ts';

function discovery(
  resource: unknown,
  issuer: string,
  server: Record<string, unknown> = { issuer, authorization_endpoint: `${issuer}/oauth/authorize` }
): { fetcher: typeof fetch } {
  const fetcher: typeof fetch = async input => {
    const url = String(input);
    if (url.endsWith('/.well-known/oauth-protected-resource')) {
      return Response.json({ resource, authorization_servers: [issuer] });
    }
    if (url === `${issuer}/.well-known/oauth-authorization-server`) return Response.json(server);
    return new Response(null, { status: 404 });
  };
  return { fetcher };
}

describe('readHostedMcpConnection', () => {
  it('accepts the bare-host gateway resource and its advertised authorization endpoint', async () => {
    const connection = await readHostedMcpConnection(
      'https://backend.example.test/',
      discovery('https://mcp.example.test', 'https://mcp.example.test')
    );
    assert.deepEqual(connection, {
      mcpUrl: 'https://mcp.example.test',
      authorizationUrl: 'https://mcp.example.test/oauth/authorize'
    });
  });

  it('strips one trailing slash from the root resource', async () => {
    const connection = await readHostedMcpConnection(
      'https://backend.example.test',
      discovery('https://mcp.example.test/', 'https://mcp.example.test')
    );
    assert.equal(connection.mcpUrl, 'https://mcp.example.test');
  });

  it('keeps legacy /mcp metadata working', async () => {
    const connection = await readHostedMcpConnection(
      'https://backend.example.test',
      discovery('https://app.example.test/mcp', 'https://app.example.test', {
        issuer: 'https://app.example.test',
        authorization_endpoint: 'https://app.example.test/oauth/approve'
      })
    );
    assert.deepEqual(connection, {
      mcpUrl: 'https://app.example.test/mcp',
      authorizationUrl: 'https://app.example.test/oauth/approve'
    });
  });

  it('resolves desktop settings using only the configured backend origin', async () => {
    const backend = 'https://backend.example.test';
    const issuer = 'https://mcp.example.test';
    const authorizationUrl = `${issuer}/oauth/authorize`;
    const fetcher: typeof fetch = async input => {
      switch (String(input)) {
        case `${backend}/.well-known/oauth-protected-resource`:
          return Response.json({ resource: issuer, authorization_servers: [issuer] });
        case `${backend}/.well-known/oauth-authorization-server`:
          return Response.json({ issuer, authorization_endpoint: authorizationUrl });
        default:
          throw new TypeError('Blocked by the desktop Content Security Policy');
      }
    };

    assert.deepEqual(
      await readHostedMcpConnection(backend, { fetcher, authorizationMetadataFromBackend: true }),
      { mcpUrl: issuer, authorizationUrl }
    );
  });

  it('rejects a resource with an unrelated path', async () => {
    await assert.rejects(
      readHostedMcpConnection(
        'https://backend.example.test',
        discovery('https://app.example.test/other', 'https://app.example.test')
      ),
      /neither a host root nor \/mcp/
    );
  });

  it('rejects a missing or malformed resource', async () => {
    await assert.rejects(
      readHostedMcpConnection('https://b.test', discovery(undefined, 'https://a.test')),
      /omitted resource URL/
    );
    await assert.rejects(
      readHostedMcpConnection('https://b.test', discovery('not a url', 'https://a.test')),
      /invalid resource URL/
    );
  });

  it('reports failed or missing authorization-server discovery', async () => {
    const failing: typeof fetch = async input =>
      String(input).endsWith('oauth-protected-resource')
        ? Response.json({
            resource: 'https://mcp.example.test',
            authorization_servers: ['https://mcp.example.test']
          })
        : new Response(null, { status: 502 });
    await assert.rejects(
      readHostedMcpConnection('https://b.test', { fetcher: failing }),
      /Authorization server discovery failed with HTTP 502/
    );
    await assert.rejects(
      readHostedMcpConnection(
        'https://b.test',
        discovery('https://mcp.example.test', 'https://mcp.example.test', {
          issuer: 'https://mcp.example.test'
        })
      ),
      /omitted authorization endpoint/
    );
  });

  it('rejects an issuer mismatch and an endpoint outside the issuer', async () => {
    await assert.rejects(
      readHostedMcpConnection(
        'https://b.test',
        discovery('https://mcp.example.test', 'https://mcp.example.test', {
          issuer: 'https://other.example.test',
          authorization_endpoint: 'https://mcp.example.test/oauth/authorize'
        })
      ),
      /different issuer/
    );
    await assert.rejects(
      readHostedMcpConnection(
        'https://b.test',
        discovery('https://mcp.example.test', 'https://mcp.example.test', {
          issuer: 'https://mcp.example.test',
          authorization_endpoint: 'https://evil.example.test/oauth/authorize'
        })
      ),
      /outside the issuer/
    );
  });
});
