import { type DatabaseClient } from '@overlord/database';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';

import { listenForTest, routerTestApp } from '../http/test-app-fixture.ts';
import {
  type ConformanceAdapter,
  conformanceAdapters,
  createConformanceDatabase,
  seedConformanceIdentities
} from '../test-helpers.ts';

import {
  ConnectionsConfigError,
  connectionsConfigFromEnv,
  DEFAULT_KNOWLEDGEBASE_MCP_URL
} from './config.ts';
import { openSecret, sealSecret } from './crypto.ts';
import { EgressError, egressFetch } from './egress.ts';
import { createConnectionsRuntime } from './index.ts';
import { isPlatformKeyId, platformKeyFromSecret } from './keyring.ts';
import {
  connectFakeKnowledgebase,
  FakeKnowledgebase,
  KB_MCP_URL,
  KB_ORIGIN
} from './knowledgebase-test-fixture.ts';
import { createConnectionsPublicRouter, createConnectionsRouter } from './routes.ts';
import type { ConnectionOwner } from './service.ts';

const owner: ConnectionOwner = { profileId: 'owner', organizationId: 'org' };
const other: ConnectionOwner = { profileId: 'other', organizationId: 'org' };
const ownerElsewhere: ConnectionOwner = { profileId: 'owner', organizationId: 'org2' };
const adapters = conformanceAdapters();
const KEY = randomBytes(32).toString('base64url');

async function seed(db: DatabaseClient) {
  const stamp = '2026-10-04T12:00:00.000Z';
  await seedConformanceIdentities(db, {
    stamp,
    profiles: ['owner', 'other'].map(id => ({ id })),
    workspaces: ['org', 'org2'].map(org => ({
      id: `ws-${org}`,
      organizationId: org,
      name: org,
      members: (org === 'org'
        ? [
            ['m1', 'owner'],
            ['m2', 'other']
          ]
        : [['m3', 'owner']]
      ).map(([id, profileId]) => ({
        id: id!,
        profileId: profileId!,
        memberKey: `${profileId}-${org}`
      }))
    }))
  });
}

function runtime(db: DatabaseClient, kb: FakeKnowledgebase) {
  return createConnectionsRuntime({
    db,
    env: { KNOWLEDGEBASE_MCP_URL: KB_MCP_URL, ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: KEY },
    publicBaseUrl: 'https://backend.test',
    webReturnOrigin: 'https://app.test',
    fetch: kb.fetch,
    now: () => kb.now
  });
}

async function fixture(
  adapter: ConformanceAdapter,
  fn: (ctx: {
    db: DatabaseClient;
    kb: FakeKnowledgebase;
    rt: ReturnType<typeof runtime>;
  }) => Promise<void>
) {
  const { db, cleanup } = await createConformanceDatabase(adapter, 'connections');
  try {
    await seed(db);
    const kb = new FakeKnowledgebase();
    await fn({ db, kb, rt: runtime(db, kb) });
  } finally {
    await cleanup();
  }
}

async function connect(
  rt: ReturnType<typeof runtime>,
  kb: FakeKnowledgebase,
  who = owner,
  user = 'kb-owner'
) {
  const { connectionId } = await connectFakeKnowledgebase(rt.connections.db, kb, who, {
    runtime: rt,
    returnTo: 'mobile',
    user
  });
  return connectionId;
}

const rejectsCode = (code: string) => (e: unknown) =>
  Boolean(e && typeof e === 'object' && 'code' in e && (e as { code: unknown }).code === code);

