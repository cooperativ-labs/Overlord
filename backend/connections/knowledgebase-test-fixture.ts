import type { DatabaseClient } from '@overlord/database';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { ConnectionOwner } from './service.ts';

import { type ConnectionsRuntime, createConnectionsRuntime } from './index.ts';

/** In-memory OAuth server and workspace discovery endpoint for connection tests. */
export const KB_ORIGIN = 'https://kb.test';
export const KB_MCP_URL = `${KB_ORIGIN}/mcp`;

interface Grant {
  user: string;
  clientId: string;
  alive: boolean;
}
export class FakeKnowledgebase {
  readonly origin: string;
  readonly mcpUrl: string;
  private readonly issuer: string;
  /** `origin` lets a test stand in for another server, e.g. the standard default (v156). */
  constructor(options: { origin?: string } = {}) {
    this.origin = options.origin ?? KB_ORIGIN;
    this.mcpUrl = `${this.origin}/mcp`;
    this.issuer = `${this.origin}/v1/auth`;
  }
  now = Date.parse('2026-10-04T12:00:00.000Z');
  accessTtlSeconds = 3600;
  workspaces = ['main', 'overlord'];
  readonly revocations: string[] = [];
  private codes = new Map<
    string,
    { user: string; clientId: string; challenge: string; redirectUri: string; resource: string }
  >();
  private refresh = new Map<string, Grant>();
  private access = new Map<string, { grant: Grant; expiresAt: number }>();

  /** The user consents at the authorize URL; returns the query the callback receives. */
  consent(authorizeUrl: string, user: string): { code: string; state: string } {
    const url = new URL(authorizeUrl);
    const p = url.searchParams;
    if (
      `${url.origin}${url.pathname}` !== `${this.issuer}/oauth2/authorize` ||
      p.get('response_type') !== 'code' ||
      p.get('code_challenge_method') !== 'S256' ||
      p.get('resource') !== this.mcpUrl ||
      !p.get('scope')?.includes('offline_access') ||
      !p.get('client_id')?.startsWith('https://')
    )
      throw new Error('authorize request rejected');
    const code = randomUUID();
    this.codes.set(code, {
      user,
      clientId: p.get('client_id')!,
      challenge: p.get('code_challenge')!,
      redirectUri: p.get('redirect_uri')!,
      resource: p.get('resource')!
    });
    return { code, state: p.get('state')! };
  }

  private issue(grant: Grant) {
    const accessToken = `kb_at_${randomUUID()}`,
      refreshToken = `kb_rt_${randomUUID()}`;
    this.access.set(accessToken, { grant, expiresAt: this.now + this.accessTtlSeconds * 1000 });
    this.refresh.set(refreshToken, grant);
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: this.accessTtlSeconds,
      scope: 'openid offline_access'
    };
  }

  /** True when a raw secret appears anywhere in `haystack` (for leak assertions). */
  leaks(haystack: string): boolean {
    return [...this.access.keys(), ...this.refresh.keys(), ...this.codes.keys()].some(secret =>
      haystack.includes(secret)
    );
  }

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers }
      });
    if (url.origin !== this.origin) throw new TypeError('fetch failed');
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp')
      return json(200, { resource: this.mcpUrl, authorization_servers: [this.issuer] });
    if (url.pathname === '/.well-known/oauth-authorization-server/v1/auth')
      return json(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/oauth2/authorize`,
        token_endpoint: `${this.issuer}/oauth2/token`,
        revocation_endpoint: `${this.issuer}/oauth2/revoke`,
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials']
      });
    const form = () => new URLSearchParams(String(init.body ?? ''));
    if (url.pathname === '/v1/auth/oauth2/token') {
      const p = form();
      if (p.get('resource') !== this.mcpUrl) return json(400, { error: 'invalid_target' });
      if (p.get('grant_type') === 'authorization_code') {
        const code = this.codes.get(p.get('code') ?? '');
        this.codes.delete(p.get('code') ?? '');
        const challenge = createHash('sha256')
          .update(p.get('code_verifier') ?? '')
          .digest('base64url');
        if (
          !code ||
          code.challenge !== challenge ||
          code.redirectUri !== p.get('redirect_uri') ||
          code.clientId !== p.get('client_id')
        )
          return json(400, { error: 'invalid_grant' });
        return json(200, this.issue({ user: code.user, clientId: code.clientId, alive: true }));
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname === '/v1/auth/oauth2/revoke') {
      const token = form().get('token') ?? '';
      this.revocations.push(form().get('token_type_hint') ?? '');
      const refresh = this.refresh.get(token);
      if (refresh) refresh.alive = false;
      this.access.delete(token);
      return new Response(null, { status: 200 });
    }
    if (url.pathname === '/mcp') return this.mcp(init, json);
    return json(404, { error: 'not_found' });
  };

  private mcp(
    init: RequestInit,
    json: (status: number, body: unknown, headers?: Record<string, string>) => Response
  ) {
    const headers = new Headers(init.headers);
    const bearer = headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    const token = this.access.get(bearer);
    if (!token || !token.grant.alive || token.expiresAt <= this.now)
      return json(
        401,
        { error: 'invalid_token' },
        { 'www-authenticate': 'Bearer error="invalid_token"' }
      );
    const message = JSON.parse(String(init.body)) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (message.id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown, sse = false) =>
      sse
        ? new Response(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`,
            {
              status: 200,
              headers: { 'content-type': 'text/event-stream' }
            }
          )
        : json(200, { jsonrpc: '2.0', id: message.id, result }, { 'mcp-session-id': 'session-1' });
    if (message.method === 'initialize')
      return reply({
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'fake-knowledgebase' },
        capabilities: {}
      });
    if (message.method === 'tools/call' && message.params?.name === 'list_workspaces') {
      return reply(
        {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ workspaces: this.workspaces.map(slug => ({ slug })) })
            }
          ]
        },
        true
      );
    }
    return json(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601 } });
  }
}

/** Connect the fake upstream through the real OAuth runtime, optionally reusing one. */
export async function connectFakeKnowledgebase(
  db: DatabaseClient,
  kb: FakeKnowledgebase,
  owner: ConnectionOwner,
  extra: Partial<Omit<Parameters<typeof createConnectionsRuntime>[0], 'db'>> & {
    runtime?: ConnectionsRuntime;
    returnTo?: 'web' | 'mobile';
    user?: string;
  } = {}
) {
  const { runtime, returnTo = 'web', user = 'kb-owner', ...options } = extra;
  const rt =
    runtime ??
    createConnectionsRuntime({
      db,
      env: {
        KNOWLEDGEBASE_MCP_URL: KB_MCP_URL,
        ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: randomBytes(32).toString('base64url')
      },
      publicBaseUrl: 'https://backend.test',
      webReturnOrigin: 'https://app.test',
      fetch: kb.fetch,
      now: () => kb.now,
      ...options
    });
  const started = await rt.connections.start(owner, { provider: 'knowledgebase', returnTo });
  const outcome = await rt.connections.complete(kb.consent(started.authorizeUrl, user));
  assert.deepEqual(outcome, { status: 'connected', returnTo });
  return { rt, connectionId: started.connectionId };
}
