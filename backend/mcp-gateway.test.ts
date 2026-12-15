import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

import { MCP_UI_EXTENSION_ID } from '../mcp/client-sessions.ts';
import { createMcpGateway } from '../mcp/gateway.ts';
import { MCP_APP_MIME_TYPE } from '../mcp/widgets.ts';

import { listenForTest, type TestServer } from './http/test-app-fixture.ts';

const publicOrigin = 'https://mcp.example.test';
const webOrigin = 'https://app.example.test';
const legacyResource = `${webOrigin}/mcp`;
const discoveryPath = '/.well-known/oauth-protected-resource';
const issuerPath = '/.well-known/oauth-authorization-server';
const redirectUri = 'http://127.0.0.1:9876/callback';
const verifier = 'gateway-test-verifier-with-at-least-43-characters';

process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-32-chars-min';
process.env.BETTER_AUTH_URL = 'http://127.0.0.1:4327';
process.env.OVERLORD_MCP_ENABLED = 'true';
process.env.OVERLORD_SERVE_SPA = 'false';
process.env.OVERLORD_WEBAPP_PUBLIC_URL = webOrigin;
process.env.OVERLORD_MCP_PUBLIC_URL = publicOrigin;

const { createIntegrationTestDb, DEFAULT_TEST_ORGANIZATION_ID } = await import('./test-helpers.ts');
const { tempDir } = await createIntegrationTestDb('overlord-mcp-gateway-');
const widgetFixture = '<!doctype html><title>Test widget</title>';
writeFileSync(`${tempDir}/mission-cards.html`, widgetFixture);
process.env.OVERLORD_MCP_UI_DIST = tempDir;

const { auth } = await import('./auth.ts');
const { app } = await import('./app.ts');
let backend: TestServer;
let gateway: ReturnType<typeof createMcpGateway>;
let gatewayUrl: string;
let browserSession: string;
let upstreamMcpProtocol: string | undefined;

before(async () => {
  const session = await (await auth.$context).internalAdapter.createSession('operator-user');
  browserSession = session.token;
  backend = await listenForTest((req, res) => {
    if (req.url === '/mcp') upstreamMcpProtocol = req.headers['mcp-protocol-version'] as string;
    app(req, res);
  });
  gateway = createMcpGateway(backend.baseUrl, publicOrigin);
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
});

after(async () => {
  if (gateway?.listening) {
    const closed = once(gateway, 'close');
    gateway.close();
    gateway.closeAllConnections();
    await closed;
  }
  await backend?.close();
  rmSync(tempDir, { recursive: true, force: true });
});

function postJson(url: string, value: unknown, token?: string) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(value)
  });
}

async function register(baseUrl: string): Promise<string> {
  const response = await postJson(`${baseUrl}/oauth/register`, {
    client_name: 'Gateway connector',
    redirect_uris: [redirectUri]
  });
  assert.equal(response.status, 201);
  return (await response.json()).client_id;
}

function authorizationParams(clientId: string, resource: string) {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    resource,
    state: 'test-state'
  };
}

async function approve(params: ReturnType<typeof authorizationParams>): Promise<string> {
  const response = await postJson(
    `${backend.baseUrl}/oauth/authorize/approve`,
    {
      ...params,
      decision: 'approve',
      organizationId: DEFAULT_TEST_ORGANIZATION_ID,
      allWorkspaces: false,
      workspaceIds: ['local-workspace']
    },
    browserSession
  );
  assert.equal(response.status, 200);
  const callback = new URL((await response.json()).redirectTo);
  assert.equal(callback.searchParams.get('state'), params.state);
  const code = callback.searchParams.get('code');
  assert.ok(code);
  return code;
}

function exchange(baseUrl: string, clientId: string, code: string, resource: string) {
  return fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource
    })
  });
}

test('publishes the configured root and issuer through a narrow gateway', async () => {
  for (const url of [
    `${gatewayUrl}${discoveryPath}`,
    `${backend.baseUrl}${discoveryPath}`,
    `${backend.baseUrl}${discoveryPath}/mcp`
  ]) {
    const result = await fetch(url);
    assert.equal(result.status, 200);
    assert.match(result.headers.get('content-type') ?? '', /^application\/json/);
    const metadata = await result.json();
    assert.equal(metadata.resource, publicOrigin);
    assert.deepEqual(metadata.authorization_servers, [publicOrigin]);
  }

  const response = await fetch(`${gatewayUrl}${issuerPath}`);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const issuer = await response.json();
  assert.equal(issuer.issuer, publicOrigin);
  assert.equal(issuer.authorization_endpoint, `${publicOrigin}/oauth/authorize`);
  assert.equal(issuer.registration_endpoint, `${publicOrigin}/oauth/register`);
  assert.equal(issuer.token_endpoint, `${publicOrigin}/oauth/token`);
  assert.equal(issuer.revocation_endpoint, `${publicOrigin}/oauth/revoke`);
  assert.equal((await fetch(`${gatewayUrl}/health`)).status, 200);
  const probe = await fetch(gatewayUrl, { redirect: 'manual' });
  assert.equal(probe.status, 405);
  assert.equal(probe.headers.get('allow'), 'POST');
  for (const path of ['/mcp', '/api/health', `${discoveryPath}/mcp`, '/oauth/authorize/request']) {
    assert.equal((await fetch(`${gatewayUrl}${path}`)).status, 404);
    assert.equal((await postJson(`${gatewayUrl}${path}`, {})).status, 404);
  }
  assert.equal((await fetch(`${gatewayUrl}/oauth/token`)).status, 404);
});