for (const adapter of adapters)
  describe(`account connections and Knowledgebase sign-in [${adapter}]`, () => {
    it('signs in with PKCE + resource through the CIMD client and stores only sealed or hashed secrets', () =>
      fixture(adapter, async ({ db, kb, rt }) => {
        const started = await rt.connections.start(owner, {
          provider: 'knowledgebase',
          returnTo: 'web'
        });
        const url = new URL(started.authorizeUrl);
        assert.equal(
          url.searchParams.get('client_id'),
          'https://backend.test/oauth/clients/knowledgebase.json'
        );
        assert.equal(
          url.searchParams.get('redirect_uri'),
          'https://backend.test/api/connections/knowledgebase/callback'
        );
        assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
        assert.equal(url.searchParams.get('resource'), KB_MCP_URL);
        assert.equal(url.searchParams.get('code_verifier'), null);
        const state = url.searchParams.get('state')!;
        const pending = JSON.stringify(
          await db.all('SELECT * FROM account_connection_authorizations')
        );
        assert.ok(!pending.includes(state), 'state is stored only as a hash');
        assert.equal((await rt.connections.list(owner)).items[0]!.state, 'pending');

        const callback = kb.consent(started.authorizeUrl, 'kb-owner');
        assert.deepEqual(await rt.connections.complete(callback), {
          status: 'connected',
          returnTo: 'web'
        });
        // Single use: a replayed callback cannot reconnect or overwrite.
        assert.equal((await rt.connections.complete(callback)).status, 'expired');
        assert.equal(
          (await rt.connections.complete({ state: 'x'.repeat(43), code: 'c' })).status,
          'expired'
        );

        const [dto] = (await rt.connections.list(owner)).items;
        assert.equal(dto!.state, 'connected');
        assert.deepEqual(dto!.authorizedWorkspaces, ['main', 'overlord']);
        const stored = (await rt.connections.row(owner, started.connectionId))!;
        assert.equal(stored.credential_kind, 'oauth');
        assert.equal(stored.credential_format, 'connection-v1');
        assert.equal(stored.credential_revision, 1);
        assert.equal(stored.credential_key_id, 'k1');
        assert.equal(stored.connected_at, new Date(kb.now).toISOString());
        assert.equal(stored.last_refreshed_at, stored.connected_at);
        assert.equal(
          stored.access_expires_at,
          new Date(kb.now + kb.accessTtlSeconds * 1000).toISOString()
        );
        assert.equal(stored.refresh_expires_at, null);
        assert.equal(stored.refresh_lock_owner, null);
        assert.equal(stored.refresh_lock_until, null);
        assert.equal(stored.last_error_code, null);
        const everything =
          JSON.stringify(await db.all('SELECT * FROM account_connections')) + JSON.stringify(dto);
        assert.ok(!kb.leaks(everything), 'no raw token or code in rows or DTOs');
        assert.ok(!('credential' in dto!) && !JSON.stringify(dto).includes('v1.'));
        assert.deepEqual(rt.clientMetadata(), {
          client_id: 'https://backend.test/oauth/clients/knowledgebase.json',
          client_name: 'Overlord',
          client_uri: 'https://backend.test',
          redirect_uris: ['https://backend.test/api/connections/knowledgebase/callback'],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          scope: 'openid offline_access'
        });
        assert.ok(JSON.stringify(rt.clientMetadata()).length <= 5 * 1024);
      }));

    it('expired, denied, and tampered callbacks fail without connecting', () =>
      fixture(adapter, async ({ kb, rt }) => {
        const a = await rt.connections.start(owner, {
          provider: 'knowledgebase',
          returnTo: 'mobile'
        });
        const denied = new URL(a.authorizeUrl).searchParams.get('state')!;
        assert.deepEqual(await rt.connections.complete({ state: denied, error: 'access_denied' }), {
          status: 'denied',
          returnTo: 'mobile'
        });
        const b = await rt.connections.start(owner, {
          provider: 'knowledgebase',
          returnTo: 'mobile'
        });
        const consent = kb.consent(b.authorizeUrl, 'kb-owner');
        assert.equal(
          (await rt.connections.complete({ ...consent, code: 'forged' })).status,
          'failed'
        );
        const c = await rt.connections.start(owner, {
          provider: 'knowledgebase',
          returnTo: 'mobile'
        });
        const late = kb.consent(c.authorizeUrl, 'kb-owner');
        kb.now += 11 * 60 * 1000;
        assert.equal((await rt.connections.complete(late)).status, 'expired');
        assert.equal((await rt.connections.list(owner)).items[0]!.state, 'pending');
        await assert.rejects(
          rt.connections.start(owner, { provider: 'other', returnTo: 'mobile' }),
          rejectsCode('invalid_request')
        );
        await assert.rejects(
          rt.connections.start(owner, { provider: 'knowledgebase', returnTo: 'https://evil.test' }),
          rejectsCode('invalid_request')
        );
      }));

    it('disconnect erases the envelope and revokes upstream', () =>
      fixture(adapter, async ({ db, kb, rt }) => {
        const id = await connect(rt, kb);
        const dto = await rt.connections.disconnect(owner, id);
        assert.equal(dto.state, 'disconnected');
        assert.deepEqual(kb.revocations.sort(), ['access_token', 'refresh_token']);
        const row = await db.get<{
          credential_ciphertext: string | null;
          credential_key_id: string | null;
        }>(
          'SELECT credential_ciphertext, credential_key_id FROM account_connections WHERE id = ?',
          [id]
        );
        assert.deepEqual({ ...row }, { credential_ciphertext: null, credential_key_id: null });
        assert.deepEqual((await rt.connections.list(owner)).items, []);
        await assert.rejects(rt.connections.disconnect(owner, id), rejectsCode('not_found'));

        const again = await connect(rt, kb);
        assert.notEqual(again, id);
      }));
  });

describe('connections module boundaries', () => {
  it('shared envelopes bind their AAD, and keep the existing v1 format', () => {
    const key = randomBytes(32);
    const envelope = sealSecret({ plaintext: 'secret', key, aad: 'a' });
    assert.match(envelope, /^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    assert.equal(openSecret({ envelope, key, aad: 'a' }), 'secret');
    assert.throws(() => openSecret({ envelope, key, aad: 'b' }));
    assert.throws(() => openSecret({ envelope, key: randomBytes(32), aad: 'a' }));
  });

  it('egress allows only approved HTTPS origins and never follows redirects', async () => {
    const fetchImpl = async (url: string) =>
      url.endsWith('/redirect')
        ? new Response(null, { status: 302, headers: { location: 'https://evil.test' } })
        : new Response('x'.repeat(100));
    for (const url of [
      'http://kb.test/mcp',
      'https://evil.test/mcp',
      'https://user:pw@kb.test/mcp'
    ])
      await assert.rejects(
        egressFetch(fetchImpl, [KB_ORIGIN], url, {}, { timeoutMs: 100, maxBytes: 10 }),
        (e: unknown) => e instanceof EgressError && e.code === 'egress_denied'
      );
    await assert.rejects(
      egressFetch(
        fetchImpl,
        [KB_ORIGIN],
        `${KB_ORIGIN}/redirect`,
        {},
        { timeoutMs: 100, maxBytes: 10 }
      ),
      (e: unknown) => e instanceof EgressError && e.code === 'redirect'
    );
    const bounded = await egressFetch(
      fetchImpl,
      [KB_ORIGIN],
      `${KB_ORIGIN}/x`,
      {},
      { timeoutMs: 100, maxBytes: 10 }
    );
    assert.deepEqual([bounded.bytes, bounded.truncated], [10, true]);
    const slow = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) =>
        init.signal!.addEventListener('abort', () => reject(new Error('aborted')))
      );
    await assert.rejects(
      egressFetch(slow, [KB_ORIGIN], `${KB_ORIGIN}/x`, {}, { timeoutMs: 20, maxBytes: 10 }),
      (e: unknown) => e instanceof EgressError && e.code === 'timeout'
    );
    assert.throws(
      () =>
        connectionsConfigFromEnv(
          { KNOWLEDGEBASE_MCP_URL: 'http://kb.test/mcp' },
          'https://b',
          null
        ),
      ConnectionsConfigError
    );
    const config = connectionsConfigFromEnv(
      { KNOWLEDGEBASE_MCP_URL: KB_MCP_URL, KNOWLEDGEBASE_EGRESS_ORIGINS: 'https://auth.kb.test' },
      'https://b/',
      null
    );
    assert.deepEqual(config.knowledgebase!.egressOrigins, [KB_ORIGIN, 'https://auth.kb.test']);
    assert.equal(config.encryption, null);
  });

  it('an authorization server on an unapproved origin is refused before any sign-in', async () => {
    const { db, cleanup } = await createConformanceDatabase('sqlite', 'connections');
    try {
      await seed(db);
      const kb = new FakeKnowledgebase();
      const hostile = async (url: string, init: RequestInit = {}) => {
        const response = await kb.fetch(url, init);
        if (!url.includes('oauth-authorization-server')) return response;
        const body = (await response.json()) as Record<string, string>;
        return new Response(
          JSON.stringify({ ...body, token_endpoint: 'https://evil.test/token' }),
          { status: 200 }
        );
      };
      const rt = createConnectionsRuntime({
        db,
        env: { KNOWLEDGEBASE_MCP_URL: KB_MCP_URL, ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: KEY },
        publicBaseUrl: 'https://backend.test',
        webReturnOrigin: null,
        fetch: hostile
      });
      await assert.rejects(
        rt.connections.start(owner, { provider: 'knowledgebase', returnTo: 'mobile' }),
        rejectsCode('provider_not_ready')
      );
      // Turned off by the operator: nothing is served or started.
      const off = createConnectionsRuntime({
        db,
        env: { KNOWLEDGEBASE_MCP_URL: 'off' },
        publicBaseUrl: 'https://backend.test',
        webReturnOrigin: null,
        fetch: kb.fetch
      });
      await assert.rejects(
        off.connections.start(owner, { provider: 'knowledgebase', returnTo: 'mobile' }),
        rejectsCode('provider_not_ready')
      );
      assert.equal(off.clientMetadata(), null);
      // No key source at all (no BETTER_AUTH_SECRET, no explicit key): never a plaintext fallback.
      const keyless = createConnectionsRuntime({
        db,
        env: {},
        publicBaseUrl: 'https://backend.test',
        webReturnOrigin: null,
        fetch: kb.fetch
      });
      await assert.rejects(
        keyless.connections.start(owner, { provider: 'knowledgebase', returnTo: 'mobile' }),
        rejectsCode('provider_not_ready')
      );
    } finally {
      await cleanup();
    }
  });

  it('HTTP: metadata document, status-only callback redirects, owner-scoped routes, and the Local guard', async () => {
    const { db, cleanup } = await createConformanceDatabase('sqlite', 'connections');
    const kb = new FakeKnowledgebase();
    const context = new AsyncLocalStorage<ConnectionOwner>();
    let cloud = true;
    const rt = runtime(db, kb);
    const app = routerTestApp(app => {
      app.use(createConnectionsPublicRouter({ cloud: () => cloud, runtime: () => rt }));
      app.use((req, res, next) => {
        if (!req.headers.authorization) {
          res.sendStatus(401);
          return;
        }
        context.run(req.headers.authorization === 'Bearer owner' ? owner : other, next);
      });
      app.use(
        '/api/connections',
        createConnectionsRouter({
          cloud: () => cloud,
          runtime: () => rt,
          owner: () => context.getStore() ?? null
        })
      );
    });
    const server = await listenForTest(app);
    const base = server.baseUrl;
    const as = (who: string) => ({
      authorization: `Bearer ${who}`,
      'content-type': 'application/json'
    });
    try {
      await seed(db);
      const metadata = await fetch(`${base}/oauth/clients/knowledgebase.json`);
      assert.equal(metadata.status, 200);
      assert.equal(
        ((await metadata.json()) as { client_id: string }).client_id,
        'https://backend.test/oauth/clients/knowledgebase.json'
      );

      const start = await fetch(`${base}/api/connections`, {
        method: 'POST',
        headers: as('owner'),
        body: JSON.stringify({ provider: 'knowledgebase', returnTo: 'mobile' })
      });
      const started = (await start.json()) as { connectionId: string; authorizeUrl: string };
      assert.equal(start.status, 200);
      const consent = kb.consent(started.authorizeUrl, 'kb-owner');
      const callback = `${base}/api/connections/knowledgebase/callback?${new URLSearchParams(consent)}`;
      const done = await fetch(callback, { redirect: 'manual' });
      assert.equal(done.status, 302);
      assert.equal(
        done.headers.get('location'),
        'overlord://connections/callback?provider=knowledgebase&status=connected'
      );
      assert.equal(done.headers.get('cache-control'), 'no-store');
      const replay = await fetch(callback, { redirect: 'manual' });
      assert.equal(
        replay.headers.get('location'),
        'overlord://connections/callback?provider=knowledgebase&status=expired'
      );
      const unknown = await fetch(`${base}/api/connections/knowledgebase/callback?state=bogus`, {
        redirect: 'manual'
      });
      assert.equal(unknown.status, 400);
      assert.match(await unknown.text(), /expired/);

      const list = await fetch(`${base}/api/connections`, { headers: as('owner') });
      const body = await list.text();
      assert.equal(JSON.parse(body).items[0].state, 'connected');
      assert.ok(!kb.leaks(body));
      assert.deepEqual(
        JSON.parse(await (await fetch(`${base}/api/connections`, { headers: as('other') })).text()),
        { items: [] }
      );
      const foreign = await fetch(`${base}/api/connections/${started.connectionId}`, {
        method: 'DELETE',
        headers: as('other')
      });
      assert.deepEqual(
        [foreign.status, ((await foreign.json()) as { code: string }).code],
        [404, 'not_found']
      );
      const bad = await fetch(`${base}/api/connections`, {
        method: 'POST',
        headers: as('owner'),
        body: JSON.stringify({ provider: 'knowledgebase', returnTo: 'elsewhere' })
      });
      assert.equal(bad.status, 400);
      const removed = await fetch(`${base}/api/connections/${started.connectionId}`, {
        method: 'DELETE',
        headers: as('owner')
      });
      assert.equal(((await removed.json()) as { state: string }).state, 'disconnected');

      cloud = false;
      const local = await fetch(`${base}/api/connections`, { headers: as('owner') });
      assert.deepEqual(
        [local.status, ((await local.json()) as { code: string }).code],
        [404, 'chat_unavailable']
      );
      assert.equal((await fetch(`${base}/oauth/clients/knowledgebase.json`)).status, 404);
    } finally {
      await server.close();
      await cleanup();
    }
  });
});