test('hands off consent, exchanges and revokes on the gateway, and serves authenticated MCP', async () => {
  const unauthenticated = await postJson(gatewayUrl, { method: 'initialize' });
  assert.equal(unauthenticated.status, 401);
  assert.equal(
    unauthenticated.headers.get('www-authenticate'),
    `Bearer resource_metadata="${publicOrigin}${discoveryPath}"`
  );

  const clientId = await register(gatewayUrl);
  const params = authorizationParams(clientId, `${publicOrigin}/`);
  const authorize = await fetch(`${gatewayUrl}/oauth/authorize?${new URLSearchParams(params)}`, {
    redirect: 'manual'
  });
  assert.equal(authorize.status, 302);
  const consent = new URL(authorize.headers.get('location') ?? '');
  assert.equal(consent.origin + consent.pathname, `${webOrigin}/oauth/approve`);
  assert.deepEqual(Object.fromEntries(consent.searchParams), params);

  const paramsFromBrowser = Object.fromEntries(consent.searchParams) as typeof params;
  const consentInfo = await postJson(
    `${backend.baseUrl}/oauth/authorize/request`,
    paramsFromBrowser,
    browserSession
  );
  assert.equal(consentInfo.status, 200);
  assert.equal((await consentInfo.json()).resource, publicOrigin);
  const code = await approve(paramsFromBrowser);
  const exchanged = await exchange(gatewayUrl, clientId, code, publicOrigin);
  assert.equal(exchanged.status, 200);
  const { access_token: token } = await exchanged.json();
  assert.ok(token);

  let sessionId: string | null = null;
  async function rpc(method: string, params?: unknown) {
    const response = await fetch(gatewayUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {})
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    });
    assert.equal(response.status, 200, method);
    sessionId ??= response.headers.get('mcp-session-id');
    const body = await response.json();
    assert.equal(body.error, undefined, method);
    return body.result;
  }

  await rpc('initialize', {
    clientInfo: { name: 'Gateway test', version: '1' },
    protocolVersion: '2025-11-25',
    capabilities: { extensions: { [MCP_UI_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } }
  });
  assert.ok(sessionId);
  assert.equal(upstreamMcpProtocol, '2025-11-25');
  const tools = await rpc('tools/list');
  assert.ok(tools.tools.some((tool: { name: string }) => tool.name === 'overlord_search_missions'));
  const read = await rpc('tools/call', {
    name: 'overlord_search_missions',
    arguments: { query: 'gateway test' }
  });
  assert.notEqual(read.isError, true);
  const widgets = await rpc('resources/list');
  assert.ok(
    widgets.resources.some(
      (item: { uri: string }) => item.uri === 'ui://overlord/mission-cards.html'
    )
  );
  const widget = await rpc('resources/read', { uri: 'ui://overlord/mission-cards.html' });
  assert.equal(widget.contents[0].text, widgetFixture);

  const revoke = await fetch(`${gatewayUrl}/oauth/revoke`, {
    method: 'POST',
    body: new URLSearchParams({ token })
  });
  assert.equal(revoke.status, 200);
  const revoked = await postJson(gatewayUrl, { method: 'tools/list' }, token);
  assert.equal(revoked.status, 401);
  assert.equal(
    revoked.headers.get('www-authenticate'),
    unauthenticated.headers.get('www-authenticate')
  );
});

test('rejects other resources at consent and cross-resource exchange, and retains legacy access', async () => {
  const clientId = await register(gatewayUrl);
  for (const resource of [
    `${publicOrigin}//`,
    `${publicOrigin}/mcp`,
    `${publicOrigin}/?other`,
    'https://unconfigured.example.test/mcp'
  ]) {
    const denied = await postJson(
      `${backend.baseUrl}/oauth/authorize/request`,
      authorizationParams(clientId, resource),
      browserSession
    );
    assert.equal(denied.status, 400, resource);
    assert.equal((await denied.json()).code, 'invalid_target');
  }

  const code = await approve(authorizationParams(clientId, publicOrigin));
  const wrong = await exchange(gatewayUrl, clientId, code, legacyResource);
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).error, 'invalid_target');
  const replay = await exchange(gatewayUrl, clientId, code, publicOrigin);
  assert.equal((await replay.json()).error, 'invalid_grant');

  // The legacy proxy still targets these backend paths.
  const legacyClient = await register(backend.baseUrl);
  const legacyCode = await approve(authorizationParams(legacyClient, legacyResource));
  const legacy = await exchange(backend.baseUrl, legacyClient, legacyCode, legacyResource);
  assert.equal(legacy.status, 200);
  const { access_token: token } = await legacy.json();
  const rpc = await postJson(
    `${backend.baseUrl}/mcp`,
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    token
  );
  assert.equal(rpc.status, 200);
  assert.ok((await rpc.json()).result.tools.length);
});