const AUTH_SECRET = 'deployment-better-auth-secret-0123456789abcdef';
const STANDARD_ORIGIN = new URL(DEFAULT_KNOWLEDGEBASE_MCP_URL).origin;

/** A backend booted with only what every Cloud deployment already has: no Knowledgebase variables. */
function freshRuntime(
  db: DatabaseClient,
  kb: FakeKnowledgebase,
  env: NodeJS.ProcessEnv = { BETTER_AUTH_SECRET: AUTH_SECRET }
) {
  return createConnectionsRuntime({
    db,
    env,
    publicBaseUrl: 'https://backend.test',
    webReturnOrigin: 'https://app.test',
    fetch: kb.fetch,
    now: () => kb.now
  });
}

async function freshConnect(rt: ReturnType<typeof freshRuntime>, kb: FakeKnowledgebase) {
  const started = await rt.connections.start(owner, { provider: 'knowledgebase', returnTo: 'web' });
  assert.deepEqual(await rt.connections.complete(kb.consent(started.authorizeUrl, 'kb-owner')), {
    status: 'connected',
    returnTo: 'web'
  });
  return started.connectionId;
}

describe('zero-setup Knowledgebase configuration (contract v156)', () => {
  it('defaults to the standard server, honours an HTTPS override, and can be turned off', () => {
    const standard = connectionsConfigFromEnv({}, 'https://b', null);
    assert.equal(standard.knowledgebase!.mcpUrl, DEFAULT_KNOWLEDGEBASE_MCP_URL);
    assert.equal(standard.knowledgebase!.source, 'default');
    assert.deepEqual(standard.knowledgebase!.egressOrigins, [STANDARD_ORIGIN]);
    const blank = connectionsConfigFromEnv({ KNOWLEDGEBASE_MCP_URL: '  ' }, 'https://b', null);
    assert.equal(blank.knowledgebase!.mcpUrl, DEFAULT_KNOWLEDGEBASE_MCP_URL);
    const override = connectionsConfigFromEnv(
      { KNOWLEDGEBASE_MCP_URL: KB_MCP_URL },
      'https://b',
      null
    );
    assert.equal(override.knowledgebase!.source, 'configured');
    assert.deepEqual(override.knowledgebase!.egressOrigins, [KB_ORIGIN]);
    for (const value of ['off', 'OFF', 'none', 'disabled', 'false'])
      assert.equal(
        connectionsConfigFromEnv({ KNOWLEDGEBASE_MCP_URL: value }, 'https://b', null).knowledgebase,
        null
      );
    for (const value of ['http://kb.test/mcp', 'https://user:pw@kb.test/mcp', 'not a url'])
      assert.throws(
        () => connectionsConfigFromEnv({ KNOWLEDGEBASE_MCP_URL: value }, 'https://b', null),
        ConnectionsConfigError
      );
  });

  it('derives a stable platform key from the deployment secret; an explicit key still wins', () => {
    const a = platformKeyFromSecret(AUTH_SECRET)!;
    const b = platformKeyFromSecret(` ${AUTH_SECRET} `)!;
    assert.equal(a.key.length, 32);
    assert.ok(isPlatformKeyId(a.id));
    assert.equal(a.id, b.id);
    assert.ok(a.key.equals(b.key));
    assert.ok(!a.key.equals(Buffer.from(AUTH_SECRET).subarray(0, 32)), 'never the raw secret');
    assert.ok(!a.id.includes(AUTH_SECRET.slice(0, 8)));
    assert.notEqual(platformKeyFromSecret(`${AUTH_SECRET}-rotated`)!.id, a.id);
    assert.equal(platformKeyFromSecret('short'), null, 'a weak secret is not a key root');
    assert.equal(platformKeyFromSecret(undefined), null);

    const platformOnly = connectionsConfigFromEnv(
      { BETTER_AUTH_SECRET: AUTH_SECRET },
      'https://b',
      null
    );
    assert.equal(platformOnly.encryption!.keyId, a.id);
    const explicit = connectionsConfigFromEnv(
      { BETTER_AUTH_SECRET: AUTH_SECRET, ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: KEY },
      'https://b',
      null
    );
    assert.equal(explicit.encryption!.keyId, 'k1');
    // A platform-looking explicit id is reserved, so it can never shadow the derived key.
    const reserved = connectionsConfigFromEnv(
      { ACCOUNT_CONNECTIONS_ENCRYPTION_KEY: KEY, ACCOUNT_CONNECTIONS_ENCRYPTION_KEY_ID: a.id },
      'https://b',
      null
    );
    assert.equal(reserved.encryption!.keyId, 'k1');
  });
});

for (const adapter of adapters)
  describe(`zero-setup Knowledgebase connection lifecycle [${adapter}]`, () => {
    async function world(
      fn: (ctx: { db: DatabaseClient; kb: FakeKnowledgebase }) => Promise<void>
    ) {
      const { db, cleanup } = await createConformanceDatabase(adapter, 'connections');
      try {
        await seed(db);
        await fn({ db, kb: new FakeKnowledgebase({ origin: STANDARD_ORIGIN }) });
      } finally {
        await cleanup();
      }
    }
    const keyRow = (db: DatabaseClient, id: string) =>
      db.get<{
        credential_key_id: string | null;
        credential_ciphertext: string | null;
        state: string;
      }>(
        'SELECT credential_key_id, credential_ciphertext, state FROM account_connections WHERE id = ?',
        [id]
      );

    it('a fresh deployment connects the standard server with no Knowledgebase variables', () =>
      world(async ({ db, kb }) => {
        const rt = freshRuntime(db, kb);
        assert.equal(rt.config.knowledgebase!.mcpUrl, DEFAULT_KNOWLEDGEBASE_MCP_URL);
        const started = await rt.connections.start(owner, {
          provider: 'knowledgebase',
          returnTo: 'web'
        });
        const url = new URL(started.authorizeUrl);
        assert.equal(url.origin, STANDARD_ORIGIN);
        assert.equal(url.searchParams.get('resource'), DEFAULT_KNOWLEDGEBASE_MCP_URL);
        assert.equal(
          (await rt.connections.complete(kb.consent(started.authorizeUrl, 'kb-owner'))).status,
          'connected'
        );
        const [dto] = (await rt.connections.list(owner)).items;
        assert.equal(dto!.state, 'connected');
        assert.equal(dto!.serverUrl, DEFAULT_KNOWLEDGEBASE_MCP_URL);
        assert.deepEqual(dto!.authorizedWorkspaces, ['main', 'overlord']);
        const stored = await keyRow(db, started.connectionId);
        assert.ok(isPlatformKeyId(stored!.credential_key_id!));
        const everything =
          JSON.stringify(await db.all('SELECT * FROM account_connections')) + JSON.stringify(dto);
        assert.ok(!kb.leaks(everything), 'tokens are sealed, never stored or listed raw');
        assert.ok(!everything.includes(AUTH_SECRET));
        const restarted = freshRuntime(db, kb);
        assert.equal((await restarted.connections.list(owner)).items[0]?.id, started.connectionId);
        assert.ok(rt.clientMetadata());
      }));

    it('a cancelled sign-in stores nothing and the next Connect completes cleanly', () =>
      world(async ({ db, kb }) => {
        const rt = freshRuntime(db, kb);
        const started = await rt.connections.start(owner, {
          provider: 'knowledgebase',
          returnTo: 'web'
        });
        const { state } = kb.consent(started.authorizeUrl, 'kb-owner');
        assert.deepEqual(await rt.connections.complete({ state, error: 'access_denied' }), {
          status: 'denied',
          returnTo: 'web'
        });
        const [pending] = (await rt.connections.list(owner)).items;
        assert.equal(pending!.state, 'pending');
        assert.equal(pending!.lastErrorCode, 'authorization_denied');
        assert.equal((await keyRow(db, started.connectionId))!.credential_ciphertext, null);
        // A failed exchange (bad code) also stores nothing.
        const second = await rt.connections.start(owner, {
          provider: 'knowledgebase',
          returnTo: 'web'
        });
        const consent = kb.consent(second.authorizeUrl, 'kb-owner');
        assert.equal(
          (await rt.connections.complete({ state: consent.state, code: 'not-the-code' })).status,
          'failed'
        );
        assert.equal((await keyRow(db, started.connectionId))!.credential_ciphertext, null);
        assert.equal(await freshConnect(rt, kb), started.connectionId);
        const [connected] = (await rt.connections.list(owner)).items;
        assert.equal(connected!.state, 'connected');
        assert.equal(connected!.lastErrorCode, null);
        // Scoped to its owner and organization.
        assert.deepEqual((await rt.connections.list(other)).items, []);
        assert.deepEqual((await rt.connections.list(ownerElsewhere)).items, []);
      }));
  });

describe('zero-setup Knowledgebase over HTTP (contract v156)', () => {
  it('reports Knowledgebase available with no Knowledgebase variables and completes the web flow', async () => {
    const { db, cleanup } = await createConformanceDatabase('sqlite', 'connections');
    const kb = new FakeKnowledgebase({ origin: STANDARD_ORIGIN });
    const rt = freshRuntime(db, kb);
    const app = routerTestApp(app => {
      app.use(createConnectionsPublicRouter({ cloud: () => true, runtime: () => rt }));
      app.use(
        '/api/connections',
        createConnectionsRouter({ cloud: () => true, runtime: () => rt, owner: () => owner })
      );
    });
    const server = await listenForTest(app);
    const base = server.baseUrl;
    try {
      await seed(db);
      const before = (await (await fetch(`${base}/api/connections?scope=all`)).json()) as {
        providers: { provider: string; available: boolean; reason: string | null }[];
      };
      assert.deepEqual(
        before.providers.find(p => p.provider === 'knowledgebase'),
        {
          provider: 'knowledgebase',
          scope: 'organization',
          credentialKind: 'oauth',
          available: true,
          reason: null
        }
      );
      const start = await fetch(`${base}/api/connections`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'knowledgebase', returnTo: 'web' })
      });
      assert.equal(start.status, 200);
      const { authorizeUrl } = (await start.json()) as { authorizeUrl: string };
      const denied = await fetch(
        `${base}/api/connections/knowledgebase/callback?${new URLSearchParams({
          state: kb.consent(authorizeUrl, 'kb-owner').state,
          error: 'access_denied'
        })}`,
        { redirect: 'manual' }
      );
      assert.equal(
        denied.headers.get('location'),
        'https://app.test/settings/connections?provider=knowledgebase&status=denied'
      );
      const retry = (await (
        await fetch(`${base}/api/connections`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'knowledgebase', returnTo: 'web' })
        })
      ).json()) as { authorizeUrl: string };
      const done = await fetch(
        `${base}/api/connections/knowledgebase/callback?${new URLSearchParams(
          kb.consent(retry.authorizeUrl, 'kb-owner')
        )}`,
        { redirect: 'manual' }
      );
      assert.equal(
        done.headers.get('location'),
        'https://app.test/settings/connections?provider=knowledgebase&status=connected'
      );
      const listing = await (await fetch(`${base}/api/connections?scope=all`)).text();
      assert.equal(JSON.parse(listing).items[0].state, 'connected');
      assert.ok(!kb.leaks(listing));
    } finally {
      await server.close();
      await cleanup();
    }
  });
});
